import Foundation
import ImageIO
import Vision

private struct Configuration: Decodable {
    let imageType: String
    let fileBytes: Int
    let imageSide: Int
    let imagePixels: Int
    let sheets: Int
    let rowsPerSheet: Int
    let columnsPerSheet: Int
    let cells: Int
    let decodedBytes: Int
    let cellLength: Int
}

private enum Status: String, Encodable, Error {
    case ok, invalidImage, imageTooLarge, noText, noTable, resultTooLarge, failed
}

private struct Output: Encodable {
    let status: Status
    let tables: [[[String]]]?
}

private func loadImage(_ config: Configuration) throws -> CGImage {
    var data = Data()
    while let chunk = try FileHandle.standardInput.read(upToCount: 64 * 1024), !chunk.isEmpty {
        data.append(chunk)
        guard data.count <= config.fileBytes else { throw Status.imageTooLarge }
    }
    let uncached = [kCGImageSourceShouldCache: false] as CFDictionary
    guard let source = CGImageSourceCreateWithData(data as CFData, uncached),
          CGImageSourceGetType(source) as String? == config.imageType,
          CGImageSourceGetCount(source) == 1,
          CGImageSourceGetStatus(source) == .statusComplete,
          let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [String: Any],
          let width = properties[kCGImagePropertyPixelWidth as String] as? Int,
          let height = properties[kCGImagePropertyPixelHeight as String] as? Int,
          width > 0, height > 0 else { throw Status.invalidImage }
    guard width <= config.imageSide, height <= config.imageSide, width * height <= config.imagePixels else {
        throw Status.imageTooLarge
    }

    // Apply EXIF orientation at full resolution before recognizing document structure.
    let options: [CFString: Any] = [
        kCGImageSourceCreateThumbnailFromImageAlways: true,
        kCGImageSourceCreateThumbnailWithTransform: true,
        kCGImageSourceThumbnailMaxPixelSize: max(width, height)
    ]
    guard let image = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary),
          CGImageSourceGetStatusAtIndex(source, 0) == .statusComplete else { throw Status.invalidImage }
    return image
}

private func hasText(_ text: String) -> Bool {
    !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
}

@available(macOS 26.0, *)
private func recognize(_ image: CGImage, config: Configuration) async throws -> [[[String]]] {
    var request = RecognizeDocumentsRequest()
    request.textRecognitionOptions.recognitionLanguages = [
        Locale.Language(identifier: "zh-Hans"), Locale.Language(identifier: "en-US")
    ]
    request.textRecognitionOptions.automaticallyDetectLanguage = false
    request.textRecognitionOptions.useLanguageCorrection = false
    request.barcodeDetectionOptions.enabled = false

    let documents = try await request.perform(on: image).map(\.document)
    let tables = documents.flatMap(\.tables)
    guard tables.count <= config.sheets else { throw Status.resultTooLarge }
    var foundText = documents.contains { hasText($0.text.transcript) }
    var result: [[[String]]] = []
    var cells = 0
    var decodedBytes = 0
    for table in tables {
        let sourceRows = table.rows
        let width = table.columns.count
        guard sourceRows.count <= config.rowsPerSheet, width <= config.columnsPerSheet,
              cells + sourceRows.count * width <= config.cells else { throw Status.resultTooLarge }
        cells += sourceRows.count * width

        var rows = Array(repeating: Array(repeating: "", count: width), count: sourceRows.count)
        for row in sourceRows {
            // Vision may repeat merged cells on every covered row. Write only to their anchors.
            for cell in row {
                let index = cell.rowRange.lowerBound
                let column = cell.columnRange.lowerBound
                guard rows.indices.contains(index), rows[index].indices.contains(column) else { throw Status.failed }
                let text = cell.content.text.transcript
                guard text.utf16.count <= config.cellLength else { throw Status.resultTooLarge }
                rows[index][column] = text
            }
        }
        let nonempty = rows.map { $0.filter(hasText).count }
        if let last = nonempty.lastIndex(where: { $0 > 0 }) {
            foundText = true
            // A candidate header must precede at least one nonempty row.
            let minimumHeaderCells = width == 1 ? 1 : 2
            if nonempty[..<last].contains(where: { $0 >= minimumHeaderCells }) {
                for row in rows {
                    decodedBytes += row.reduce(0) { $0 + $1.utf8.count }
                    guard decodedBytes <= config.decodedBytes else { throw Status.resultTooLarge }
                }
                result.append(rows)
            }
        }
    }
    guard !result.isEmpty else { throw foundText ? Status.noTable : Status.noText }
    return result
}

@main
private struct StudentOcr {
    static func main() async {
        let output: Output
        do {
            guard #available(macOS 26.0, *), CommandLine.arguments.count == 2 else { throw Status.failed }
            let config = try JSONDecoder().decode(Configuration.self, from: Data(CommandLine.arguments[1].utf8))
            let image = try loadImage(config)
            output = Output(status: .ok, tables: try await recognize(image, config: config))
        } catch let status as Status {
            output = Output(status: status, tables: nil)
        } catch {
            output = Output(status: .failed, tables: nil)
        }
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.withoutEscapingSlashes]
        if let data = try? encoder.encode(output) {
            FileHandle.standardOutput.write(data)
        }
    }
}
