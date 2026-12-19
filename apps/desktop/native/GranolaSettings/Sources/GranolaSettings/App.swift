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

/// Full-bleed AppKit `NSVisualEffectView` using `.hudWindow` in dark mode (neutral cool frost,
/// no warm/red wallpaper tinting like `.sidebar`) and `.popover` in light mode.
private struct SidebarVibrancyView: NSViewRepresentable {
    var isDark: Bool

    func makeNSView(context: Context) -> NSVisualEffectView {
        let view = NSVisualEffectView()
        view.material = isDark ? .hudWindow : .popover
        view.blendingMode = .behindWindow
        view.state = .active
        view.isEmphasized = true
        view.appearance = NSAppearance(named: isDark ? .darkAqua : .aqua)
        return view
    }

    func updateNSView(_ nsView: NSVisualEffectView, context: Context) {
        nsView.material = isDark ? .hudWindow : .popover
        nsView.blendingMode = .behindWindow
        nsView.state = .active
        nsView.isEmphasized = true
        nsView.appearance = NSAppearance(named: isDark ? .darkAqua : .aqua)
    }
}

/// Full-bleed edge-to-edge frosted sidebar paired with a unified 52pt titlebar.
/// The Liquid Glass `< | >` capsule and centered pane title live inside the
/// main panel's own coordinate space so `< | >` always sits outside the sidebar
/// and the title is always dead-center over the main panel at every window width.
struct SettingsRootView: View {
    static let sidebarWidth: CGFloat = 224
    static let titlebarHeight: CGFloat = 52

    @Environment(\.colorScheme) private var colorScheme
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
            // Full-bleed edge-to-edge neutral frosted sidebar flush against window edges & divider.
            ZStack(alignment: .topLeading) {
                SidebarVibrancyView(isDark: colorScheme == .dark)

                // Cool neutral veil that keeps behind-window blur while making the sidebar darker and more opaque.
                if colorScheme == .dark {
                    Color(nsColor: NSColor(srgbRed: 0.085, green: 0.085, blue: 0.095, alpha: 0.66))
                        .allowsHitTesting(false)
                }

                VStack(alignment: .leading, spacing: 0) {
                    // Exact clearance matching the 52pt unified toolbar so traffic lights sit evenly above Search.
                    Spacer()
                        .frame(height: Self.titlebarHeight)

                    // Rounded Search capsule aligned edge-for-edge with sidebar rows below.
                    HStack(spacing: 7) {
                        Image(systemName: "magnifyingglass")
                            .font(.system(size: 13, weight: .regular))
                            .foregroundStyle(.secondary)
                        TextField("Search", text: $model.searchText)
                            .textFieldStyle(.plain)
                            .font(.system(size: 13.5, weight: .regular))
                        if !model.searchText.isEmpty {
                            Button {
                                model.searchText = ""
                            } label: {
                                Image(systemName: "xmark.circle.fill")
                                    .font(.system(size: 13))
                                    .foregroundStyle(.tertiary)
                            }
                            .buttonStyle(.plain)
                        }
                    }
                    .padding(.horizontal, 10)
                    .frame(height: SettingsMetrics.controlHeight)
                    .background(
                        Color(nsColor: NSColor(name: nil) { appearance in
                            appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
                                ? NSColor.black.withAlphaComponent(0.32)
                                : NSColor.black.withAlphaComponent(0.06)
                        }),
                        in: RoundedRectangle(cornerRadius: SettingsMetrics.controlCornerRadius, style: .continuous)
                    )
                    .padding(.horizontal, 8)
                    .padding(.bottom, 10)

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
                                    .font(.system(size: 12, weight: .regular))
                                    .foregroundStyle(.secondary.opacity(0.85))
                                    .padding(.horizontal, 6)
                                    .padding(.top, 14)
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
                        .padding(.horizontal, 8)
                        .padding(.bottom, 12)
                    }
                }
            }
            .frame(width: Self.sidebarWidth)
            .ignoresSafeArea(.container, edges: [.top, .bottom])

            // Ultra-subtle hairline separator flush between sidebar and main panel.
            Rectangle()
                .fill(SettingsPalette.cardBorder)
                .frame(width: 0.5)
                .ignoresSafeArea(.container, edges: [.top, .bottom])

            // Detail pane scrolling cleanly beneath the unified 52pt titlebar with a soft
            // top progressive blur & fade behind the pane title.
            ZStack(alignment: .top) {
                ScrollView(.vertical, showsIndicators: false) {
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
                    .padding(.top, Self.titlebarHeight + 12)
                    .padding(.bottom, 28)
                    .frame(maxWidth: .infinity)
                }
                .scrollEdgeEffectStyle(.soft, for: .top)

                MainPanelHeader(model: model)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(SettingsPalette.windowBackground)
            .ignoresSafeArea(.container, edges: [.top, .bottom])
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

/// Draggable empty titlebar region so clicking/dragging the main panel header moves the window.
private struct WindowDragRegion: NSViewRepresentable {
    func makeNSView(context: Context) -> NSView {
        DraggableView()
    }

    func updateNSView(_ nsView: NSView, context: Context) {}

    private final class DraggableView: NSView {
        override var mouseDownCanMoveWindow: Bool { true }
    }
}

/// Pure SwiftUI title centered strictly inside the main panel's 52pt titlebar band,
/// backed by Apple's native material blur + soft vertical fade so scrolled content dissolves cleanly behind it.
private struct MainPanelHeader: View {
    let model: SettingsModel

    var body: some View {
        ZStack(alignment: .top) {
            Rectangle()
                .fill(.ultraThinMaterial)
                .mask(
                    LinearGradient(
                        stops: [
                            .init(color: .black, location: 0.0),
                            .init(color: .black, location: 0.52),
                            .init(color: .clear, location: 1.0),
                        ],
                        startPoint: .top,
                        endPoint: .bottom
                    )
                )
                .overlay(
                    LinearGradient(
                        stops: [
                            .init(color: SettingsPalette.windowBackground.opacity(0.92), location: 0.0),
                            .init(color: SettingsPalette.windowBackground.opacity(0.68), location: 0.55),
                            .init(color: SettingsPalette.windowBackground.opacity(0.0), location: 1.0),
                        ],
                        startPoint: .top,
                        endPoint: .bottom
                    )
                )
                .frame(height: SettingsRootView.titlebarHeight + 22)
                .allowsHitTesting(false)

            ZStack {
                WindowDragRegion()

                Text(model.selectedPane.title)
                    .font(.system(size: 14, weight: .regular))
                    .foregroundStyle(.primary)
                    .lineLimit(1)
                    .allowsHitTesting(false)
                    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .center)
            }
            .frame(height: SettingsRootView.titlebarHeight)
        }
    }
}

