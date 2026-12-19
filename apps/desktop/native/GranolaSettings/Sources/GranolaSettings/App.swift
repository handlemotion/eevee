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
        filter([.general, .voice, .wakeWord])
    }

    private var agentPanes: [SettingsPane] {
        filter([.connections, .privacy])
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
            .navigationSplitViewColumnWidth(min: 206, ideal: 224, max: 256)
            .searchable(text: $model.searchText, placement: .sidebar, prompt: "Search")
        } detail: {
            Group {
                switch model.selectedPane {
                case .general:
                    GeneralPane(model: model)
                case .voice:
                    VoicePane(model: model)
                case .wakeWord:
                    WakeWordPane(model: model)
                case .connections:
                    ConnectionsPane(model: model)
                case .privacy:
                    PrivacyPane(model: model)
                }
            }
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
        .frame(minWidth: 720, minHeight: 520)
        .sheet(isPresented: $model.isShowingApiKeySheet) {
            ApiKeySheet(model: model)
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
            SettingsIconBadge(systemImage: pane.systemImage, colors: pane.badgeGradient, size: 22)
            Text(pane.title)
                .font(.system(size: 13))
                .lineLimit(1)
            Spacer(minLength: 4)
            if badgeCount > 0 {
                Text("\(badgeCount)")
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(.secondary)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 1)
                    .background(.quaternary.opacity(0.7), in: Capsule())
            }
        }
        .padding(.vertical, 1)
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

        if let initialPaneIdx = args.firstIndex(of: "--pane"), initialPaneIdx + 1 < args.count {
            let paneRaw = args[initialPaneIdx + 1]
            if let pane = SettingsPane(rawValue: paneRaw) {
                model.selectedPane = pane
            }
        }

        let host = NSHostingController(rootView: SettingsRootView(model: model))
        let win = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 780, height: 580),
            styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
            backing: .buffered,
            defer: false
        )
        win.title = model.selectedPane.title
        win.contentViewController = host
        win.contentMinSize = NSSize(width: 720, height: 520)
        win.toolbarStyle = .unified
        win.titleVisibility = .visible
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
