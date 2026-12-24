import Foundation

/// Explains why `codex app-server` closed stdout: collects its stderr, waits briefly for the exit status, and words
/// the resulting error.
public final class CodexAppServerExitDiagnostics: Sendable {
    // Provider-specific by design: these diagnostics log under the Codex RPC client's subprocess category.
    private static let log = CodexBarLog.logger(LogCategories.provider(.codex, scope: "rpc"))
    private static let exitedPrefix = "codex app-server exited"
    private static let closedStdoutPrefix = "codex app-server closed stdout"

    /// Lowercase heads that every exit message starts with, for matching already-rendered error text.
    public static let messagePrefixes: [String] = [exitedPrefix, closedStdoutPrefix]

    let stderrTail = RPCStderrTail()
    /// Upper bound on how long a stdout EOF waits for the child to exit and flush stderr.
    private let exitGraceSeconds: TimeInterval

    init(exitGraceSeconds: TimeInterval = 0.5) {
        self.exitGraceSeconds = exitGraceSeconds
    }

    func record(_ data: Data) {
        self.stderrTail.append(data)
    }

    func markClosed() {
        self.stderrTail.markClosed()
    }

    /// Waits briefly for the child to exit and flush stderr, then describes why stdout closed.
    func exitError(process: Process) async -> RPCWireError {
        let deadline = Date().addingTimeInterval(self.exitGraceSeconds)
        while process.isRunning || !self.stderrTail.isClosed, Date() < deadline, !Task.isCancelled {
            try? await Task.sleep(nanoseconds: 20_000_000)
        }
        let termination = RPCChildTermination(process: process)
        let stderr = self.stderrTail.lastMeaningfulLine()
        Self.log.warning("Codex RPC closed stdout", metadata: ["termination": termination?.summary ?? "running"])
        return .processExited(termination: termination, stderr: stderr)
    }

    /// `termination` is nil when the child was still running after the bounded exit wait; `stderr` is the last
    /// meaningful stderr line, already sanitized.
    static func message(termination: RPCChildTermination?, stderr: String?) -> String {
        let head = if let termination {
            "\(self.exitedPrefix) (\(termination.summary))"
        } else {
            self.closedStdoutPrefix
        }
        guard let stderr, !stderr.isEmpty else { return head }
        return "\(head): \(stderr)"
    }
}
