import AppKit
import AVFoundation
import SwiftUI

struct GeneralPane: View {
    let model: SettingsModel

    private var keySubtitle: String {
        if model.apiKeyConfigured {
            let sourceLabel = switch model.apiKeySource {
            case "keychain": "Keychain"
            case "env": "Environment"
            default: "Local file"
            }
            return "\(sourceLabel) · \(model.apiKeyMasked ?? "Configured")"
        }
        return "Connect your Gemini API key"
    }

    private var mcpSummary: String {
        if model.connectedMcpCount > 0 {
            return "\(model.connectedMcpCount) live · \(model.activeToolCount) tools"
        }
        if !model.mcpServers.isEmpty {
            return "\(model.mcpServers.count) saved"
        }
        return ""
    }

    private var themeIcon: String {
        switch model.appearanceMode {
        case .system: "desktopcomputer"
        case .dark: "moon.fill"
        case .light: "sun.max.fill"
        }
    }

    var body: some View {
        @Bindable var model = model

        VStack(spacing: SettingsMetrics.cardSpacing) {
            SettingsCard {
                FloatingCardRow(height: SettingsMetrics.heroRowHeight) {
                    ZStack {
                        Circle()
                            .fill(
                                LinearGradient(
                                    colors: [
                                        Color(red: 0.25, green: 0.56, blue: 0.98),
                                        Color(red: 0.50, green: 0.30, blue: 0.92),
                                    ],
                                    startPoint: .topLeading,
                                    endPoint: .bottomTrailing
                                )
                            )
                        Image(systemName: "waveform")
                            .font(.system(size: 16, weight: .semibold))
                            .foregroundStyle(.white)
                    }
                    .frame(width: 38, height: 38)

                    VStack(alignment: .leading, spacing: 2) {
                        Text("Granola Voice")
                            .font(.system(size: 13.5, weight: .semibold))
                        Text(keySubtitle)
                            .font(.system(size: 12))
                            .foregroundStyle(.secondary)
                    }

                    Spacer()

                    NativeActionButton(
                        title: model.apiKeyConfigured ? "Manage" : "Connect Key",
                        controlSize: .regular
                    ) {
                        model.apiKeyError = nil
                        model.isShowingApiKeySheet = true
                    }

                    Image(systemName: "chevron.right")
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(.tertiary)
                }

                SettingsRowDivider()

                PaneLinkRow(icon: "info.circle", title: "About", detail: "v\(model.appVersion)") {
                    model.isShowingAboutSheet = true
                }

                SettingsRowDivider()

                PaneLinkRow(icon: "waveform", title: "Models & Voice", detail: model.voice) {
                    model.selectPane(.voice)
                }

                SettingsRowDivider()

                PaneLinkRow(icon: "keyboard", title: "Keyboard shortcuts", detail: model.shortcutLabel) {
                    model.selectPane(.wakeWord)
                }

                SettingsRowDivider()

                PaneLinkRow(
                    icon: "puzzlepiece.extension",
                    title: "MCP Connections",
                    detail: mcpSummary,
                    externalStyle: true
                ) {
                    model.selectPane(.connections)
                }
            }

            SettingsCard("Appearance") {
                SettingsFlexibleRow(verticalPadding: 12) {
                    Text("Window style")
                        .font(.system(size: 13.5))
                    Spacer()
                    HStack(spacing: 12) {
                        ThemePreviewThumb(
                            title: "Dark",
                            isDark: true,
                            isSelected: model.appearanceMode == .dark,
                            accent: model.accentPreset.color
                        ) {
                            model.appearanceMode = .dark
                        }
                        ThemePreviewThumb(
                            title: "Light",
                            isDark: false,
                            isSelected: model.appearanceMode == .light,
                            accent: model.accentPreset.color
                        ) {
                            model.appearanceMode = .light
                        }
                    }
                }

                SettingsRowDivider()

                SettingsRow {
                    Text("Theme")
                        .font(.system(size: 13.5))
                    Spacer()
                    InlineChoiceMenu(
                        selectionLabel: model.appearanceMode.label,
                        systemImage: themeIcon,
                        options: AppAppearanceMode.allCases.map { mode in
                            (
                                mode,
                                mode.label,
                                mode == .system ? "desktopcomputer" : mode == .dark ? "moon.fill" : "sun.max.fill"
                            )
                        }
                    ) { next in
                        model.appearanceMode = next
                    }
                }

                SettingsRowDivider()

                SettingsRow {
                    Text("Launch at login")
                        .font(.system(size: 13.5))
                    Spacer()
                    Toggle("", isOn: $model.openAtLogin)
                        .labelsHidden()
                        .toggleStyle(.switch)
                        .tint(model.accentPreset.color)
                        .onChange(of: model.openAtLogin) {
                            model.updateSetting("openAtLogin", .bool(model.openAtLogin))
                        }
                }
            }

            SettingsCard {
                SettingsRow {
                    Text("Accent color")
                        .font(.system(size: 13.5))
                    Spacer()
                    HStack(spacing: 8) {
                        ForEach(AccentPreset.allCases) { preset in
                            AccentSwatchButton(
                                color: preset.color,
                                isSelected: model.accentPreset == preset,
                                label: preset.label
                            ) {
                                model.accentPreset = preset
                            }
                        }
                    }
                }

                SettingsRowDivider()

                SettingsRow {
                    Text("Menu bar app")
                        .font(.system(size: 13.5))
                    Spacer()
                    NativeActionButton(title: "Quit Granola", destructive: true) {
                        model.quitApp()
                    }
                }
            }
        }
    }
}

