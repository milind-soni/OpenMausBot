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

    func testAPointCarriesTheAppTheElementAndItsRect() throws {
        let target = PointTarget(
            app: PointedApp(name: "Notes", bundleId: "com.apple.Notes", pid: 42),
            element: PointedElement(role: "AXButton", subrole: nil, title: "Save", description: nil, value: nil, rect: CGRect(x: 10.04, y: 20, width: 30, height: 40)),
            windowTitle: "Untitled",
            rect: CGRect(x: 10.04, y: 20, width: 30, height: 40),
            source: .accessibility
        )
        let point = try decoded(.point(CGPoint(x: 12, y: 22), target))
        XCTAssertEqual(point["type"] as? String, "point")
        XCTAssertEqual(point["source"] as? String, "accessibility")
        XCTAssertEqual((point["app"] as? [String: Any])?["name"] as? String, "Notes")
        XCTAssertEqual((point["app"] as? [String: Any])?["pid"] as? Int, 42)
        let element = try XCTUnwrap(point["element"] as? [String: Any])
        XCTAssertEqual(element["title"] as? String, "Save")
        XCTAssertNil(element["subrole"])
        XCTAssertEqual((element["rect"] as? [String: Int])?["x"], 10)
        XCTAssertEqual(point["windowTitle"] as? String, "Untitled")
    }

    func testAPasswordFieldsValueIsNeverSent() throws {
        let rect = CGRect(x: 0, y: 0, width: 10, height: 10)
        XCTAssertNil(PointedElement(role: "AXTextField", subrole: "AXSecureTextField", title: nil, description: nil, value: "hunter2", rect: rect).value)
        XCTAssertNil(PointedElement(role: "AXSecureTextField", subrole: nil, title: nil, description: nil, value: "hunter2", rect: rect).value)
        XCTAssertEqual(PointedElement(role: "AXTextField", subrole: nil, title: nil, description: nil, value: "hello", rect: rect).value, "hello")
        let target = PointTarget(app: nil, element: PointedElement(role: "AXTextField", subrole: "AXSecureTextField", title: nil, description: nil, value: "hunter2", rect: rect), windowTitle: nil, rect: rect, source: .accessibility)
        XCTAssertFalse(PointerEvent.point(.zero, target).line.contains("hunter2"))
    }

    func testCommands() {
        XCTAssertEqual(PointerCommand.parse(#"{"type":"clear"}"#), .clear)
        XCTAssertEqual(PointerCommand.parse(#"{"type":"quit"}"#), .quit)
        XCTAssertEqual(PointerCommand.parse(#"{"type":"cancel"}"#), .cancel)
        XCTAssertEqual(PointerCommand.parse(#"{"type":"strings","needsAccess":"Needs","allow":"Allow","extra":1}"#), .strings(PointerStrings(needsAccess: "Needs", allow: "Allow")))
        XCTAssertNil(PointerCommand.parse("not json"))
        XCTAssertNil(PointerCommand.parse(#"{"type":"click","x":1}"#))
        XCTAssertNil(PointerCommand.parse(#"["clear"]"#))
    }

    func testGeometry() {
        let display = CGRect(x: 0, y: 0, width: 1000, height: 800)
        XCTAssertEqual(PointGeometry.softBox(around: CGPoint(x: 5, y: 795), in: display), CGRect(x: 0, y: 700, width: 160, height: 100))
        let window = CGRect(x: 0, y: 0, width: 500, height: 400)
        XCTAssertTrue(PointGeometry.isGeneric(role: "AXGroup", rect: CGRect(x: 0, y: 0, width: 490, height: 390), window: window))
        XCTAssertFalse(PointGeometry.isGeneric(role: "AXGroup", rect: CGRect(x: 0, y: 0, width: 100, height: 100), window: window))
        XCTAssertFalse(PointGeometry.isGeneric(role: "AXTextArea", rect: CGRect(x: 0, y: 0, width: 490, height: 390), window: window))
        XCTAssertTrue(PointGeometry.isGeneric(role: "AXButton", rect: .zero, window: window))
        let chip = CGSize(width: 120, height: 24)
        XCTAssertEqual(PointGeometry.chipOrigin(outline: CGRect(x: 100, y: 100, width: 50, height: 20), chip: chip, display: display), CGPoint(x: 100, y: 70))
        XCTAssertEqual(PointGeometry.chipOrigin(outline: CGRect(x: 950, y: 10, width: 50, height: 20), chip: chip, display: display), CGPoint(x: 874, y: 36))
    }
}
