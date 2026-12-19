import SwiftUI

/// Theme tokens for surfaces, dividers, inputs, and flat custom controls.
enum SettingsPalette {
    static let sidebarSelection = Color(nsColor: NSColor(name: nil) { appearance in
        appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
            ? NSColor.white.withAlphaComponent(0.14)
            : NSColor.black.withAlphaComponent(0.08)
    })

    static let windowBackground = Color(nsColor: NSColor(name: nil) { appearance in
        appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
            ? NSColor(srgbRed: 0.071, green: 0.071, blue: 0.075, alpha: 1.0) // #121213
            : NSColor(srgbRed: 0.945, green: 0.945, blue: 0.953, alpha: 1.0) // #F1F1F3
    })

    static let cardBackground = Color(nsColor: NSColor(name: nil) { appearance in
        appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
            ? NSColor(srgbRed: 0.145, green: 0.145, blue: 0.149, alpha: 1.0) // #252526
            : NSColor(srgbRed: 1.0, green: 1.0, blue: 1.0, alpha: 1.0)
    })

    static let cardBorder = Color(nsColor: NSColor(name: nil) { appearance in
        appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
            ? NSColor.white.withAlphaComponent(0.08)
            : NSColor.black.withAlphaComponent(0.075)
    })

    static let rowDivider = Color(nsColor: NSColor(name: nil) { appearance in
        appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
            ? NSColor.white.withAlphaComponent(0.075)
            : NSColor.black.withAlphaComponent(0.07)
    })

    static let rowHoverFill = Color(nsColor: NSColor(name: nil) { appearance in
        appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
            ? NSColor.white.withAlphaComponent(0.045)
            : NSColor.black.withAlphaComponent(0.035)
    })

    static let rowPressedFill = Color(nsColor: NSColor(name: nil) { appearance in
        appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
            ? NSColor.white.withAlphaComponent(0.08)
            : NSColor.black.withAlphaComponent(0.065)
    })

    static let rowIconFill = Color(nsColor: NSColor(name: nil) { appearance in
        appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
            ? NSColor.white.withAlphaComponent(0.09)
            : NSColor.black.withAlphaComponent(0.055)
    })

    static let buttonFill = Color(nsColor: NSColor(name: nil) { appearance in
        appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
            ? NSColor.white.withAlphaComponent(0.115)
            : NSColor.black.withAlphaComponent(0.065)
    })

    static let buttonHoverFill = Color(nsColor: NSColor(name: nil) { appearance in
        appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
            ? NSColor.white.withAlphaComponent(0.17)
            : NSColor.black.withAlphaComponent(0.10)
    })

    static let buttonPressedFill = Color(nsColor: NSColor(name: nil) { appearance in
        appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
            ? NSColor.white.withAlphaComponent(0.08)
            : NSColor.black.withAlphaComponent(0.14)
    })

    static let buttonProminentFill = Color(nsColor: NSColor(name: nil) { appearance in
        appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
            ? NSColor.white.withAlphaComponent(0.18)
            : NSColor.black.withAlphaComponent(0.11)
    })

    static let buttonProminentHoverFill = Color(nsColor: NSColor(name: nil) { appearance in
        appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
            ? NSColor.white.withAlphaComponent(0.24)
            : NSColor.black.withAlphaComponent(0.15)
    })

    static let destructiveHoverFill = Color(nsColor: NSColor(name: nil) { appearance in
        appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
            ? NSColor.systemRed.withAlphaComponent(0.16)
            : NSColor.systemRed.withAlphaComponent(0.11)
    })

    static let destructivePressedFill = Color(nsColor: NSColor(name: nil) { appearance in
        appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
            ? NSColor.systemRed.withAlphaComponent(0.24)
            : NSColor.systemRed.withAlphaComponent(0.17)
    })

    static let inputFill = Color(nsColor: NSColor(name: nil) { appearance in
        appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
            ? NSColor.white.withAlphaComponent(0.08)
            : NSColor.black.withAlphaComponent(0.05)
    })
}

/// Shared geometry constants so rows, inputs, buttons, and menus align to the pixel.
enum SettingsMetrics {
    static let standardRowHeight: CGFloat = 52
    static let controlHeight: CGFloat = 36
    static let controlCornerRadius: CGFloat = 10
    static let rowControlHeight: CGFloat = 28
    static let rowControlCornerRadius: CGFloat = 7
    static let rowHorizontalPadding: CGFloat = 12
    static let cardCornerRadius: CGFloat = 12
    static let cardSpacing: CGFloat = 20
}

