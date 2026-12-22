import Foundation
import Security

// The draw list electron/mac-widgets.mjs writes. It carries no colours: the views use the system's own.

enum Ink: String, Decodable { case primary, secondary, tertiary, success, warning, danger }
enum Tone: String, Decodable { case secondary, success, danger, warning, info }
enum Weight: String, Decodable { case regular, medium, semibold, bold }
enum Axis: String, Decodable { case vertical, horizontal }
enum Align: String, Decodable { case leading, center, trailing }
enum Fill: String, Decodable { case none, surface, secondary, tertiary, elevated }

struct TextNode: Decodable { let value: String; let size: Double; let weight: Weight; let ink: Ink; let lines: Int }
struct BadgeNode: Decodable { let label: String; let tone: Tone; let solid: Bool }
struct ButtonNode: Decodable { let label: String; let tone: Tone; let solid: Bool; let link: String }
struct ProgressNode: Decodable { let value: Double; let label: String }
struct IconNode: Decodable { let symbol: String; let size: Double; let ink: Ink }
struct StackNode: Decodable {
    let axis: Axis
    let gap: Double
    let padding: Double
    let align: Align
    let fill: Fill
    let grow: Bool
    let link: String
    let children: [DrawNode]
}

indirect enum DrawNode: Decodable {
    case text(TextNode), badge(BadgeNode), button(ButtonNode), progress(ProgressNode), icon(IconNode), spacer, divider, stack(StackNode)

    private enum Key: CodingKey { case kind }

    init(from decoder: Decoder) throws {
        let kind = try decoder.container(keyedBy: Key.self).decode(String.self, forKey: .kind)
        switch kind {
        case "text": self = .text(try TextNode(from: decoder))
        case "badge": self = .badge(try BadgeNode(from: decoder))
        case "button": self = .button(try ButtonNode(from: decoder))
        case "progress": self = .progress(try ProgressNode(from: decoder))
        case "icon": self = .icon(try IconNode(from: decoder))
        case "spacer": self = .spacer
        case "divider": self = .divider
        case "stack": self = .stack(try StackNode(from: decoder))
        default: throw DecodingError.dataCorrupted(.init(codingPath: decoder.codingPath, debugDescription: "unknown kind \(kind)"))
        }
    }
}

struct Pinned: Decodable {
    let id: String
    let title: String
    let link: String
    let root: DrawNode
}

struct Words: Decodable {
    let empty: String
    let newest: String
}

struct Published: Decodable {
    let version: Int
    let words: Words
    /// Newest first.
    let widgets: [Pinned]

    static let none = Published(version: 1, words: Words(empty: "Ask a bot to make you a widget", newest: "Newest"), widgets: [])

    static func read(_ data: Data) -> Published? {
        guard let published = try? JSONDecoder().decode(Published.self, from: data), published.version == 1 else { return nil }
        return published
    }

    /// The widgets.json of this binary's own App Group. The group is read from the signature, so a build
    /// signed under another name or team keeps its own data.
    static var file: URL? {
        guard let task = SecTaskCreateFromSelf(nil),
              let groups = SecTaskCopyValueForEntitlement(task, "com.apple.security.application-groups" as CFString, nil) as? [String],
              let group = groups.first
        else { return nil }
        return FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: group)?.appendingPathComponent("widgets.json")
    }

    static func load() -> Published {
        guard let file, let data = try? Data(contentsOf: file) else { return .none }
        return read(data) ?? .none
    }
}
