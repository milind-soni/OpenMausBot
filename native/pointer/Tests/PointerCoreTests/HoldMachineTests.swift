import CoreGraphics
import XCTest
@testable import PointerCore

final class HoldMachineTests: XCTestCase {
    private let here = CGPoint(x: 100, y: 200)
    private let gesture: Modifiers = [.control, .option]
    private let space: UInt16 = 49

    private func press(_ machine: inout HoldMachine, _ modifiers: Modifiers, at time: Double) -> [HoldOutput] {
        machine.handle(.modifiers(modifiers, at: time, point: here))
    }

    func testThePointerShowsTheMomentThePairIsDown() {
        var machine = HoldMachine()
        XCTAssertEqual(press(&machine, [.control], at: 0), [])
        XCTAssertEqual(press(&machine, gesture, at: 0.01), [.began(here)])
        XCTAssertTrue(machine.wantsMoves)
    }

    func testAQuickStillTapCapturesNothing() {
        var machine = HoldMachine()
        _ = press(&machine, gesture, at: 0)
        XCTAssertEqual(press(&machine, [], at: 0.25), [.cancelled(.modifier)])
        XCTAssertFalse(machine.isHolding)
    }

    func testAStillHoldOfTheLimitIsASpot() {
        var machine = HoldMachine()
        _ = press(&machine, gesture, at: 1)
        XCTAssertEqual(machine.handle(.moved(CGPoint(x: 103, y: 202), at: 1.2)), [.moved(CGPoint(x: 103, y: 202))])
        XCTAssertEqual(press(&machine, [.control], at: 1.4), [.released(CGPoint(x: 103, y: 202))])
        XCTAssertEqual(press(&machine, [], at: 1.45), [])
    }

    func testMovingTheDistanceMakesAQuickReleaseATrailFromTheFirstSample() {
        var machine = HoldMachine()
        _ = press(&machine, gesture, at: 0)
        var outputs: [HoldOutput] = []
        for step in 1...4 { outputs += machine.handle(.moved(CGPoint(x: here.x + CGFloat(step * 3), y: here.y), at: Double(step) * 0.008)) }
        XCTAssertEqual(outputs.count, 4, "every sample from the pair going down is passed on")
        XCTAssertEqual(outputs.first, .moved(CGPoint(x: 103, y: 200)))
        XCTAssertEqual(press(&machine, [], at: 0.1), [.released(CGPoint(x: 112, y: 200))])
    }

    func testMovingLessThanTheDistanceIsStillATap() {
        var machine = HoldMachine()
        _ = press(&machine, gesture, at: 0)
        _ = machine.handle(.moved(CGPoint(x: 105, y: 204), at: 0.05))
        XCTAssertEqual(press(&machine, [], at: 0.1), [.cancelled(.modifier)])
    }

    func testMovesOutsideAHoldAreIgnored() {
        var machine = HoldMachine()
        XCTAssertEqual(machine.handle(.moved(here, at: 0)), [])
    }

    func testAKeyDuringTheHoldCancelsQuietlyUntilEveryModifierIsLetGo() {
        var machine = HoldMachine()
        _ = press(&machine, gesture, at: 0)
        XCTAssertEqual(machine.handle(.key(code: space, at: 0.6)), [.cancelled(.key)])
        XCTAssertEqual(press(&machine, [.control], at: 3), [])
        XCTAssertEqual(press(&machine, gesture, at: 3.1), [], "still latched while a modifier stays down")
        XCTAssertEqual(press(&machine, [], at: 4.1), [])
        XCTAssertEqual(press(&machine, gesture, at: 5), [.began(here)])
    }

    func testTalkingWithControlOptionSpaceNeverCaptures() {
        var machine = HoldMachine()
        _ = press(&machine, gesture, at: 0)
        XCTAssertEqual(machine.handle(.key(code: space, at: 0.1)), [.cancelled(.key)])
        XCTAssertEqual(press(&machine, [.option], at: 6), [])
        XCTAssertEqual(press(&machine, [], at: 6.1), [])
    }

    func testEscapeCancelsAHoldAndClosesTheInputOtherwise() {
        var machine = HoldMachine()
        _ = press(&machine, gesture, at: 0)
        XCTAssertEqual(machine.handle(.key(code: HoldMachine.escapeKeyCode, at: 0.5)), [.cancelled(.escape)])
        XCTAssertEqual(press(&machine, [], at: 0.6), [])
        XCTAssertEqual(machine.handle(.key(code: HoldMachine.escapeKeyCode, at: 1)), [.escape])
        _ = press(&machine, [.command], at: 2)
        XCTAssertEqual(machine.handle(.key(code: HoldMachine.escapeKeyCode, at: 2.1)), [])
    }