/// Colored rounded-square icon badge matching macOS System Settings sidebar icons.
struct SettingsIconBadge: View {
    let systemImage: String
    let colors: [Color]
    var size: CGFloat = 20

    var body: some View {
        ZStack {
            RoundedRectangle(cornerRadius: size * 0.27, style: .continuous)
                .fill(
                    LinearGradient(
                        colors: colors,
                        startPoint: .top,
                        endPoint: .bottom
                    )
                )
                .overlay {
                    RoundedRectangle(cornerRadius: size * 0.27, style: .continuous)
                        .strokeBorder(.white.opacity(0.20), lineWidth: 0.5)
                }

            Image(systemName: systemImage)
                .font(.system(size: size * 0.52, weight: .regular))
                .foregroundStyle(.white)
                .symbolRenderingMode(.monochrome)
        }
        .frame(width: size, height: size)
        .accessibilityHidden(true)
    }
}

/// Subtle neutral rounded-square icon used inside grouped cards.
struct NeutralRowIcon: View {
    let systemImage: String

    var body: some View {
        ZStack {
            RoundedRectangle(cornerRadius: 7, style: .continuous)
                .fill(SettingsPalette.rowIconFill)
            Image(systemName: systemImage)
                .font(.system(size: 13, weight: .regular))
                .foregroundStyle(.secondary)
        }
        .frame(width: 28, height: 28)
        .accessibilityHidden(true)
    }
}

/// Inset grouped card with uniform 12pt corners, crisp hairline border, and end-to-end clipped rows.
struct SettingsCard<Content: View>: View {
    let title: String?
    let trailing: AnyView?
    @ViewBuilder let content: Content

    init(
        _ title: String? = nil,
        @ViewBuilder content: () -> Content
    ) {
        self.title = title
        self.trailing = nil
        self.content = content()
    }

    init<Trailing: View>(
        _ title: String,
        @ViewBuilder content: () -> Content,
        @ViewBuilder trailing: () -> Trailing
    ) {
        self.title = title
        self.trailing = AnyView(trailing())
        self.content = content()
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if let title {
                HStack(alignment: .center, spacing: 8) {
                    Text(title)
                        .font(.system(size: 13, weight: .regular))
                        .foregroundStyle(.secondary)
                    Spacer()
                    if let trailing { trailing }
                }
                .padding(.horizontal, 4)
            }

            VStack(spacing: 0) {
                content
            }
            .background(SettingsPalette.cardBackground)
            .clipShape(RoundedRectangle(cornerRadius: SettingsMetrics.cardCornerRadius, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: SettingsMetrics.cardCornerRadius, style: .continuous)
                    .strokeBorder(SettingsPalette.cardBorder, lineWidth: 0.75)
            )
        }
    }
}

/// End-to-end horizontal divider between rows inside a `SettingsCard`.
struct SettingsRowDivider: View {
    var body: some View {
        Rectangle()
            .fill(SettingsPalette.rowDivider)
            .frame(height: 0.75)
            .frame(maxWidth: .infinity)
    }
}

/// Standard fixed 52pt row inside a `SettingsCard`.
struct SettingsRow<Content: View>: View {
    var height: CGFloat = SettingsMetrics.standardRowHeight
    @ViewBuilder let content: Content

    var body: some View {
        HStack(spacing: 12) {
            content
        }
        .padding(.horizontal, SettingsMetrics.rowHorizontalPadding)
        .frame(maxWidth: .infinity, minHeight: height, maxHeight: height, alignment: .leading)
    }
}

/// Flexible-height row for multi-line content (expanded details, empty states).
struct SettingsFlexibleRow<Content: View>: View {
    var verticalPadding: CGFloat = 12
    @ViewBuilder let content: Content

