import AppKit
import Foundation
import PointerCore

enum Pipe {
    private static let lock = NSLock()

    static func send(_ event: PointerEvent) {
        let line = event.line + "\n"
        lock.lock()
        defer { lock.unlock() }
        FileHandle.standardOutput.write(Data(line.utf8))
    }

    /// Commands arrive on the main thread; the helper quits when its parent closes stdin.
    static func listen(_ handle: @escaping (PointerCommand) -> Void) {
        let thread = Thread {
            while let line = readLine(strippingNewline: true) {
                guard let command = PointerCommand.parse(line) else { continue }
                DispatchQueue.main.async { handle(command) }
            }
            DispatchQueue.main.async { exit(0) }
        }
        thread.name = "pointer-stdin"
        thread.start()
    }
}
