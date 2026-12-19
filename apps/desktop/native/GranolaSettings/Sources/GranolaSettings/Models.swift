import Foundation
import Observation
import SwiftUI

enum SettingsPane: String, CaseIterable, Identifiable, Hashable {
    case general
    case voice
    case wakeWord
    case privacy
    case connections
    case developers

    var id: String { rawValue }

    var title: String {
        switch self {
        case .general: "General"
        case .voice: "Models & Voice"
        case .wakeWord: "Wake Word"
        case .privacy: "Privacy"
        case .connections: "Connections"
        case .developers: "Developers"
        }
    }

    var systemImage: String {
        switch self {
        case .general: "gearshape.fill"
        case .voice: "cube.fill"
        case .wakeWord: "ear.and.waveform"
        case .privacy: "hand.raised.fill"
        case .connections: "puzzlepiece.extension.fill"
        case .developers: "terminal.fill"
        }
    }

    var badgeGradient: [Color] {
        switch self {
        case .general: [Color(white: 0.60), Color(white: 0.42)]
        case .voice: [Color(red: 0.64, green: 0.38, blue: 0.98), Color(red: 0.48, green: 0.24, blue: 0.88)]
        case .wakeWord: [Color(red: 1.0, green: 0.64, blue: 0.16), Color(red: 0.95, green: 0.46, blue: 0.08)]
        case .privacy: [Color(red: 0.18, green: 0.58, blue: 0.99), Color(red: 0.06, green: 0.40, blue: 0.90)]
        case .connections: [Color(red: 0.22, green: 0.80, blue: 0.38), Color(red: 0.12, green: 0.66, blue: 0.28)]
        case .developers: [Color(white: 0.34), Color(white: 0.20)]
        }
    }

    var searchKeywords: String {
        switch self {
        case .general: "general api key gemini account launch login shortcut theme appearance accent about quit"
        case .voice: "models voice duplex fola aoede charon fenrir kore puck thinking chimes audio"
        case .wakeWord: "wake word hey granola sensitivity silence timeout test offline"
        case .privacy: "privacy permissions microphone keychain security encryption"
        case .connections: "connections mcp servers email calendar tools http local stdio"
        case .developers: "developers sidecar backend url health debug"
        }
    }
}

enum AppAppearanceMode: String, CaseIterable, Identifiable {
    case system
    case light
    case dark

    var id: String { rawValue }
    var label: String {
        switch self {
        case .system: "System"
        case .light: "Light"
        case .dark: "Dark"
        }
    }
}

enum AccentPreset: String, CaseIterable, Identifiable {
    case emerald
    case white
    case coral
    case orange
    case amber
    case blue
    case purple
    case pink

    var id: String { rawValue }

    var label: String { rawValue.capitalized }

    var color: Color {
        switch self {
        case .emerald: Color(red: 0.12, green: 0.78, blue: 0.48)
        case .white: Color.white
        case .coral: Color(red: 0.96, green: 0.31, blue: 0.38)
        case .orange: Color(red: 0.98, green: 0.51, blue: 0.12)
        case .amber: Color(red: 0.98, green: 0.69, blue: 0.14)
        case .blue: Color(red: 0.18, green: 0.52, blue: 0.98)
        case .purple: Color(red: 0.54, green: 0.38, blue: 0.96)
        case .pink: Color(red: 0.92, green: 0.28, blue: 0.72)
        }
    }
}

struct UserSettingsDTO: Codable, Equatable, Sendable {
    var model: String
    var voice: String
    var thinkingLevel: String
    var wakeWordEnabled: Bool
    var wakePhrase: String
    var wakeSensitivity: Double
    var idleTimeoutMs: Int
    var soundEffects: Bool
    var openAtLogin: Bool
    var systemInstruction: String
    var backendUrl: String
}

struct ApiKeyStatusDTO: Codable, Equatable, Sendable {
    var configured: Bool
    var maskedKey: String?
    var source: String
    var keychainAvailable: Bool
}

struct WakeWordStatusDTO: Codable, Equatable, Sendable {
    var status: String
    var phrase: String?
    var percent: Int?
    var detail: String?
}

struct McpServerConfigDTO: Codable, Equatable, Sendable {
    var id: String
    var name: String
    var transport: String
    var enabled: Bool
    var url: String?
    var authMode: String?
    var authHeaderName: String?
    var oauthClientId: String?
    var oauthScopes: String?
    var oauthCallbackPort: Int?
    var command: String?
    var args: [String]?
    var cwd: String?
    var disabledTools: [String]?
}

