import Foundation
import Testing
@testable import CodexBarCore

/// Machine Sync pushes that read real log files through the Spend Ledger.
@Suite
struct MachineSyncLedgerPushTests {
    private typealias Env = SpendBucketTestEnvironment

    /// A Machine whose spend source refreshes a new Spend Ledger from its logs on every push.
    private struct Machine {
        let env: SpendBucketTestEnvironment
        let context: MachineSyncTestContext

        func cleanup() {
            self.env.cleanup()
            self.context.cleanup()
        }

        func push() async throws -> (outcome: MachineSyncPushOutcome, work: CostUsageScanner.ClaudeScanWorkMetrics) {
            let env = self.env
            let recorder = CostUsageScanner.ClaudeScanWorkRecorder()
            var environment = self.context.environment
            environment.spendSource = { since, until in
                try CostUsageScanner.withClaudeScanWorkRecorderForTesting(recorder) {
                    try MachineSyncSpend.providers.flatMap {
                        try env.spendBuckets(provider: $0, since: since, until: until)
                    }
                }
            }
            let outcome = try await MachineSyncPusher.push(environment: environment)
            return (outcome, recorder.snapshot())
        }

        /// Decrypts a day blob the server holds.
        func dayBlob(_ name: String) throws -> MachineSyncDayBlob {
            let settings = try #require(try self.context.store.loadSettings())
            let link = try MachineSyncPairingLink(parsing: #require(settings.pairingLink))
            let envelope = try #require(self.context.server.blob(machineID: settings.machineID, name: name))
            let plaintext = try MachineSyncEnvelope.open(
                envelope,
                encKey: link.keys.encKey,
                address: MachineSyncBlobAddress(
                    groupID: link.keys.groupIDBase64URL,
                    machineID: settings.machineID,
                    name: name))
            return try JSONDecoder().decode(MachineSyncDayBlob.self, from: plaintext)
        }
    }

    private static let claudeModel = "claude-sonnet-4-20250514"
    private static let piClaudeModel = "claude-sonnet-4-6"
    private static let codexModel = "gpt-5.4"

    /// A UTC time in September 2026.
    private static func at(day: Int, _ hour: Int, _ minute: Int = 0) -> Date {
        MachineSyncTestContext.utc(2026, 9, day, hour, minute)
    }

    /// A Machine at 2026-09-24 12:30 UTC, just paired to a server that keeps days from September 19 on. Each of
    /// its three log sources also has Spend from before that.
    private static func pairedMachine() async throws -> Machine {
        let machine = try Machine(
            env: SpendBucketTestEnvironment(),
            context: MachineSyncTestContext(now: self.at(day: 24, 12, 30)))
        do {
            try self.writeLogs(machine.env)
            machine.context.server.retentionDays = 5
            try await machine.context.create()
        } catch {
            machine.cleanup()
            throw error
        }
        return machine
    }

    private static func writeLogs(_ env: SpendBucketTestEnvironment) throws {
        try env.write(root: env.claudeProjectsRoot, relativePath: "project/session.jsonl", lines: [
            Env.claudeMessage(at: self.at(day: 18, 23, 50), messageId: "msg_old"),
            Env.claudeMessage(at: self.at(day: 19, 8, 10), messageId: "msg_1"),
            Env.claudeMessage(
                at: self.at(day: 22, 14, 5),
                messageId: "msg_2",
                input: 40,
                cacheCreate: 20,
                cacheRead: 300,
                output: 60),
            Env.claudeMessage(
                at: self.at(day: 22, 14, 45),
                messageId: "msg_3",
                input: 10,
                cacheCreate: 5,
                cacheRead: 15,
                output: 2),
        ])
        try env.writeCodexSession(id: "old", startedAt: self.at(day: 17, 10), events: [
            .init(offset: 0, input: 500, cached: 100, output: 5),
        ])
        try env.writeCodexSession(id: "first", startedAt: self.at(day: 19, 9), events: [
            .init(offset: 0, input: 1000, cached: 200, output: 50),
        ])
        try env.writeCodexSession(id: "today", startedAt: self.at(day: 24, 9), events: [
            .init(offset: 0, input: 1000, cached: 200, output: 50),
            .init(offset: 600, input: 2500, cached: 900, output: 120),
        ])
        try env.write(root: env.piSessionsRoot, relativePath: "run/2026-09-18T20-00-00-000Z_s.jsonl", lines: [
            Env.piMessage(at: self.at(day: 18, 20)),
            Env.piMessage(at: self.at(day: 23, 16, 30)),
            Env.piMessage(
                at: self.at(day: 24, 9, 20),
                provider: "openai-codex",
                model: "openai/gpt-5.4",
                usage: ["input": 120, "output": 30, "cacheRead": 10, "totalTokens": 160]),
            Env.piMessage(at: self.at(day: 24, 11)),
        ])
    }

    private static let fixtureDays = ["day-2026-09-19", "day-2026-09-22", "day-2026-09-23", "day-2026-09-24"]