private struct SidebarRowButtonStyle: ButtonStyle {
    let isSelected: Bool

    func makeBody(configuration: Configuration) -> some View {
        SidebarRowButtonBody(configuration: configuration, isSelected: isSelected)
    }
}

private struct SidebarRowButtonBody: View {
    let configuration: ButtonStyle.Configuration
    let isSelected: Bool
    @State private var isHovering = false

    private var fillColor: Color {
        if isSelected {
            return SettingsPalette.sidebarSelection
        }
        if configuration.isPressed {
            return SettingsPalette.rowPressedFill
        }
        if isHovering {
            return SettingsPalette.rowHoverFill
        }
        return .clear
    }

    var body: some View {
        configuration.label
            .padding(.horizontal, 7)
            .frame(height: SettingsMetrics.controlHeight)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(
                RoundedRectangle(cornerRadius: SettingsMetrics.controlCornerRadius, style: .continuous)
                    .fill(fillColor)
            )
            .contentShape(RoundedRectangle(cornerRadius: SettingsMetrics.controlCornerRadius, style: .continuous))
            .animation(.easeOut(duration: 0.12), value: configuration.isPressed)
            .animation(.easeOut(duration: 0.14), value: isHovering)
            .onHover { isHovering = $0 }
    }
}

private struct SidebarButtonRow: View {
    let pane: SettingsPane
    let isSelected: Bool
    let badgeCount: Int
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(spacing: 7) {
                SettingsIconBadge(systemImage: pane.systemImage, colors: pane.badgeGradient, size: 20)
                Text(pane.title)
                    .font(.system(size: 13.5, weight: .regular))
                    .foregroundStyle(.primary.opacity(isSelected ? 1.0 : 0.88))
                    .lineLimit(1)
                    .fixedSize(horizontal: true, vertical: false)
                Spacer(minLength: 4)
                if badgeCount > 0 {
                    Text("\(badgeCount)")
                        .font(.system(size: 11, weight: .regular))
                        .foregroundStyle(.secondary)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .frame(minWidth: 18)
                        .background(.quaternary.opacity(0.7), in: Capsule())
                }
            }
        }
        .buttonStyle(SidebarRowButtonStyle(isSelected: isSelected))
    }
}

private struct AboutSheet: View {
    let version: String
    let shortcut: String
    let onClose: () -> Void