    var body: some View {
        HStack(spacing: 12) {
            content
        }
        .padding(.horizontal, SettingsMetrics.rowHorizontalPadding)
        .padding(.vertical, verticalPadding)
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

/// Flat grey custom button style (no shadow, no border, crisp hover and pointer-down press feedback).
/// Defaults to `rowControlHeight` (28pt) so buttons inside 52pt rows keep even 12pt top/bottom/side margins;
/// pass `height: SettingsMetrics.controlHeight` (36pt) for standalone sheet actions.
struct SettingsButtonStyle: ButtonStyle {
    var prominent: Bool = false
    var destructive: Bool = false
    var height: CGFloat = SettingsMetrics.rowControlHeight

    func makeBody(configuration: Configuration) -> some View {
        SettingsButtonBody(
            configuration: configuration,
            prominent: prominent,
            destructive: destructive,
            height: height
        )
    }
}

private struct SettingsButtonBody: View {
    let configuration: ButtonStyle.Configuration
    let prominent: Bool
    let destructive: Bool
    let height: CGFloat

    @State private var isHovering = false
    @Environment(\.isEnabled) private var isEnabled
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private var isCompact: Bool {
        height <= SettingsMetrics.rowControlHeight
    }

    private var cornerRadius: CGFloat {
        isCompact ? SettingsMetrics.rowControlCornerRadius : SettingsMetrics.controlCornerRadius
    }

    private var fillColor: Color {
        if destructive {
            if configuration.isPressed { return SettingsPalette.destructivePressedFill }
            if isHovering { return SettingsPalette.destructiveHoverFill }
            return SettingsPalette.buttonFill
        }
        if prominent {
            if configuration.isPressed { return SettingsPalette.buttonPressedFill }
            if isHovering { return SettingsPalette.buttonProminentHoverFill }
            return SettingsPalette.buttonProminentFill
        }
        if configuration.isPressed { return SettingsPalette.buttonPressedFill }
        if isHovering { return SettingsPalette.buttonHoverFill }
        return SettingsPalette.buttonFill
    }

    private var foregroundColor: Color {
        if destructive {
            return Color.red.opacity(isEnabled ? 0.92 : 0.45)
        }
        return Color.primary.opacity(isEnabled ? 0.92 : 0.4)
    }

    var body: some View {
        configuration.label
            .font(.system(size: isCompact ? 13 : 13.5, weight: .regular))
            .foregroundStyle(foregroundColor)
            .padding(.horizontal, isCompact ? 11 : 14)
            .frame(height: height)
            .background(
                RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
                    .fill(fillColor)
            )
            .contentShape(RoundedRectangle(cornerRadius: cornerRadius, style: .continuous))
            .scaleEffect(configuration.isPressed && !reduceMotion ? 0.97 : 1.0)
            .opacity(isEnabled ? 1.0 : 0.6)
            .animation(.easeOut(duration: 0.12), value: configuration.isPressed)
            .animation(.easeOut(duration: 0.14), value: isHovering)
            .onHover { isHovering = $0 }
    }
}

/// Full-width clickable row button style with instant pointer-down feedback and smooth hover fill.
struct SettingsRowButtonStyle: ButtonStyle {
    var height: CGFloat = SettingsMetrics.standardRowHeight

    func makeBody(configuration: Configuration) -> some View {
        SettingsRowButtonBody(configuration: configuration, height: height)
    }
}

private struct SettingsRowButtonBody: View {
    let configuration: ButtonStyle.Configuration
    let height: CGFloat

    @State private var isHovering = false

    private var fillColor: Color {
        if configuration.isPressed { return SettingsPalette.rowPressedFill }
        if isHovering { return SettingsPalette.rowHoverFill }
        return .clear
    }

    var body: some View {
        configuration.label
            .padding(.horizontal, SettingsMetrics.rowHorizontalPadding)
            .frame(maxWidth: .infinity, minHeight: height, maxHeight: height, alignment: .leading)
            .background(fillColor)
            .contentShape(Rectangle())
            .animation(.easeOut(duration: 0.12), value: configuration.isPressed)
            .animation(.easeOut(duration: 0.14), value: isHovering)
            .onHover { isHovering = $0 }
    }
}

/// Custom flat grey action button (no shadow, no border).
/// Defaults to `rowControlHeight` (28pt) for settings rows; pass `height: SettingsMetrics.controlHeight` for sheets.
struct NativeActionButton: View {
    let title: String
    var systemImage: String? = nil
    var prominent: Bool = false
    var destructive: Bool = false
    var height: CGFloat = SettingsMetrics.rowControlHeight
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            if let systemImage {
                HStack(spacing: 5) {
                    Image(systemName: systemImage)
                        .font(.system(size: 12, weight: .regular))
                    Text(title)
                }
            } else {
                Text(title)
            }
        }
        .buttonStyle(SettingsButtonStyle(prominent: prominent, destructive: destructive, height: height))
    }
}

