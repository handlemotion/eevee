import AppKit
import SwiftUI

@MainActor
enum WindowCoordinator {
    static var window: NSWindow?

    static func showWindow() {
        // Show in the Dock & Cmd-Tab while Settings is open, just like Raycast.
        NSApp.setActivationPolicy(.regular)
        NSApp.activate(ignoringOtherApps: true)
        if let window {
            window.makeKeyAndOrderFront(nil)
            window.orderFrontRegardless()
        }
    }

    static func hideWindow(_ sender: NSWindow) {
        sender.orderOut(nil)
        NSApp.setActivationPolicy(.accessory)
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

        NavigationSplitView {
            List {
                if !primaryPanes.isEmpty {
                    Section {
                        ForEach(primaryPanes) { pane in
                            SidebarButtonRow(
                                pane: pane,
                                isSelected: model.selectedPane == pane,
                                badgeCount: 0
                            ) {
                                model.selectPane(pane)
                            }
                            .listRowInsets(EdgeInsets(top: 1, leading: 8, bottom: 1, trailing: 8))
                            .listRowBackground(Color.clear)
                        }
                    }
                }

                if !agentPanes.isEmpty {
                    Section("Agent") {
                        ForEach(agentPanes) { pane in
                            SidebarButtonRow(
                                pane: pane,
                                isSelected: model.selectedPane == pane,
                                badgeCount: pane == .connections ? model.connectedMcpCount : 0
                            ) {
                                model.selectPane(pane)
                            }
                            .listRowInsets(EdgeInsets(top: 1, leading: 8, bottom: 1, trailing: 8))
                            .listRowBackground(Color.clear)
                        }
                    }
                }
            }
            .listStyle(.sidebar)
            .scrollIndicators(.hidden)
            .navigationSplitViewColumnWidth(min: 228, ideal: 238, max: 268)
            .toolbar(removing: .sidebarToggle)
            .searchable(text: $model.searchText, placement: .sidebar, prompt: "Search")
        } detail: {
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
                .padding(.horizontal, 28)
                .padding(.top, 10)
                .padding(.bottom, 28)
                .frame(maxWidth: .infinity)
            }
            .scrollEdgeEffectStyle(.soft, for: .top)
            .background(SettingsPalette.windowBackground)
            .navigationTitle(model.selectedPane.title)
            .toolbar {
                ToolbarItem(placement: .navigation) {
                    ControlGroup {
                        Button {
                            model.goBack()
                        } label: {
                            Image(systemName: "chevron.left")
                        }
                        .disabled(!model.canGoBack)
                        .help("Back")

                        Button {
                            model.goForward()
                        } label: {
                            Image(systemName: "chevron.right")
                        }
                        .disabled(!model.canGoForward)
                        .help("Forward")
                    }
                    .controlGroupStyle(.navigation)
                }
            }
        }
        .navigationSplitViewStyle(.balanced)
        .frame(minWidth: 860, minHeight: 580)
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

private struct SidebarButtonRow: View {
    let pane: SettingsPane
    let isSelected: Bool
    let badgeCount: Int
    let action: () -> Void
    @State private var isHovering = false

    var body: some View {
        Button(action: action) {
            HStack(spacing: 10) {
                SettingsIconBadge(systemImage: pane.systemImage, colors: pane.badgeGradient, size: 20)
                Text(pane.title)
                    .font(.system(size: 13, weight: isSelected ? .medium : .regular))
                    .foregroundStyle(.primary.opacity(isSelected ? 1.0 : 0.88))
                    .lineLimit(1)
                Spacer(minLength: 4)
                if badgeCount > 0 {
                    Text("\(badgeCount)")
                        .font(.system(size: 10.5, weight: .semibold))
                        .foregroundStyle(.secondary)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 1)
                        .background(.quaternary.opacity(0.7), in: Capsule())
                }
            }
            .padding(.horizontal, 10)
            .frame(height: 30)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .fill(
                        isSelected
                            ? SettingsPalette.sidebarSelection
                            : isHovering
                                ? SettingsPalette.floatingHoverFill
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
            NativeActionButton(title: "Done", prominent: true, action: onClose)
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

    private func loadAppIcon() {
        if let iconURL = Bundle.main.url(forResource: "icon", withExtension: "png"),
           let image = NSImage(contentsOf: iconURL) {
            NSApp.applicationIconImage = image
            return
        }
        let exeURL = URL(fileURLWithPath: CommandLine.arguments[0]).resolvingSymlinksInPath()
        let fallback = exeURL
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .appendingPathComponent("icon.icns")
        if let image = NSImage(contentsOf: fallback) {
            NSApp.applicationIconImage = image
        }
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        let args = CommandLine.arguments
        loadAppIcon()
        NSApp.setActivationPolicy(.regular)
        model.applyAppearance()

        if let initialPaneIdx = args.firstIndex(of: "--pane"), initialPaneIdx + 1 < args.count {
            let paneRaw = args[initialPaneIdx + 1]
            if let pane = SettingsPane(rawValue: paneRaw) {
                model.selectedPane = pane
            }
        }

        let host = NSHostingController(rootView: SettingsRootView(model: model))
        let win = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 900, height: 640),
            styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
            backing: .buffered,
            defer: false
        )
        win.contentViewController = host
        win.contentMinSize = NSSize(width: 860, height: 580)
        win.toolbarStyle = .unified
        win.titleVisibility = .visible
        win.titlebarAppearsTransparent = true
        win.titlebarSeparatorStyle = .none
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
        WindowCoordinator.hideWindow(sender)
        return false
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        if !flag {
            WindowCoordinator.showWindow()
        }
        return true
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