struct McpOAuthStatusDTO: Codable, Equatable, Sendable {
    var authenticated: Bool
    var hasRefreshToken: Bool
    var expiresAt: String?
    var scope: String?
    var issuer: String?
    var clientRegistered: Bool
    var required: Bool?
}

struct McpServerInfoDTO: Codable, Equatable, Sendable {
    var name: String?
    var version: String?
}

struct McpToolDTO: Codable, Equatable, Identifiable, Sendable {
    var name: String
    var qualifiedName: String
    var description: String
    var readOnlyHint: Bool
    var destructiveHint: Bool
    var enabled: Bool

    var id: String { name }
}

struct McpServerStatusDTO: Codable, Equatable, Identifiable, Sendable {
    var config: McpServerConfigDTO
    var state: String
    var error: String?
    var serverInfo: McpServerInfoDTO?
    var tools: [McpToolDTO]
    var lastConnectedAt: String?
    var authMode: String?
    var oauthStatus: McpOAuthStatusDTO?
    var secretConfigured: Bool
    var maskedSecret: String?
    var envKeys: [String]

    var id: String { config.id }
}

struct BackendHealthDTO: Codable, Equatable, Sendable {
    var reachable: Bool
    var url: String
    var model: String?
    var error: String?
}

struct SettingsSnapshotDTO: Codable, Equatable, Sendable {
    var settings: UserSettingsDTO
    var apiKey: ApiKeyStatusDTO
    var wakeWord: WakeWordStatusDTO
    var mcpServers: [McpServerStatusDTO]
    var shortcutLabel: String
    var appVersion: String
}

struct BridgeMessageIn: Codable, Sendable {
    var type: String
    var snapshot: SettingsSnapshotDTO?
    var pane: String?
    var requestId: String?
    var ok: Bool?
    var error: String?
    var backendHealth: BackendHealthDTO?
    var show: Bool?
}

struct BridgeMessageOut: Encodable, Sendable {
    var type: String
    var requestId: String?
    var patch: [String: JSONValue]?
    var apiKey: String?
    var server: McpUpsertPayload?
    var serverId: String?
    var toolName: String?
    var enabled: Bool?
    var backendUrl: String?
}

struct McpUpsertPayload: Encodable, Sendable {
    var id: String?
    var name: String
    var transport: String
    var url: String?
    var authMode: String?
    var authHeaderName: String?
    var authToken: String?
    var oauthClientId: String?
    var oauthClientSecret: String?
    var oauthScopes: String?
    var oauthCallbackPort: Int?
    var command: String?
    var args: [String]?
    var cwd: String?
    var env: [String: String]?
}

enum JSONValue: Encodable, Sendable {
    case string(String)
    case bool(Bool)
    case int(Int)
    case double(Double)

    func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        switch self {
        case .string(let v): try container.encode(v)
        case .bool(let v): try container.encode(v)
        case .int(let v): try container.encode(v)
        case .double(let v): try container.encode(v)
        }
    }
}

struct McpEditorTarget: Identifiable, Equatable {
    var id: String { existing?.id ?? "new" }
    var existing: McpServerStatusDTO?
}

@MainActor
@Observable
final class SettingsModel {
    // Navigation state (with real back/forward history like macOS System Settings)
    var selectedPane: SettingsPane = .general
    var searchText: String = ""
    var backStack: [SettingsPane] = []
    var forwardStack: [SettingsPane] = []

    // Snapshot properties flattened for fine-grained @Observable tracking
    var model: String = "gemini-live-duplex-1"
    var voice: String = "Fola"
    var thinkingLevel: String = "medium"
    var wakeWordEnabled: Bool = true
    var wakePhrase: String = "Hey Granola"
    var wakeSensitivity: Double = 0.55
    var idleTimeoutMs: Int = 25_000
    var soundEffects: Bool = true
    var openAtLogin: Bool = false
    var backendUrl: String = "http://127.0.0.1:8787"

    var apiKeyConfigured: Bool = false
    var apiKeyMasked: String?
    var apiKeySource: String = "none"
    var keychainAvailable: Bool = true

    var wakeWordState: String = "ready"
    var wakeWordDetail: String?
    var wakeWordPercent: Int?

    var mcpServers: [McpServerStatusDTO] = []
    var shortcutLabel: String = "⌘⇧G"
    var appVersion: String = "0.1.0"

    // Transient UI state
    var isSavingApiKey: Bool = false
    var apiKeyError: String?
    var isShowingApiKeySheet: Bool = false

    var mcpEditorTarget: McpEditorTarget?
    var isSavingMcp: Bool = false
    var mcpEditorError: String?
    var expandedServerIDs: Set<String> = []
    var pendingDeleteServer: McpServerStatusDTO?

