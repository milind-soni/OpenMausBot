import CoreGraphics
import Foundation
import XCTest
@testable import PointerCore

final class WireTests: XCTestCase {
    private func decoded(_ event: PointerEvent) throws -> [String: Any] {
        try XCTUnwrap(JSONSerialization.jsonObject(with: Data(event.line.utf8)) as? [String: Any])
    }

    func testEventsAreOneJsonObjectPerLine() throws {
        XCTAssertEqual(PointerEvent.tripleTap.line, #"{"type":"triple-tap"}"#)
        XCTAssertEqual(PointerEvent.cancel(.key).line, #"{"reason":"key","type":"cancel"}"#)
        XCTAssertFalse(PointerEvent.log("one\ntwo").line.contains("\n"))
        let ready = try decoded(.ready(accessibility: true, screenRecording: false))
        XCTAssertEqual(ready["protocol"] as? Int, wireVersion)
        XCTAssertEqual(ready["accessibility"] as? Bool, true)
    }

    func testACaptureCarriesTheTrailTheAppAndTheElements() throws {
        let end = PointedElement(role: "AXButton", subrole: nil, title: "Save", description: nil, value: nil, rect: CGRect(x: 10.04, y: 20, width: 30, height: 40))
        let begin = PointedElement(role: "AXStaticText", subrole: nil, title: nil, description: nil, value: "Total", rect: CGRect(x: 1, y: 2, width: 3, height: 4))
        let capture = PointCapture(
            id: 7, point: CGPoint(x: 12, y: 22), display: CGRect(x: 0, y: 0, width: 1512, height: 982),
            path: [.init(point: CGPoint(x: 1.4, y: 2), ms: 0), .init(point: CGPoint(x: 12, y: 22), ms: 180)],
            app: PointedApp(name: "Notes", bundleId: "com.apple.Notes", pid: 42), windowTitle: "Untitled", element: end, startElement: begin
        )
        let line = try decoded(.capture(capture))
        XCTAssertEqual(line["type"] as? String, "capture")
        XCTAssertEqual(line["id"] as? Int, 7)
        XCTAssertEqual(line["what"] as? String, "trail")
        XCTAssertEqual(line["path"] as? [[Int]], [[1, 2, 0], [12, 22, 180]])
        XCTAssertEqual((line["app"] as? [String: Any])?["name"] as? String, "Notes")
        XCTAssertEqual((line["element"] as? [String: Any])?["title"] as? String, "Save")
        XCTAssertEqual(((line["element"] as? [String: Any])?["rect"] as? [String: Int])?["x"], 10)
        XCTAssertEqual((line["startElement"] as? [String: Any])?["value"] as? String, "Total")
        XCTAssertEqual((line["display"] as? [String: Int])?["width"], 1512)
        XCTAssertEqual(line["windowTitle"] as? String, "Untitled")
        var spot = capture
        spot.path = []
        let held = try decoded(.capture(spot))
        XCTAssertEqual(held["what"] as? String, "spot")
        XCTAssertNil(held["path"])
        XCTAssertNil(held["area"])
        spot.area = CGRect(x: 100.4, y: 200, width: 320, height: 180)
        let boxed = try decoded(.capture(spot))
        XCTAssertEqual(boxed["what"] as? String, "area")
        XCTAssertEqual(boxed["area"] as? [String: Int], ["x": 100, "y": 200, "width": 320, "height": 180])
    }

    func testPictures() throws {
        XCTAssertEqual(try decoded(.picture(id: 3, .file(path: "/tmp/a.jpg", width: 1600, height: 1000)))["file"] as? String, "/tmp/a.jpg")
        XCTAssertEqual(try decoded(.picture(id: 3, .noAccess))["error"] as? String, "no-access")
        XCTAssertEqual(try decoded(.screenAccess(true))["screenRecording"] as? Bool, true)
    }

    func testWhatWasTypedOrAPasswordIsNeverSent() throws {
        let rect = CGRect(x: 0, y: 0, width: 10, height: 10)
        XCTAssertNil(PointedElement(role: "AXTextField", subrole: "AXSecureTextField", title: nil, description: nil, value: "hunter2", rect: rect).value)
        XCTAssertNil(PointedElement(role: "AXSecureTextField", subrole: nil, title: nil, description: nil, value: "hunter2", rect: rect).value)
        XCTAssertNil(PointedElement(role: "AXTextField", subrole: nil, title: nil, description: nil, value: "my draft", rect: rect).value)
        XCTAssertNil(PointedElement(role: "AXTextArea", subrole: nil, title: nil, description: nil, value: "my draft", rect: rect).value)
        XCTAssertEqual(PointedElement(role: "AXStaticText", subrole: nil, title: nil, description: nil, value: "Total", rect: rect).value, "Total")
        let typed = PointedElement(role: "AXTextField", subrole: "AXSecureTextField", title: "Password", description: nil, value: "hunter2", rect: rect)
        let capture = PointCapture(id: 1, point: .zero, display: rect, path: [], app: nil, windowTitle: nil, element: typed, startElement: nil)
        XCTAssertFalse(PointerEvent.capture(capture).line.contains("hunter2"))
    }

    func testCommands() {
        XCTAssertEqual(PointerCommand.parse(#"{"type":"clear"}"#), .clear)
        XCTAssertEqual(PointerCommand.parse(#"{"type":"quit"}"#), .quit)
        XCTAssertEqual(PointerCommand.parse(#"{"type":"cancel"}"#), .cancel)
        XCTAssertEqual(PointerCommand.parse(#"{"type":"strings","needsAccess":"Needs","allow":"Allow","extra":1}"#), .strings(PointerStrings(needsAccess: "Needs", allow: "Allow")))
        XCTAssertNil(PointerCommand.parse("not json"))
        XCTAssertNil(PointerCommand.parse(#"{"type":"click","x":1}"#))
        XCTAssertNil(PointerCommand.parse(#"["clear"]"#))
        XCTAssertEqual(PointerCommand.parse(##"{"type":"look","accent":"#1084fe","dark":true,"bot":"MausBot"}"##), .look(PointerLook(accent: 0x1084FE, dark: true, bot: "MausBot")))
        XCTAssertEqual(PointerCommand.parse(#"{"type":"look","accent":"blue"}"#), .look(PointerLook()))
        XCTAssertEqual(PointerCommand.parse(#"{"type":"pictures","directory":"/tmp/x"}"#), .pictures(directory: "/tmp/x"))
        XCTAssertNil(PointerCommand.parse(#"{"type":"pictures","directory":"relative"}"#))
        XCTAssertEqual(PointerCommand.parse(#"{"type":"exclude","windows":[4821,77]}"#), .exclude(windows: [4821, 77]))
        XCTAssertNil(PointerCommand.parse(#"{"type":"exclude","windows":[-1]}"#))
        XCTAssertNil(PointerCommand.parse(#"{"type":"exclude","windows":[1.5]}"#))
        XCTAssertEqual(PointerCommand.parse(#"{"type":"ask-screen-access"}"#), .askScreenAccess)
        XCTAssertEqual(PointerCommand.parse(#"{"type":"point-at"}"#), .pointAt)
        XCTAssertEqual(PointerCommand.parse(#"{"type":"dev-hold","phase":"move","x":3,"y":4.5}"#), .devHold(.move, CGPoint(x: 3, y: 4.5)))
        XCTAssertNil(PointerCommand.parse(#"{"type":"dev-hold","phase":"drag","x":3,"y":4}"#))
        XCTAssertEqual(PointerCommand.parse(#"{"type":"dev-area","x":10,"y":20,"width":300,"height":200}"#), .devArea(CGRect(x: 10, y: 20, width: 300, height: 200)))
        XCTAssertNil(PointerCommand.parse(#"{"type":"dev-area","x":10,"y":20,"width":0,"height":200}"#))
        XCTAssertNil(PointerCommand.parse(#"{"type":"dev-area","x":10,"y":20}"#))
    }

    func testADraggedBoxIsKeptOnItsDisplayAndAClickIsNoBox() {
        let display = CGRect(x: 0, y: 0, width: 1000, height: 800)
        XCTAssertEqual(PointGeometry.area(from: CGPoint(x: 300, y: 400), to: CGPoint(x: 100, y: 250), in: display), CGRect(x: 100, y: 250, width: 200, height: 150))
        XCTAssertEqual(PointGeometry.area(from: CGPoint(x: 900, y: 700), to: CGPoint(x: 1300, y: 950), in: display), CGRect(x: 900, y: 700, width: 100, height: 100))
        XCTAssertNil(PointGeometry.area(from: CGPoint(x: 10, y: 10), to: CGPoint(x: 15, y: 300), in: display), "too narrow")
        XCTAssertNil(PointGeometry.area(from: CGPoint(x: 10, y: 10), to: CGPoint(x: 10, y: 10), in: display), "a click")
        XCTAssertNil(PointGeometry.area(from: CGPoint(x: 995, y: 10), to: CGPoint(x: 1400, y: 300), in: display), "almost all off its display")
    }

    func testGeometry() {
        let display = CGRect(x: 0, y: 0, width: 1000, height: 800)
        XCTAssertEqual(PointGeometry.softBox(around: CGPoint(x: 5, y: 795), in: display), CGRect(x: 0, y: 700, width: 160, height: 100))
        let window = CGRect(x: 0, y: 0, width: 500, height: 400)
        XCTAssertTrue(PointGeometry.isGeneric(role: "AXGroup", rect: CGRect(x: 0, y: 0, width: 490, height: 390), window: window))
        XCTAssertFalse(PointGeometry.isGeneric(role: "AXGroup", rect: CGRect(x: 0, y: 0, width: 100, height: 100), window: window))
        XCTAssertFalse(PointGeometry.isGeneric(role: "AXTextArea", rect: CGRect(x: 0, y: 0, width: 490, height: 390), window: window))
        XCTAssertTrue(PointGeometry.isGeneric(role: "AXButton", rect: .zero, window: window))
    }
}
