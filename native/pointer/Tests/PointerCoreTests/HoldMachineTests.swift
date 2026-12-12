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

    func testAQuickTapOpensNothing() {
        var machine = HoldMachine()
        XCTAssertEqual(press(&machine, [.control], at: 0), [])
        XCTAssertEqual(press(&machine, gesture, at: 0.01), [])
        XCTAssertEqual(machine.handle(.tick(at: 0.2)), [])
        XCTAssertEqual(press(&machine, [], at: 0.25), [])
        XCTAssertEqual(machine.handle(.tick(at: 0.5)), [])
        XCTAssertNil(machine.dwellEndsAt)
    }

    func testTheOutlineShowsAfterTheDwellAndTheInputOpensOnRelease() {
        var machine = HoldMachine()
        _ = press(&machine, gesture, at: 1)
        XCTAssertEqual(machine.dwellEndsAt, 1.4)
        XCTAssertEqual(machine.handle(.tick(at: 1.39)), [])
        XCTAssertEqual(machine.handle(.tick(at: 1.4)), [.began(here)])
        let moved = CGPoint(x: 300, y: 40)
        XCTAssertEqual(machine.handle(.moved(moved, at: 1.5)), [.moved(moved)])
        XCTAssertEqual(machine.handle(.modifiers([.control], at: 2, point: moved)), [.released(moved)])
        XCTAssertEqual(press(&machine, [], at: 2.05), [])
        XCTAssertFalse(machine.isHolding)
    }

    func testAPointerMoveAfterTheDwellAlsoStartsTheOutline() {
        var machine = HoldMachine()
        _ = press(&machine, gesture, at: 0)
        XCTAssertEqual(machine.handle(.moved(here, at: 0.45)), [.began(here)])
    }

    func testAKeyDuringTheHoldCancelsQuietlyUntilEveryModifierIsLetGo() {
        var machine = HoldMachine()
        _ = press(&machine, gesture, at: 0)
        _ = machine.handle(.tick(at: 0.5))
        XCTAssertEqual(machine.handle(.key(code: space, at: 0.6)), [.cancelled(.key)])
        XCTAssertEqual(machine.handle(.tick(at: 2)), [])
        XCTAssertEqual(press(&machine, [.control], at: 3), [])
        XCTAssertEqual(press(&machine, gesture, at: 3.1), [])
        XCTAssertEqual(machine.handle(.tick(at: 4)), [])
        XCTAssertEqual(press(&machine, [], at: 4.1), [])
        _ = press(&machine, gesture, at: 5)
        XCTAssertEqual(machine.handle(.tick(at: 5.4)), [.began(here)])
    }

    func testTalkingWithControlOptionSpaceNeverOpensTheInput() {
        var machine = HoldMachine()
        _ = press(&machine, gesture, at: 0)
        XCTAssertEqual(machine.handle(.key(code: space, at: 0.1)), [])
        XCTAssertEqual(machine.handle(.tick(at: 3)), [])
        XCTAssertEqual(press(&machine, [.option], at: 6), [])
        XCTAssertEqual(press(&machine, [], at: 6.1), [])
    }

    func testEscapeCancelsAHoldAndClosesTheInputOtherwise() {
        var machine = HoldMachine()
        _ = press(&machine, gesture, at: 0)
        _ = machine.handle(.tick(at: 0.4))
        XCTAssertEqual(machine.handle(.key(code: HoldMachine.escapeKeyCode, at: 0.5)), [.cancelled(.escape)])
        XCTAssertEqual(press(&machine, [], at: 0.6), [])
        XCTAssertEqual(machine.handle(.key(code: HoldMachine.escapeKeyCode, at: 1)), [.escape])
        _ = press(&machine, [.command], at: 2)
        XCTAssertEqual(machine.handle(.key(code: HoldMachine.escapeKeyCode, at: 2.1)), [])
    }

    func testAnotherModifierJoiningTheHoldCancelsIt() {
        var machine = HoldMachine()
        _ = press(&machine, gesture, at: 0)
        _ = machine.handle(.tick(at: 0.4))
        XCTAssertEqual(press(&machine, [.control, .option, .command], at: 0.5), [.cancelled(.modifier)])
        XCTAssertEqual(press(&machine, gesture, at: 0.6), [])
        XCTAssertEqual(machine.handle(.tick(at: 2)), [])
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

    func testThreeQuickHoldTapsAreNeitherATripleTapNorAPoint() {
        var machine = HoldMachine()
        var outputs: [HoldOutput] = []
        for start in [0.0, 0.25, 0.5] {
            outputs += press(&machine, [.control], at: start)
            outputs += press(&machine, gesture, at: start + 0.02)
            outputs += press(&machine, [.control], at: start + 0.1)
            outputs += press(&machine, [], at: start + 0.12)
            outputs += machine.handle(.tick(at: start + 0.2))
        }
        XCTAssertEqual(outputs, [])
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

    func testATripleTapDuringTheDwellNeverStartsAHold() {
        var machine = HoldMachine()
        var outputs: [HoldOutput] = []
        for start in [0.0, 0.3, 0.6] {
            outputs += press(&machine, [.control], at: start)
            outputs += press(&machine, [], at: start + 0.1)
            outputs += machine.handle(.tick(at: start + 0.2))
        }
        XCTAssertEqual(outputs, [.tripleTap])
        XCTAssertFalse(machine.wantsMoves)
    }

    func testResetEndsAShowingHold() {
        var machine = HoldMachine()
        _ = press(&machine, gesture, at: 0)
        _ = machine.handle(.tick(at: 0.4))
        XCTAssertEqual(machine.reset(), [.cancelled(.modifier)])
        XCTAssertEqual(machine.reset(), [])
    }

    func testModifiersFromEventFlags() {
        XCTAssertEqual(Modifiers(eventFlags: 0x40000 | 0x80000 | 0x100 | 0x10000), [.control, .option])
        XCTAssertEqual(Modifiers(eventFlags: 0x20000 | 0x100000), [.shift, .command])
    }
    func testAnotherShortcutTakingTheKeysEndsAHoldUntilEverythingIsLetGo() {
        var machine = HoldMachine()
        _ = press(&machine, gesture, at: 0)
        XCTAssertEqual(machine.handle(.tick(at: 0.4)), [.began(here)])
        XCTAssertEqual(machine.cancel(), [.cancelled(.key)])
        XCTAssertFalse(machine.isHolding)
        XCTAssertFalse(machine.wantsMoves)
        XCTAssertEqual(press(&machine, [.control], at: 0.6), [], "letting Option go after a cancel opens nothing")
        XCTAssertEqual(machine.handle(.tick(at: 1.2)), [])
        XCTAssertEqual(press(&machine, gesture, at: 1.3), [], "still latched while Control is down")
        XCTAssertEqual(machine.handle(.tick(at: 1.8)), [])
        XCTAssertEqual(press(&machine, [], at: 1.9), [])
        XCTAssertEqual(press(&machine, gesture, at: 2), [])
        XCTAssertEqual(machine.handle(.tick(at: 2.4)), [.began(here)], "a fresh hold works again")
    }

    func testACancelDuringTheDwellShowsNothing() {
        var machine = HoldMachine()
        _ = press(&machine, gesture, at: 0)
        XCTAssertEqual(machine.cancel(), [])
        XCTAssertNil(machine.dwellEndsAt)
        XCTAssertEqual(machine.handle(.tick(at: 0.5)), [])
        XCTAssertEqual(press(&machine, [], at: 0.6), [])
        XCTAssertEqual(machine.cancel(), [], "nothing to cancel when idle")
    }
}
