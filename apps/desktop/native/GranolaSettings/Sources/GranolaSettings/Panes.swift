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

    var body: some View {
        @Bindable var model = model

        VStack(spacing: 22) {
            // Top hero card (mirrors reference top card: avatar + Manage + stacked icon rows)
            SettingsCard {
                SettingsRow(verticalPadding: 13) {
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

                    SubtleActionButton(title: model.apiKeyConfigured ? "Manage" : "Connect Key") {
                        model.apiKeyError = nil
                        model.isShowingApiKeySheet = true
                    }

                    Image(systemName: "chevron.right")
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(.tertiary)
                }

                SettingsRowDivider(leadingInset: 16)

                PaneLinkRow(icon: "info.circle", title: "About", detail: "v\(model.appVersion)") {
                    model.isShowingAboutSheet = true
                }

                SettingsRowDivider(leadingInset: 16)

                PaneLinkRow(icon: "waveform", title: "Models & Voice", detail: model.voice) {
                    model.selectPane(.voice)
                }

                SettingsRowDivider(leadingInset: 16)

                PaneLinkRow(icon: "keyboard", title: "Keyboard shortcuts", detail: model.shortcutLabel) {
                    model.selectPane(.wakeWord)
                }

                SettingsRowDivider(leadingInset: 16)

                PaneLinkRow(
                    icon: "puzzlepiece.extension",
                    title: "MCP Connections",
                    detail: mcpSummary,
                    externalStyle: true
                ) {
                    model.selectPane(.connections)
                }
            }

            // Appearance card (mirrors reference mini window thumbnails + Theme popup)
            SettingsCard("Appearance") {
                SettingsRow(verticalPadding: 14) {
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

                SettingsRowDivider(leadingInset: 16)

                SettingsRow {
                    Text("Theme")
                        .font(.system(size: 13.5))
                    Spacer()
                    Picker("", selection: $model.appearanceMode) {
                        ForEach(AppAppearanceMode.allCases) { mode in
                            Label(mode.label, systemImage: mode == .system ? "desktopcomputer" : mode == .dark ? "moon.fill" : "sun.max.fill")
                                .tag(mode)
                        }
                    }
                    .labelsHidden()
                    .pickerStyle(.menu)
                    .frame(width: 120)
                }

                SettingsRowDivider(leadingInset: 16)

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

            // Accent color & app controls card (mirrors reference Window color swatches + toggle)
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

                SettingsRowDivider(leadingInset: 16)

                SettingsRow {
                    Text("Menu bar app")
                        .font(.system(size: 13.5))
                    Spacer()
                    SubtleActionButton(title: "Quit Granola", destructive: true) {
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

    var body: some View {
        @Bindable var model = model

        VStack(spacing: 22) {
            SettingsCard("Gemini Live") {
                SettingsRow {
                    Text("Model")
                        .font(.system(size: 13.5))
                    Spacer()
                    Picker("", selection: $model.model) {
                        Text("Gemini Live Duplex 1").tag("gemini-live-duplex-1")
                        Text("Gemini Live 1 (Turn-based)").tag("gemini-live-1")
                    }
                    .labelsHidden()
                    .pickerStyle(.menu)
                    .frame(width: 220)
                    .onChange(of: model.model) {
                        model.updateSetting("model", .string(model.model))
                    }
                }

                SettingsRowDivider(leadingInset: 16)

                SettingsRow {
                    Text("Voice")
                        .font(.system(size: 13.5))
                    Spacer()
                    Picker("", selection: $model.voice) {
                        ForEach(Self.voices, id: \.self) { voiceName in
                            Text(voiceName == "Fola" ? "Fola (Default)" : voiceName).tag(voiceName)
                        }
                    }
                    .labelsHidden()
                    .pickerStyle(.menu)
                    .frame(width: 160)
                    .onChange(of: model.voice) {
                        model.updateSetting("voice", .string(model.voice))
                    }
                }

                SettingsRowDivider(leadingInset: 16)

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
                    VStack(alignment: .leading, spacing: 2) {
                        Text("Listening & hangup chimes")
                            .font(.system(size: 13.5))
                        Text("Play subtle tones when a conversation opens or closes.")
                            .font(.system(size: 12))
                            .foregroundStyle(.secondary)
                    }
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

    var body: some View {
        @Bindable var model = model

        VStack(spacing: 22) {
            SettingsCard("Offline Engine") {
                SettingsRow {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("“\(model.wakePhrase)” wake word")
                            .font(.system(size: 13.5))
                        Text("Runs locally with sherpa-onnx (~1% CPU).")
                            .font(.system(size: 12))
                            .foregroundStyle(.secondary)
                    }
                    Spacer()
                    Toggle("", isOn: $model.wakeWordEnabled)
                        .labelsHidden()
                        .toggleStyle(.switch)
                        .tint(model.accentPreset.color)
                        .onChange(of: model.wakeWordEnabled) {
                            model.updateSetting("wakeWordEnabled", .bool(model.wakeWordEnabled))
                        }
                }

                SettingsRowDivider(leadingInset: 16)

                SettingsRow {
                    Text("Model status")
                        .font(.system(size: 13.5))
                    Spacer()
                    HStack(spacing: 8) {
                        StatusPill(title: statusBadge.0, tint: statusBadge.1)
                        if model.wakeWordState == "unavailable" {
                            SubtleActionButton(title: "Download") {
                                model.ensureWakeModel()
                            }
                        }
                    }
                }

                SettingsRowDivider(leadingInset: 16)

                SettingsRow {
                    Text("Keyboard shortcut")
                        .font(.system(size: 13.5))
                    Spacer()
                    Text(model.shortcutLabel)
                        .font(.system(size: 12, design: .monospaced))
                        .foregroundStyle(.secondary)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 3)
                        .background(SettingsPalette.controlFill, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                }

                SettingsRowDivider(leadingInset: 16)

                SettingsRow {
                    Text("Test wake word")
                        .font(.system(size: 13.5))
                    Spacer()
                    SubtleActionButton(title: "Trigger Test") {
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

                SettingsRowDivider(leadingInset: 16)

                SettingsRow {
                    Text("Silence timeout")
                        .font(.system(size: 13.5))
                    Spacer()
                    Picker("", selection: $model.idleTimeoutMs) {
                        Text("15 seconds").tag(15_000)
                        Text("25 seconds").tag(25_000)
                        Text("45 seconds").tag(45_000)
                        Text("60 seconds").tag(60_000)
                    }
                    .labelsHidden()
                    .pickerStyle(.menu)
                    .frame(width: 140)
                    .onChange(of: model.idleTimeoutMs) {
                        model.updateSetting("idleTimeoutMs", .int(model.idleTimeoutMs))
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
        VStack(spacing: 22) {
            SettingsCard("Gemini API") {
                SettingsRow {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("API Key")
                            .font(.system(size: 13.5))
                        Text(model.apiKeyMasked ?? "Not configured")
                            .font(.system(size: 12, design: .monospaced))
                            .foregroundStyle(.secondary)
                    }
                    Spacer()
                    HStack(spacing: 8) {
                        StatusPill(title: apiKeyBadge.0, tint: apiKeyBadge.1)
                        SubtleActionButton(title: model.apiKeyConfigured ? "Change…" : "Add Key…") {
                            model.apiKeyError = nil
                            model.isShowingApiKeySheet = true
                        }
                        if model.apiKeyConfigured {
                            SubtleActionButton(title: "Remove", destructive: true) {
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
                        Text("Connect your email client, calendar, or any HTTP / local command MCP server so Granola can read info and take action by voice.")
                            .font(.system(size: 12))
                            .foregroundStyle(.secondary)
                            .multilineTextAlignment(.center)
                            .frame(maxWidth: 380)
                        SubtleActionButton(title: "Add MCP Server…") {
                            model.mcpEditorError = nil
                            model.mcpEditorTarget = McpEditorTarget(existing: nil)
                        }
                        .padding(.top, 2)
                    }
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 24)
                    .padding(.horizontal, 16)
                } else {
                    ForEach(Array(model.mcpServers.enumerated()), id: \.element.id) { index, server in
                        if index > 0 {
                            SettingsRowDivider(leadingInset: 16)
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
                    SubtleActionButton(title: "+ Add") {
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
        case "error": return server.error ?? "Connection failed"
        case "connected":
            let active = server.tools.filter(\.enabled).count
            return server.tools.isEmpty
                ? "Connected · No tools reported"
                : "Connected · \(active)/\(server.tools.count) tools active"
        default: return "Disconnected"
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
            HStack(spacing: 12) {
                ConnectionDot(state: server.state, enabled: server.config.enabled)

                VStack(alignment: .leading, spacing: 2) {
                    HStack(spacing: 6) {
                        Text(server.config.name)
                            .font(.system(size: 13.5, weight: .semibold))
                        Text(server.config.transport == "stdio" ? "Local" : "HTTP")
                            .font(.system(size: 10, weight: .semibold))
                            .foregroundStyle(.secondary)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 1.5)
                            .background(SettingsPalette.controlFill, in: RoundedRectangle(cornerRadius: 4, style: .continuous))
                    }
                    Text(statusSubtitle)
                        .font(.system(size: 12))
                        .foregroundStyle(server.state == "error" && server.config.enabled ? Color.red : .secondary)
                        .lineLimit(1)
                }

                Spacer()

                Button {
                    model.refreshMcpServer(id: server.id)
                } label: {
                    Image(systemName: "arrow.clockwise")
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(.secondary)
                        .frame(width: 24, height: 24)
                }
                .buttonStyle(.plain)
                .help("Reconnect and refresh tools")

                Button {
                    model.mcpEditorError = nil
                    model.mcpEditorTarget = McpEditorTarget(existing: server)
                } label: {
                    Image(systemName: "pencil")
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(.secondary)
                        .frame(width: 24, height: 24)
                }
                .buttonStyle(.plain)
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
                        .frame(width: 22, height: 24)
                }
                .buttonStyle(.plain)
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 12)

            if isExpanded {
                SettingsRowDivider(leadingInset: 36)

                VStack(alignment: .leading, spacing: 10) {
                    Text(endpointText)
                        .font(.system(size: 11.5, design: .monospaced))
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                        .truncationMode(.middle)

                    if server.state == "error", let error = server.error {
                        Text(error)
                            .font(.system(size: 12))
                            .foregroundStyle(.red)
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
                                .padding(.vertical, 8)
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

                        Button("Remove Server", role: .destructive) {
                            model.pendingDeleteServer = server
                        }
                        .buttonStyle(.plain)
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(.red)
                    }
                    .padding(.top, 2)
                }
                .padding(.horizontal, 16)
                .padding(.leading, 20)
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
        VStack(spacing: 22) {
            SettingsCard("System Permissions") {
                SettingsRow {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("Microphone")
                            .font(.system(size: 13.5))
                        Text("Used for local wake-word spotting and full-duplex voice conversations.")
                            .font(.system(size: 12))
                            .foregroundStyle(.secondary)
                    }
                    Spacer()
                    HStack(spacing: 10) {
                        StatusPill(title: micBadge.0, tint: micBadge.1)
                        SubtleActionButton(title: "Open Settings…") {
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

                SettingsRowDivider(leadingInset: 16)

                SettingsRow {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("Voice action safety")
                            .font(.system(size: 13.5))
                        Text("Toggle individual MCP tools in Connections to limit what Granola can run.")
                            .font(.system(size: 12))
                            .foregroundStyle(.secondary)
                    }
                    Spacer()
                    SubtleActionButton(title: "Manage") {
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

        VStack(spacing: 22) {
            SettingsCard("Local Sidecar (Optional)") {
                SettingsRow {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("Granola backend URL")
                            .font(.system(size: 13.5))
                        Text("Optional backend for memory and confirmation-gated tools.")
                            .font(.system(size: 12))
                            .foregroundStyle(.secondary)
                    }
                    Spacer()
                    if let health = model.sidecarHealth {
                        StatusPill(
                            title: health.reachable ? "Online" : "Offline",
                            tint: health.reachable ? .green : .secondary
                        )
                    }
                }

                SettingsRowDivider(leadingInset: 16)

                SettingsRow {
                    TextField("http://127.0.0.1:8787", text: $model.backendUrl)
                        .textFieldStyle(.roundedBorder)
                        .font(.system(size: 12.5, design: .monospaced))
                    SubtleActionButton(title: model.isCheckingSidecar ? "Testing…" : "Test") {
                        model.checkSidecarHealth()
                    }
                }

                if let health = model.sidecarHealth, !health.reachable, let err = health.error {
                    SettingsRowDivider(leadingInset: 16)
                    SettingsRow(verticalPadding: 8) {
                        Text(err)
                            .font(.system(size: 11.5))
                            .foregroundStyle(.secondary)
                    }
                }
            }
        }
    }
}
