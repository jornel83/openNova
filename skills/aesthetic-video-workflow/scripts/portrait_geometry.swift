import Foundation
import Vision
import CoreImage
import ImageIO

// Input is a normalized RGB PNG. Emit the subject matte and pixel coordinates
// in the same top-left-origin coordinate system as Pillow.
func analyze(_ imagePath: String, _ mattePath: String) throws -> [String: Any] {
    let url = URL(fileURLWithPath: imagePath)
    guard let source = CGImageSourceCreateWithURL(url as CFURL, nil),
          let image = CGImageSourceCreateImageAtIndex(source, 0, nil) else {
        throw NSError(domain: "Unreadable image", code: 1)
    }
    let faces = VNDetectFaceLandmarksRequest()
    let matte = VNGeneratePersonSegmentationRequest()
    matte.qualityLevel = .accurate
    try VNImageRequestHandler(cgImage: image).perform([faces, matte])
    guard let observations = faces.results, observations.count == 1,
          let face = observations.first, let landmarks = face.landmarks,
          let left = landmarks.leftEye, let right = landmarks.rightEye,
          let buffer = matte.results?.first?.pixelBuffer else {
        throw NSError(domain: "Frame the panel around a single visible face with both eyes", code: 2)
    }
    let width = CGFloat(image.width), height = CGFloat(image.height)
    func center(_ region: VNFaceLandmarkRegion2D) -> [CGFloat] {
        let points = region.pointsInImage(imageSize: CGSize(width: width, height: height))
        let n = CGFloat(points.count)
        return [points.map(\.x).reduce(0, +) / n, height - points.map(\.y).reduce(0, +) / n]
    }
    let box = face.boundingBox
    try CIContext().writePNGRepresentation(of: CIImage(cvPixelBuffer: buffer),
        to: URL(fileURLWithPath: mattePath), format: .L8, colorSpace: CGColorSpaceCreateDeviceGray())
    return ["eyes": [center(left), center(right)],
            "box": [box.minX * width, (1 - box.maxY) * height, box.width * width, box.height * height]]
}

do {
    let arguments = Array(CommandLine.arguments.dropFirst())
    guard arguments.count == 4 else { throw NSError(domain: "Expected two input and matte pairs", code: 3) }
    let result = try [analyze(arguments[0], arguments[1]), analyze(arguments[2], arguments[3])]
    FileHandle.standardOutput.write(try JSONSerialization.data(withJSONObject: result))
} catch {
    FileHandle.standardError.write(Data("\(error)\n".utf8))
    exit(1)
}
