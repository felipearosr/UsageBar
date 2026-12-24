import Commander
import Foundation
import Testing
@testable import CodexBarCLI
@testable import CodexBarCore

/// `sync create` and `sync pair` ask before using plain http to a host that isn't loopback.
struct CLISyncCleartextTests {
    private static let now = MachineSyncTestContext.utc(2026, 9, 24, 12, 30)
    private static let cleartextURL = "http://10.0.0.5:8787"
    private static let question = "Continue over plain http:// anyway?"
    private static let refusal = MachineSyncError.cleartextNotConfirmed(host: "10.0.0.5")

    private final class Terminal: @unchecked Sendable {
        var questions: [String] = []
        var warnings: [String] = []

        func confirmation(answer: String?, yes: Bool = false, json: Bool = false) -> SyncConfirmation {
            SyncConfirmation(
                yes: yes,
                jsonOutput: json,
                isTerminal: true,
                ask: { question in
                    self.questions.append(question)
                    return answer
                },
                warn: { self.warnings.append($0) })
        }
    }

    private static func create(
        _ serverURL: String,
        confirmation: SyncConfirmation,
        in context: MachineSyncTestContext) async throws -> MachineSyncCreateResult
    {
        let values = ParsedValues(positional: [], options: ["server": [serverURL]], flags: [])
        return try await CodexBarCLI.syncCreate(
            SyncCreateSource(values: values, readStdin: { "" }),
            displayName: nil,
            confirmation: confirmation,
            environment: context.environment)
    }

    private static func pair(
        _ link: String,
        confirmation: SyncConfirmation,
        in context: MachineSyncTestContext) async throws -> MachineSyncPairResult
    {
        try await CodexBarCLI.syncPair(
            link,
            displayName: nil,
            confirmation: confirmation,
            environment: context.environment)
    }

    // MARK: - create

    @Test
    func `create stops before any request when the answer is no`() async throws {
        let context = MachineSyncTestContext(now: Self.now)
        defer { context.cleanup() }
        let terminal = Terminal()

        await #expect(throws: Self.refusal) {
            _ = try await Self.create(
                Self.cleartextURL,
                confirmation: terminal.confirmation(answer: "n"),
                in: context)
        }

