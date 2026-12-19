import AppKit
import SwiftUI

@MainActor
enum WindowCoordinator {
    static var window: NSWindow?

    static func showWindow() {
        NSApp.activate(ignoringOtherApps: true)
        if let window {
            window.makeKeyAndOrderFront(nil)
            window.orderFrontRegardless()
        }
    }
}

struct SettingsRootView: View {
    let model: SettingsModel

    private var primaryPanes: [SettingsPane] {
        filter([.general, .voice, .wakeWord, .privacy])
    }

    private var agentPanes: [SettingsPane] {
        filter([.connections, .developers])
    }

    private func filter(_ panes: [SettingsPane]) -> [SettingsPane] {
        let query = model.searchText.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !query.isEmpty else { return panes }
        return panes.filter { pane in
            pane.title.lowercased().contains(query) || pane.searchKeywords.contains(query)
        }
    }

    var body: some View {
        @Bindable var model = model

        HStack(spacing: 0) {
            // Left frosted native vibrancy sidebar (edge-to-edge, traffic lights inset at top-left)
            ZStack {
                SidebarVibrancyBackground()
                SettingsPalette.sidebarTint

                VStack(alignment: .leading, spacing: 0) {
                    // Space reserved for native red/yellow/green window buttons
                    Spacer()
                        .frame(height: 46)

                    // Rounded Search capsule
                    HStack(spacing: 7) {
                        Image(systemName: "magnifyingglass")
                            .font(.system(size: 12, weight: .medium))
                            .foregroundStyle(.secondary)
                        TextField("Search", text: $model.searchText)
                            .textFieldStyle(.plain)
                            .font(.system(size: 13))
                        if !model.searchText.isEmpty {
                            Button {
                                model.searchText = ""
                            } label: {
                                Image(systemName: "xmark.circle.fill")
                                    .font(.system(size: 12))
                                    .foregroundStyle(.tertiary)
                            }
                            .buttonStyle(.plain)
                        }
                    }
                    .padding(.horizontal, 11)
                    .frame(height: 30)
                    .background(SettingsPalette.searchFill, in: Capsule())
                    .overlay(Capsule().strokeBorder(SettingsPalette.cardBorder, lineWidth: 0.75))
                    .padding(.horizontal, 12)
                    .padding(.bottom, 12)

                    ScrollView(.vertical, showsIndicators: false) {
                        VStack(alignment: .leading, spacing: 2) {
                            ForEach(primaryPanes) { pane in
                                SidebarNavButton(
                                    pane: pane,
                                    isSelected: model.selectedPane == pane,
                                    badgeCount: 0
                                ) {
                                    model.selectPane(pane)
                                }
                            }

                            if !agentPanes.isEmpty {
                                Text("Agent")
                                    .font(.system(size: 11.5, weight: .semibold))
                                    .foregroundStyle(.secondary.opacity(0.8))
                                    .padding(.horizontal, 10)
                                    .padding(.top, 14)
                                    .padding(.bottom, 4)

                                ForEach(agentPanes) { pane in
                                    SidebarNavButton(
                                        pane: pane,
                                        isSelected: model.selectedPane == pane,
                                        badgeCount: pane == .connections ? model.connectedMcpCount : 0
                                    ) {
                                        model.selectPane(pane)
                                    }
                                }
                            }
                        }
                        .padding(.horizontal, 10)
                        .padding(.bottom, 16)
                    }
                }
            }
            .frame(width: 222)
            .ignoresSafeArea(.container, edges: .top)

            // Crisp hairline vertical split divider
            Rectangle()
                .fill(SettingsPalette.cardBorder)
                .frame(width: 1)
                .ignoresSafeArea(.container, edges: .top)

            // Right detail pane
            VStack(spacing: 0) {
                // Seamless top header with `< | >` pill & centered title
                ZStack {
                    HStack {
                        HStack(spacing: 0) {
                            Button {
                                model.goBack()
                            } label: {
                                Image(systemName: "chevron.left")
                                    .font(.system(size: 12, weight: .medium))
                                    .foregroundStyle(model.canGoBack ? Color.primary : Color.secondary.opacity(0.45))
                                    .frame(width: 30, height: 28)
                            }
                            .buttonStyle(.plain)
                            .disabled(!model.canGoBack)
                            .help("Back")

                            Rectangle()
                                .fill(SettingsPalette.controlBorder)
                                .frame(width: 0.75, height: 14)

                            Button {
                                model.goForward()
                            } label: {
                                Image(systemName: "chevron.right")
                                    .font(.system(size: 12, weight: .medium))
                                    .foregroundStyle(model.canGoForward ? Color.primary : Color.secondary.opacity(0.45))
                                    .frame(width: 30, height: 28)
                            }
                            .buttonStyle(.plain)
                            .disabled(!model.canGoForward)
                            .help("Forward")
                        }
                        .background(SettingsPalette.controlFill, in: Capsule())
                        .overlay(Capsule().strokeBorder(SettingsPalette.controlBorder, lineWidth: 0.75))

                        Spacer()
                    }

                    Text(model.selectedPane.title)
                        .font(.system(size: 13.5, weight: .semibold))
                        .foregroundStyle(.primary.opacity(0.95))
                }
                .padding(.horizontal, 16)
                .frame(height: 52)

                ScrollView(.vertical) {
                    Group {
                        switch model.selectedPane {
                        case .general:
                            GeneralPane(model: model)
                        case .voice:
                            VoicePane(model: model)
                        case .wakeWord:
                            WakeWordPane(model: model)
                        case .privacy:
                            PrivacyPane(model: model)
                        case .connections:
                            ConnectionsPane(model: model)
                        case .developers:
                            DevelopersPane(model: model)
                        }
                    }
                    .frame(maxWidth: 620, alignment: .leading)
                    .padding(.horizontal, 26)
                    .padding(.top, 10)
                    .padding(.bottom, 28)
                    .frame(maxWidth: .infinity)
                }
            }
            .background(SettingsPalette.windowBackground)
            .ignoresSafeArea(.container, edges: .top)
        }
        .frame(minWidth: 800, minHeight: 560)
        .sheet(isPresented: $model.isShowingApiKeySheet) {
            ApiKeySheet(model: model)
        }
        .sheet(isPresented: $model.isShowingAboutSheet) {
            AboutSheet(version: model.appVersion, shortcut: model.shortcutLabel) {
                model.isShowingAboutSheet = false
            }
        }
        .sheet(item: $model.mcpEditorTarget) { target in
            McpServerEditorSheet(model: model, target: target)
        }
        .alert(
            item: $model.pendingDeleteServer,
            content: { server in
                Alert(
                    title: Text("Remove “\(server.config.name)”?"),
                    message: Text("This disconnects the MCP server and removes any saved credentials from Keychain."),
                    primaryButton: .destructive(Text("Remove")) {
                        model.removeMcpServer(id: server.id)
                    },
                    secondaryButton: .cancel()
                )
            }
        )
    }
}