struct VoicePane: View {
    let model: SettingsModel

    private static let voices = ["Fola", "Aoede", "Charon", "Fenrir", "Kore", "Puck"]

    private var modelLabel: String {
        model.model == "gemini-live-1" ? "Gemini Live 1 (Turn-based)" : "Gemini Live Duplex 1"
    }

    var body: some View {
        @Bindable var model = model

        VStack(spacing: SettingsMetrics.cardSpacing) {
            SettingsCard("Gemini Live") {
                SettingsRow {
                    Text("Model")
                        .font(.system(size: 13.5))
                    Spacer()
                    InlineChoiceMenu(
                        selectionLabel: modelLabel,
                        options: [
                            ("gemini-live-duplex-1", "Gemini Live Duplex 1", nil),
                            ("gemini-live-1", "Gemini Live 1 (Turn-based)", nil),
                        ]
                    ) { next in
                        model.model = next
                        model.updateSetting("model", .string(next))
                    }
                }

                SettingsRowDivider()

                SettingsRow {
                    Text("Voice")
                        .font(.system(size: 13.5))
                    Spacer()
                    InlineChoiceMenu(
                        selectionLabel: model.voice == "Fola" ? "Fola (Default)" : model.voice,
                        options: Self.voices.map { v in
                            (v, v == "Fola" ? "Fola (Default)" : v, nil)
                        }
                    ) { next in
                        model.voice = next
                        model.updateSetting("voice", .string(next))
                    }
                }

                SettingsRowDivider()

                SettingsRow {
                    Text("Thinking depth")
                        .font(.system(size: 13.5))
                    Spacer()
                    Picker("", selection: $model.thinkingLevel) {
                        Text("Low").tag("low")
                        Text("Medium").tag("medium")
                        Text("High").tag("high")
                    }
                    .labelsHidden()
                    .pickerStyle(.segmented)
                    .frame(width: 220)
                    .onChange(of: model.thinkingLevel) {
                        model.updateSetting("thinkingLevel", .string(model.thinkingLevel))
                    }
                }
            }

            SettingsCard("Audio Feedback") {
                SettingsRow {
                    Text("Listening & hangup chimes")
                        .font(.system(size: 13.5))
                    Spacer()
                    Toggle("", isOn: $model.soundEffects)
                        .labelsHidden()
                        .toggleStyle(.switch)
                        .tint(model.accentPreset.color)
                        .onChange(of: model.soundEffects) {
                            model.updateSetting("soundEffects", .bool(model.soundEffects))
                        }
                }
            }
        }
    }
}