    var sidecarHealth: BackendHealthDTO?
    var isCheckingSidecar: Bool = false

    var connectedMcpCount: Int = 0
    var activeToolCount: Int = 0

    var isPreviewMode: Bool = false
    var appearanceMode: AppAppearanceMode = AppAppearanceMode(
        rawValue: UserDefaults.standard.string(forKey: "granola.appearance") ?? "dark"
    ) ?? .dark {
        didSet {
            UserDefaults.standard.set(appearanceMode.rawValue, forKey: "granola.appearance")
            applyAppearance()
        }
    }
    var accentPreset: AccentPreset = AccentPreset(
        rawValue: UserDefaults.standard.string(forKey: "granola.accent") ?? "emerald"
    ) ?? .emerald {
        didSet {
            UserDefaults.standard.set(accentPreset.rawValue, forKey: "granola.accent")
        }
    }
    var isShowingAboutSheet: Bool = false
    @ObservationIgnored var onNavigationStateChange: (() -> Void)?
    private let bridge: StdioBridge?

    init(bridge: StdioBridge?, previewMode: Bool) {
        self.bridge = bridge
        self.isPreviewMode = previewMode
        if previewMode {
            loadPreviewData()
        }
    }

    func applyAppearance() {
        switch appearanceMode {
        case .system:
            NSApp.appearance = nil
        case .light:
            NSApp.appearance = NSAppearance(named: .aqua)
        case .dark:
            NSApp.appearance = NSAppearance(named: .darkAqua)
        }
    }

    var canGoBack: Bool { !backStack.isEmpty }
    var canGoForward: Bool { !forwardStack.isEmpty }

    func selectPane(_ pane: SettingsPane, recordHistory: Bool = true) {
        guard pane != selectedPane else { return }
        if recordHistory {
            backStack.append(selectedPane)
            forwardStack.removeAll()
        }
        selectedPane = pane
        onNavigationStateChange?()
    }

    func goBack() {
        guard let previous = backStack.popLast() else { return }
        forwardStack.append(selectedPane)
        selectedPane = previous
        onNavigationStateChange?()
    }

    func goForward() {
        guard let next = forwardStack.popLast() else { return }
        backStack.append(selectedPane)
        selectedPane = next
        onNavigationStateChange?()
    }

    func apply(snapshot: SettingsSnapshotDTO) {
        model = snapshot.settings.model
        voice = snapshot.settings.voice
        thinkingLevel = snapshot.settings.thinkingLevel
        wakeWordEnabled = snapshot.settings.wakeWordEnabled
        wakePhrase = snapshot.settings.wakePhrase
        wakeSensitivity = snapshot.settings.wakeSensitivity
        idleTimeoutMs = snapshot.settings.idleTimeoutMs
        soundEffects = snapshot.settings.soundEffects
        openAtLogin = snapshot.settings.openAtLogin
        backendUrl = snapshot.settings.backendUrl

        apiKeyConfigured = snapshot.apiKey.configured
        apiKeyMasked = snapshot.apiKey.maskedKey
        apiKeySource = snapshot.apiKey.source
        keychainAvailable = snapshot.apiKey.keychainAvailable

        wakeWordState = snapshot.wakeWord.status
        wakeWordDetail = snapshot.wakeWord.detail
        wakeWordPercent = snapshot.wakeWord.percent

        mcpServers = snapshot.mcpServers
        shortcutLabel = snapshot.shortcutLabel
        appVersion = snapshot.appVersion

        recomputeMcpCounts()
        if expandedServerIDs.isEmpty, mcpServers.count == 1, let first = mcpServers.first {
            expandedServerIDs.insert(first.id)
        }
    }

    private func recomputeMcpCounts() {
        var connected = 0
        var tools = 0
        for server in mcpServers where server.config.enabled && server.state == "connected" {
            connected += 1
            tools += server.tools.filter(\.enabled).count
        }
        connectedMcpCount = connected
        activeToolCount = tools
    }

    // MARK: - Actions forwarded to Electron Main

    func updateSetting(_ key: String, _ value: JSONValue) {
        bridge?.send(BridgeMessageOut(type: "updateSettings", patch: [key: value]))
    }

