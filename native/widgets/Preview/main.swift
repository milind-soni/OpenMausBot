import AppKit
import SwiftUI

// widget-preview <draw-list.json> <out-dir>: the first widget of the list, and the empty state, as PNGs in
// each size, light and dark. Development only: it shows the drawing without a desktop to put a widget on.

let arguments = CommandLine.arguments
guard arguments.count == 3, let data = FileManager.default.contents(atPath: arguments[1]), let published = Published.read(data) else {
    FileHandle.standardError.write(Data("usage: widget-preview <draw-list.json> <out-dir>\n".utf8))
    exit(2)
}
let out = URL(fileURLWithPath: arguments[2], isDirectory: true)
try FileManager.default.createDirectory(at: out, withIntermediateDirectories: true)

// The desktop's widget sizes on a 14-inch display, and the system's content margin.
let sizes: [(name: String, width: CGFloat, height: CGFloat, limit: Int)] = [("small", 170, 170, 4), ("medium", 364, 170, 6), ("large", 364, 382, 12)]

@MainActor func render(_ widget: Pinned?, _ name: String) throws {
    for size in sizes {
        for scheme in [ColorScheme.light, .dark] {
            let view = PinnedView(widget: widget, words: published.words, limit: size.limit)
                .padding(16)
                .frame(width: size.width, height: size.height)
                .background(scheme == .dark ? Color(white: 0.14) : Color(white: 0.96), in: RoundedRectangle(cornerRadius: 22))
                .environment(\.colorScheme, scheme)
            let renderer = ImageRenderer(content: view)
            renderer.scale = 2
            guard let image = renderer.cgImage, let png = NSBitmapImageRep(cgImage: image).representation(using: .png, properties: [:]) else {
                throw CocoaError(.fileWriteUnknown)
            }
            try png.write(to: out.appendingPathComponent("\(name)-\(size.name)-\(scheme == .dark ? "dark" : "light").png"))
        }
    }
}

try MainActor.assumeIsolated {
    try render(published.widgets.first, "pinned")
    try render(nil, "empty")
}