        #expect(terminal.questions == [Self.question])
        #expect(terminal.warnings == [CodexBarCLI.syncCleartextWarning(host: "10.0.0.5")])
        #expect(context.server.requests.isEmpty)
        #expect(try context.store.loadSettings() == nil)
    }

    @Test
    func `create goes ahead after one yes`() async throws {
        let context = MachineSyncTestContext(now: Self.now)
        defer { context.cleanup() }
        let terminal = Terminal()

        let result = try await Self.create(
            Self.cleartextURL,
            confirmation: terminal.confirmation(answer: "y"),
            in: context)

        #expect(terminal.questions == [Self.question])
        #expect(terminal.warnings.count == 1)
        #expect(try context.store.loadSettings()?.pairingLink == result.link.link)
    }

    @Test
    func `--yes still warns but asks nothing`() async throws {
        let context = MachineSyncTestContext(now: Self.now)
        defer { context.cleanup() }
        let terminal = Terminal()

        _ = try await Self.create(
            Self.cleartextURL,
            confirmation: terminal.confirmation(answer: nil, yes: true),
            in: context)

        #expect(terminal.questions.isEmpty)
        #expect(terminal.warnings == [CodexBarCLI.syncCleartextWarning(host: "10.0.0.5")])
    }

    @Test
    func `JSON output refuses without asking`() async throws {
        let context = MachineSyncTestContext(now: Self.now)
        defer { context.cleanup() }
        let terminal = Terminal()

        await #expect(throws: Self.refusal) {
            _ = try await Self.create(
                Self.cleartextURL,
                confirmation: terminal.confirmation(answer: "y", json: true),
                in: context)
        }

        #expect(terminal.questions.isEmpty)
        #expect(context.server.requests.isEmpty)
    }

    @Test
    func `create reports a bad address without asking`() async throws {
        let context = MachineSyncTestContext(now: Self.now)
        defer { context.cleanup() }
        let terminal = Terminal()

        await #expect(throws: MachineSyncPairingLinkError.invalidPort) {
            _ = try await Self.create(
                "http://10.0.0.5:0",
                confirmation: terminal.confirmation(answer: "y"),
                in: context)
        }

        #expect(terminal.questions.isEmpty)
        #expect(terminal.warnings.isEmpty)
        #expect(context.server.requests.isEmpty)
    }

    // MARK: - pair

    @Test
    func `pair stops before any request when the answer is no`() async throws {
        let laptop = MachineSyncTestContext(now: Self.now)
        let desk = MachineSyncTestContext(now: Self.now, server: laptop.server)
        defer {
            laptop.cleanup()
            desk.cleanup()
        }
        let created = try await laptop.create(serverURL: Self.cleartextURL, allowCleartext: true)
        let requestsBefore = desk.server.requests.count
        let terminal = Terminal()

        await #expect(throws: Self.refusal) {
            _ = try await Self.pair(created.link.link, confirmation: terminal.confirmation(answer: "n"), in: desk)
        }

        #expect(terminal.questions == [Self.question])
        #expect(terminal.warnings == [CodexBarCLI.syncCleartextWarning(host: "10.0.0.5")])
        #expect(desk.server.requests.count == requestsBefore)
        #expect(try desk.store.loadSettings() == nil)
    }

    @Test
    func `pair trims the link and goes ahead after one yes`() async throws {
        let laptop = MachineSyncTestContext(now: Self.now)
        let desk = MachineSyncTestContext(now: Self.now, server: laptop.server)
        defer {
            laptop.cleanup()
            desk.cleanup()
        }
        let created = try await laptop.create(serverURL: Self.cleartextURL, allowCleartext: true)
        let terminal = Terminal()

        let result = try await Self.pair(
            " \(created.link.link)\n",
            confirmation: terminal.confirmation(answer: "y"),
            in: desk)

        #expect(terminal.questions == [Self.question])
        #expect(terminal.warnings.count == 1)
        #expect(result.link == created.link)
        #expect(try desk.store.loadSettings()?.pairingLink == created.link.link)
    }

    @Test
    func `pair reports a bad link without asking`() async throws {
        let context = MachineSyncTestContext(now: Self.now)
        defer { context.cleanup() }
        let terminal = Terminal()

        await #expect(throws: MachineSyncPairingLinkError.missingRootKey) {
            _ = try await Self.pair(
                "codexbar-sync+http://10.0.0.5:8787",
                confirmation: terminal.confirmation(answer: "y"),
                in: context)
        }

        #expect(terminal.questions.isEmpty)
        #expect(context.server.requests.isEmpty)
        #expect(try context.store.loadSettings() == nil)
    }

    @Test(arguments: ["codexbar-sync://sync.example.com#short", "codexbar-sync+http://10.0.0.5:8787"])
    func `pair on a paired Machine says so before looking at the link`(_ link: String) async throws {
        let context = MachineSyncTestContext(now: Self.now)
        defer { context.cleanup() }
        try await context.create()
        let terminal = Terminal()

        await #expect(throws: MachineSyncError.alreadyPaired) {
            _ = try await Self.pair(link, confirmation: terminal.confirmation(answer: "y"), in: context)
        }

        #expect(terminal.questions.isEmpty)
        #expect(terminal.warnings.isEmpty)
    }

    // MARK: - No question

    @Test(arguments: ["http://127.0.0.1:8787", "http://localhost:8787", "https://10.0.0.5:8787"])
    func `loopback and https never ask`(_ serverURL: String) async throws {
        let laptop = MachineSyncTestContext(now: Self.now)
        let desk = MachineSyncTestContext(now: Self.now, server: laptop.server)
        defer {
            laptop.cleanup()
            desk.cleanup()
        }
        let terminal = Terminal()

        let created = try await Self.create(
            serverURL,
            confirmation: terminal.confirmation(answer: "n"),
            in: laptop)
        let paired = try await Self.pair(
            created.link.link,
            confirmation: terminal.confirmation(answer: "n"),
            in: desk)

        #expect(paired.link == created.link)
        #expect(terminal.questions.isEmpty)
        #expect(terminal.warnings.isEmpty)
    }
}