    func testAnotherModifierJoiningTheHoldCancelsIt() {
        var machine = HoldMachine()
        _ = press(&machine, gesture, at: 0)
        XCTAssertEqual(press(&machine, [.control, .option, .shift], at: 0.5), [.cancelled(.modifier)])
        XCTAssertEqual(press(&machine, gesture, at: 0.6), [])
    }

    // MARK: The area keys

    private let area: Modifiers = [.control, .option, .command]

    func testOnlyMenuSelectionShowsACrosshairBeforeMouseDown() {
        let keyboard = AreaSelection(start: nil, display: .zero, menu: false)
        XCTAssertFalse(keyboard.showsCrosshair)
        XCTAssertTrue(AreaSelection(start: here, display: .zero, menu: false).showsCrosshair)
        XCTAssertTrue(AreaSelection(start: nil, display: .zero, menu: true).showsCrosshair)
        XCTAssertTrue(AreaSelection(start: here, display: .zero, menu: true).showsCrosshair)
    }

    func testTheAreaKeysArmSelectionAndFollowThePointer() {
        var machine = HoldMachine()
        XCTAssertEqual(press(&machine, [.command], at: 0), [])
        XCTAssertEqual(press(&machine, [.command, .control], at: 0.02), [])
        XCTAssertEqual(press(&machine, area, at: 0.04), [.areaBegan(here)])
        XCTAssertTrue(machine.isArea)
        XCTAssertFalse(machine.isHolding, "never a point hold")
        XCTAssertTrue(machine.wantsMoves)
        XCTAssertEqual(machine.handle(.moved(CGPoint(x: 140, y: 260), at: 0.1)), [.moved(CGPoint(x: 140, y: 260))])
        XCTAssertEqual(press(&machine, [], at: 2), [.areaReleased])
        XCTAssertFalse(machine.wantsMoves)
        XCTAssertEqual(machine.handle(.moved(here, at: 2.1)), [])
    }

    func testCommandJoiningAPointHoldArmsAreaSelectionWithNoCapture() {
        var machine = HoldMachine()
        XCTAssertEqual(press(&machine, gesture, at: 0), [.began(here)])
        _ = machine.handle(.moved(CGPoint(x: 160, y: 200), at: 0.2))
        XCTAssertEqual(press(&machine, area, at: 0.6), [.cancelled(.modifier), .areaBegan(CGPoint(x: 160, y: 200))],
                       "the point ends with the cancel that drops a trail's voice, then area selection")
        XCTAssertTrue(machine.isArea)
        XCTAssertEqual(press(&machine, [], at: 1), [.areaReleased])
    }

    func testLettingCommandGoFirstNeverStartsAPointHold() {
        var machine = HoldMachine()
        _ = press(&machine, area, at: 0)
        XCTAssertEqual(press(&machine, gesture, at: 0.5), [.areaReleased])
        XCTAssertFalse(machine.isHolding)
        XCTAssertEqual(press(&machine, [.control], at: 1.2), [], "no spot from the pair left down")
        XCTAssertEqual(press(&machine, [], at: 1.3), [])
        XCTAssertEqual(press(&machine, gesture, at: 2), [.began(here)], "a fresh hold works again")
    }

    func testAKeyWithTheAreaKeysCancelsQuietly() {
        var machine = HoldMachine()
        _ = press(&machine, area, at: 0)
        XCTAssertEqual(machine.handle(.key(code: 8, at: 0.3)), [.areaCancelled])
        XCTAssertFalse(machine.wantsMoves)
        XCTAssertEqual(press(&machine, [], at: 0.5), [], "nothing more once let go")
        _ = press(&machine, area, at: 1)
        XCTAssertEqual(machine.handle(.key(code: HoldMachine.escapeKeyCode, at: 1.1)), [.areaCancelled])
    }

    func testCancelAndResetEndAreaSelection() {
        var machine = HoldMachine()
        _ = press(&machine, area, at: 0)
        XCTAssertEqual(machine.cancel(), [.areaCancelled])
        XCTAssertEqual(press(&machine, area, at: 0.5), [], "latched until everything is let go")
        XCTAssertEqual(press(&machine, [], at: 0.6), [])
        _ = press(&machine, area, at: 1)
        XCTAssertEqual(machine.reset(), [.areaCancelled])
        XCTAssertFalse(machine.isArea)
        XCTAssertEqual(machine.reset(), [])
    }

    func testTheAreaKeysAreNotTripleTaps() {
        var machine = HoldMachine()
        var outputs: [HoldOutput] = []
        for start in [0.0, 0.3, 0.6] {
            outputs += press(&machine, [.control], at: start)
            outputs += press(&machine, area, at: start + 0.02)
            outputs += press(&machine, [], at: start + 0.1)
        }
        XCTAssertEqual(outputs, Array(repeating: [HoldOutput.areaBegan(here), .areaReleased], count: 3).flatMap { $0 })
    }