private struct SidebarNavButton: View {
    let pane: SettingsPane
    let isSelected: Bool
    let badgeCount: Int
    let action: () -> Void
    @State private var isHovering = false

    var body: some View {
        Button(action: action) {
            HStack(spacing: 9) {
                SettingsIconBadge(systemImage: pane.systemImage, colors: pane.badgeGradient, size: 20)
                Text(pane.title)
                    .font(.system(size: 13, weight: isSelected ? .medium : .regular))
                    .foregroundStyle(.primary.opacity(isSelected ? 1.0 : 0.90))
                    .lineLimit(1)
                Spacer(minLength: 4)
                if badgeCount > 0 {
                    Text("\(badgeCount)")
                        .font(.system(size: 10.5, weight: .semibold))
                        .foregroundStyle(.secondary)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 1)
                        .background(SettingsPalette.controlFill, in: Capsule())
                }
            }
            .padding(.horizontal, 9)
            .frame(height: 30)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(
                RoundedRectangle(cornerRadius: 7, style: .continuous)
                    .fill(
                        isSelected
                            ? SettingsPalette.sidebarSelection
                            : isHovering
                                ? SettingsPalette.sidebarHover
                                : .clear
                    )
            )
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { isHovering = $0 }
    }
}

private struct AboutSheet: View {
    let version: String
    let shortcut: String
    let onClose: () -> Void

    var body: some View {
        VStack(spacing: 14) {
            SettingsIconBadge(
                systemImage: "waveform",
                colors: [Color(red: 0.25, green: 0.56, blue: 0.98), Color(red: 0.50, green: 0.30, blue: 0.92)],
                size: 54
            )
            Text("Granola")
                .font(.title2.weight(.semibold))
            Text("Version \(version) · Shortcut \(shortcut)")
                .font(.callout)
                .foregroundStyle(.secondary)
            Text("Open-source full-duplex Gemini Live voice assistant for your macOS menu bar, with offline wake word and MCP tool connections.")
                .font(.callout)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
                .frame(maxWidth: 320)
            SubtleActionButton(title: "Done", action: onClose)
                .padding(.top, 4)
        }
        .padding(28)
        .frame(width: 380)
    }
}

@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate, NSWindowDelegate {
    private let bridge: StdioBridge?
    private let model: SettingsModel
    private let isPreview: Bool
    private var window: NSWindow?

    override init() {
        let args = CommandLine.arguments
        let preview = args.contains("--preview")
        self.isPreview = preview
        self.bridge = preview ? nil : StdioBridge()
        self.model = SettingsModel(bridge: self.bridge, previewMode: preview)
        super.init()
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        let args = CommandLine.arguments
        NSApp.setActivationPolicy(isPreview ? .regular : .accessory)
        model.applyAppearance()

        if let initialPaneIdx = args.firstIndex(of: "--pane"), initialPaneIdx + 1 < args.count {
            let paneRaw = args[initialPaneIdx + 1]
            if let pane = SettingsPane(rawValue: paneRaw) {
                model.selectedPane = pane
            }
        }

        let host = NSHostingController(rootView: SettingsRootView(model: model))
        let win = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 880, height: 640),
            styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
            backing: .buffered,
            defer: false
        )
        win.title = ""
        win.titleVisibility = .hidden
        win.titlebarAppearsTransparent = true
        win.isMovableByWindowBackground = true
        win.isOpaque = false
        win.backgroundColor = .clear
        win.contentViewController = host
        win.contentMinSize = NSSize(width: 800, height: 560)
        win.isReleasedWhenClosed = false
        win.delegate = self
        win.center()

        self.window = win
        WindowCoordinator.window = win
        WindowCoordinator.showWindow()

        if let bridge {
            bridge.start(
                onMessage: { [model] msg in
                    model.handleIncoming(msg)
                },
                onEOF: {
                    NSApp.terminate(nil)
                }
            )
            bridge.send(BridgeMessageOut(type: "ready"))
        }
    }

    func windowShouldClose(_ sender: NSWindow) -> Bool {
        if isPreview {
            NSApp.terminate(nil)
            return true
        }
        sender.orderOut(nil)
        return false
    }
}

@main
enum GranolaSettingsMain {
    @MainActor
    static func main() {
        let app = NSApplication.shared
        let delegate = AppDelegate()
        app.delegate = delegate
        app.run()
    }
}
