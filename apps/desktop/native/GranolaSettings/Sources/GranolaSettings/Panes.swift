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
        return "Add your Gemini API key to start talking"
    }

    private var mcpSummary: String {
        if model.connectedMcpCount > 0 {
            return "\(model.connectedMcpCount) live · \(model.activeToolCount) tools"
        }
        if !model.mcpServers.isEmpty {
            return "\(model.mcpServers.count) saved"
        }
        return "None"
    }

    var body: some View {
        @Bindable var model = model

        Form {
            Section {
                HStack(spacing: 14) {
                    SettingsIconBadge(
                        systemImage: "waveform",
                        colors: [Color(red: 0.25, green: 0.56, blue: 0.98), Color(red: 0.44, green: 0.30, blue: 0.92)],
                        size: 40
                    )

                    VStack(alignment: .leading, spacing: 2) {
                        Text("Granola Voice")
                            .font(.headline)
                        Text(keySubtitle)
                            .font(.callout)
                            .foregroundStyle(.secondary)
                    }

                    Spacer()

                    Button(model.apiKeyConfigured ? "Manage" : "Connect Key…") {
                        model.apiKeyError = nil
                        model.isShowingApiKeySheet = true
                    }
                    .controlSize(.regular)
                }
                .padding(.vertical, 4)

                PaneLinkRow(
                    icon: "waveform",
                    title: "Models & Voice",
                    detail: model.voice
                ) {
                    model.selectPane(.voice)
                }

                PaneLinkRow(
                    icon: "ear.and.waveform",
                    title: "Wake Word",
                    detail: model.wakeWordEnabled ? model.wakePhrase : "Paused"
                ) {
                    model.selectPane(.wakeWord)
                }

                PaneLinkRow(
                    icon: "puzzlepiece.extension",
                    title: "MCP Connections",
                    detail: mcpSummary
                ) {
                    model.selectPane(.connections)
                }

                PaneLinkRow(
                    icon: "hand.raised",
                    title: "Privacy & Permissions"
                ) {
                    model.selectPane(.privacy)
                }
            }

            Section("Preferences") {
                LabeledContent("Global shortcut") {
                    Text(model.shortcutLabel)
                        .font(.system(.callout, design: .monospaced))
                        .foregroundStyle(.secondary)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 2)
                        .background(.quaternary.opacity(0.6), in: RoundedRectangle(cornerRadius: 5, style: .continuous))
                }

                Toggle("Launch at login", isOn: $model.openAtLogin)
                    .onChange(of: model.openAtLogin) {
                        model.updateSetting("openAtLogin", .bool(model.openAtLogin))
                    }

                LabeledContent("Version") {
                    Text(model.appVersion)
                        .foregroundStyle(.secondary)
                }
            }

            Section {
                HStack {
                    Text("Keep Granola running in your menu bar for hands-free voice.")
                        .font(.callout)
                        .foregroundStyle(.secondary)
                    Spacer()
                    Button("Quit Granola", role: .destructive) {
                        model.quitApp()
                    }
                }
            }
        }
        .formStyle(.grouped)
        .scrollContentBackground(.hidden)
    }
}

struct VoicePane: View {
    let model: SettingsModel

    private static let voices = ["Fola", "Aoede", "Charon", "Fenrir", "Kore", "Puck"]

