import SwiftUI

/// Subtle theme tokens only for card/inset surfaces; interactive controls use native macOS buttons & glass.
enum SettingsPalette {
    static let windowBackground = Color(nsColor: NSColor(name: nil) { appearance in
        appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
            ? NSColor(srgbRed: 0.110, green: 0.110, blue: 0.114, alpha: 1.0) // #1C1C1D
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
            ? NSColor.white.withAlphaComponent(0.07)
            : NSColor.black.withAlphaComponent(0.065)
    })

    static let floatingHoverFill = Color(nsColor: NSColor(name: nil) { appearance in
        appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
            ? NSColor.white.withAlphaComponent(0.055)
            : NSColor.black.withAlphaComponent(0.04)
    })

    static let floatingHoverBorder = Color(nsColor: NSColor(name: nil) { appearance in
        appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
            ? NSColor.white.withAlphaComponent(0.075)
            : NSColor.black.withAlphaComponent(0.06)
    })

    static let rowIconFill = Color(nsColor: NSColor(name: nil) { appearance in
        appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
            ? NSColor.white.withAlphaComponent(0.09)
            : NSColor.black.withAlphaComponent(0.055)
    })
}

/// Shared row geometry constants so every island row lines up to the pixel.
enum SettingsMetrics {
    static let standardRowHeight: CGFloat = 48
    static let heroRowHeight: CGFloat = 66
    static let rowHorizontalPadding: CGFloat = 16
    static let cardCornerRadius: CGFloat = 12
    static let hoverInset: CGFloat = 4
    static let hoverCornerRadius: CGFloat = 9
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
                .font(.system(size: size * 0.52, weight: .semibold))
                .foregroundStyle(.white)
                .symbolRenderingMode(.monochrome)
        }
        .frame(width: size, height: size)
        .shadow(color: .black.opacity(0.18), radius: 1, y: 0.5)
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
                .overlay {
                    RoundedRectangle(cornerRadius: 7, style: .continuous)
                        .strokeBorder(SettingsPalette.cardBorder, lineWidth: 0.5)
                }
            Image(systemName: systemImage)
                .font(.system(size: 12.5, weight: .medium))
                .foregroundStyle(.secondary)
        }
        .frame(width: 26, height: 26)
        .accessibilityHidden(true)
    }
}

/// Inset grouped card with uniform 12pt corners and crisp hairline border.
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
                        .font(.system(size: 13, weight: .semibold))
                        .foregroundStyle(.primary.opacity(0.92))
                    Spacer()
                    if let trailing { trailing }
                }
                .padding(.horizontal, 6)
            }

            VStack(spacing: 0) {
                content
            }
            .padding(.vertical, 2)
            .background(
                RoundedRectangle(cornerRadius: SettingsMetrics.cardCornerRadius, style: .continuous)
                    .fill(SettingsPalette.cardBackground)
            )
            .overlay(
                RoundedRectangle(cornerRadius: SettingsMetrics.cardCornerRadius, style: .continuous)
                    .strokeBorder(SettingsPalette.cardBorder, lineWidth: 0.75)
            )
        }
    }
}

/// Subtle inset horizontal divider between rows inside a `SettingsCard`.
struct SettingsRowDivider: View {
    var body: some View {
        Rectangle()
            .fill(SettingsPalette.rowDivider)
            .frame(height: 0.75)
            .padding(.horizontal, SettingsMetrics.rowHorizontalPadding)
    }
}

/// Standard fixed-height row inside a `SettingsCard` so every row matches vertically.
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

/// Flexible-height row for multi-line content (thumbnails, expanded MCP drawers, empty states).
struct SettingsFlexibleRow<Content: View>: View {
    var verticalPadding: CGFloat = 14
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

/// Native macOS button — uses real Liquid Glass (`.glass`) on macOS 26+ and `.bordered` on macOS 15.
struct NativeActionButton: View {
    let title: String
    var systemImage: String? = nil
    var prominent: Bool = false
    var destructive: Bool = false
    var controlSize: ControlSize = .regular
    let action: () -> Void

    @ViewBuilder
    private var buttonLabel: some View {
        if let systemImage {
            Label(title, systemImage: systemImage)
        } else {
            Text(title)
        }
    }

