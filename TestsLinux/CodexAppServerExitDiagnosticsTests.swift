import Foundation
import Testing
@testable import CodexBarCore

@Suite(.serialized)
struct CodexAppServerExitDiagnosticsTests {
    // MARK: - Messages

    @Test
    func `exit messages keep their exact wording`() {
        #expect(
            CodexAppServerExitDiagnostics.message(termination: .exited(1), stderr: "Error: not logged in")
                == "codex app-server exited (status 1): Error: not logged in")
        #expect(
            CodexAppServerExitDiagnostics.message(termination: .exited(0), stderr: "")
                == "codex app-server exited (status 0)")
        #expect(
            CodexAppServerExitDiagnostics.message(termination: .signaled(9), stderr: nil)
                == "codex app-server exited (signal 9)")
        #expect(
            CodexAppServerExitDiagnostics.message(termination: nil, stderr: "panic")
                == "codex app-server closed stdout: panic")
        #expect(
            CodexAppServerExitDiagnostics.message(termination: nil, stderr: nil)
                == "codex app-server closed stdout")
    }

    @Test
    func `every exit message starts with a lowercase public prefix`() {
        let prefixes = CodexAppServerExitDiagnostics.messagePrefixes
        #expect(prefixes == ["codex app-server exited", "codex app-server closed stdout"])
        #expect(prefixes.allSatisfy { $0 == $0.lowercased() })

        let terminations: [RPCChildTermination?] = [.exited(1), .signaled(9), nil]
        let stderrLines: [String?] = ["Boom", "", nil]
        for termination in terminations {
            for stderr in stderrLines {
                let message = RPCWireError.processExited(termination: termination, stderr: stderr)
                    .localizedDescription
                #expect(prefixes.contains { message.hasPrefix($0) }, "Unexpected message: \(message)")
            }
        }
    }

    // MARK: - Stderr

    @Test
    func `recorded stderr stays bounded and reports the last line`() async throws {
        let diagnostics = CodexAppServerExitDiagnostics(exitGraceSeconds: 30)
        diagnostics.record(Data("oldest line\n".utf8))
        for index in 0..<1000 {
            diagnostics.record(Data("filler line \(index)\n".utf8))
        }
        diagnostics.record(Data("Error: newest line\n".utf8))
        diagnostics.markClosed()

        let text = diagnostics.stderrTail.text
        #expect(text.utf8.count <= RPCStderrTail.defaultMaxBytes)
        #expect(!text.contains("oldest line"))

        let process = try self.launch("exit 1")
        defer { SubprocessRunner.terminateProcess(process, processGroup: nil) }
        let error = await diagnostics.exitError(process: process)
        #expect(error.localizedDescription == "codex app-server exited (status 1): Error: newest line")
    }

    // MARK: - Exit wait

    @Test
    func `exit wait ends once the child has exited and stderr is closed`() async throws {
        let diagnostics = CodexAppServerExitDiagnostics(exitGraceSeconds: 30)
        let process = try self.launch("sleep 0.1; exit 3")
        defer { SubprocessRunner.terminateProcess(process, processGroup: nil) }
        DispatchQueue.global().asyncAfter(deadline: .now() + 0.3) {
            diagnostics.record(Data("Error: flushed late\n".utf8))
            diagnostics.markClosed()
        }

        let start = Date()
        let error = await diagnostics.exitError(process: process)

        #expect(Date().timeIntervalSince(start) < 15)
        #expect(error.localizedDescription == "codex app-server exited (status 3): Error: flushed late")
    }

    @Test
    func `exit wait gives up on a child that keeps running`() async throws {
        let diagnostics = CodexAppServerExitDiagnostics(exitGraceSeconds: 0.1)
        diagnostics.record(Data("panic\n".utf8))
        let process = try self.launch("exec sleep 60")
        defer { SubprocessRunner.terminateProcess(process, processGroup: nil) }

        let error = await diagnostics.exitError(process: process)

        guard case let .processExited(termination, stderr) = error else {
            Issue.record("Expected processExited, got \(error)")
            return
        }
        #expect(termination == nil)
        #expect(stderr == "panic")
    }

    private func launch(_ command: String) throws -> Process {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/bin/sh")
        process.arguments = ["-c", command]
        process.standardInput = FileHandle.nullDevice
        process.standardOutput = FileHandle.nullDevice
        process.standardError = FileHandle.nullDevice
        try process.run()
        return process
    }
}
