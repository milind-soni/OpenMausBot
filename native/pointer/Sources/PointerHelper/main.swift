import AppKit
import PointerCore

let arguments = CommandLine.arguments
func argument(after flag: String) -> String? {
    guard let index = arguments.firstIndex(of: flag), arguments.indices.contains(index + 1) else { return nil }
    return arguments[index + 1]
}

#if DEBUG
if arguments.contains("--probe") {
    Probe.run(watchSeconds: argument(after: "--watch").flatMap(Double.init) ?? 0)
}
#endif

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let pointer = Pointer(ownerPid: argument(after: "--owner-pid").flatMap { Int32($0) } ?? getppid())
Pipe.listen { pointer.command($0) }
pointer.start()
app.run()
