import AVFAudio
import CoreMedia
import Darwin
import Foundation
import Speech

private let sampleRate: Int32 = 16_000
private let blockFrames = Int(sampleRate) / 10
private let silenceFrames = Int(sampleRate) * 6 / 10
private let silenceRMS = 260.0 // About -42 dBFS for signed PCM16.

private enum CaptionFailure: String, Error {
    case unavailable, assets, format, input, recognition
}

private struct CaptionResult: Encodable, Sendable {
    let text: String
    let startMs: Int
    let endMs: Int
    let final: Bool
}

private struct Event: Encodable, Sendable {
    let type: String
    var result: CaptionResult? = nil
    var code: String? = nil
}

private actor Output {
    private let encoder = JSONEncoder()

    func send(_ event: Event) throws {
        var line = try encoder.encode(event)
        line.append(0x0a)
        try FileHandle.standardOutput.write(contentsOf: line)
    }

    func fail(_ code: CaptionFailure) -> Never {
        try? send(Event(type: "error", code: code.rawValue))
        exit(1)
    }
}

private func readBlock() async throws -> Data {
    try await withCheckedThrowingContinuation { continuation in
        DispatchQueue.global(qos: .userInitiated).async {
            continuation.resume(with: Result {
                let capacity = blockFrames * MemoryLayout<Int16>.size
                var data = Data()
                while data.count < capacity,
                      let chunk = try FileHandle.standardInput.read(upToCount: capacity - data.count),
                      !chunk.isEmpty {
                    data.append(chunk)
                }
                return data
            })
        }
    }
}

private actor AudioInput {
    private let format: AVAudioFormat
    private let boundaries: AsyncStream<CMTime>.Continuation
    private var frames: Int64 = 0
    private var heardSound = false
    private var quietFrames = 0

    init(format: AVAudioFormat, boundaries: AsyncStream<CMTime>.Continuation) {
        self.format = format
        self.boundaries = boundaries
    }

    func next() async throws -> AnalyzerInput? {
        let data = try await readBlock()
        if data.isEmpty { return nil }
        let width = MemoryLayout<Int16>.size
        let count = data.count / width
        guard data.count.isMultiple(of: width),
              let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(count)),
              let samples = buffer.int16ChannelData?[0] else { throw CaptionFailure.input }
        buffer.frameLength = AVAudioFrameCount(count)
        _ = data.copyBytes(to: UnsafeMutableRawBufferPointer(start: samples, count: data.count))
        let start = CMTime(value: frames, timescale: sampleRate)
        frames += Int64(count)

        var squared = 0.0
        for index in 0..<count {
            let sample = Double(samples[index])
            squared += sample * sample
        }
        if squared / Double(count) >= silenceRMS * silenceRMS {
            heardSound = true
            quietFrames = 0
        } else if heardSound {
            quietFrames += count
            if quietFrames >= silenceFrames {
                heardSound = false
                // The preceding block has already been handed to the analyzer. Keep sending silence.
                if case .dropped = boundaries.yield(start) { throw CaptionFailure.recognition }
            }
        }
        return AnalyzerInput(buffer: buffer, bufferStartTime: start)
    }
}

@main
private struct LiveCaption {
    static func main() async {
        let output = Output()
        do { try await run(output: output) }
        catch let error as CaptionFailure { await output.fail(error) }
        catch { await output.fail(.recognition) }
    }

    static func run(output: Output) async throws {
        guard #available(macOS 26.0, *), SpeechTranscriber.isAvailable else { throw CaptionFailure.unavailable }
        let locale = Locale(identifier: "zh-CN")
        let transcriber = SpeechTranscriber(locale: locale, preset: .timeIndexedProgressiveTranscription)
        var status = await AssetInventory.status(forModules: [transcriber])
        if status == .supported, await SpeechTranscriber.installedLocales.contains(where: {
            $0.identifier(.bcp47) == "zh-CN"
        }) {
            do { _ = try await AssetInventory.reserve(locale: locale) }
            catch { throw CaptionFailure.assets }
            status = await AssetInventory.status(forModules: [transcriber])
        }
        guard status == .installed else { throw CaptionFailure.assets }
        guard let format = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: Double(sampleRate),
                                         channels: 1, interleaved: false),
              (await SpeechAnalyzer.bestAvailableAudioFormat(compatibleWith: [transcriber], considering: format))?
                .isEqual(format) == true else { throw CaptionFailure.format }

        let analyzer = SpeechAnalyzer(modules: [transcriber])
        try await analyzer.prepareToAnalyze(in: format)
        let (boundaries, boundaryInput) = AsyncStream.makeStream(of: CMTime.self, bufferingPolicy: .bufferingOldest(4))
        let input = AudioInput(format: format, boundaries: boundaryInput)
        let stream = AsyncThrowingStream<AnalyzerInput, any Error>(unfolding: { try await input.next() })
        let collector = Task {
            do {
                for try await item in transcriber.results {
                    let text = String(item.text.characters)
                    let start = item.range.start.seconds * 1000
                    let end = item.range.end.seconds * 1000
                    guard !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { continue }
                    guard start.isFinite, end.isFinite, start >= 0, end > start else { throw CaptionFailure.recognition }
                    let result = CaptionResult(text: text, startMs: Int(start.rounded()),
                                               endMs: Int(end.rounded()), final: item.isFinal)
                    try await output.send(Event(type: "result", result: result))
                }
            } catch {
                if !Task.isCancelled { await output.fail(.recognition) }
            }
        }
        let finalizer = Task {
            do {
                for await boundary in boundaries { try await analyzer.finalize(through: boundary) }
            } catch { await output.fail(.recognition) }
        }
        try await output.send(Event(type: "ready"))
        let end = try await analyzer.analyzeSequence(stream)
        boundaryInput.finish()
        await finalizer.value
        if let end {
            try await analyzer.finalizeAndFinish(through: end)
        } else {
            // There is no tail to finalize. A cancelled result sequence is expected here.
            collector.cancel()
            await analyzer.cancelAndFinishNow()
        }
        await collector.value
        try await output.send(Event(type: "done"))
    }
}