struct WakeWordPane: View {
    let model: SettingsModel

    private var statusBadge: (String, Color) {
        switch model.wakeWordState {
        case "ready": ("Ready", .green)
        case "paused": ("Paused", .secondary)
        case "downloading": (model.wakeWordPercent.map { "\($0)%" } ?? "Downloading…", .orange)
        case "loading": ("Loading…", .secondary)
        default: ("Unavailable", .orange)
        }
    }

    private var sensitivityPreset: Binding<Double> {
        Binding(
            get: {
                if model.wakeSensitivity <= 0.45 { return 0.35 }
                if model.wakeSensitivity >= 0.65 { return 0.75 }
                return 0.55
            },
            set: { newValue in
                model.wakeSensitivity = newValue
                model.updateSetting("wakeSensitivity", .double(newValue))
            }
        )
    }

    private var idleLabel: String {
        "\(model.idleTimeoutMs / 1000) seconds"
    }

    var body: some View {
        @Bindable var model = model

        VStack(spacing: SettingsMetrics.cardSpacing) {
            SettingsCard("Offline Engine") {
                SettingsRow {
                    Text("“\(model.wakePhrase)” wake word")
                        .font(.system(size: 13.5))
                    Spacer()
                    Toggle("", isOn: $model.wakeWordEnabled)
                        .labelsHidden()
                        .toggleStyle(.switch)
                        .tint(model.accentPreset.color)
                        .onChange(of: model.wakeWordEnabled) {
                            model.updateSetting("wakeWordEnabled", .bool(model.wakeWordEnabled))
                        }
                }

                SettingsRowDivider()

                SettingsRow {
                    Text("Model status")
                        .font(.system(size: 13.5))
                    Spacer()
                    HStack(spacing: 8) {
                        StatusPill(title: statusBadge.0, tint: statusBadge.1)
                        if model.wakeWordState == "unavailable" {
                            NativeActionButton(title: "Download", controlSize: .small) {
                                model.ensureWakeModel()
                            }
                        }
                    }
                }

                SettingsRowDivider()

                SettingsRow {
                    Text("Keyboard shortcut")
                        .font(.system(size: 13.5))
                    Spacer()
                    Text(model.shortcutLabel)
                        .font(.system(size: 12, design: .monospaced))
                        .foregroundStyle(.secondary)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 4)
                        .background(SettingsPalette.rowIconFill, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                }

                SettingsRowDivider()

                SettingsRow {
                    Text("Test wake word")
                        .font(.system(size: 13.5))
                    Spacer()
                    NativeActionButton(title: "Trigger Test") {
                        model.testWakeWord()
                    }
                }
            }

            SettingsCard("Detection") {
                SettingsRow {
                    Text("Sensitivity")
                        .font(.system(size: 13.5))
                    Spacer()
                    Picker("", selection: sensitivityPreset) {
                        Text("Strict").tag(0.35)
                        Text("Balanced").tag(0.55)
                        Text("Sensitive").tag(0.75)
                    }
                    .labelsHidden()
                    .pickerStyle(.segmented)
                    .frame(width: 240)
                }

                SettingsRowDivider()

                SettingsRow {
                    Text("Silence timeout")
                        .font(.system(size: 13.5))
                    Spacer()
                    InlineChoiceMenu(
                        selectionLabel: idleLabel,
                        options: [
                            (15_000, "15 seconds", nil),
                            (25_000, "25 seconds", nil),
                            (45_000, "45 seconds", nil),
                            (60_000, "60 seconds", nil),
                        ]
                    ) { next in
                        model.idleTimeoutMs = next
                        model.updateSetting("idleTimeoutMs", .int(next))
                    }
                }
            }
        }
    }
}

struct ConnectionsPane: View {
    let model: SettingsModel

    private var apiKeyBadge: (String, Color) {
        guard model.apiKeyConfigured else { return ("Missing", .orange) }
        switch model.apiKeySource {
        case "keychain": return ("Keychain", .green)
        case "env": return ("Environment", .blue)
        default: return ("Encrypted file", .green)
        }
    }