/// Flat grey text input (no heavy bezel or shadow).
struct SettingsTextField: View {
    let placeholder: String
    @Binding var text: String
    var monospaced: Bool = false
    var height: CGFloat = SettingsMetrics.controlHeight

    @FocusState private var isFocused: Bool

    private var cornerRadius: CGFloat {
        height <= SettingsMetrics.rowControlHeight ? SettingsMetrics.rowControlCornerRadius : SettingsMetrics.controlCornerRadius
    }

    var body: some View {
        TextField(placeholder, text: $text)
            .textFieldStyle(.plain)
            .font(.system(size: 13, weight: .regular, design: monospaced ? .monospaced : .default))
            .focused($isFocused)
            .padding(.horizontal, 10)
            .frame(height: height)
            .background(
                RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
                    .fill(SettingsPalette.inputFill)
            )
            .overlay(
                RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
                    .strokeBorder(isFocused ? Color.accentColor.opacity(0.55) : .clear, lineWidth: 1)
            )
    }
}

/// Standard 36pt flat grey secure text input.
struct SettingsSecureField: View {
    let placeholder: String
    @Binding var text: String
    var monospaced: Bool = false

    @FocusState private var isFocused: Bool

    var body: some View {
        SecureField(placeholder, text: $text)
            .textFieldStyle(.plain)
            .font(.system(size: 13.5, weight: .regular, design: monospaced ? .monospaced : .default))
            .focused($isFocused)
            .padding(.horizontal, 12)
            .frame(height: SettingsMetrics.controlHeight)
            .background(
                RoundedRectangle(cornerRadius: SettingsMetrics.controlCornerRadius, style: .continuous)
                    .fill(SettingsPalette.inputFill)
            )
            .overlay(
                RoundedRectangle(cornerRadius: SettingsMetrics.controlCornerRadius, style: .continuous)
                    .strokeBorder(isFocused ? Color.accentColor.opacity(0.55) : .clear, lineWidth: 1)
            )
    }
}

/// Button style for borderless inline selects: transparent at rest, button fill on hover/press.
struct InlineSelectButtonStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        InlineSelectButtonBody(configuration: configuration)
    }
}

private struct InlineSelectButtonBody: View {
    let configuration: ButtonStyle.Configuration

    @State private var isHovering = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private var fillColor: Color {
        if configuration.isPressed { return SettingsPalette.buttonPressedFill }
        if isHovering { return SettingsPalette.buttonFill }
        return .clear
    }

    var body: some View {
        configuration.label
            .font(.system(size: 13, weight: .regular))
            .foregroundStyle(.primary.opacity(0.92))
            .padding(.horizontal, 10)
            .frame(height: SettingsMetrics.rowControlHeight)
            .background(
                RoundedRectangle(cornerRadius: SettingsMetrics.rowControlCornerRadius, style: .continuous)
                    .fill(fillColor)
            )
            .contentShape(RoundedRectangle(cornerRadius: SettingsMetrics.rowControlCornerRadius, style: .continuous))
            .scaleEffect(configuration.isPressed && !reduceMotion ? 0.97 : 1.0)
            .animation(.easeOut(duration: 0.12), value: configuration.isPressed)
            .animation(.easeOut(duration: 0.14), value: isHovering)
            .onHover { isHovering = $0 }
    }
}

/// Full-target inline macOS popup menu: chevrons always visible, transparent at rest, button fill on hover.
struct InlineChoiceMenu<Value: Hashable>: View {
    let selectionLabel: String
    var systemImage: String? = nil
    let options: [(value: Value, title: String, icon: String?)]
    let onSelect: (Value) -> Void

