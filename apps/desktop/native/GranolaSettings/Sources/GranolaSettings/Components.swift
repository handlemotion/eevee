import SwiftUI

/// Colored rounded-square icon badge matching macOS System Settings sidebar items.
struct SettingsIconBadge: View {
    let systemImage: String
    let colors: [Color]
    var size: CGFloat = 22

    var body: some View {
        ZStack {
            RoundedRectangle(cornerRadius: size * 0.25, style: .continuous)
                .fill(
                    LinearGradient(
                        colors: colors,
                        startPoint: .top,
                        endPoint: .bottom
                    )
                )
                .overlay {
                    RoundedRectangle(cornerRadius: size * 0.25, style: .continuous)
                        .strokeBorder(.white.opacity(0.18), lineWidth: 0.5)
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

/// Subtle neutral icon badge used on grouped disclosure rows inside panes.
struct NeutralRowIcon: View {
    let systemImage: String

    var body: some View {
        ZStack {
            RoundedRectangle(cornerRadius: 6, style: .continuous)
                .fill(.quaternary.opacity(0.65))
            Image(systemName: systemImage)
                .font(.system(size: 12, weight: .medium))
                .foregroundStyle(.secondary)
        }
        .frame(width: 24, height: 24)
        .accessibilityHidden(true)
    }
}

/// Compact capsule status pill for connection, key, and permission states.
struct StatusPill: View {
    let title: String
    let tint: Color

    var body: some View {
        Text(title)
            .font(.system(size: 11, weight: .medium))
            .foregroundStyle(tint)
            .padding(.horizontal, 8)
            .padding(.vertical, 2)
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

/// Clickable row inside a grouped Form that navigates to another pane.
struct PaneLinkRow: View {
    let icon: String
    let title: String
    var detail: String?
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(spacing: 12) {
                NeutralRowIcon(systemImage: icon)
                Text(title)
                    .foregroundStyle(.primary)
                Spacer()
                if let detail, !detail.isEmpty {
                    Text(detail)
                        .font(.callout)
                        .foregroundStyle(.secondary)
                }
                Image(systemName: "chevron.right")
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(.tertiary)
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }
}