    var body: some View {
        if #available(macOS 26.0, *) {
            if prominent {
                Button(role: destructive ? .destructive : nil, action: action) {
                    buttonLabel
                }
                .buttonStyle(.glassProminent)
                .controlSize(controlSize)
            } else {
                Button(role: destructive ? .destructive : nil, action: action) {
                    buttonLabel
                }
                .buttonStyle(.glass)
                .controlSize(controlSize)
            }
        } else {
            if prominent {
                Button(role: destructive ? .destructive : nil, action: action) {
                    buttonLabel
                }
                .buttonStyle(.borderedProminent)
                .controlSize(controlSize)
            } else {
                Button(role: destructive ? .destructive : nil, action: action) {
                    buttonLabel
                }
                .buttonStyle(.bordered)
                .controlSize(controlSize)
            }
        }
    }
}

/// Borderless native macOS popup menu displaying `label ↕` (matching System ↕ / 100% ↕ in the reference).
struct InlineChoiceMenu<Value: Hashable>: View {
    let selectionLabel: String
    var systemImage: String? = nil
    let options: [(value: Value, title: String, icon: String?)]
    let onSelect: (Value) -> Void

    @State private var isHovering = false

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
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(.secondary)
                }
                Text(selectionLabel)
                    .font(.system(size: 13))
                    .foregroundStyle(.primary)
                Image(systemName: "chevron.up.chevron.down")
                    .font(.system(size: 9.5, weight: .semibold))
                    .foregroundStyle(.tertiary)
            }
            .padding(.horizontal, 8)
            .padding(.vertical, 5)
            .background(
                RoundedRectangle(cornerRadius: 7, style: .continuous)
                    .fill(isHovering ? SettingsPalette.floatingHoverFill : .clear)
            )
        }
        .menuStyle(.borderlessButton)
        .menuIndicator(.hidden)
        .fixedSize()
        .onHover { isHovering = $0 }
    }
}

/// Clickable navigation row with the floating inset pill hover state from the reference.
struct PaneLinkRow: View {
    let icon: String
    let title: String
    var detail: String?
    var externalStyle: Bool = false
    let action: () -> Void
    @State private var isHovering = false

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
                        .font(.system(size: 12.5))
                        .foregroundStyle(.secondary)
                }
                Image(systemName: externalStyle ? "arrow.up.right" : "chevron.right")
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(.tertiary)
            }
            .padding(.horizontal, SettingsMetrics.rowHorizontalPadding - SettingsMetrics.hoverInset)
            .frame(maxWidth: .infinity, minHeight: SettingsMetrics.standardRowHeight - 4, maxHeight: SettingsMetrics.standardRowHeight - 4, alignment: .leading)
            .background {
                if isHovering {
                    RoundedRectangle(cornerRadius: SettingsMetrics.hoverCornerRadius, style: .continuous)
                        .fill(SettingsPalette.floatingHoverFill)
                        .overlay {
                            RoundedRectangle(cornerRadius: SettingsMetrics.hoverCornerRadius, style: .continuous)
                                .strokeBorder(SettingsPalette.floatingHoverBorder, lineWidth: 0.75)
                        }
                        .shadow(color: .black.opacity(0.14), radius: 2, y: 1)
                }
            }
            .padding(.horizontal, SettingsMetrics.hoverInset)
            .padding(.vertical, 2)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { hovering in
            withAnimation(.easeOut(duration: 0.12)) {
                isHovering = hovering
            }
        }
    }
}

/// Hero row with the same floating inset pill hover state when clickable.
struct FloatingCardRow<Content: View>: View {
    var height: CGFloat = SettingsMetrics.heroRowHeight
    let action: (() -> Void)?
    @ViewBuilder let content: Content
    @State private var isHovering = false

    init(
        height: CGFloat = SettingsMetrics.heroRowHeight,
        action: (() -> Void)? = nil,
        @ViewBuilder content: () -> Content
    ) {
        self.height = height
        self.action = action
        self.content = content()
    }

    var body: some View {
        let inner = HStack(spacing: 12) {
            content
        }
        .padding(.horizontal, SettingsMetrics.rowHorizontalPadding - SettingsMetrics.hoverInset)
        .frame(maxWidth: .infinity, minHeight: height - 4, maxHeight: height - 4, alignment: .leading)
        .background {
            if action != nil && isHovering {
                RoundedRectangle(cornerRadius: SettingsMetrics.hoverCornerRadius, style: .continuous)
                    .fill(SettingsPalette.floatingHoverFill)
                    .overlay {
                        RoundedRectangle(cornerRadius: SettingsMetrics.hoverCornerRadius, style: .continuous)
                            .strokeBorder(SettingsPalette.floatingHoverBorder, lineWidth: 0.75)
                    }
                    .shadow(color: .black.opacity(0.14), radius: 2, y: 1)
            }
        }
        .padding(.horizontal, SettingsMetrics.hoverInset)
        .padding(.vertical, 2)
        .contentShape(Rectangle())

        if let action {
            Button(action: action) {
                inner
            }
            .buttonStyle(.plain)
            .onHover { hovering in
                withAnimation(.easeOut(duration: 0.12)) {
                    isHovering = hovering
                }
            }
        } else {
            inner
        }
    }
}

