import Foundation
import Testing
@testable import CodexBarCore

@Suite
struct SpendBucketMergeLinuxTests {
    @Test
    func `local-log loader merges Pi sessions into the provider's own buckets`() throws {
        let env = try SpendBucketTestEnvironment()
        defer { env.cleanup() }

        let at = try SpendBucketTestEnvironment.utc(2026, 4, 2, 10, 15)
        try env.write(root: env.claudeProjectsRoot, relativePath: "project/session.jsonl", lines: [[
            "type": "assistant",
            "timestamp": SpendBucketTestEnvironment.iso(at),
            "requestId": "req_1",
            "message": [
                "id": "msg_1",
                "model": "claude-sonnet-4-6",
                "usage": [
                    "input_tokens": 10,
                    "cache_creation_input_tokens": 0,
                    "cache_read_input_tokens": 0,
                    "output_tokens": 5,
                ],
            ],
        ]])
        try env.write(root: env.piSessionsRoot, relativePath: "run/2026-04-02T10-00-00-000Z_s.jsonl", lines: [[
            "type": "message",
            "timestamp": SpendBucketTestEnvironment.iso(at),
            "message": [
                "role": "assistant",
                "provider": "anthropic",
                "model": "claude-sonnet-4-6",
                "usage": ["input": 20, "output": 4, "totalTokens": 24],
            ],
        ]])

        let buckets = try env.spendBuckets(
            provider: .claude,
            since: SpendBucketTestEnvironment.utc(2026, 4, 2, 0),
            until: SpendBucketTestEnvironment.utc(2026, 4, 3, 0))

        #expect(buckets.count == 1)
        #expect(buckets.first?.requests == 2)
        #expect(buckets.first?.inputTokens == 30)
        #expect(buckets.first?.outputTokens == 9)
        #expect(buckets.first?.totalTokens == 39)
    }
}
