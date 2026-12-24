import Foundation
import WidgetKit

// The app's only way to its widgets: the draw list on stdin goes into the App Group, then the widgets redraw.

func fail(_ message: String) -> Never {
    FileHandle.standardError.write(Data("widget-sync: \(message)\n".utf8))
    exit(1)
}

let data = FileHandle.standardInput.readDataToEndOfFile()
guard Published.read(data) != nil else { fail("stdin is not a widget list this build draws") }
guard let file = Published.file else { fail("this build is not signed with an App Group") }
do {
    try data.write(to: file, options: .atomic)
} catch {
    fail("could not write \(file.path): \(error.localizedDescription)")
}

// The reload travels on a connection that dies with the process. The answer to a second request on the
// same connection means the first one arrived.
WidgetCenter.shared.reloadAllTimelines()
WidgetCenter.shared.getCurrentConfigurations { _ in exit(0) }
DispatchQueue.main.asyncAfter(deadline: .now() + 5) { exit(0) }
dispatchMain()
