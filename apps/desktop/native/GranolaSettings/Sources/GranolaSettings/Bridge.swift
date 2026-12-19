import Foundation

final class StdioBridge: @unchecked Sendable {
    private let encoder = JSONEncoder()
    private let decoder = JSONDecoder()
    private let writeLock = NSLock()
    private var readTask: Task<Void, Never>?

    func start(
        onMessage: @escaping @MainActor (BridgeMessageIn) -> Void,
        onEOF: @escaping @MainActor () -> Void
    ) {
        readTask = Task.detached(priority: .userInitiated) { [decoder] in
            while let line = readLine(strippingNewline: true) {
                let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !trimmed.isEmpty, let data = trimmed.data(using: .utf8) else { continue }
                if let msg = try? decoder.decode(BridgeMessageIn.self, from: data) {
                    await onMessage(msg)
                }
            }
            await onEOF()
        }
    }

    func send(_ message: BridgeMessageOut) {
        writeLock.lock()
        defer { writeLock.unlock() }
        guard let data = try? encoder.encode(message) else { return }
        FileHandle.standardOutput.write(data)
        FileHandle.standardOutput.write(Data([0x0A]))
    }

    func stop() {
        readTask?.cancel()
        readTask = nil
    }
}
