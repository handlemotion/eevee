import SwiftUI

/// Visual design tokens matching the reference macOS dark/light System Settings aesthetic.
enum SettingsPalette {
    static let windowBackground = Color(nsColor: NSColor(name: nil) { appearance in
        appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
            ? NSColor(srgbRed: 0.106, green: 0.106, blue: 0.110, alpha: 1.0) // #1B1B1C
            : NSColor(srgbRed: 0.945, green: 0.945, blue: 0.953, alpha: 1.0) // #F1F1F3
    })

    static let cardBackground = Color(nsColor: NSColor(name: nil) { appearance in
        appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
            ? NSColor(srgbRed: 0.145, green: 0.145, blue: 0.149, alpha: 1.0) // #252526
            : NSColor(srgbRed: 1.0, green: 1.0, blue: 1.0, alpha: 1.0)
    })

    static let cardBorder = Color(nsColor: NSColor(name: nil) { appearance in
        appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
            ? NSColor.white.withAlphaComponent(0.075)
            : NSColor.black.withAlphaComponent(0.075)
    })

    static let rowDivider = Color(nsColor: NSColor(name: nil) { appearance in
        appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
            ? NSColor.white.withAlphaComponent(0.065)
            : NSColor.black.withAlphaComponent(0.065)
    })

    static let sidebarSelection = Color(nsColor: NSColor(name: nil) { appearance in
        appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
            ? NSColor.white.withAlphaComponent(0.14)
            : NSColor.black.withAlphaComponent(0.08)
    })

    static let sidebarHover = Color(nsColor: NSColor(name: nil) { appearance in
        appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
            ? NSColor.white.withAlphaComponent(0.06)
            : NSColor.black.withAlphaComponent(0.04)
    })

    static let searchFill = Color(nsColor: NSColor(name: nil) { appearance in
        appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
            ? NSColor.black.withAlphaComponent(0.28)
            : NSColor.black.withAlphaComponent(0.06)
    })

    static let controlFill = Color(nsColor: NSColor(name: nil) { appearance in
        appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
            ? NSColor.white.withAlphaComponent(0.10)
            : NSColor.black.withAlphaComponent(0.06)
    })

    static let controlBorder = Color(nsColor: NSColor(name: nil) { appearance in
        appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
            ? NSColor.white.withAlphaComponent(0.12)
            : NSColor.black.withAlphaComponent(0.09)
    })

    static let rowIconFill = Color(nsColor: NSColor(name: nil) { appearance in
        appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
            ? NSColor.white.withAlphaComponent(0.085)
            : NSColor.black.withAlphaComponent(0.055)
    })

    static let sidebarTint = Color(nsColor: NSColor(name: nil) { appearance in
        appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
            ? NSColor(srgbRed: 0.195, green: 0.195, blue: 0.200, alpha: 0.72)
            : NSColor(srgbRed: 0.92, green: 0.92, blue: 0.935, alpha: 0.72)
    })
}

/// Real AppKit `NSVisualEffectView` for genuine macOS behind-window frosted sidebar vibrancy.
struct SidebarVibrancyBackground: NSViewRepresentable {
    func makeNSView(context: Context) -> NSVisualEffectView {
        let view = NSVisualEffectView()
        view.material = .sidebar
        view.blendingMode = .behindWindow
        view.state = .active
        return view
    }

    func updateNSView(_ nsView: NSVisualEffectView, context: Context) {
        nsView.material = .sidebar
        nsView.blendingMode = .behindWindow
        nsView.state = .active
    }
}

/// Colored rounded-square icon badge matching macOS / reference sidebar icons.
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
                .font(.system(size: size * 0.54, weight: .semibold))
                .foregroundStyle(.white)
                .symbolRenderingMode(.monochrome)
        }
        .frame(width: size, height: size)
        .shadow(color: .black.opacity(0.20), radius: 1, y: 0.5)
        .accessibilityHidden(true)
    }
}

/// Subtle neutral rounded-square icon used inside grouped cards (matching About / Languages / Shortcuts rows).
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

/// Inset grouped card with subtle 12pt rounded corners and crisp hairline border.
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
            .background(
                RoundedRectangle(cornerRadius: 12, style: .continuous)
                    .fill(SettingsPalette.cardBackground)
            )
            .overlay(
                RoundedRectangle(cornerRadius: 12, style: .continuous)
                    .strokeBorder(SettingsPalette.cardBorder, lineWidth: 1)
            )
        }
    }
}

/// Subtle inset horizontal divider between rows inside a `SettingsCard`.
struct SettingsRowDivider: View {
    var leadingInset: CGFloat = 16

    var body: some View {
        Rectangle()
            .fill(SettingsPalette.rowDivider)
            .frame(height: 0.75)
            .padding(.leading, leadingInset)
            .padding(.trailing, 16)
    }
}

/// Standard horizontal row inside a `SettingsCard`.
struct SettingsRow<Content: View>: View {
    var verticalPadding: CGFloat = 12
    @ViewBuilder let content: Content

    var body: some View {
        HStack(spacing: 12) {
            content
        }
        .padding(.horizontal, 16)
        .padding(.vertical, verticalPadding)
        .frame(maxWidth: .infinity, minHeight: 46, alignment: .leading)
    }
}

/// Subtle capsule button styled like the "Manage" button in the reference hero row.
struct SubtleActionButton: View {
    let title: String
    var destructive: Bool = false
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            Text(title)
                .font(.system(size: 12.5, weight: .medium))
                .foregroundStyle(destructive ? Color.red : Color.primary)
                .padding(.horizontal, 12)
                .frame(height: 26)
                .background(
                    RoundedRectangle(cornerRadius: 7, style: .continuous)
                        .fill(destructive ? Color.red.opacity(0.14) : SettingsPalette.controlFill)
                )
                .overlay(
                    RoundedRectangle(cornerRadius: 7, style: .continuous)
                        .strokeBorder(
                            destructive ? Color.red.opacity(0.24) : SettingsPalette.controlBorder,
                            lineWidth: 0.75
                        )
                )
        }
        .buttonStyle(.plain)
    }
}

/// Clickable navigation row inside a `SettingsCard` with trailing chevron or arrow.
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
            .padding(.horizontal, 16)
            .padding(.vertical, 10)
            .frame(maxWidth: .infinity, minHeight: 46, alignment: .leading)
            .background(isHovering ? SettingsPalette.sidebarHover : .clear)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { isHovering = $0 }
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

/// Miniature visual thumbnail preview (styled like the "San Francisco" / "New York" cards in the reference).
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
                        .frame(width: 86, height: 54)

                    HStack(spacing: 4) {
                        // Mini sidebar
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

                        // Mini content
                        VStack(alignment: .leading, spacing: 3.5) {
                            RoundedRectangle(cornerRadius: 2).fill(isDark ? .white.opacity(0.10) : .white.opacity(0.9)).frame(height: 12)
                            RoundedRectangle(cornerRadius: 2).fill(isDark ? .white.opacity(0.08) : .white.opacity(0.8)).frame(height: 9)
                            RoundedRectangle(cornerRadius: 2).fill(isDark ? .white.opacity(0.08) : .white.opacity(0.8)).frame(height: 9)
                            Spacer(minLength: 0)
                        }
                        .padding(.top, 2)
                        .frame(width: 44, height: 46)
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

/// Crisp circular accent swatch matching the reference "Window color" dots row.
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