    var body: some View {
        VStack(spacing: 14) {
            GranolaOrbView(size: 64)
            Text("Granola")
                .font(.system(size: 20, weight: .regular))
            Text("Version \(version) · Shortcut \(shortcut)")
                .font(.system(size: 13, weight: .regular))
                .foregroundStyle(.secondary)
            Text("Open-source full-duplex Gemini Live voice assistant for your macOS menu bar, with offline wake word and MCP tool connections.")
                .font(.system(size: 13, weight: .regular))
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
                .frame(maxWidth: 320)
            NativeActionButton(title: "Done", prominent: true, height: SettingsMetrics.controlHeight, action: onClose)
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
    private var navControl: NSSegmentedControl?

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

    private func setupMainMenu() {
        let mainMenu = NSMenu()

        // App menu (Quit, Close shortcuts)
        let appMenuItem = NSMenuItem()
        let appMenu = NSMenu(title: "Granola")
        appMenu.addItem(
            withTitle: "Quit Granola",
            action: #selector(handleQuitMenuItem),
            keyEquivalent: "q"
        )
        appMenuItem.submenu = appMenu
        mainMenu.addItem(appMenuItem)

        // Edit menu — required on macOS for Cmd+V/C/X/A/Z in text fields inside standalone NSApplication apps.
        let editMenuItem = NSMenuItem()
        let editMenu = NSMenu(title: "Edit")
        editMenu.addItem(withTitle: "Undo", action: Selector(("undo:")), keyEquivalent: "z")
        let redoItem = NSMenuItem(title: "Redo", action: Selector(("redo:")), keyEquivalent: "z")
        redoItem.keyEquivalentModifierMask = [.command, .shift]
        editMenu.addItem(redoItem)
        editMenu.addItem(NSMenuItem.separator())
        editMenu.addItem(withTitle: "Cut", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        editMenu.addItem(withTitle: "Copy", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        editMenu.addItem(withTitle: "Paste", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        editMenu.addItem(withTitle: "Select All", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        editMenuItem.submenu = editMenu
        mainMenu.addItem(editMenuItem)

        // Window menu (Cmd+W / Cmd+M)
        let windowMenuItem = NSMenuItem()
        let windowMenu = NSMenu(title: "Window")
        windowMenu.addItem(withTitle: "Close Window", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
        windowMenu.addItem(withTitle: "Minimize", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
        windowMenuItem.submenu = windowMenu
        mainMenu.addItem(windowMenuItem)

        NSApp.mainMenu = mainMenu
    }

    @objc private func handleQuitMenuItem() {
        model.quitApp()
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        let args = CommandLine.arguments
        loadAppIcon()
        setupMainMenu()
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
        // Keep an empty unified macOS 26 NSToolbar so traffic lights stay centered in the
        // 52pt header bar above Search while `< | >` and the centered pane title render
        // inside the main panel's exact coordinate space.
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

        model.onNavigationStateChange = { [weak self] in
            self?.syncToolbarNavState()
        }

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

    private func syncToolbarNavState() {
        navControl?.setEnabled(model.canGoBack, forSegment: 0)
        navControl?.setEnabled(model.canGoForward, forSegment: 1)
    }

    @objc private func handleNavSegment(_ sender: NSSegmentedControl) {
        if sender.selectedSegment == 0 {
            model.goBack()
        } else if sender.selectedSegment == 1 {
            model.goForward()
        }
        syncToolbarNavState()
    }

    func toolbar(
        _ toolbar: NSToolbar,
        itemForItemIdentifier itemIdentifier: NSToolbarItem.Identifier,
        willBeInsertedIntoToolbar flag: Bool
    ) -> NSToolbarItem? {
        if itemIdentifier == Self.sidebarSpacerID {
            let item = NSToolbarItem(itemIdentifier: itemIdentifier)
            let spacer = NSView(frame: NSRect(x: 0, y: 0, width: 130, height: 1))
            spacer.translatesAutoresizingMaskIntoConstraints = false
            spacer.widthAnchor.constraint(equalToConstant: 130).isActive = true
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
        return nil
    }

    func toolbarAllowedItemIdentifiers(_ toolbar: NSToolbar) -> [NSToolbarItem.Identifier] {
        [Self.sidebarSpacerID, Self.navButtonsID]
    }

    func toolbarDefaultItemIdentifiers(_ toolbar: NSToolbar) -> [NSToolbarItem.Identifier] {
        [Self.sidebarSpacerID, Self.navButtonsID]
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
