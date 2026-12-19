import SwiftUI

struct ApiKeySheet: View {
    let model: SettingsModel
    @State private var rawKey: String = ""

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack(spacing: 12) {
                SettingsIconBadge(
                    systemImage: "key.fill",
                    colors: [Color(red: 0.20, green: 0.64, blue: 0.98), Color(red: 0.08, green: 0.44, blue: 0.90)],
                    size: 32
                )
                VStack(alignment: .leading, spacing: 2) {
                    Text("Gemini API Key")
                        .font(.system(size: 15, weight: .regular))
                    Text("Stored encrypted in macOS Keychain. Never shared with third-party servers.")
                        .font(.system(size: 12, weight: .regular))
                        .foregroundStyle(.secondary)
                }
            }

            SettingsSecureField(placeholder: "AIzaSy…", text: $rawKey, monospaced: true)

            if let error = model.apiKeyError {
                Text(error)
                    .font(.system(size: 12, weight: .regular))
                    .foregroundStyle(.red)
            }

            HStack(spacing: 8) {
                if let url = URL(string: "https://aistudio.google.com/apikey") {
                    Link("Get a key in Google AI Studio ↗", destination: url)
                        .font(.system(size: 12, weight: .regular))
                }
                Spacer()
                if model.apiKeyConfigured {
                    NativeActionButton(title: "Remove", destructive: true, height: SettingsMetrics.controlHeight) {
                        model.clearApiKey()
                        model.isShowingApiKeySheet = false
                    }
                }
                Button("Cancel") {
                    model.apiKeyError = nil
                    model.isShowingApiKeySheet = false
                }
                .buttonStyle(SettingsButtonStyle(height: SettingsMetrics.controlHeight))
                .keyboardShortcut(.cancelAction)

                Button(model.isSavingApiKey ? "Verifying…" : "Save") {
                    model.saveApiKey(rawKey)
                }
                .buttonStyle(SettingsButtonStyle(prominent: true, height: SettingsMetrics.controlHeight))
                .keyboardShortcut(.defaultAction)
                .disabled(model.isSavingApiKey || rawKey.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            }
        }
        .padding(20)
        .frame(width: 460)
    }
}

struct McpServerEditorSheet: View {
    let model: SettingsModel
    let target: McpEditorTarget

    @State private var name: String = ""
    @State private var transport: String = "http"
    @State private var url: String = ""
    @State private var authMode: String = "auto"
    @State private var authHeaderName: String = ""
    @State private var authToken: String = ""
    @State private var oauthClientId: String = ""
    @State private var oauthClientSecret: String = ""
    @State private var oauthScopes: String = ""
    @State private var oauthCallbackPortText: String = ""
    @State private var showAdvancedOAuth: Bool = false
    @State private var command: String = ""
    @State private var argsText: String = ""
    @State private var cwd: String = ""
    @State private var envText: String = ""

    private var isRemote: Bool {
        transport == "http" || transport == "sse"
    }

    private func parseArgs(_ raw: String) -> [String] {
        var result: [String] = []
        var current = ""
        var inQuote: Character?
        for ch in raw {
            if let q = inQuote {
                if ch == q {
                    inQuote = nil
                } else {
                    current.append(ch)
                }
            } else if ch == "\"" || ch == "'" {
                inQuote = ch
            } else if ch.isWhitespace {
                if !current.isEmpty {
                    result.append(current)
                    current = ""
                }
            } else {
                current.append(ch)
            }
        }
        if !current.isEmpty {
            result.append(current)
        }
        return result
    }

    private func parseEnv(_ raw: String) -> [String: String]? {
        var map: [String: String] = [:]
        for line in raw.split(whereSeparator: \.isNewline) {
            let trimmed = line.trimmingCharacters(in: .whitespaces)
            guard !trimmed.isEmpty, !trimmed.hasPrefix("#"),
                  let eq = trimmed.firstIndex(of: "=") else { continue }
            let key = String(trimmed[..<eq]).trimmingCharacters(in: .whitespaces)
            let value = String(trimmed[trimmed.index(after: eq)...])
            if !key.isEmpty {
                map[key] = value
            }
        }
        return map.isEmpty ? nil : map
    }

