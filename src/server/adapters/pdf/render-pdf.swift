import CoreGraphics
import Darwin
import Foundation
import ImageIO
import UniformTypeIdentifiers

// The first four output bytes are the big-endian page count, followed by PNG.
guard CommandLine.arguments.count == 4,
      let number = Int(CommandLine.arguments[1]), number > 0,
      let maximumSide = Int(CommandLine.arguments[2]), maximumSide > 0,
      let maximumBytes = Int(CommandLine.arguments[3]), maximumBytes > 0 else { exit(3) }

var info = stat()
guard fstat(STDIN_FILENO, &info) == 0, (info.st_mode & S_IFMT) == S_IFREG, info.st_size > 0 else { exit(3) }
guard info.st_size <= maximumBytes else { exit(2) }
var bytes = Data(count: Int(info.st_size))
let readOriginal = bytes.withUnsafeMutableBytes { buffer in
    guard let base = buffer.baseAddress else { return false }
    var offset = 0
    while offset < buffer.count {
        // pread leaves the caller's file offset alone.
        let count = pread(STDIN_FILENO, base.advanced(by: offset), buffer.count - offset, off_t(offset))
        if count < 0 && errno == EINTR { continue }
        guard count > 0 else { return false }
        offset += count
    }
    return true
}
guard readOriginal, let provider = CGDataProvider(data: bytes as CFData),
      let document = CGPDFDocument(provider) else { exit(3) }
guard !document.isEncrypted else { exit(4) }
let count = document.numberOfPages
guard count > 0, let pageCount = UInt32(exactly: count) else { exit(3) }
guard number <= count else { exit(5) }
guard let page = document.page(at: number) else { exit(3) }

let crop = page.getBoxRect(.cropBox).intersection(page.getBoxRect(.mediaBox))
guard !crop.isEmpty, !crop.isInfinite, crop.origin.x.isFinite, crop.origin.y.isFinite,
      crop.width.isFinite, crop.height.isFinite else { exit(6) }
let rotated = page.rotationAngle % 180 != 0
let sourceWidth = rotated ? crop.height : crop.width
let sourceHeight = rotated ? crop.width : crop.height
let scale = min(2, Double(maximumSide) / max(sourceWidth, sourceHeight))
let width = max(1, min(maximumSide, Int(ceil(sourceWidth * scale))))
let height = max(1, min(maximumSide, Int(ceil(sourceHeight * scale))))

guard let bitmap = CGContext(data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0,
                             space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue) else { exit(6) }
let target = CGRect(x: 0, y: 0, width: width, height: height)
bitmap.setFillColor(CGColor(gray: 1, alpha: 1))
bitmap.fill(target)
// PDF drawing transforms reduce oversized pages but do not upscale small ones.
let unitScale = min(1, scale)
let sourceTarget = CGRect(x: 0, y: 0, width: sourceWidth * unitScale, height: sourceHeight * unitScale)
bitmap.scaleBy(x: Double(width) / sourceTarget.width, y: Double(height) / sourceTarget.height)
bitmap.concatenate(page.getDrawingTransform(.cropBox, rect: sourceTarget, rotate: 0, preserveAspectRatio: true))
bitmap.clip(to: crop)
bitmap.drawPDFPage(page)
let png = NSMutableData()
guard let image = bitmap.makeImage(),
      let destination = CGImageDestinationCreateWithData(png, UTType.png.identifier as CFString, 1, nil) else { exit(6) }
CGImageDestinationAddImage(destination, image, nil)
guard CGImageDestinationFinalize(destination) else { exit(6) }
var header = pageCount.bigEndian
do {
    try withUnsafeBytes(of: &header) { buffer in
        try FileHandle.standardOutput.write(contentsOf: Data(buffer))
    }
    try FileHandle.standardOutput.write(contentsOf: png as Data)
} catch {
    exit(6)
}
