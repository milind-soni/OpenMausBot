import SwiftUI

/// One pinned widget as the desktop draws it, or the empty state when there is none.
struct PinnedView: View {
    let widget: Pinned?
    let words: Words
    /// How many of the root's children fit: 4 small, 6 medium, 12 large.
    let limit: Int

    var body: some View {
        if let widget {
            VStack(alignment: .leading, spacing: 0) {
                NodeView(node: widget.root, limit: limit)
                Spacer(minLength: 0)
            }
            // The minimums let a tree taller than the widget lose its end, not its top and end alike.
            .frame(minWidth: 0, maxWidth: .infinity, minHeight: 0, maxHeight: .infinity, alignment: .topLeading)
            .clipped()
        } else {
            VStack(spacing: 8) {
                Image(systemName: "square.grid.2x2").resizable().scaledToFit().frame(width: 22, height: 22)
                Text(words.empty).font(.system(size: 13, weight: .medium)).lineLimit(3).minimumScaleFactor(0.8).multilineTextAlignment(.center)
            }
            .foregroundStyle(Ink.secondary.color)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
    }
}

// Label colours rather than `.primary`/`.secondary`: those follow the tint inside a Link.
extension Ink {
    var color: Color {
        switch self {
        case .primary: Color(nsColor: .labelColor)
        case .secondary: Color(nsColor: .secondaryLabelColor)
        case .tertiary: Color(nsColor: .tertiaryLabelColor)
        case .success: .green
        case .warning: .orange
        case .danger: .red
        }
    }
}

extension Tone {
    var color: Color {
        switch self {
        case .secondary: Color(nsColor: .secondaryLabelColor)
        case .success: .green
        case .danger: .red
        case .warning: .orange
        case .info: .blue
        }
    }
}

extension Fill {
    var opacity: Double {
        switch self {
        case .none: 0
        case .tertiary: 0.04
        case .surface: 0.06
        case .secondary: 0.08
        case .elevated: 0.1
        }
    }
}

extension Weight {
    var font: Font.Weight {
        switch self {
        case .regular: .regular
        case .medium: .medium
        case .semibold: .semibold
        case .bold: .bold
        }
    }
}

private struct Pill: View {
    let label: String
    let tone: Tone
    let solid: Bool
    let size: Double
    let horizontal: Double
    let vertical: Double

    var body: some View {
        Text(label)
            .font(.system(size: size, weight: .semibold))
            .foregroundStyle(solid ? Color.white : tone.color)
            .lineLimit(1)
            .minimumScaleFactor(0.7)
            .padding(.horizontal, horizontal)
            .padding(.vertical, vertical)
            .background(tone.color.opacity(solid ? 1 : 0.15), in: Capsule())
    }
}

private struct Linked<Content: View>: View {
    let link: String
    @ViewBuilder let content: Content

    var body: some View {
        if !link.isEmpty, let url = URL(string: link) {
            Link(destination: url) { content }.buttonStyle(.plain)
        } else {
            content
        }
    }
}

struct NodeView: View {
    let node: DrawNode
    var limit = 12

    var body: some View {
        switch node {
        case .text(let text):
            Text(text.value)
                .font(.system(size: text.size, weight: text.weight.font))
                .foregroundStyle(text.ink.color)
                .lineLimit(text.lines)
                .minimumScaleFactor(0.8)
        case .badge(let badge):
            Pill(label: badge.label, tone: badge.tone, solid: badge.solid, size: 11, horizontal: 8, vertical: 3)
        case .button(let button):
            Linked(link: button.link) {
                Pill(label: button.label, tone: button.tone, solid: button.solid, size: 13, horizontal: 12, vertical: 6)
            }
        case .progress(let progress):
            VStack(alignment: .leading, spacing: 4) {
                if !progress.label.isEmpty {
                    HStack {
                        Text(progress.label).foregroundStyle(Ink.secondary.color).lineLimit(1)
                        Spacer(minLength: 4)
                        Text("\(Int((progress.value * 100).rounded()))%").foregroundStyle(Ink.tertiary.color)
                    }
                    .font(.system(size: 12))
                }
                // Drawn here, not a ProgressView: the system bar is an AppKit control, which ImageRenderer cannot draw.
                GeometryReader { bar in
                    Capsule().fill(Color.primary.opacity(0.12))
                    Capsule().fill(Tone.info.color).frame(width: bar.size.width * min(1, max(0, progress.value)))
                }
                .frame(height: 5)
            }
        case .icon(let icon):
            Image(systemName: icon.symbol).resizable().scaledToFit().frame(width: icon.size, height: icon.size).foregroundStyle(icon.ink.color)
        case .spacer:
            Spacer(minLength: 0)
        case .divider:
            Rectangle().fill(Color.primary.opacity(0.12)).frame(height: 1)
        case .stack(let stack):
            Linked(link: stack.link) {
                Group {
                    if stack.axis == .vertical {
                        VStack(alignment: stack.align.horizontal, spacing: stack.gap) { children(stack) }
                    } else {
                        HStack(alignment: stack.align.vertical, spacing: stack.gap) { children(stack) }
                    }
                }
                .padding(stack.padding)
                .background(Color.primary.opacity(stack.fill.opacity), in: RoundedRectangle(cornerRadius: 10))
                .frame(maxWidth: stack.grow ? .infinity : nil, alignment: Alignment(horizontal: stack.align.horizontal, vertical: .center))
            }
        }
    }

    private func children(_ stack: StackNode) -> some View {
        ForEach(Array(stack.children.prefix(limit).enumerated()), id: \.offset) { NodeView(node: $0.element) }
    }
}

private extension Align {
    var horizontal: HorizontalAlignment {
        switch self {
        case .leading: .leading
        case .center: .center
        case .trailing: .trailing
        }
    }

    var vertical: VerticalAlignment {
        switch self {
        case .leading: .top
        case .center: .center
        case .trailing: .bottom
        }
    }
}
