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

// Development builds only: `--dev-capturable` leaves the overlay in screenshots, to check its look, and
// `--dev-simulated` takes holds over stdin instead of watching the keys. A release build has neither.
#if DEBUG
let capturable = arguments.contains("--dev-capturable")
let simulated = arguments.contains("--dev-simulated")
#else
let capturable = false
let simulated = false
#endif

// `--voice-only`: no keys, no drawing, only the local speech model, for the app's mics.
if arguments.contains("--voice-only") {
    let voice = Voice()
    Pipe.listen { command in
        if case .voice(let ask) = command { voice.command(ask) } else if command == .quit { exit(0) }
    }
    voice.start()
    dispatchMain()
}

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let pointer = Pointer(ownerPid: argument(after: "--owner-pid").flatMap { Int32($0) } ?? getppid(), capturable: capturable, simulated: simulated)
Pipe.listen { pointer.command($0) }
pointer.start()
app.run()