    var body: some View {
        VStack(spacing: SettingsMetrics.cardSpacing) {
            SettingsCard("Gemini API") {
                SettingsRow {
                    Text("API Key")
                        .font(.system(size: 13.5))
                    Text(model.apiKeyMasked ?? "Not configured")
                        .font(.system(size: 12, design: .monospaced))
                        .foregroundStyle(.secondary)
                    Spacer()
                    HStack(spacing: 8) {
                        StatusPill(title: apiKeyBadge.0, tint: apiKeyBadge.1)
                        NativeActionButton(title: model.apiKeyConfigured ? "Change…" : "Add Key…") {
                            model.apiKeyError = nil
                            model.isShowingApiKeySheet = true
                        }
                        if model.apiKeyConfigured {
                            NativeActionButton(title: "Remove", destructive: true) {
                                model.clearApiKey()
                            }
                        }
                    }
                }
            }

            SettingsCard("MCP Servers") {
                if model.mcpServers.isEmpty {
                    VStack(spacing: 10) {
                        Image(systemName: "puzzlepiece.extension")
                            .font(.system(size: 26))
                            .foregroundStyle(.secondary)
                        Text("No MCP servers connected")
                            .font(.system(size: 13.5, weight: .semibold))
                        Text("Connect remote MCP servers (OAuth, Streamable HTTP, SSE) or local commands so Granola can read info and take action by voice.")
                            .font(.system(size: 12))
                            .foregroundStyle(.secondary)
                            .multilineTextAlignment(.center)
                            .frame(maxWidth: 380)
                        NativeActionButton(title: "Add MCP Server…", prominent: true) {
                            model.mcpEditorError = nil
                            model.mcpEditorTarget = McpEditorTarget(existing: nil)
                        }
                        .padding(.top, 4)
                    }
                    .frame(maxWidth: .infinity)
                    .padding(24)
                } else {
                    ForEach(Array(model.mcpServers.enumerated()), id: \.element.id) { index, server in
                        if index > 0 {
                            SettingsRowDivider()
                        }
                        McpServerCardRow(model: model, server: server)
                    }
                }
            } trailing: {
                HStack(spacing: 10) {
                    if model.connectedMcpCount > 0 {
                        Text("\(model.connectedMcpCount) live · \(model.activeToolCount) tools")
                            .font(.system(size: 11.5))
                            .foregroundStyle(.secondary)
                    }
                    NativeActionButton(title: "Add", systemImage: "plus", controlSize: .small) {
                        model.mcpEditorError = nil
                        model.mcpEditorTarget = McpEditorTarget(existing: nil)
                    }
                }
            }
        }
    }
}

private struct McpServerCardRow: View {
    let model: SettingsModel
    let server: McpServerStatusDTO

    private var isExpanded: Bool {
        model.expandedServerIDs.contains(server.id)
    }

    private var statusSubtitle: String {
        guard server.config.enabled else { return "Disabled" }
        switch server.state {
        case "connecting": return "Connecting…"
        case "authorizing": return "Waiting for browser sign-in…"
        case "auth_required": return server.error ?? "Sign in required"
        case "error": return server.error ?? "Connection failed"
        case "connected":
            let active = server.tools.filter(\.enabled).count
            return server.tools.isEmpty
                ? "Connected · No tools reported"
                : "Connected · \(active)/\(server.tools.count) tools active"
        default: return "Disconnected"
        }
    }

    private var statusColor: Color {
        guard server.config.enabled else { return .secondary }
        switch server.state {
        case "error": return .red
        case "auth_required": return .orange
        case "authorizing": return .blue
        default: return .secondary
        }
    }

    private var transportLabel: String {
        switch server.config.transport {
        case "stdio": return "Local"
        case "sse": return "SSE"
        default: return "Remote"
        }
    }