    private var editorFormHeight: CGFloat {
        if !isRemote { return 258 }
        if authMode == "token" { return 250 }
        if authMode == "none" { return 160 }
        return showAdvancedOAuth ? 360 : 210
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack {
                Text(target.existing == nil ? "Add MCP Server" : "Edit \(target.existing!.config.name)")
                    .font(.system(size: 15, weight: .regular))
                Spacer()
                Picker("Transport", selection: Binding(
                    get: { isRemote ? "http" : "stdio" },
                    set: { next in
                        if next == "stdio" {
                            transport = "stdio"
                        } else if !isRemote {
                            transport = "http"
                        }
                    }
                )) {
                    Text("Remote").tag("http")
                    Text("Local (stdio)").tag("stdio")
                }
                .pickerStyle(.segmented)
                .controlSize(.large)
                .labelsHidden()
                .frame(width: 200)
            }

            Form {
                TextField("Name", text: $name, prompt: Text("Notion, Linear, Gmail…"))

                if isRemote {
                    TextField("Server URL", text: $url, prompt: Text("https://mcp.example.com/mcp"))
                        .font(.system(size: 13, weight: .regular, design: .monospaced))

                    Picker("Authentication", selection: $authMode) {
                        Text("Auto (OAuth)").tag("auto")
                        Text("OAuth 2.1").tag("oauth")
                        Text("API Key / Token").tag("token")
                        Text("None").tag("none")
                    }

                    if authMode == "token" {
                        TextField("Auth header", text: $authHeaderName, prompt: Text("Authorization (optional)"))
                            .font(.system(size: 13, weight: .regular, design: .monospaced))
                        SecureField(
                            "Secret token",
                            text: $authToken,
                            prompt: Text(
                                target.existing?.secretConfigured == true && target.existing?.oauthStatus?.authenticated != true
                                    ? "Saved in Keychain — leave blank to keep"
                                    : "Bearer token or API key"
                            )
                        )
                        .font(.system(size: 13, weight: .regular, design: .monospaced))
                    } else if authMode == "auto" || authMode == "oauth" {
                        Text("Granola auto-discovers OAuth (and SSE fallback) and opens your browser to sign in. Tokens stay encrypted in Keychain.")
                            .font(.system(size: 12, weight: .regular))
                            .foregroundStyle(.secondary)

                        DisclosureGroup("Advanced OAuth (optional)", isExpanded: $showAdvancedOAuth) {
                            TextField("Client ID", text: $oauthClientId, prompt: Text("Optional pre-registered ID"))
                                .font(.system(size: 13, weight: .regular, design: .monospaced))
                            SecureField("Client secret", text: $oauthClientSecret, prompt: Text("Optional — leave blank to keep"))
                                .font(.system(size: 13, weight: .regular, design: .monospaced))
                            TextField("Scopes", text: $oauthScopes, prompt: Text("Space-separated override"))
                                .font(.system(size: 13, weight: .regular, design: .monospaced))
                            TextField("Callback port", text: $oauthCallbackPortText, prompt: Text("Automatic"))
                                .font(.system(size: 13, weight: .regular, design: .monospaced))
                        }
                        .font(.system(size: 12, weight: .regular))
                    }
                } else {
                    TextField("Command", text: $command, prompt: Text("npx"))
                        .font(.system(size: 13, weight: .regular, design: .monospaced))
                    TextField("Arguments", text: $argsText, prompt: Text("-y your-email-mcp-server"))
                        .font(.system(size: 13, weight: .regular, design: .monospaced))
                    TextField("Working directory", text: $cwd, prompt: Text("/Users/you/email-client (optional)"))
                        .font(.system(size: 13, weight: .regular, design: .monospaced))
                    LabeledContent("Env vars (Keychain)") {
                        TextEditor(text: $envText)
                            .font(.system(size: 12, weight: .regular, design: .monospaced))
                            .frame(height: 54)
                            .overlay {
                                RoundedRectangle(cornerRadius: 5, style: .continuous)
                                    .strokeBorder(.quaternary, lineWidth: 1)
                            }
                    }
                }
            }
            .formStyle(.grouped)
            .scrollDisabled(!showAdvancedOAuth)
            .frame(height: editorFormHeight)

            if let error = model.mcpEditorError {
                Text(error)
                    .font(.system(size: 12, weight: .regular))
                    .foregroundStyle(.red)
            }

            HStack(spacing: 8) {
                Spacer()
                Button("Cancel") {
                    model.mcpEditorError = nil
                    model.mcpEditorTarget = nil
                }
                .buttonStyle(SettingsButtonStyle(height: SettingsMetrics.controlHeight))
                .keyboardShortcut(.cancelAction)

                Button(model.isSavingMcp ? "Connecting…" : "Save & Connect") {
                    let trimmedToken = authToken.trimmingCharacters(in: .whitespacesAndNewlines)
                    let trimmedClientId = oauthClientId.trimmingCharacters(in: .whitespacesAndNewlines)
                    let trimmedClientSecret = oauthClientSecret.trimmingCharacters(in: .whitespacesAndNewlines)
                    let trimmedScopes = oauthScopes.trimmingCharacters(in: .whitespacesAndNewlines)
                    let parsedPort = Int(oauthCallbackPortText.trimmingCharacters(in: .whitespacesAndNewlines))
                    let payload = McpUpsertPayload(
                        id: target.existing?.id,
                        name: name.trimmingCharacters(in: .whitespacesAndNewlines),
                        transport: transport,
                        url: isRemote ? url.trimmingCharacters(in: .whitespacesAndNewlines) : nil,
                        authMode: isRemote ? authMode : nil,
                        authHeaderName: isRemote && authMode == "token" && !authHeaderName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                            ? authHeaderName.trimmingCharacters(in: .whitespacesAndNewlines)
                            : nil,
                        authToken: isRemote && authMode == "token" && !trimmedToken.isEmpty ? trimmedToken : nil,
                        oauthClientId: isRemote && (authMode == "auto" || authMode == "oauth") && !trimmedClientId.isEmpty
                            ? trimmedClientId
                            : nil,
                        oauthClientSecret: isRemote && (authMode == "auto" || authMode == "oauth") && !trimmedClientSecret.isEmpty
                            ? trimmedClientSecret
                            : nil,
                        oauthScopes: isRemote && (authMode == "auto" || authMode == "oauth") && !trimmedScopes.isEmpty
                            ? trimmedScopes
                            : nil,
                        oauthCallbackPort: isRemote && (authMode == "auto" || authMode == "oauth") ? parsedPort : nil,
                        command: transport == "stdio" ? command.trimmingCharacters(in: .whitespacesAndNewlines) : nil,
                        args: transport == "stdio" ? parseArgs(argsText) : nil,
                        cwd: transport == "stdio" && !cwd.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                            ? cwd.trimmingCharacters(in: .whitespacesAndNewlines)
                            : nil,
                        env: transport == "stdio" ? parseEnv(envText) : nil
                    )
                    model.saveMcpServer(payload)
                }
                .buttonStyle(SettingsButtonStyle(prominent: true, height: SettingsMetrics.controlHeight))
                .keyboardShortcut(.defaultAction)
                .disabled(model.isSavingMcp || name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            }
        }
        .padding(20)
        .frame(width: 490)
        .onAppear {
            if let existing = target.existing {
                name = existing.config.name
                transport = existing.config.transport
                url = existing.config.url ?? ""
                authMode = existing.config.authMode ?? existing.authMode ?? "auto"
                authHeaderName = existing.config.authHeaderName ?? ""
                oauthClientId = existing.config.oauthClientId ?? ""
                oauthScopes = existing.config.oauthScopes ?? ""
                if let port = existing.config.oauthCallbackPort {
                    oauthCallbackPortText = String(port)
                }
                showAdvancedOAuth = !oauthClientId.isEmpty || !oauthScopes.isEmpty || !oauthCallbackPortText.isEmpty
                command = existing.config.command ?? ""
                argsText = (existing.config.args ?? []).joined(separator: " ")
                cwd = existing.config.cwd ?? ""
            }
        }
    }
}