    func testTripleTapOfControl() {
        var machine = HoldMachine()
        var outputs: [HoldOutput] = []
        for start in [0.0, 0.3, 0.6] {
            outputs += press(&machine, [.control], at: start)
            outputs += press(&machine, [], at: start + 0.1)
        }
        XCTAssertEqual(outputs, [.tripleTap])
    }

    func testATripleTapIsTooSlowOverASecondOrWithALongPress() {
        var machine = HoldMachine()
        var outputs: [HoldOutput] = []
        for start in [0.0, 0.5, 1.2] {
            outputs += press(&machine, [.control], at: start)
            outputs += press(&machine, [], at: start + 0.1)
        }
        XCTAssertEqual(outputs, [])
        machine = HoldMachine()
        for (start, length) in [(0.0, 0.1), (0.2, 0.5), (0.8, 0.1)] {
            outputs += press(&machine, [.control], at: start)
            outputs += press(&machine, [], at: start + length)
        }
        XCTAssertEqual(outputs, [])
    }

    func testAnotherModifierResetsTheTripleTap() {
        var machine = HoldMachine()
        var outputs: [HoldOutput] = []
        outputs += press(&machine, [.control], at: 0)
        outputs += press(&machine, [], at: 0.1)
        outputs += press(&machine, [.control], at: 0.2)
        outputs += press(&machine, [.control, .shift], at: 0.25)
        outputs += press(&machine, [], at: 0.3)
        outputs += press(&machine, [.control], at: 0.4)
        outputs += press(&machine, [], at: 0.5)
        XCTAssertEqual(outputs, [])
        outputs += press(&machine, [.control], at: 0.6)
        outputs += press(&machine, [], at: 0.7)
        outputs += press(&machine, [.control], at: 0.8)
        outputs += press(&machine, [], at: 0.9)
        XCTAssertEqual(outputs, [.tripleTap])
    }

    func testThreeQuickHoldTapsShowThePointerButNeitherTripleTapNorCapture() {
        var machine = HoldMachine()
        var outputs: [HoldOutput] = []
        for start in [0.0, 0.25, 0.5] {
            outputs += press(&machine, [.control], at: start)
            outputs += press(&machine, gesture, at: start + 0.02)
            outputs += press(&machine, [.control], at: start + 0.1)
            outputs += press(&machine, [], at: start + 0.12)
        }
        XCTAssertEqual(outputs, Array(repeating: [HoldOutput.began(here), .cancelled(.modifier)], count: 3).flatMap { $0 })
    }

    func testControlShortcutsAreNotTaps() {
        var machine = HoldMachine()
        var outputs: [HoldOutput] = []
        for start in [0.0, 0.3, 0.6] {
            outputs += press(&machine, [.control], at: start)
            outputs += machine.handle(.key(code: 8, at: start + 0.05))
            outputs += press(&machine, [], at: start + 0.1)
        }
        XCTAssertEqual(outputs, [])
    }

    func testATripleTapOfControlAloneNeverStartsAHold() {
        var machine = HoldMachine()
        var outputs: [HoldOutput] = []
        for start in [0.0, 0.3, 0.6] {
            outputs += press(&machine, [.control], at: start)
            outputs += press(&machine, [], at: start + 0.1)
        }
        XCTAssertEqual(outputs, [.tripleTap])
        XCTAssertFalse(machine.wantsMoves)
    }

    func testResetEndsAShowingHold() {
        var machine = HoldMachine()
        _ = press(&machine, gesture, at: 0)
        XCTAssertEqual(machine.reset(), [.cancelled(.modifier)])
        XCTAssertEqual(machine.reset(), [])
    }

    func testModifiersFromEventFlags() {
        XCTAssertEqual(Modifiers(eventFlags: 0x40000 | 0x80000 | 0x100 | 0x10000), [.control, .option])
        XCTAssertEqual(Modifiers(eventFlags: 0x20000 | 0x100000), [.shift, .command])
    }

    func testAnotherShortcutTakingTheKeysEndsAHoldUntilEverythingIsLetGo() {
        var machine = HoldMachine()
        XCTAssertEqual(press(&machine, gesture, at: 0), [.began(here)])
        XCTAssertEqual(machine.cancel(), [.cancelled(.key)])
        XCTAssertFalse(machine.isHolding)
        XCTAssertFalse(machine.wantsMoves)
        XCTAssertEqual(press(&machine, [.control], at: 0.6), [], "letting Option go after a cancel opens nothing")
        XCTAssertEqual(press(&machine, gesture, at: 1.3), [], "still latched while Control is down")
        XCTAssertEqual(press(&machine, [], at: 1.9), [])
        XCTAssertEqual(press(&machine, gesture, at: 2), [.began(here)], "a fresh hold works again")
        XCTAssertEqual(machine.cancel(), [.cancelled(.key)])
        XCTAssertEqual(press(&machine, [], at: 2.1), [])
        XCTAssertEqual(machine.cancel(), [], "nothing to cancel when idle")
    }
}
