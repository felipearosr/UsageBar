import Foundation
import Testing
@testable import CodexBarCore

/// Pins the Spend Buckets of fixed Claude, Pi and Codex logs. Token counts are added up by hand from the fixtures,
/// so these tests don't depend on how buckets are built.
@Suite
struct SpendBucketGoldenLinuxTests {
    private static let sonnet = "claude-sonnet-4-6"
    private static let opus = "claude-opus-4-6"
    private static let gpt = "gpt-5.4"

    /// Token counts with cache tokens kept out of `input`. A `nil` cache field is left out of the log line.
    private struct Tokens {
        let input: Int
        var output: Int
        let cacheRead: Int?
        let cacheWrite: Int?

        init(_ input: Int, _ output: Int, read: Int? = nil, write: Int? = nil) {
            self.input = input
            self.output = output
            self.cacheRead = read
            self.cacheWrite = write
        }

        var total: Int {
            self.input + self.output + (self.cacheRead ?? 0) + (self.cacheWrite ?? 0)
        }
    }

    /// One expected bucket. Counts are literals; `messages` are only used to price it.
    private struct Hour {
        let day: Int
        let hour: Int
        let model: String
        let tokens: Tokens
        let total: Int
        let requests: Int
        let messages: [Tokens]

        init(day: Int, _ hour: Int, _ model: String, _ tokens: Tokens, total: Int, requests: Int, of calls: [Tokens]) {
            self.day = day
            self.hour = hour
            self.model = model
            self.tokens = tokens
            self.total = total
            self.requests = requests
            self.messages = calls
        }
    }

    // MARK: - Loading and comparing

    private static func load(
        _ env: SpendBucketTestEnvironment,
        provider: UsageProvider,
        since: Date,
        until: Date) throws -> [CostUsageSpendBucket]
    {
        try env.spendBuckets(provider: provider, since: since, until: until)
    }

    /// Loads the fixture, compares the whole list, then loads it again with nothing changed.
    private static func expectGolden(
        _ env: SpendBucketTestEnvironment,
        provider: UsageProvider,
        _ hours: [Hour]) throws
    {
        let expected = try hours.map { try self.bucket(env, provider: provider, $0) }
        let since = try self.at(day: 1, 0)
        let until = try self.at(day: 5, 0)
        let buckets = try self.load(env, provider: provider, since: since, until: until)

        #expect(buckets.map(self.withoutCost) == expected.map(self.withoutCost))
        for (bucket, want) in zip(buckets, expected) {
            let cost = try #require(bucket.costUSD)
            let wantCost = try #require(want.costUSD)
            #expect(abs(cost - wantCost) < 1e-9, "\(want.model) at \(want.hourStart)")
        }

        let again = try self.load(env, provider: provider, since: since, until: until)
        #expect(again == buckets)
    }

    private static func withoutCost(_ bucket: CostUsageSpendBucket) -> CostUsageSpendBucket {
        var copy = bucket
        copy.costUSD = nil
        return copy
    }

    private static func bucket(
        _ env: SpendBucketTestEnvironment,
        provider: UsageProvider,
        _ hour: Hour) throws -> CostUsageSpendBucket
    {
        let cost = try provider == .codex
            ? self.codexCost(env, hour.messages)
            : self.claudeCost(env, hour.model, hour.messages)
        return try CostUsageSpendBucket(
            hourStart: self.at(day: hour.day, hour.hour),
            provider: provider,
            model: hour.model,
            costUSD: cost,
            inputTokens: hour.tokens.input,
            outputTokens: hour.tokens.output,
            cacheReadTokens: hour.tokens.cacheRead,
            cacheCreationTokens: hour.tokens.cacheWrite,
            totalTokens: hour.total,
            requests: hour.requests)
    }