    var body: some View {
        @Bindable var model = model

        Form {
            Section("Gemini Live") {
                Picker("Model", selection: $model.model) {
                    Text("Gemini Live Duplex 1").tag("gemini-live-duplex-1")
                    Text("Gemini Live 1 (Turn-based)").tag("gemini-live-1")
                }
                .onChange(of: model.model) {
                    model.updateSetting("model", .string(model.model))
                }

                Picker("Voice", selection: $model.voice) {
                    ForEach(Self.voices, id: \.self) { voiceName in
                        Text(voiceName == "Fola" ? "Fola (Default)" : voiceName).tag(voiceName)
                    }
                }
                .onChange(of: model.voice) {
                    model.updateSetting("voice", .string(model.voice))
                }

                Picker("Thinking depth", selection: $model.thinkingLevel) {
                    Text("Low").tag("low")
                    Text("Medium").tag("medium")
                    Text("High").tag("high")
                }
                .pickerStyle(.segmented)
                .onChange(of: model.thinkingLevel) {
                    model.updateSetting("thinkingLevel", .string(model.thinkingLevel))
                }
            }

            Section("Audio") {
                Toggle("Listening & hangup chimes", isOn: $model.soundEffects)
                    .onChange(of: model.soundEffects) {
                        model.updateSetting("soundEffects", .bool(model.soundEffects))
                    }
            }
        }
        .formStyle(.grouped)
        .scrollContentBackground(.hidden)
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

        Form {
            Section("Offline Engine") {
                Toggle("“\(model.wakePhrase)” wake word", isOn: $model.wakeWordEnabled)
                    .onChange(of: model.wakeWordEnabled) {
                        model.updateSetting("wakeWordEnabled", .bool(model.wakeWordEnabled))
                    }

                LabeledContent("Model status") {
                    HStack(spacing: 8) {
                        StatusPill(title: statusBadge.0, tint: statusBadge.1)
                        if model.wakeWordState == "unavailable" {
                            Button("Download") {
                                model.ensureWakeModel()
                            }
                            .controlSize(.small)
                        }
                    }
                }

                LabeledContent("Test detection") {
                    Button("Trigger Test Wake") {
                        model.testWakeWord()
                    }
                }
            }

            Section("Detection") {
                Picker("Sensitivity", selection: sensitivityPreset) {
                    Text("Strict").tag(0.35)
                    Text("Balanced").tag(0.55)
                    Text("Sensitive").tag(0.75)
                }
                .pickerStyle(.segmented)

                Picker("Silence timeout", selection: $model.idleTimeoutMs) {
                    Text("15 seconds").tag(15_000)
                    Text("25 seconds").tag(25_000)
                    Text("45 seconds").tag(45_000)
                    Text("60 seconds").tag(60_000)
                }
                .onChange(of: model.idleTimeoutMs) {
                    model.updateSetting("idleTimeoutMs", .int(model.idleTimeoutMs))
                }
            }
        }
        .formStyle(.grouped)
        .scrollContentBackground(.hidden)
    }
}

struct ConnectionsPane: View {
    let model: SettingsModel
    @State private var isSidecarExpanded = false

    private var apiKeyBadge: (String, Color) {
        guard model.apiKeyConfigured else { return ("Missing", .orange) }
        switch model.apiKeySource {
        case "keychain": return ("Keychain", .green)
        case "env": return ("Environment", .blue)
        default: return ("Encrypted file", .green)
        }
    }

    var body: some View {
        @Bindable var model = model

        Form {
            Section("Gemini API") {
                LabeledContent {
                    HStack(spacing: 8) {
                        StatusPill(title: apiKeyBadge.0, tint: apiKeyBadge.1)
                        Button(model.apiKeyConfigured ? "Change…" : "Add Key…") {
                            model.apiKeyError = nil
                            model.isShowingApiKeySheet = true
                        }
                        if model.apiKeyConfigured {
                            Button("Remove", role: .destructive) {
                                model.clearApiKey()
                            }
                        }
                    }
                } label: {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("API Key")
                        Text(model.apiKeyMasked ?? "Not configured")
                            .font(.system(.callout, design: .monospaced))
                            .foregroundStyle(.secondary)
                    }
                }
            }

            Section {
                if model.mcpServers.isEmpty {
                    VStack(spacing: 8) {
                        Image(systemName: "puzzlepiece.extension")
                            .font(.system(size: 24))
                            .foregroundStyle(.secondary)
                        Text("No MCP servers connected")
                            .font(.headline)
                        Text("Connect your email client, calendar, or any HTTP / local command MCP server so Granola can read data and take action by voice.")
                            .font(.callout)
                            .foregroundStyle(.secondary)
                            .multilineTextAlignment(.center)
                            .frame(maxWidth: 380)
                        Button("Add MCP Server…") {
                            model.mcpEditorError = nil
                            model.mcpEditorTarget = McpEditorTarget(existing: nil)
                        }
                        .padding(.top, 2)
                    }
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 14)
                } else {
                    ForEach(model.mcpServers) { server in
                        McpServerSectionRow(model: model, server: server)
                    }
                }
            } header: {
                HStack {
                    Text("MCP Servers")
                    Spacer()
                    if model.connectedMcpCount > 0 {
                        Text("\(model.connectedMcpCount) live · \(model.activeToolCount) tools")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                    Button {
                        model.mcpEditorError = nil
                        model.mcpEditorTarget = McpEditorTarget(existing: nil)
                    } label: {
                        Label("Add Server", systemImage: "plus")
                            .font(.callout)
                    }
                    .buttonStyle(.borderless)
                }
            }

            Section("Advanced") {
                DisclosureGroup("Local Sidecar (Optional)", isExpanded: $isSidecarExpanded) {
                    VStack(alignment: .leading, spacing: 8) {
                        Text("Optional Granola backend for long-term memory and confirmation-gated workflows.")
                            .font(.callout)
                            .foregroundStyle(.secondary)

                        HStack(spacing: 8) {
                            TextField("http://127.0.0.1:8787", text: $model.backendUrl)
                                .textFieldStyle(.roundedBorder)
                                .font(.system(.callout, design: .monospaced))
                            Button(model.isCheckingSidecar ? "Testing…" : "Test") {
                                model.checkSidecarHealth()
                            }
                            .disabled(model.isCheckingSidecar)
                        }

                        if let health = model.sidecarHealth {
                            HStack(spacing: 6) {
                                StatusPill(
                                    title: health.reachable ? "Online" : "Offline",
                                    tint: health.reachable ? .green : .secondary
                                )
                                Text(health.reachable ? (health.model ?? "Connected") : (health.error ?? "Not reachable"))
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                                    .lineLimit(1)
                            }
                        }
                    }
                    .padding(.vertical, 4)
                }
            }
        }
        .formStyle(.grouped)
        .scrollContentBackground(.hidden)
    }
}

