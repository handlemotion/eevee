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
            List(selection: Binding(
                get: { model.selectedPane },
                set: { next in
                    if let next { model.selectPane(next) }
                }
            )) {
                if !primaryPanes.isEmpty {
                    Section {
                        ForEach(primaryPanes) { pane in
                            SidebarRow(pane: pane, badgeCount: 0)
                                .tag(pane)
                        }
                    }
                }

                if !agentPanes.isEmpty {
                    Section("Agent") {
                        ForEach(agentPanes) { pane in
                            SidebarRow(
                                pane: pane,
                                badgeCount: pane == .connections ? model.connectedMcpCount : 0
                            )
                            .tag(pane)
                        }
                    }
                }
            }
            .listStyle(.sidebar)
            .navigationSplitViewColumnWidth(min: 214, ideal: 228, max: 260)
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
                .padding(.top, 16)
                .padding(.bottom, 28)
                .frame(maxWidth: .infinity)
            }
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

private struct SidebarRow: View {
    let pane: SettingsPane
    let badgeCount: Int

    var body: some View {
        HStack(spacing: 9) {
            SettingsIconBadge(systemImage: pane.systemImage, colors: pane.badgeGradient, size: 20)
            Text(pane.title)
                .font(.system(size: 13))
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
        .frame(height: 24)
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
        let exeURL = URL(fileURLWithPath: CommandLine.arguments[0]).resolvingSymlinksInPath()
        let candidates: [URL] = [
            // Packaged: Granola.app/Contents/Resources/native/GranolaSettings -> ../icon.icns
            exeURL.deletingLastPathComponent().deletingLastPathComponent().appendingPathComponent("icon.icns"),
            // Dev: apps/desktop/assets/native/GranolaSettings -> ../icon.png
            exeURL.deletingLastPathComponent().deletingLastPathComponent().appendingPathComponent("icon.png"),
        ]
        for url in candidates {
            if let image = NSImage(contentsOf: url) {
                NSApp.applicationIconImage = image
                return
            }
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
            contentRect: NSRect(x: 0, y: 0, width: 880, height: 640),
            styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
            backing: .buffered,
            defer: false
        )
        win.contentViewController = host
        win.contentMinSize = NSSize(width: 800, height: 560)
        win.toolbarStyle = .unified
        win.titleVisibility = .visible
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