    func saveApiKey(_ rawKey: String) {
        let trimmed = rawKey.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            apiKeyError = "Paste your Gemini API key first."
            return
        }
        apiKeyError = nil
        if isPreviewMode {
            apiKeyConfigured = true
            apiKeyMasked = trimmed.count > 8 ? "\(trimmed.prefix(4))••••••\(trimmed.suffix(4))" : "••••••••"
            apiKeySource = "keychain"
            isShowingApiKeySheet = false
            return
        }
        isSavingApiKey = true
        let reqId = UUID().uuidString
        bridge?.send(BridgeMessageOut(type: "saveApiKey", requestId: reqId, apiKey: trimmed))
    }

    func clearApiKey() {
        if isPreviewMode {
            apiKeyConfigured = false
            apiKeyMasked = nil
            apiKeySource = "none"
            return
        }
        bridge?.send(BridgeMessageOut(type: "clearApiKey"))
    }

    func saveMcpServer(_ payload: McpUpsertPayload) {
        mcpEditorError = nil
        if isPreviewMode {
            let newId = payload.id ?? payload.name.lowercased().replacingOccurrences(of: " ", with: "-")
            let created = McpServerStatusDTO(
                config: McpServerConfigDTO(
                    id: newId,
                    name: payload.name,
                    transport: payload.transport,
                    enabled: true,
                    url: payload.url,
                    authMode: payload.authMode,
                    authHeaderName: payload.authHeaderName,
                    oauthClientId: payload.oauthClientId,
                    oauthScopes: payload.oauthScopes,
                    oauthCallbackPort: payload.oauthCallbackPort,
                    command: payload.command,
                    args: payload.args,
                    cwd: payload.cwd
                ),
                state: payload.authMode == "oauth" ? "auth_required" : "connected",
                tools: [],
                authMode: payload.authMode ?? "auto",
                oauthStatus: payload.transport == "stdio"
                    ? nil
                    : McpOAuthStatusDTO(authenticated: false, hasRefreshToken: false, clientRegistered: !(payload.oauthClientId ?? "").isEmpty),
                secretConfigured: !(payload.authToken ?? "").isEmpty,
                maskedSecret: (payload.authToken ?? "").isEmpty ? nil : "tokn••••••prev",
                envKeys: Array((payload.env ?? [:]).keys).sorted()
            )
            mcpServers.removeAll { $0.id == newId }
            mcpServers.append(created)
            expandedServerIDs.insert(newId)
            recomputeMcpCounts()
            mcpEditorTarget = nil
            return
        }
        isSavingMcp = true
        let reqId = UUID().uuidString
        bridge?.send(BridgeMessageOut(type: "saveMcpServer", requestId: reqId, server: payload))
    }

    func toggleMcpServer(id: String, enabled: Bool) {
        if isPreviewMode {
            if let idx = mcpServers.firstIndex(where: { $0.id == id }) {
                mcpServers[idx].config.enabled = enabled
                mcpServers[idx].state = enabled ? "connected" : "disconnected"
                recomputeMcpCounts()
            }
            return
        }
        bridge?.send(BridgeMessageOut(type: "toggleMcpServer", serverId: id, enabled: enabled))
    }

    func refreshMcpServer(id: String) {
        if isPreviewMode { return }
        bridge?.send(BridgeMessageOut(type: "refreshMcpServer", serverId: id))
    }

    func startMcpOAuth(id: String) {
        if isPreviewMode {
            if let idx = mcpServers.firstIndex(where: { $0.id == id }) {
                mcpServers[idx].state = "connected"
                mcpServers[idx].error = nil
                mcpServers[idx].oauthStatus = McpOAuthStatusDTO(
                    authenticated: true,
                    hasRefreshToken: true,
                    clientRegistered: true
                )
                mcpServers[idx].secretConfigured = true
                mcpServers[idx].maskedSecret = "OAuth · 59m left"
                recomputeMcpCounts()
            }
            return
        }
        bridge?.send(BridgeMessageOut(type: "startMcpOAuth", serverId: id))
    }

    func cancelMcpOAuth(id: String) {
        if isPreviewMode {
            if let idx = mcpServers.firstIndex(where: { $0.id == id }) {
                mcpServers[idx].state = "auth_required"
            }
            return
        }
        bridge?.send(BridgeMessageOut(type: "cancelMcpOAuth", serverId: id))
    }

    func signOutMcpOAuth(id: String) {
        if isPreviewMode {
            if let idx = mcpServers.firstIndex(where: { $0.id == id }) {
                mcpServers[idx].state = "auth_required"
                mcpServers[idx].error = "Signed out. Sign in again to reconnect."
                mcpServers[idx].oauthStatus = McpOAuthStatusDTO(
                    authenticated: false,
                    hasRefreshToken: false,
                    clientRegistered: true,
                    required: true
                )
                mcpServers[idx].maskedSecret = nil
                mcpServers[idx].secretConfigured = false
                recomputeMcpCounts()
            }
            return
        }
        bridge?.send(BridgeMessageOut(type: "signOutMcpOAuth", serverId: id))
    }

    func removeMcpServer(id: String) {
        pendingDeleteServer = nil
        expandedServerIDs.remove(id)
        if isPreviewMode {
            mcpServers.removeAll { $0.id == id }
            recomputeMcpCounts()
            return
        }
        bridge?.send(BridgeMessageOut(type: "removeMcpServer", serverId: id))
    }

    func toggleMcpTool(serverId: String, toolName: String, enabled: Bool) {
        if isPreviewMode {
            if let sIdx = mcpServers.firstIndex(where: { $0.id == serverId }),
               let tIdx = mcpServers[sIdx].tools.firstIndex(where: { $0.name == toolName }) {
                mcpServers[sIdx].tools[tIdx].enabled = enabled
                recomputeMcpCounts()
            }
            return
        }
        bridge?.send(
            BridgeMessageOut(
                type: "toggleMcpTool",
                serverId: serverId,
                toolName: toolName,
                enabled: enabled
            )
        )
    }

    func testWakeWord() {
        bridge?.send(BridgeMessageOut(type: "testWake"))
    }

    func ensureWakeModel() {
        bridge?.send(BridgeMessageOut(type: "ensureWakeModel"))
    }

    func checkSidecarHealth() {
        let trimmed = backendUrl.trimmingCharacters(in: .whitespacesAndNewlines)
        updateSetting("backendUrl", .string(trimmed))
        if isPreviewMode {
            sidecarHealth = BackendHealthDTO(reachable: false, url: trimmed, error: "Not running (preview mode)")
            return
        }
        isCheckingSidecar = true
        bridge?.send(BridgeMessageOut(type: "checkBackendHealth", backendUrl: trimmed))
    }

    func quitApp() {
        if isPreviewMode {
            NSApp.terminate(nil)
            return
        }
        bridge?.send(BridgeMessageOut(type: "quit"))
    }

    func handleIncoming(_ message: BridgeMessageIn) {
        if let snapshot = message.snapshot {
            apply(snapshot: snapshot)
        }
        switch message.type {
        case "navigate":
            if let paneRaw = message.pane {
                if paneRaw == "connections" {
                    selectPane(.connections)
                } else if let pane = SettingsPane(rawValue: paneRaw) {
                    selectPane(pane)
                }
            }
            if message.show == true {
                WindowCoordinator.showWindow()
            }
        case "saveApiKeyResult":
            isSavingApiKey = false
            if message.ok == true {
                apiKeyError = nil
                isShowingApiKeySheet = false
            } else {
                apiKeyError = message.error ?? "Could not verify Gemini API key."
            }
        case "saveMcpServerResult":
            isSavingMcp = false
            if message.ok == true {
                mcpEditorError = nil
                mcpEditorTarget = nil
            } else {
                mcpEditorError = message.error ?? "Could not connect to MCP server."
            }
        case "backendHealthResult":
            isCheckingSidecar = false
            sidecarHealth = message.backendHealth
        case "quit":
            NSApp.terminate(nil)
        default:
            break
        }
    }

    private func loadPreviewData() {
        apiKeyConfigured = true
        apiKeyMasked = "AIza••••••8kQ4"
        apiKeySource = "keychain"
        wakeWordState = "ready"
        wakeWordDetail = "Offline sherpa-onnx KWS ready"
        mcpServers = [
            McpServerStatusDTO(
                config: McpServerConfigDTO(
                    id: "my-email",
                    name: "My Email",
                    transport: "http",
                    enabled: true,
                    url: "http://127.0.0.1:3100/mcp"
                ),
                state: "connected",
                serverInfo: McpServerInfoDTO(name: "email-mcp", version: "1.2.0"),
                tools: [
                    McpToolDTO(
                        name: "list_emails",
                        qualifiedName: "mcp_my_email_list_emails",
                        description: "List recent emails with sender, subject, and short preview.",
                        readOnlyHint: true,
                        destructiveHint: false,
                        enabled: true
                    ),
                    McpToolDTO(
                        name: "read_email",
                        qualifiedName: "mcp_my_email_read_email",
                        description: "Read the full body and thread of a selected email.",
                        readOnlyHint: true,
                        destructiveHint: false,
                        enabled: true
                    ),
                    McpToolDTO(
                        name: "send_email",
                        qualifiedName: "mcp_my_email_send_email",
                        description: "Send a reply or new email from your connected account.",
                        readOnlyHint: false,
                        destructiveHint: true,
                        enabled: false
                    ),
                ],
                secretConfigured: true,
                maskedSecret: "mail••••••91ab",
                envKeys: []
            )
        ]
        expandedServerIDs = ["my-email"]
        recomputeMcpCounts()
    }
}