    private var endpointText: String {
        if server.config.transport == "stdio" {
            return ([server.config.command ?? ""] + (server.config.args ?? [])).joined(separator: " ")
        }
        return server.config.url ?? ""
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            FloatingCardRow(height: 56) {
                ConnectionDot(state: server.state, enabled: server.config.enabled)

                VStack(alignment: .leading, spacing: 2) {
                    HStack(spacing: 6) {
                        Text(server.config.name)
                            .font(.system(size: 13.5, weight: .semibold))
                        Text(transportLabel)
                            .font(.system(size: 10, weight: .semibold))
                            .foregroundStyle(.secondary)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 2)
                            .background(SettingsPalette.rowIconFill, in: RoundedRectangle(cornerRadius: 4, style: .continuous))
                    }
                    Text(statusSubtitle)
                        .font(.system(size: 12))
                        .foregroundStyle(statusColor)
                        .lineLimit(1)
                }

                Spacer()

                if server.config.enabled && server.state == "auth_required" {
                    NativeActionButton(title: "Sign In…", prominent: true, controlSize: .small) {
                        model.startMcpOAuth(id: server.id)
                    }
                } else if server.config.enabled && server.state == "authorizing" {
                    NativeActionButton(title: "Cancel", controlSize: .small) {
                        model.cancelMcpOAuth(id: server.id)
                    }
                }

                Button {
                    model.refreshMcpServer(id: server.id)
                } label: {
                    Image(systemName: "arrow.clockwise")
                        .font(.system(size: 12, weight: .medium))
                }
                .buttonStyle(.borderless)
                .help("Reconnect and refresh tools")

                Button {
                    model.mcpEditorError = nil
                    model.mcpEditorTarget = McpEditorTarget(existing: server)
                } label: {
                    Image(systemName: "pencil")
                        .font(.system(size: 12, weight: .medium))
                }
                .buttonStyle(.borderless)
                .help("Edit connection")

                Toggle(
                    "",
                    isOn: Binding(
                        get: { server.config.enabled },
                        set: { model.toggleMcpServer(id: server.id, enabled: $0) }
                    )
                )
                .labelsHidden()
                .toggleStyle(.switch)
                .controlSize(.small)
                .tint(model.accentPreset.color)

                Button {
                    if isExpanded {
                        model.expandedServerIDs.remove(server.id)
                    } else {
                        model.expandedServerIDs.insert(server.id)
                    }
                } label: {
                    Image(systemName: isExpanded ? "chevron.up" : "chevron.down")
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(.tertiary)
                }
                .buttonStyle(.borderless)
            }

            if isExpanded {
                SettingsRowDivider()

                VStack(alignment: .leading, spacing: 10) {
                    Text(endpointText)
                        .font(.system(size: 11.5, design: .monospaced))
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                        .truncationMode(.middle)

                    if (server.state == "error" || server.state == "auth_required"), let error = server.error {
                        Text(error)
                            .font(.system(size: 12))
                            .foregroundStyle(server.state == "auth_required" ? Color.orange : Color.red)
                    }

                    if !server.tools.isEmpty {
                        VStack(spacing: 6) {
                            ForEach(server.tools) { tool in
                                HStack(spacing: 12) {
                                    VStack(alignment: .leading, spacing: 2) {
                                        HStack(spacing: 6) {
                                            Text(tool.name)
                                                .font(.system(size: 12, weight: .semibold, design: .monospaced))
                                            StatusPill(
                                                title: tool.readOnlyHint ? "Read-only" : "Action",
                                                tint: tool.readOnlyHint ? .green : .orange
                                            )
                                        }
                                        Text(tool.description)
                                            .font(.system(size: 11.5))
                                            .foregroundStyle(.secondary)
                                            .lineLimit(2)
                                    }
                                    Spacer()
                                    Toggle(
                                        "",
                                        isOn: Binding(
                                            get: { tool.enabled },
                                            set: { model.toggleMcpTool(serverId: server.id, toolName: tool.name, enabled: $0) }
                                        )
                                    )
                                    .labelsHidden()
                                    .toggleStyle(.switch)
                                    .controlSize(.small)
                                    .tint(model.accentPreset.color)
                                    .disabled(!server.config.enabled)
                                }
                                .padding(.horizontal, 12)
                                .padding(.vertical, 10)
                                .background(
                                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                                        .fill(SettingsPalette.rowIconFill)
                                )
                            }
                        }
                    }

                    HStack {
                        Text(
                            server.secretConfigured
                                ? "Credentials: \(server.maskedSecret ?? "Keychain")"
                                : "No auth credentials saved"
                        )
                        .font(.system(size: 11.5))
                        .foregroundStyle(.secondary)

                        Spacer()

                        if server.oauthStatus?.authenticated == true {
                            NativeActionButton(title: "Sign Out", controlSize: .small) {
                                model.signOutMcpOAuth(id: server.id)
                            }
                        }

                        NativeActionButton(title: "Remove", destructive: true, controlSize: .small) {
                            model.pendingDeleteServer = server
                        }
                    }
                    .padding(.top, 2)
                }
                .padding(.horizontal, SettingsMetrics.rowHorizontalPadding)
                .padding(.vertical, 12)
            }
        }
    }
}