/// Compact capsule status pill for connection, key, and permission states.
struct StatusPill: View {
    let title: String
    let tint: Color

    var body: some View {
        Text(title)
            .font(.system(size: 11, weight: .semibold))
            .foregroundStyle(tint)
            .padding(.horizontal, 8)
            .padding(.vertical, 2.5)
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
        case "connecting": return .orange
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

/// Miniature visual thumbnail preview for Dark / Light appearance mode.
struct ThemePreviewThumb: View {
    let title: String
    let isDark: Bool
    let isSelected: Bool
    let accent: Color
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            VStack(spacing: 6) {
                ZStack {
                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                        .fill(isDark ? Color(red: 0.14, green: 0.14, blue: 0.16) : Color(red: 0.90, green: 0.92, blue: 0.95))
                        .frame(width: 88, height: 54)

                    HStack(spacing: 4) {
                        VStack(alignment: .leading, spacing: 3.5) {
                            HStack(spacing: 2) {
                                Circle().fill(Color.red.opacity(0.9)).frame(width: 4, height: 4)
                                Circle().fill(Color.yellow.opacity(0.9)).frame(width: 4, height: 4)
                                Circle().fill(Color.green.opacity(0.9)).frame(width: 4, height: 4)
                            }
                            RoundedRectangle(cornerRadius: 1.5).fill(isDark ? .white.opacity(0.28) : .black.opacity(0.2)).frame(width: 18, height: 3)
                            RoundedRectangle(cornerRadius: 1.5).fill(isDark ? .white.opacity(0.14) : .black.opacity(0.1)).frame(width: 14, height: 3)
                            RoundedRectangle(cornerRadius: 1.5).fill(isDark ? .white.opacity(0.14) : .black.opacity(0.1)).frame(width: 16, height: 3)
                            Spacer(minLength: 0)
                        }
                        .padding(5)
                        .frame(width: 28, height: 46)
                        .background(isDark ? Color.white.opacity(0.06) : Color.white.opacity(0.65), in: RoundedRectangle(cornerRadius: 5, style: .continuous))

                        VStack(alignment: .leading, spacing: 3.5) {
                            RoundedRectangle(cornerRadius: 2).fill(isDark ? .white.opacity(0.10) : .white.opacity(0.9)).frame(height: 12)
                            RoundedRectangle(cornerRadius: 2).fill(isDark ? .white.opacity(0.08) : .white.opacity(0.8)).frame(height: 9)
                            RoundedRectangle(cornerRadius: 2).fill(isDark ? .white.opacity(0.08) : .white.opacity(0.8)).frame(height: 9)
                            Spacer(minLength: 0)
                        }
                        .padding(.top, 2)
                        .frame(width: 46, height: 46)
                    }
                    .padding(4)
                }
                .overlay(
                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                        .strokeBorder(isSelected ? accent : SettingsPalette.cardBorder, lineWidth: isSelected ? 2 : 1)
                )
                .shadow(color: isSelected ? accent.opacity(0.30) : .clear, radius: 4, y: 1)

                Text(title)
                    .font(.system(size: 11, weight: isSelected ? .semibold : .regular))
                    .foregroundStyle(isSelected ? .primary : .secondary)
            }
        }
        .buttonStyle(.plain)
    }
}

/// Crisp circular accent swatch matching the reference color dots row.
struct AccentSwatchButton: View {
    let color: Color
    let isSelected: Bool
    let label: String
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            ZStack {
                Circle()
                    .fill(color)
                    .frame(width: 16, height: 16)
                    .overlay {
                        Circle()
                            .strokeBorder(.black.opacity(0.12), lineWidth: 0.5)
                    }
                if isSelected {
                    Circle()
                        .strokeBorder(Color.white, lineWidth: 2)
                        .frame(width: 21, height: 21)
                        .shadow(color: .black.opacity(0.28), radius: 1.5, y: 0.5)
                }
            }
            .frame(width: 22, height: 22)
        }
        .buttonStyle(.plain)
        .accessibilityLabel(label)
    }
}
