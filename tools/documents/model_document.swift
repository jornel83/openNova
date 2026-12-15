// Convert a private immutable snapshot to bounded evidence, entirely on-device.
import Foundation
import PDFKit
import ImageIO
import Vision

func output(_ value: [String: Any]) -> Never {
    guard let data = try? JSONSerialization.data(withJSONObject: value) else { exit(1) }
    FileHandle.standardOutput.write(data)
    exit(0)
}

func recognize(_ image: CGImage) -> String {
    let request = VNRecognizeTextRequest()
    request.recognitionLevel = .accurate
    request.recognitionLanguages = ["zh-Hans", "en-US"]
    guard (try? VNImageRequestHandler(cgImage: image).perform([request])) != nil else { return "" }
    var lines: [String] = []
    var size = 0
    for item in request.results ?? [] {
        guard let line = item.topCandidates(1).first?.string else { continue }
        lines.append(String(line.prefix(12000 - size)))
        size += line.count + 1
        if size >= 12000 { break }
    }
    return lines.joined(separator: "\n")
}

func rendered(_ page: PDFPage) -> CGImage? {
    let box = page.bounds(for: .cropBox)
    guard box.width.isFinite, box.height.isFinite, box.width > 0, box.height > 0 else { return nil }
    let scale = 1440.0 / max(box.width, box.height)
    let size = NSSize(width: max(1, (box.width * scale).rounded()), height: max(1, (box.height * scale).rounded()))
    let thumbnail = page.thumbnail(of: size, for: .cropBox)
    return thumbnail.cgImage(forProposedRect: nil, context: nil, hints: nil)
}

let args = Array(CommandLine.arguments.dropFirst())
guard args.count == 1 else { exit(2) }
let url = URL(fileURLWithPath: "source")
if args[0] == "image-ocr" {
    guard let source = CGImageSourceCreateWithURL(url as CFURL, nil), CGImageSourceGetCount(source) > 0,
          let image = CGImageSourceCreateThumbnailAtIndex(source, 0, [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: 2048,
          ] as CFDictionary) else { output(["error": "invalid_image"]) }
    output(["ocr": recognize(image)])
}

guard ["pdf-text", "pdf-vision"].contains(args[0]), let pdf = PDFDocument(url: url), pdf.pageCount > 0 else {
    output(["error": "pdf_unreadable"])
}
guard !pdf.isLocked && !pdf.isEncrypted else { output(["error": "pdf_encrypted"]) }
let vision = args[0] == "pdf-vision"
var pages: [[String: Any]] = []
var remaining = 32000
var truncated = pdf.pageCount > 16
var imagePages = 0
for index in 0..<min(pdf.pageCount, 16) {
    guard remaining > 0 else { truncated = true; break }
    autoreleasepool {
        guard let page = pdf.page(at: index) else { truncated = true; return }
        var info: [String: Any] = ["page": index + 1]
        var text = ""
        if page.numberOfCharacters <= 128 * 1024 {
            text = page.string?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        } else { truncated = true }
        if index < 4 && (vision || text.isEmpty), let image = rendered(page) {
            if vision {
                let destination = URL(fileURLWithPath: "page-\(index + 1).jpg")
                if let jpg = CGImageDestinationCreateWithURL(destination as CFURL, "public.jpeg" as CFString, 1, nil) {
                    CGImageDestinationAddImage(jpg, image, [kCGImageDestinationLossyCompressionQuality: 0.76] as CFDictionary)
                    if CGImageDestinationFinalize(jpg) { info["rendered"] = true; imagePages += 1 }
                }
            } else {
                text = recognize(image)
                info["ocr"] = true
            }
        }
        let limit = min(6000, remaining)
        if text.utf16.count > limit { truncated = true }
        // Prefix at a scalar boundary and bound UTF-8 output even for combining characters.
        let bounded = String(decoding: text.utf16.prefix(limit), as: UTF16.self)
        remaining -= bounded.utf16.count
        info["text"] = bounded
        if bounded.isEmpty && info["rendered"] == nil { truncated = true }
        pages.append(info)
    }
}
output(["pages": pages, "pageCount": pdf.pageCount, "truncated": truncated,
        "imagePages": imagePages])