    /// What each day of `writeLogs` adds up to, by hand. A push from before the ledger was read
    /// uploaded the same.
    private static let expectedDays: [String: [MachineSyncDayBlob.Bucket]] = [
        "day-2026-09-19": [
            .init(
                hour: 8,
                provider: "claude",
                model: Self.claudeModel,
                costUSD: 645e-6,
                inputTokens: 100,
                outputTokens: 10,
                cacheReadTokens: 25,
                cacheCreationTokens: 50,
                totalTokens: 185,
                requests: 1),
            .init(
                hour: 9,
                provider: "codex",
                model: Self.codexModel,
                costUSD: 2800e-6,
                inputTokens: 800,
                outputTokens: 50,
                cacheReadTokens: 200,
                cacheCreationTokens: nil,
                totalTokens: 1050,
                requests: 1),
        ],
        "day-2026-09-22": [
            .init(
                hour: 14,
                provider: "claude",
                model: Self.claudeModel,
                costUSD: 1268.25e-6,
                inputTokens: 50,
                outputTokens: 62,
                cacheReadTokens: 315,
                cacheCreationTokens: 25,
                totalTokens: 452,
                requests: 2),
        ],
        "day-2026-09-23": [
            .init(
                hour: 16,
                provider: "claude",
                model: Self.piClaudeModel,
                costUSD: 563.7e-6,
                inputTokens: 80,
                outputTokens: 20,
                cacheReadTokens: 4,
                cacheCreationTokens: 6,
                totalTokens: 110,
                requests: 1),
        ],
        "day-2026-09-24": [
            // Two Codex events and one Pi message.
            .init(
                hour: 9,
                provider: "codex",
                model: Self.codexModel,
                costUSD: 6777.5e-6,
                inputTokens: 1720,
                outputTokens: 150,
                cacheReadTokens: 910,
                cacheCreationTokens: nil,
                totalTokens: 2780,
                requests: 3),
            .init(
                hour: 11,
                provider: "claude",
                model: Self.piClaudeModel,
                costUSD: 563.7e-6,
                inputTokens: 80,
                outputTokens: 20,
                cacheReadTokens: 4,
                cacheCreationTokens: 6,
                totalTokens: 110,
                requests: 1),
        ],
    ]

    @Test
    func `the first push after pairing uploads every logged day inside retention`() async throws {
        let machine = try await Self.pairedMachine()
        defer { machine.cleanup() }

        let first = try await machine.push()

        #expect(first.outcome == .pushed(uploaded: Self.fixtureDays + ["profile"], unchanged: 0))
        #expect(machine.context.server.putNames == Self.fixtureDays + ["profile"])
        for name in Self.fixtureDays {
            var buckets = try machine.dayBlob(name).buckets
            let expected = try #require(Self.expectedDays[name])
            try #require(buckets.count == expected.count, "\(name)")
            for index in buckets.indices {
                let cost = try #require(buckets[index].costUSD)
                let expectedCost = try #require(expected[index].costUSD)
                #expect(abs(cost - expectedCost) < 1e-12, "\(name): \(cost)")
                buckets[index].costUSD = expectedCost
            }
            #expect(buckets == expected, "\(name)")
        }
    }

    @Test
    func `the first push without a ledger file uploads no day again`() async throws {
        let machine = try await Self.pairedMachine()
        defer { machine.cleanup() }
        _ = try await machine.push()
        // The build before the ledger left only the scanner caches and the push state.
        for provider in MachineSyncSpend.providers {
            try FileManager.default.removeItem(
                at: SpendLedger.cacheFileURL(provider: provider, cacheRoot: machine.env.cacheRoot))
        }

        let second = try await machine.push()

        // Unchanged: yesterday, today and the profile.
        #expect(second.outcome == .pushed(uploaded: [], unchanged: 3))
        #expect(second.work.transcriptParses == 0)
    }

    @Test
    func `a backfill from kept caches gives the same day blobs`() async throws {
        let machine = try await Self.pairedMachine()
        defer { machine.cleanup() }
        _ = try await machine.push()
        for provider in MachineSyncSpend.providers {
            try FileManager.default.removeItem(
                at: SpendLedger.cacheFileURL(provider: provider, cacheRoot: machine.env.cacheRoot))
        }
        var state = try #require(try machine.context.store.loadState())
        state.backfilledAt = nil
        try machine.context.store.saveState(state)

        let backfill = try await machine.push()

        // Every day and the profile hash the same as what was uploaded before.
        #expect(backfill.outcome == .pushed(uploaded: [], unchanged: Self.fixtureDays.count + 1))
        #expect(backfill.work.transcriptParses == 0)
    }

    @Test
    func `a push with no new rows prices no claude row and uploads no day`() async throws {
        let machine = try await Self.pairedMachine()
        defer { machine.cleanup() }
        let first = try await machine.push()
        // The recorder does see the spend source's work.
        #expect(first.work.repricedRows > 0)

        // The first push of the smaller window shrinks the ledger; from then on nothing is written either.
        let second = try await machine.push()
        #expect(second.work.repricedRows == 0)
        #expect(second.outcome == .pushed(uploaded: [], unchanged: 3))
        func ledgerFiles() throws -> [CostUsageClaudeFileStamp] {
            try MachineSyncSpend.providers.map {
                try #require(CostUsageClaudeFileStamp.read(
                    at: SpendLedger.cacheFileURL(provider: $0, cacheRoot: machine.env.cacheRoot)))
            }
        }
        let written = try ledgerFiles()

        let third = try await machine.push()

        #expect(third.work.repricedRows == 0)
        #expect(try ledgerFiles() == written)
    }
}
