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

/// Real AppKit `NSVisualEffectView` for genuine macOS behind-window frosted sidebar vibrancy.
private struct SidebarVibrancyView: NSViewRepresentable {
    func makeNSView(context: Context) -> NSVisualEffectView {
        let view = NSVisualEffectView()
        view.material = .sidebar
        view.blendingMode = .behindWindow
        view.state = .active
        view.isEmphasized = false
        return view
    }

    func updateNSView(_ nsView: NSVisualEffectView, context: Context) {
        nsView.material = .sidebar
        nsView.blendingMode = .behindWindow
        nsView.state = .active
    }
}

/// Full-bleed edge-to-edge frosted sidebar paired with real macOS 26 unified NSToolbar
/// (giving proper traffic light placement, the genuine Liquid Glass `< | >` capsule,
/// and zero floating sidebar gap or truncation).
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
            // Edge-to-edge frosted macOS sidebar (no floating bubble margin)
            ZStack(alignment: .topLeading) {
                SidebarVibrancyView()

                VStack(alignment: .leading, spacing: 0) {
                    // Exact clearance matching the 52pt unified toolbar so traffic lights sit evenly above Search.
                    Spacer()
                        .frame(height: 52)

                    // Rounded Search capsule — magnifier aligns vertically with red traffic light & sidebar icons.
                    HStack(spacing: 8) {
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
                    .background(
                        Color(nsColor: NSColor(name: nil) { appearance in
                            appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
                                ? NSColor.black.withAlphaComponent(0.24)
                                : NSColor.black.withAlphaComponent(0.06)
                        }),
                        in: Capsule()
                    )
                    .overlay(
                        Capsule()
                            .strokeBorder(SettingsPalette.cardBorder, lineWidth: 0.75)
                    )
                    .padding(.horizontal, 12)
                    .padding(.bottom, 14)

                    ScrollView(.vertical, showsIndicators: false) {
                        VStack(alignment: .leading, spacing: 2) {
                            ForEach(primaryPanes) { pane in
                                SidebarButtonRow(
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
                                    .foregroundStyle(.secondary.opacity(0.85))
                                    .padding(.horizontal, 10)
                                    .padding(.top, 16)
                                    .padding(.bottom, 4)

                                ForEach(agentPanes) { pane in
                                    SidebarButtonRow(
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
            .frame(width: 224)
            .ignoresSafeArea(.container, edges: .top)

            // Ultra-subtle hairline separator matching reference
            Rectangle()
                .fill(SettingsPalette.cardBorder)
                .frame(width: 0.5)
                .ignoresSafeArea(.container, edges: .top)

            // Detail pane scrolling cleanly beneath the real transparent macOS 26 NSToolbar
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
                .padding(.top, 14)
                .padding(.bottom, 28)
                .frame(maxWidth: .infinity)
            }
            .scrollEdgeEffectStyle(.soft, for: .top)
            .background(SettingsPalette.windowBackground)
        }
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
                    .fixedSize(horizontal: true, vertical: false)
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
            .padding(.horizontal, 8)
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
final class AppDelegate: NSObject, NSApplicationDelegate, NSWindowDelegate, NSToolbarDelegate {
    private let bridge: StdioBridge?
    private let model: SettingsModel
    private let isPreview: Bool
    private var window: NSWindow?
    private static let sidebarSpacerID = NSToolbarItem.Identifier("granola.sidebar.spacer")
    private static let navButtonsID = NSToolbarItem.Identifier("granola.nav.buttons")
    private static let paneTitleID = NSToolbarItem.Identifier("granola.pane.title")
    private var navControl: NSSegmentedControl?
    private var paneTitleLabel: NSTextField?
    private var titleSyncTimer: Timer?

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
        // Own the native macOS 26 NSToolbar directly so traffic lights stay centered in the
        // 52pt unified bar and the genuine Liquid Glass `< | >` capsule sits cleanly past the 224pt sidebar.
        let toolbar = NSToolbar(identifier: "com.handlemotion.granola.settings.toolbar")
        toolbar.delegate = self
        toolbar.displayMode = .iconOnly
        toolbar.allowsUserCustomization = false
        win.toolbar = toolbar
        win.toolbarStyle = .unified
        win.titleVisibility = .hidden
        win.titlebarAppearsTransparent = true
        win.titlebarSeparatorStyle = .none
        win.isReleasedWhenClosed = false
        win.delegate = self
        win.center()

        self.window = win
        WindowCoordinator.window = win
        WindowCoordinator.showWindow()

        titleSyncTimer = Timer.scheduledTimer(withTimeInterval: 0.1, repeats: true) { [weak self] _ in
            Task { @MainActor in
                self?.syncToolbarState()
            }
        }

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

    private func syncToolbarState() {
        paneTitleLabel?.stringValue = model.selectedPane.title
        navControl?.setEnabled(model.canGoBack, forSegment: 0)
        navControl?.setEnabled(model.canGoForward, forSegment: 1)
    }

    @objc private func handleNavSegment(_ sender: NSSegmentedControl) {
        if sender.selectedSegment == 0 {
            model.goBack()
        } else if sender.selectedSegment == 1 {
            model.goForward()
        }
        syncToolbarState()
    }

    func toolbar(
        _ toolbar: NSToolbar,
        itemForItemIdentifier itemIdentifier: NSToolbarItem.Identifier,
        willBeInsertedIntoToolbar flag: Bool
    ) -> NSToolbarItem? {
        if itemIdentifier == Self.sidebarSpacerID {
            let item = NSToolbarItem(itemIdentifier: itemIdentifier)
            let spacer = NSView(frame: NSRect(x: 0, y: 0, width: 136, height: 1))
            spacer.translatesAutoresizingMaskIntoConstraints = false
            spacer.widthAnchor.constraint(equalToConstant: 136).isActive = true
            spacer.heightAnchor.constraint(equalToConstant: 1).isActive = true
            item.view = spacer
            item.isBordered = false
            return item
        }
        if itemIdentifier == Self.navButtonsID {
            let item = NSToolbarItem(itemIdentifier: itemIdentifier)
            let backImg = NSImage(systemSymbolName: "chevron.left", accessibilityDescription: "Back") ?? NSImage()
            let fwdImg = NSImage(systemSymbolName: "chevron.right", accessibilityDescription: "Forward") ?? NSImage()
            let seg = NSSegmentedControl(
                images: [backImg, fwdImg],
                trackingMode: .momentary,
                target: self,
                action: #selector(handleNavSegment(_:))
            )
            seg.segmentStyle = .separated
            seg.setWidth(30, forSegment: 0)
            seg.setWidth(30, forSegment: 1)
            seg.setEnabled(model.canGoBack, forSegment: 0)
            seg.setEnabled(model.canGoForward, forSegment: 1)
            item.view = seg
            self.navControl = seg
            return item
        }
        if itemIdentifier == Self.paneTitleID {
            let item = NSToolbarItem(itemIdentifier: itemIdentifier)
            let label = NSTextField(labelWithString: model.selectedPane.title)
            label.font = .systemFont(ofSize: 13.5, weight: .semibold)
            label.textColor = .labelColor
            label.alignment = .center
            item.view = label
            item.isBordered = false
            self.paneTitleLabel = label
            return item
        }
        return nil
    }

    func toolbarAllowedItemIdentifiers(_ toolbar: NSToolbar) -> [NSToolbarItem.Identifier] {
        [Self.sidebarSpacerID, Self.navButtonsID, Self.paneTitleID, .flexibleSpace]
    }

    func toolbarDefaultItemIdentifiers(_ toolbar: NSToolbar) -> [NSToolbarItem.Identifier] {
        [Self.sidebarSpacerID, Self.navButtonsID, .flexibleSpace, Self.paneTitleID, .flexibleSpace]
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