struct PrivacyPane: View {
    let model: SettingsModel
    @State private var micStatus: AVAuthorizationStatus = AVCaptureDevice.authorizationStatus(for: .audio)

    private var micBadge: (String, Color) {
        switch micStatus {
        case .authorized: ("Allowed", .green)
        case .notDetermined: ("Not asked yet", .orange)
        case .denied, .restricted: ("Denied", .red)
        @unknown default: ("Unknown", .secondary)
        }
    }

    var body: some View {
        VStack(spacing: SettingsMetrics.cardSpacing) {
            SettingsCard("System Permissions") {
                SettingsRow {
                    Text("Microphone")
                        .font(.system(size: 13.5))
                    Spacer()
                    HStack(spacing: 10) {
                        StatusPill(title: micBadge.0, tint: micBadge.1)
                        NativeActionButton(title: "Open Settings…") {
                            if let url = URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone") {
                                NSWorkspace.shared.open(url)
                            }
                        }
                    }
                }
            }

            SettingsCard("Credential Security") {
                SettingsRow {
                    Text("API Key & MCP secrets")
                        .font(.system(size: 13.5))
                    Spacer()
                    StatusPill(
                        title: model.keychainAvailable ? "macOS Keychain" : "0600 local file",
                        tint: .green
                    )
                }

                SettingsRowDivider()

                SettingsRow {
                    Text("Voice action safety")
                        .font(.system(size: 13.5))
                    Spacer()
                    NativeActionButton(title: "Manage Tools") {
                        model.selectPane(.connections)
                    }
                }
            }
        }
        .onAppear {
            micStatus = AVCaptureDevice.authorizationStatus(for: .audio)
        }
    }
}

struct DevelopersPane: View {
    let model: SettingsModel

    var body: some View {
        @Bindable var model = model

        VStack(spacing: SettingsMetrics.cardSpacing) {
            SettingsCard("Local Sidecar (Optional)") {
                SettingsRow {
                    Text("Granola backend URL")
                        .font(.system(size: 13.5))
                    Spacer()
                    if let health = model.sidecarHealth {
                        StatusPill(
                            title: health.reachable ? "Online" : "Offline",
                            tint: health.reachable ? .green : .secondary
                        )
                    }
                }

                SettingsRowDivider()

                SettingsRow {
                    TextField("http://127.0.0.1:8787", text: $model.backendUrl)
                        .textFieldStyle(.roundedBorder)
                        .font(.system(size: 12.5, design: .monospaced))
                    NativeActionButton(title: model.isCheckingSidecar ? "Testing…" : "Test") {
                        model.checkSidecarHealth()
                    }
                }

                if let health = model.sidecarHealth, !health.reachable, let err = health.error {
                    SettingsRowDivider()
                    SettingsRow {
                        Text(err)
                            .font(.system(size: 12))
                            .foregroundStyle(.secondary)
                    }
                }
            }
        }
    }
}
