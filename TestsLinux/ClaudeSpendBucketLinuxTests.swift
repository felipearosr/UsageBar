import Foundation
import Testing
@testable import CodexBarCore

@Suite
struct ClaudeSpendBucketLinuxTests {
    private static let pricedModel = "claude-sonnet-4-20250514"

    private static func load(
        _ env: SpendBucketTestEnvironment,
        since: Date,
        until: Date) throws -> [CostUsageSpendBucket]
    {
        try env.spendBuckets(provider: .claude, since: since, until: until)
    }

    @Test
    func `session crossing UTC midnight splits into hours on both days`() throws {
        let env = try SpendBucketTestEnvironment()
        defer { env.cleanup() }

        let beforeMidnight = try SpendBucketTestEnvironment.utc(2025, 12, 20, 23, 30)
        let alsoBeforeMidnight = try SpendBucketTestEnvironment.utc(2025, 12, 20, 23, 50)
        let afterMidnight = try SpendBucketTestEnvironment.utc(2025, 12, 21, 0, 15)
        try env.write(root: env.claudeProjectsRoot, relativePath: "project-a/session.jsonl", lines: [
            SpendBucketTestEnvironment.claudeMessage(at: beforeMidnight, messageId: "msg_1"),
            SpendBucketTestEnvironment.claudeMessage(at: alsoBeforeMidnight, messageId: "msg_2", input: 1, output: 2),
            SpendBucketTestEnvironment.claudeMessage(at: afterMidnight, messageId: "msg_3"),
        ])

        let buckets = try Self.load(
            env,
            since: SpendBucketTestEnvironment.utc(2025, 12, 20, 0),
            until: SpendBucketTestEnvironment.utc(2025, 12, 22, 0))

        #expect(try buckets.map(\.hourStart) == [
            SpendBucketTestEnvironment.utc(2025, 12, 20, 23),
            SpendBucketTestEnvironment.utc(2025, 12, 21, 0),
        ])
        let late = try #require(buckets.first)
        #expect(late.provider == .claude)
        #expect(late.model == Self.pricedModel)
        #expect(late.requests == 2)
        #expect(late.inputTokens == 101)
        #expect(late.outputTokens == 12)
        #expect(late.cacheReadTokens == 50)
        #expect(late.cacheCreationTokens == 100)
        #expect(late.totalTokens == 263)
        #expect((late.costUSD ?? 0) > 0)
        #expect(buckets[1].requests == 1)
    }

    @Test
    func `streaming chunks of one message count once`() throws {
        let env = try SpendBucketTestEnvironment()
        defer { env.cleanup() }

        let start = try SpendBucketTestEnvironment.utc(2025, 12, 20, 14, 0)
        try env.write(root: env.claudeProjectsRoot, relativePath: "project-a/session.jsonl", lines: [
            SpendBucketTestEnvironment.claudeMessage(at: start, messageId: "msg_1"),
            SpendBucketTestEnvironment.claudeMessage(at: start.addingTimeInterval(1), messageId: "msg_1"),
        ])

        let buckets = try Self.load(
            env,
            since: SpendBucketTestEnvironment.utc(2025, 12, 20, 0),
            until: SpendBucketTestEnvironment.utc(2025, 12, 21, 0))

        #expect(buckets.count == 1)
        #expect(buckets.first?.requests == 1)
        #expect(buckets.first?.totalTokens == 185)
    }

    @Test
    func `unknown pricing omits cost but keeps tokens`() throws {
        let env = try SpendBucketTestEnvironment()
        defer { env.cleanup() }

        let start = try SpendBucketTestEnvironment.utc(2025, 12, 20, 9, 0)
        try env.write(root: env.claudeProjectsRoot, relativePath: "project-a/session.jsonl", lines: [
            SpendBucketTestEnvironment.claudeMessage(at: start, model: "claude-fictional-model-x", messageId: "msg_1"),
        ])

        let buckets = try Self.load(
            env,
            since: SpendBucketTestEnvironment.utc(2025, 12, 20, 0),
            until: SpendBucketTestEnvironment.utc(2025, 12, 21, 0))

        #expect(buckets.count == 1)
        #expect(buckets.first?.costUSD == nil)
        #expect(buckets.first?.unpricedRequests == 1)
        #expect(buckets.first?.totalTokens == 185)
    }

    @Test
    func `an incomplete streaming message leaves the cost of the complete one`() throws {
        let env = try SpendBucketTestEnvironment()
        defer { env.cleanup() }

        let start = try SpendBucketTestEnvironment.utc(2025, 12, 20, 14, 0)
        var incomplete = SpendBucketTestEnvironment.claudeMessage(
            at: start.addingTimeInterval(60),
            messageId: "msg_2",
            output: 0)
        var message = try #require(incomplete["message"] as? [String: Any])
        message["stop_reason"] = NSNull()
        // The scanner takes a message for incomplete only when its usage has no cache fields at all.
        message["usage"] = ["input_tokens": 100, "output_tokens": 0]
        incomplete["message"] = message
        try env.write(root: env.claudeProjectsRoot, relativePath: "project-a/session.jsonl", lines: [
            SpendBucketTestEnvironment.claudeMessage(at: start, messageId: "msg_1"),
            incomplete,
        ])

        let buckets = try Self.load(
            env,
            since: SpendBucketTestEnvironment.utc(2025, 12, 20, 0),
            until: SpendBucketTestEnvironment.utc(2025, 12, 21, 0))

        #expect(buckets.count == 1)
        let bucket = try #require(buckets.first)
        let expectedCost = try #require(CostUsagePricing.claudeCostUSD(
            model: Self.pricedModel,
            inputTokens: 100,
            cacheReadInputTokens: 25,
            cacheCreationInputTokens: 50,
            outputTokens: 10,
            modelsDevCacheRoot: env.cacheRoot))
        let cost = try #require(bucket.costUSD)
        #expect(abs(cost - expectedCost) < 0.000001)
        #expect(bucket.requests == 2)
        #expect(bucket.unpricedRequests == 1)
        #expect(bucket.totalTokens == 185)
    }

    @Test
    func `buckets outside the requested window are dropped`() throws {
        let env = try SpendBucketTestEnvironment()
        defer { env.cleanup() }

        try env.write(root: env.claudeProjectsRoot, relativePath: "project-a/session.jsonl", lines: [
            SpendBucketTestEnvironment.claudeMessage(
                at: SpendBucketTestEnvironment.utc(2025, 12, 20, 9, 30),
                messageId: "msg_1"),
            SpendBucketTestEnvironment.claudeMessage(
                at: SpendBucketTestEnvironment.utc(2025, 12, 20, 10, 30),
                messageId: "msg_2"),
        ])

        let buckets = try Self.load(
            env,
            since: SpendBucketTestEnvironment.utc(2025, 12, 20, 10),
            until: SpendBucketTestEnvironment.utc(2025, 12, 20, 11))

        #expect(try buckets.map(\.hourStart) == [SpendBucketTestEnvironment.utc(2025, 12, 20, 10)])
    }

    @Test
    func `fields the log omits stay absent`() throws {
        let env = try SpendBucketTestEnvironment()
        defer { env.cleanup() }

        let at = try SpendBucketTestEnvironment.utc(2025, 12, 20, 9, 0)
        try env.write(root: env.claudeProjectsRoot, relativePath: "project-a/session.jsonl", lines: [[
            "type": "assistant",
            "timestamp": SpendBucketTestEnvironment.iso(at),
            "requestId": "req_1",
            "message": [
                "id": "msg_1",
                "model": Self.pricedModel,
                "usage": ["input_tokens": 40, "output_tokens": 8, "cache_read_input_tokens": NSNull()],
            ],
        ]])

        let buckets = try Self.load(
            env,
            since: SpendBucketTestEnvironment.utc(2025, 12, 20, 0),
            until: SpendBucketTestEnvironment.utc(2025, 12, 21, 0))

        let bucket = try #require(buckets.first)
        #expect(bucket.inputTokens == 40)
        #expect(bucket.outputTokens == 8)
        #expect(bucket.cacheReadTokens == nil)
        #expect(bucket.cacheCreationTokens == nil)
        #expect(bucket.totalTokens == 48)
    }

    @Test
    func `fields the log reports as zero read as absent`() throws {
        let env = try SpendBucketTestEnvironment()
        defer { env.cleanup() }

        let at = try SpendBucketTestEnvironment.utc(2025, 12, 20, 9, 0)
        try env.write(root: env.claudeProjectsRoot, relativePath: "project-a/session.jsonl", lines: [[
            "type": "assistant",
            "timestamp": SpendBucketTestEnvironment.iso(at),
            "requestId": "req_1",
            "message": [
                "id": "msg_1",
                "model": Self.pricedModel,
                "usage": [
                    "input_tokens": 40,
                    "output_tokens": 0,
                    "cache_read_input_tokens": 0,
                    "cache_creation_input_tokens": 5,
                ],
            ],
        ]])

        let buckets = try Self.load(
            env,
            since: SpendBucketTestEnvironment.utc(2025, 12, 20, 0),
            until: SpendBucketTestEnvironment.utc(2025, 12, 21, 0))

        let bucket = try #require(buckets.first)
        #expect(bucket.inputTokens == 40)
        #expect(bucket.outputTokens == nil)
        #expect(bucket.cacheReadTokens == nil)
        #expect(bucket.cacheCreationTokens == 5)
        #expect(bucket.totalTokens == 45)
    }
}