    var body: some View {
        Menu {
            ForEach(Array(options.enumerated()), id: \.offset) { _, option in
                Button {
                    onSelect(option.value)
                } label: {
                    if let icon = option.icon {
                        Label(option.title, systemImage: icon)
                    } else {
                        Text(option.title)
                    }
                }
            }
        } label: {
            HStack(spacing: 6) {
                if let systemImage {
                    Image(systemName: systemImage)
                        .font(.system(size: 12, weight: .regular))
                        .foregroundStyle(.secondary)
                }
                Text(selectionLabel)
                    .font(.system(size: 13, weight: .regular))
                    .foregroundStyle(.primary.opacity(0.92))
                Image(systemName: "chevron.up.chevron.down")
                    .font(.system(size: 9.5, weight: .regular))
                    .foregroundStyle(.secondary)
            }
        }
        .menuStyle(.button)
        .menuIndicator(.hidden)
        .buttonStyle(InlineSelectButtonStyle())
        .fixedSize()
    }
}

/// Individual keycap badges for keyboard shortcuts (e.g. `⌘⇧G` -> `[⌘] [⇧] [G]`).
struct KeycapShortcutView: View {
    let shortcut: String

    private var keys: [String] {
        let trimmed = shortcut.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return [] }
        if trimmed.contains(" ") || trimmed.contains("+") {
            return trimmed
                .split(whereSeparator: { $0 == " " || $0 == "+" })
                .map(String.init)
                .filter { !$0.isEmpty }
        }
        let modifiers: Set<Character> = ["⌘", "⇧", "⌥", "⌃", "⇪", "🌐"]
        var result: [String] = []
        var trailing = ""
        for ch in trimmed {
            if modifiers.contains(ch) {
                if !trailing.isEmpty {
                    result.append(trailing)
                    trailing = ""
                }
                result.append(String(ch))
            } else {
                trailing.append(ch)
            }
        }
        if !trailing.isEmpty {
            result.append(trailing)
        }
        return result
    }

    var body: some View {
        HStack(spacing: 4) {
            ForEach(Array(keys.enumerated()), id: \.offset) { _, key in
                Text(key)
                    .font(.system(size: 12, weight: .regular))
                    .foregroundStyle(.primary.opacity(0.85))
                    .padding(.horizontal, key.count > 1 ? 7 : 0)
                    .frame(minWidth: 24, minHeight: 24, maxHeight: 24)
                    .background(
                        RoundedRectangle(cornerRadius: 6, style: .continuous)
                            .fill(SettingsPalette.buttonFill)
                    )
            }
        }
    }
}

/// Clickable 52pt navigation row with full-row hover and pointer-down press feedback.
struct PaneLinkRow: View {
    let icon: String
    let title: String
    var detail: String?
    var externalStyle: Bool = false
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(spacing: 12) {
                NeutralRowIcon(systemImage: icon)
                Text(title)
                    .font(.system(size: 13.5, weight: .regular))
                    .foregroundStyle(.primary)
                Spacer()
                if let detail, !detail.isEmpty {
                    Text(detail)
                        .font(.system(size: 13, weight: .regular))
                        .foregroundStyle(.secondary)
                }
                Image(systemName: externalStyle ? "arrow.up.right" : "chevron.right")
                    .font(.system(size: 11.5, weight: .regular))
                    .foregroundStyle(.tertiary)
            }
        }
        .buttonStyle(SettingsRowButtonStyle())
    }
}

/// Compact capsule status pill with regular weight text.
struct StatusPill: View {
    let title: String
    let tint: Color

    var body: some View {
        Text(title)
            .font(.system(size: 12, weight: .regular))
            .foregroundStyle(tint)
            .padding(.horizontal, 9)
            .padding(.vertical, 4)
            .background(tint.opacity(0.14), in: Capsule())
    }
}

/// Status dot for MCP server rows.
struct ConnectionDot: View {
    let state: String
    let enabled: Bool

    private var color: Color {
        guard enabled else { return .secondary.opacity(0.55) }
        switch state {
        case "connected": return .green
        case "connecting", "auth_required": return .orange
        case "authorizing": return .blue
        case "error": return .red
        default: return .secondary.opacity(0.55)
        }
    }

    var body: some View {
        Circle()
            .fill(color)
            .frame(width: 8, height: 8)
            .accessibilityHidden(true)
    }
}