    /// Sum of the messages priced one by one. The fixture's cache root keeps a price catalog in the home
    /// directory out of the result, as it does for the scanners.
    private static func claudeCost(
        _ env: SpendBucketTestEnvironment,
        _ model: String,
        _ messages: [Tokens]) throws -> Double
    {
        var sum = 0.0
        for tokens in messages {
            sum += try #require(CostUsagePricing.claudeCostUSD(
                model: model,
                inputTokens: tokens.input,
                cacheReadInputTokens: tokens.cacheRead ?? 0,
                cacheCreationInputTokens: tokens.cacheWrite ?? 0,
                outputTokens: tokens.output,
                modelsDevCacheRoot: env.cacheRoot))
        }
        return sum
    }

    /// Codex pricing takes the whole prompt as input, with cache tokens as a part of it.
    private static func codexCost(_ env: SpendBucketTestEnvironment, _ messages: [Tokens]) throws -> Double {
        var sum = 0.0
        for tokens in messages {
            sum += try #require(CostUsagePricing.codexCostUSD(
                model: self.gpt,
                inputTokens: tokens.input + (tokens.cacheRead ?? 0) + (tokens.cacheWrite ?? 0),
                cachedInputTokens: tokens.cacheRead ?? 0,
                outputTokens: tokens.output,
                cacheWriteInputTokens: tokens.cacheWrite ?? 0,
                modelsDevCacheRoot: env.cacheRoot))
        }
        return sum
    }

    // MARK: - Log lines

    /// A UTC time in April 2026.
    private static func at(day: Int, _ hour: Int, _ minute: Int = 0) throws -> Date {
        try SpendBucketTestEnvironment.utc(2026, 4, day, hour, minute)
    }

    private static func claudeLine(_ id: String, _ model: String, at date: Date, _ tokens: Tokens) -> [String: Any] {
        var usage: [String: Any] = ["input_tokens": tokens.input, "output_tokens": tokens.output]
        if let cacheRead = tokens.cacheRead { usage["cache_read_input_tokens"] = cacheRead }
        if let cacheWrite = tokens.cacheWrite { usage["cache_creation_input_tokens"] = cacheWrite }
        let message: [String: Any] = ["id": id, "model": model, "usage": usage]
        return [
            "type": "assistant",
            "timestamp": SpendBucketTestEnvironment.iso(date),
            "requestId": "req_\(id)",
            "message": message,
        ]
    }

    private static func piLine(
        _ id: String?,
        provider: String,
        model: String,
        at date: Date,
        _ tokens: Tokens) -> [String: Any]
    {
        var usage: [String: Any] = [
            "input": tokens.input,
            "output": tokens.output,
            "totalTokens": tokens.total,
        ]
        if let cacheRead = tokens.cacheRead { usage["cacheRead"] = cacheRead }
        if let cacheWrite = tokens.cacheWrite { usage["cacheWrite"] = cacheWrite }
        let message: [String: Any] = [
            "role": "assistant",
            "provider": provider,
            "model": model,
            "timestamp": Int(date.timeIntervalSince1970 * 1000),
            "usage": usage,
        ]
        var line: [String: Any] = [
            "type": "message",
            "timestamp": SpendBucketTestEnvironment.iso(date),
            "message": message,
        ]
        if let id { line["id"] = id }
        return line
    }

    private static func piClaude(_ id: String?, at date: Date, _ tokens: Tokens) -> [String: Any] {
        self.piLine(id, provider: "anthropic", model: self.sonnet, at: date, tokens)
    }

    private static func piCodex(_ id: String?, at date: Date, _ tokens: Tokens) -> [String: Any] {
        self.piLine(id, provider: "openai-codex", model: "openai/gpt-5.4", at: date, tokens)
    }

    /// A Codex `token_count` event: running session totals, with cached tokens included in `input`.
    private static func codexTotals(at date: Date, input: Int, cached: Int, output: Int) -> [String: Any] {
        let totals = ["input_tokens": input, "cached_input_tokens": cached, "output_tokens": output]
        let payload: [String: Any] = ["type": "token_count", "info": ["total_token_usage": totals]]
        return ["type": "event_msg", "timestamp": SpendBucketTestEnvironment.iso(date), "payload": payload]
    }

    // MARK: - Claude

    @Test
    func `claude logs give the expected buckets`() throws {
        let env = try SpendBucketTestEnvironment()
        defer { env.cleanup() }

        let a1 = Tokens(100, 10, read: 25, write: 50)
        let a2 = Tokens(40, 90, read: 300, write: 7)
        let a3 = Tokens(60, 120, read: 10, write: 20)
        let a4 = Tokens(9, 44, read: 500, write: 11)
        let a5 = Tokens(15, 25, read: 80, write: 5)
        let a6 = Tokens(40, 8)
        let a7 = Tokens(33, 12, read: 0, write: 0)
        let b1 = Tokens(200, 70, read: 5, write: 30)
        let b2 = Tokens(17, 6, read: 41, write: 3)
        let b3 = Tokens(21, 19, read: 8, write: 13)

        // The same streamed message as `a3`, before its output was complete.
        var a3Start = a3
        a3Start.output = 1
        var a3Middle = a3
        a3Middle.output = 35
        let a3Time = try Self.at(day: 2, 22, 40)

        try env.write(root: env.claudeProjectsRoot, relativePath: "project-a/session.jsonl", lines: [
            Self.claudeLine("a1", Self.sonnet, at: Self.at(day: 2, 22, 5), a1),
            Self.claudeLine("a2", Self.sonnet, at: Self.at(day: 2, 22, 20), a2),
            Self.claudeLine("a3", Self.sonnet, at: a3Time, a3Start),
            Self.claudeLine("a3", Self.sonnet, at: a3Time.addingTimeInterval(2), a3Middle),
            Self.claudeLine("a3", Self.sonnet, at: a3Time.addingTimeInterval(4), a3),
            Self.claudeLine("a4", Self.opus, at: Self.at(day: 2, 22, 50), a4),
            Self.claudeLine("a5", Self.sonnet, at: Self.at(day: 3, 0, 10), a5),
            Self.claudeLine("a6", Self.sonnet, at: Self.at(day: 3, 1, 15), a6),
            Self.claudeLine("a7", Self.opus, at: Self.at(day: 3, 2, 30), a7),
        ])
        try env.write(root: env.claudeProjectsRoot, relativePath: "project-b/session.jsonl", lines: [
            Self.claudeLine("b1", Self.sonnet, at: Self.at(day: 2, 22, 55), b1),
            Self.claudeLine("b2", Self.opus, at: Self.at(day: 2, 23, 30), b2),
            Self.claudeLine("b3", Self.opus, at: Self.at(day: 3, 0, 45), b3),
        ])

        let busy = Tokens(400, 290, read: 340, write: 107)
        try Self.expectGolden(env, provider: .claude, [
            Hour(day: 2, 22, Self.opus, Tokens(9, 44, read: 500, write: 11), total: 564, requests: 1, of: [a4]),
            Hour(day: 2, 22, Self.sonnet, busy, total: 1137, requests: 4, of: [a1, a2, a3, b1]),
            Hour(day: 2, 23, Self.opus, Tokens(17, 6, read: 41, write: 3), total: 67, requests: 1, of: [b2]),
            Hour(day: 3, 0, Self.opus, Tokens(21, 19, read: 8, write: 13), total: 61, requests: 1, of: [b3]),
            Hour(day: 3, 0, Self.sonnet, Tokens(15, 25, read: 80, write: 5), total: 125, requests: 1, of: [a5]),
            Hour(day: 3, 1, Self.sonnet, Tokens(40, 8, read: nil, write: nil), total: 48, requests: 1, of: [a6]),
            // The log reports 0 cache tokens here; the ledger reads a zero as absent.
            Hour(day: 3, 2, Self.opus, Tokens(33, 12, read: nil, write: nil), total: 45, requests: 1, of: [a7]),
        ])
    }

    // MARK: - Pi

    @Test
    func `pi logs give the expected buckets for claude and codex`() throws {
        let env = try SpendBucketTestEnvironment()
        defer { env.cleanup() }

        let c1 = Tokens(80, 20, read: 4, write: 6)
        let c2 = Tokens(30, 9)
        let c3 = Tokens(11, 2, read: 90)
        let cNoID = Tokens(7, 3, read: 2, write: 1)
        let cFork = Tokens(5, 1)
        let cNoHeader = Tokens(13, 4, read: 6, write: 2)
        let x1 = Tokens(120, 30, read: 10)
        let x2 = Tokens(300, 40)
        let xNoID = Tokens(50, 5)
        let xFork = Tokens(14, 6, read: 8)
        let xNoHeader = Tokens(22, 7, read: 3)

        let sharedClaude = try Self.piClaude("c1", at: Self.at(day: 2, 22, 5), c1)
        let sharedCodex = try Self.piCodex("x1", at: Self.at(day: 2, 22, 15), x1)
        try env.write(root: env.piSessionsRoot, relativePath: "run/2026-04-02T22-00-00-000Z_a.jsonl", lines: [
            ["type": "session", "id": "pi-session-a"],
            sharedClaude,
            Self.piClaude("c2", at: Self.at(day: 2, 22, 10), c2),
            sharedCodex,
            Self.piClaude(nil, at: Self.at(day: 2, 22, 20), cNoID),
            Self.piCodex(nil, at: Self.at(day: 2, 22, 25), xNoID),
            Self.piClaude("c3", at: Self.at(day: 3, 0, 5), c3),
            Self.piCodex("x2", at: Self.at(day: 3, 0, 20), x2),
        ])
        // A fork keeps the session id and repeats earlier entries.
        try env.write(root: env.piSessionsRoot, relativePath: "run/2026-04-02T22-30-00-000Z_b.jsonl", lines: [
            ["type": "session", "id": "pi-session-a"],
            sharedClaude,
            sharedCodex,
            Self.piClaude("c4", at: Self.at(day: 2, 22, 45), cFork),
            Self.piCodex("x4", at: Self.at(day: 2, 22, 50), xFork),
        ])
        // Without a session header, an entry id that another file also uses is a different entry.
        try env.write(root: env.piSessionsRoot, relativePath: "run/2026-04-02T22-35-00-000Z_c.jsonl", lines: [
            Self.piClaude("c1", at: Self.at(day: 2, 22, 35), cNoHeader),
            Self.piCodex("x1", at: Self.at(day: 2, 23, 10), xNoHeader),
        ])

        let busy = Tokens(135, 37, read: 12, write: 9)
        try Self.expectGolden(env, provider: .claude, [
            Hour(day: 2, 22, Self.sonnet, busy, total: 193, requests: 5, of: [c1, c2, cNoID, cFork, cNoHeader]),
            Hour(day: 3, 0, Self.sonnet, Tokens(11, 2, read: 90, write: nil), total: 103, requests: 1, of: [c3]),
        ])
        let busyCodex = Tokens(184, 41, read: 18, write: nil)
        try Self.expectGolden(env, provider: .codex, [
            Hour(day: 2, 22, Self.gpt, busyCodex, total: 243, requests: 3, of: [x1, xNoID, xFork]),
            Hour(day: 2, 23, Self.gpt, Tokens(22, 7, read: 3, write: nil), total: 32, requests: 1, of: [xNoHeader]),
            Hour(day: 3, 0, Self.gpt, Tokens(300, 40, read: nil, write: nil), total: 340, requests: 1, of: [x2]),
        ])
    }

    // MARK: - Native and Pi merged

    @Test
    func `claude and pi messages in one hour share a bucket`() throws {
        let env = try SpendBucketTestEnvironment()
        defer { env.cleanup() }

        // Only the native lines report cache reads and only Pi reports cache writes.
        let native1 = Tokens(10, 5, read: 70)
        let native2 = Tokens(3, 2, read: 8)
        let pi1 = Tokens(20, 4, write: 9)
        let piOnly = Tokens(6, 1, read: 2)
        try env.write(root: env.claudeProjectsRoot, relativePath: "project/session.jsonl", lines: [
            Self.claudeLine("n1", Self.sonnet, at: Self.at(day: 2, 10, 5), native1),
            Self.claudeLine("n2", Self.sonnet, at: Self.at(day: 2, 10, 40), native2),
        ])
        try env.write(root: env.piSessionsRoot, relativePath: "run/2026-04-02T10-00-00-000Z_s.jsonl", lines: [
            ["type": "session", "id": "pi-session"],
            Self.piClaude("p1", at: Self.at(day: 2, 10, 20), pi1),
            Self.piClaude("p2", at: Self.at(day: 2, 12, 20), piOnly),
        ])

        let busy = Tokens(33, 11, read: 78, write: 9)
        try Self.expectGolden(env, provider: .claude, [
            Hour(day: 2, 10, Self.sonnet, busy, total: 131, requests: 3, of: [native1, native2, pi1]),
            Hour(day: 2, 12, Self.sonnet, Tokens(6, 1, read: 2, write: nil), total: 9, requests: 1, of: [piOnly]),
        ])
    }

    @Test
    func `codex and pi messages in one hour share a bucket`() throws {
        let env = try SpendBucketTestEnvironment()
        defer { env.cleanup() }

        // What each native event adds to the running totals written below.
        let native1 = Tokens(800, 50, read: 200)
        let native2 = Tokens(300, 30, read: 300)
        let native3 = Tokens(300, 20, read: 100)
        // Codex logs have no cache-write count, so the merged hour keeps Pi's.
        let pi1 = Tokens(120, 30, read: 10, write: 5)
        let piOnly = Tokens(14, 6)
        let start = try SpendBucketTestEnvironment.iso(Self.at(day: 2, 10))
        try env.write(root: env.codexSessionsRoot, relativePath: "2026/04/02/rollout-native.jsonl", lines: [
            ["type": "session_meta", "timestamp": start, "payload": ["id": "native"]] as [String: Any],
            ["type": "turn_context", "timestamp": start, "payload": ["model": Self.gpt]] as [String: Any],
            Self.codexTotals(at: Self.at(day: 2, 10, 5), input: 1000, cached: 200, output: 50),
            Self.codexTotals(at: Self.at(day: 2, 10, 30), input: 1600, cached: 500, output: 80),
            Self.codexTotals(at: Self.at(day: 2, 11, 10), input: 2000, cached: 600, output: 100),
        ])
        try env.write(root: env.piSessionsRoot, relativePath: "run/2026-04-02T10-00-00-000Z_s.jsonl", lines: [
            ["type": "session", "id": "pi-session"],
            Self.piCodex("p1", at: Self.at(day: 2, 10, 15), pi1),
            Self.piCodex("p2", at: Self.at(day: 2, 12, 15), piOnly),
        ])

        let busy = Tokens(1220, 110, read: 510, write: 5)
        try Self.expectGolden(env, provider: .codex, [
            Hour(day: 2, 10, Self.gpt, busy, total: 1845, requests: 3, of: [native1, native2, pi1]),
            Hour(day: 2, 11, Self.gpt, Tokens(300, 20, read: 100, write: nil), total: 420, requests: 1, of: [native3]),
            Hour(day: 2, 12, Self.gpt, Tokens(14, 6, read: nil, write: nil), total: 20, requests: 1, of: [piOnly]),
        ])
    }
}