private struct McpServerSectionRow: View {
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
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 10) {
                ConnectionDot(state: server.state, enabled: server.config.enabled)

                VStack(alignment: .leading, spacing: 2) {
                    HStack(spacing: 6) {
                        Text(server.config.name)
                            .font(.headline)
                        Text(server.config.transport == "stdio" ? "Local" : "HTTP")
                            .font(.system(size: 10, weight: .semibold))
                            .foregroundStyle(.secondary)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 1)
                            .background(.quaternary.opacity(0.65), in: RoundedRectangle(cornerRadius: 4, style: .continuous))
                    }
                    Text(statusSubtitle)
                        .font(.callout)
                        .foregroundStyle(server.state == "error" && server.config.enabled ? .red : .secondary)
                        .lineLimit(1)
                }

                Spacer()

                Button {
                    model.refreshMcpServer(id: server.id)
                } label: {
                    Image(systemName: "arrow.clockwise")
                }
                .buttonStyle(.borderless)
                .help("Reconnect and refresh tools")

                Button {
                    model.mcpEditorError = nil
                    model.mcpEditorTarget = McpEditorTarget(existing: server)
                } label: {
                    Image(systemName: "pencil")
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

                Button {
                    if isExpanded {
                        model.expandedServerIDs.remove(server.id)
                    } else {
                        model.expandedServerIDs.insert(server.id)
                    }
                } label: {
                    Image(systemName: isExpanded ? "chevron.up" : "chevron.down")
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(.secondary)
                }
                .buttonStyle(.borderless)
            }

            if isExpanded {
                VStack(alignment: .leading, spacing: 8) {
                    Text(endpointText)
                        .font(.system(.caption, design: .monospaced))
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                        .truncationMode(.middle)

                    if server.state == "error", let error = server.error {
                        Text(error)
                            .font(.caption)
                            .foregroundStyle(.red)
                    }

                    if !server.tools.isEmpty {
                        Divider()
                        ForEach(server.tools) { tool in
                            HStack(spacing: 10) {
                                VStack(alignment: .leading, spacing: 2) {
                                    HStack(spacing: 6) {
                                        Text(tool.name)
                                            .font(.system(.callout, design: .monospaced).weight(.medium))
                                        StatusPill(
                                            title: tool.readOnlyHint ? "Read-only" : "Action",
                                            tint: tool.readOnlyHint ? .green : .orange
                                        )
                                    }
                                    Text(tool.description)
                                        .font(.caption)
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
                                .disabled(!server.config.enabled)
                            }
                            .padding(.vertical, 2)
                        }
                    }

                    Divider()

                    HStack {
                        Text(
                            server.secretConfigured
                                ? "Credentials: \(server.maskedSecret ?? "Keychain")"
                                : "No auth credentials saved"
                        )
                        .font(.caption)
                        .foregroundStyle(.secondary)

                        Spacer()

                        Button("Remove Server", role: .destructive) {
                            model.pendingDeleteServer = server
                        }
                        .buttonStyle(.borderless)
                        .font(.callout)
                    }
                }
                .padding(.top, 2)
                .padding(.leading, 18)
            }
        }
        .padding(.vertical, 4)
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
        Form {
            Section("System Permissions") {
                LabeledContent {
                    HStack(spacing: 8) {
                        StatusPill(title: micBadge.0, tint: micBadge.1)
                        Button("Open Settings…") {
                            if let url = URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone") {
                                NSWorkspace.shared.open(url)
                            }
                        }
                    }
                } label: {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("Microphone")
                        Text("Used for local wake-word spotting and live voice conversations.")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                }
            }

            Section("Credential Security") {
                LabeledContent("API Key & MCP secrets") {
                    StatusPill(
                        title: model.keychainAvailable ? "macOS Keychain" : "0600 local file",
                        tint: .green
                    )
                }

                LabeledContent("Voice action safety") {
                    Text("Per-tool toggles in Connections")
                        .foregroundStyle(.secondary)
                }
            }
        }
        .formStyle(.grouped)
        .scrollContentBackground(.hidden)
        .onAppear {
            micStatus = AVCaptureDevice.authorizationStatus(for: .audio)
        }
    }
}