/// Granola's signature two-tone speech orb (obsidian dark / porcelain light with orange + ice-cyan inner lens).
struct GranolaOrbView: View {
    var size: CGFloat = 84

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        if reduceMotion {
            orbCanvas(phase: 0)
        } else {
            TimelineView(.animation(minimumInterval: 1.0 / 30.0)) { context in
                let t = context.date.timeIntervalSinceReferenceDate
                orbCanvas(phase: t)
            }
        }
    }

    private func orbCanvas(phase t: Double) -> some View {
        let isDark = colorScheme == .dark
        let driftX = CGFloat(sin(t * 0.65)) * size * 0.035
        let driftY = CGFloat(cos(t * 0.50)) * size * 0.02
        let breath = 1.0 + CGFloat(sin(t * 1.1)) * 0.008

        return ZStack {
            // Sphere body: pitch-black obsidian in dark mode, glossy porcelain off-white in light mode.
            if isDark {
                Circle()
                    .fill(Color.black)
            } else {
                Circle()
                    .fill(
                        RadialGradient(
                            colors: [
                                Color(red: 0.985, green: 0.984, blue: 0.979),
                                Color(red: 0.915, green: 0.912, blue: 0.928),
                            ],
                            center: UnitPoint(x: 0.36, y: 0.30),
                            startRadius: size * 0.05,
                            endRadius: size * 0.62
                        )
                    )
            }

            // Upper warm fiery orange/amber dome arch.
            Ellipse()
                .fill(
                    LinearGradient(
                        colors: [
                            Color(red: 1.0, green: 0.28, blue: 0.03),
                            Color(red: 1.0, green: 0.68, blue: 0.10),
                        ],
                        startPoint: .top,
                        endPoint: .bottom
                    )
                )
                .frame(width: size * 0.72, height: size * 0.36)
                .offset(x: driftX, y: size * 0.12 + driftY)
                .blur(radius: size * 0.11)
                .opacity(isDark ? 0.92 : 0.85)

            // Lower luminous ice-cyan pocket tucked under the amber horizon.
            Ellipse()
                .fill(
                    LinearGradient(
                        colors: isDark
                            ? [
                                Color(red: 0.22, green: 0.76, blue: 0.98),
                                Color(red: 0.76, green: 0.97, blue: 1.0),
                            ]
                            : [
                                Color(red: 0.02, green: 0.56, blue: 0.95),
                                Color(red: 0.22, green: 0.84, blue: 0.99),
                            ],
                        startPoint: .top,
                        endPoint: .bottom
                    )
                )
                .frame(width: size * 0.54, height: size * 0.25)
                .offset(x: driftX * 0.7, y: size * 0.25 + driftY * 0.8)
                .blur(radius: size * 0.09)
                .opacity(isDark ? 0.95 : 0.88)

            // Subtle inner warm glow hugging the lower side rim.
            Circle()
                .strokeBorder(
                    LinearGradient(
                        colors: [
                            .clear,
                            .clear,
                            Color(red: 1.0, green: 0.45, blue: 0.06).opacity(isDark ? 0.55 : 0.35),
                            Color(red: 0.40, green: 0.86, blue: 1.0).opacity(isDark ? 0.65 : 0.40),
                        ],
                        startPoint: .top,
                        endPoint: .bottom
                    ),
                    lineWidth: max(1.5, size * 0.04)
                )
                .blur(radius: size * 0.025)

            // Razor-thin outer hairline gradient rim (top fades cleanly away).
            Circle()
                .strokeBorder(
                    AngularGradient(
                        stops: [
                            .init(color: .clear, location: 0.0),
                            .init(color: Color(red: 1.0, green: 0.44, blue: 0.08).opacity(isDark ? 0.90 : 0.60), location: 0.16),
                            .init(color: Color(red: 0.56, green: 0.92, blue: 1.0).opacity(isDark ? 0.95 : 0.65), location: 0.26),
                            .init(color: Color(red: 1.0, green: 0.44, blue: 0.08).opacity(isDark ? 0.85 : 0.55), location: 0.36),
                            .init(color: .clear, location: 0.54),
                            .init(color: .clear, location: 1.0),
                        ],
                        center: .center
                    ),
                    lineWidth: 1.25
                )

            if !isDark {
                Circle()
                    .strokeBorder(Color.black.opacity(0.08), lineWidth: 0.75)
            }
        }
        .frame(width: size, height: size)
        .clipShape(Circle())
        .scaleEffect(breath)
        .accessibilityHidden(true)
    }
}
