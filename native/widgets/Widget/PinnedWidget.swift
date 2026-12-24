import AppIntents
import SwiftUI
import WidgetKit

/// A pinned widget as the "Widget" setting lists it. `newest` follows whatever was pinned last.
struct PinnedChoice: AppEntity {
    static let typeDisplayRepresentation: TypeDisplayRepresentation = "Widget"
    static let defaultQuery = PinnedChoices()
    static let newest = "newest"

    let id: String
    let title: String

    var displayRepresentation: DisplayRepresentation { DisplayRepresentation(title: "\(title)") }
}

struct PinnedChoices: EntityQuery {
    private func all() -> [PinnedChoice] {
        let published = Published.load()
        return [PinnedChoice(id: PinnedChoice.newest, title: published.words.newest)] + published.widgets.map { PinnedChoice(id: $0.id, title: $0.title) }
    }

    func entities(for identifiers: [String]) async throws -> [PinnedChoice] { all().filter { identifiers.contains($0.id) } }
    func suggestedEntities() async throws -> [PinnedChoice] { all() }
    func defaultResult() async -> PinnedChoice? { all().first }
}

struct PickWidget: WidgetConfigurationIntent {
    static let title: LocalizedStringResource = "Pinned widget"

    @Parameter(title: "Widget") var widget: PinnedChoice?
}

struct PinnedEntry: TimelineEntry {
    let date: Date
    let widget: Pinned?
    let words: Words
}

struct PinnedProvider: AppIntentTimelineProvider {
    private func entry(_ configuration: PickWidget) -> PinnedEntry {
        let published = Published.load()
        let chosen = configuration.widget?.id ?? PinnedChoice.newest
        let widget = chosen == PinnedChoice.newest ? published.widgets.first : published.widgets.first { $0.id == chosen }
        return PinnedEntry(date: .now, widget: widget, words: published.words)
    }

    func placeholder(in context: Context) -> PinnedEntry { PinnedEntry(date: .now, widget: nil, words: Published.none.words) }
    func snapshot(for configuration: PickWidget, in context: Context) async -> PinnedEntry { entry(configuration) }

    func timeline(for configuration: PickWidget, in context: Context) async -> Timeline<PinnedEntry> {
        // The app reloads the timeline on every pin; this is for the reload that got lost.
        Timeline(entries: [entry(configuration)], policy: .after(.now.addingTimeInterval(15 * 60)))
    }
}

private struct PinnedBody: View {
    @Environment(\.widgetFamily) private var family
    let entry: PinnedEntry

    var body: some View {
        PinnedView(widget: entry.widget, words: entry.words, limit: family == .systemSmall ? 4 : family == .systemLarge ? 12 : 6)
            .widgetURL(entry.widget.flatMap { URL(string: $0.link) })
            .containerBackground(.fill.tertiary, for: .widget)
    }
}

@main
struct PinnedWidget: Widget {
    var body: some WidgetConfiguration {
        AppIntentConfiguration(kind: "PinnedWidget", intent: PickWidget.self, provider: PinnedProvider()) { PinnedBody(entry: $0) }
            .configurationDisplayName("Pinned widget")
            .description("A widget one of your bots made for you.")
            .supportedFamilies([.systemSmall, .systemMedium, .systemLarge])
    }
}
