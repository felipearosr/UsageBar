import Commander
import Foundation
import Testing
@testable import CodexBarCLI
@testable import CodexBarCore

struct CLISyncStatusTextTests {
    private static let now = MachineSyncTestContext.utc(2026, 9, 24, 12, 30)

    private static func status(expiresAt: Date? = nil) -> MachineSyncStatus {
        var cache = MachineSyncCache(groupID: "g")
        cache.expiresAt = expiresAt
        cache.retentionDays = 400
        var laptop = MachineSyncCache.Machine(lastSeen: Self.now.addingTimeInterval(-60))
        laptop.profile = MachineSyncProfile(
            displayName: "laptop",
            platform: "linux",
            clientVersion: "0.24.0",
            coverageStart: "2026-06-25",
            pushedAt: nil)
        laptop.days["2026-09-24"] = MachineSyncDayBlob(buckets: [
            .init(
                hour: 9,
                provider: "claude",
                model: "claude-sonnet-4-5",
                costUSD: 1.84,
                inputTokens: nil,
                outputTokens: nil,
                cacheReadTokens: nil,
                cacheCreationTokens: nil,
                totalTokens: 435_683,
                requests: 41),
            .init(
                hour: 10,
                provider: "codex",
                model: "gpt-5",
                costUSD: nil,
                inputTokens: nil,
                outputTokens: nil,
                cacheReadTokens: nil,
                cacheCreationTokens: nil,
                totalTokens: 1000,
                requests: 1),
        ])
        cache.machines["oKGio6SlpqeoqaqrrK2urw"] = laptop
        cache.machines["AAAAAAAAAAAAAAAAAAAAAA"] = MachineSyncCache
            .Machine(lastSeen: Self.now.addingTimeInterval(-7200))
        cache.errors["AAAAAAAAAAAAAAAAAAAAAA/day-2026-09-24"] = MachineSyncCache.BlobError(
            machineID: "AAAAAAAAAAAAAAAAAAAAAA",
            name: "day-2026-09-24",
            reason: "couldn't decrypt")
        return MachineSyncStatus(
            cache: cache,
            thisMachineID: "oKGio6SlpqeoqaqrrK2urw",
            reportingDay: MachineSyncReportingDay(timeZone: "UTC", startHour: 4),
            now: Self.now)
    }

    private static let offline = MachineSyncFailure(MachineSyncError.network("offline"))

    private static func snapshot(
        expiresAt: Date? = nil,
        refreshedAt: Date? = Self.now,
        failure: MachineSyncFailure? = nil) -> MachineSyncSnapshot
    {
        MachineSyncSnapshot(status: self.status(expiresAt: expiresAt), refreshedAt: refreshedAt, failure: failure)
    }

    private static func json(_ snapshot: MachineSyncSnapshot) throws -> [String: Any] {
        let text = try #require(CodexBarCLI.encodeJSON(SyncStatusPayload(snapshot), pretty: false))
        return try #require(JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String: Any])
    }

    private static func values(_ options: [String: [String]] = [:]) -> ParsedValues {
        ParsedValues(positional: [], options: options, flags: [])
    }

    @Test
    func `status text shows Coverage as a date range and every Machine`() {
        let text = CodexBarCLI.syncStatusText(Self.snapshot())

        #expect(!text.contains("Stale"))
        #expect(text.contains("Today is 2026-09-24 (Reporting Day: UTC, days start at 04:00)."))
        #expect(text.contains("laptop (this Machine) · active · last seen 1 min ago"))
        #expect(text.contains("  Today    $1.84 + unpriced · 437K tokens · 42 requests"))
        #expect(text.contains("  Coverage 2026-06-25 to 2026-09-24"))
        #expect(text.contains("    claude claude-sonnet-4-5  $1.84"))
        #expect(text.contains("    codex gpt-5               unpriced"))
        #expect(text.contains("  Today    $0.00 · 0 tokens · 0 requests"))
        #expect(text.contains("AAAAAAAAAAAAAAAAAAAAAA · inactive · last seen 2 h ago"))
        #expect(text.contains("  Coverage none yet"))
        #expect(text.contains("All Machines: today $1.84 + unpriced · 30 days $1.84 + unpriced"))
        #expect(text.contains("Skipped 1 unreadable blob:\n  AAAAAAAAAAAAAAAAAAAAAA day-2026-09-24: couldn't decrypt"))
    }

    @Test
    func `neither the text nor the JSON ever says lifetime`() throws {
        let snapshot = Self.snapshot()
        let json = try #require(CodexBarCLI.encodeJSON(SyncStatusPayload(snapshot), pretty: true))

        #expect(!CodexBarCLI.syncStatusText(snapshot).lowercased().contains("lifetime"))
        #expect(!json.lowercased().contains("lifetime"))
        #expect(json.contains(#""coverage" : {"#))
        #expect(json.contains(#""from" : "2026-06-25""#))
        #expect(json.contains(#""machineId" : "AAAAAAAAAAAAAAAAAAAAAA""#))
        #expect(!json.contains("machineID"))
    }

    @Test
    func `status text says when the Sync Group ends`() {
        func text(_ left: TimeInterval) -> String {
            CodexBarCLI.syncStatusText(Self.snapshot(expiresAt: Self.now.addingTimeInterval(left)))
        }
        let day: TimeInterval = 86400

        #expect(text(60 * day).contains("\nSync ends in 60 days (2026-11-23).\n"))
        #expect(text(1.5 * day).contains("\nSync ends in 2 days (2026-09-26).\n"))
        #expect(text(day).contains("\nSync ends in 1 day (2026-09-25).\n"))
        #expect(text(1).contains("\nSync ends in 1 day (2026-09-24).\n"))
        #expect(text(0).contains("\nSync has ended, data is read-only until 2026-10-24.\n"))
        #expect(text(-30 * day + 1).contains("data is read-only until 2026-09-24."))
        #expect(text(-30 * day).contains("\nSync has ended.\n"))
    }

    @Test
    func `the JSON has expiresAt only for a group that expires`() throws {
        let expiring = Self.snapshot(expiresAt: Self.now.addingTimeInterval(86400))
        let json = try #require(CodexBarCLI.encodeJSON(SyncStatusPayload(expiring), pretty: false))
        #expect(json.contains(#""expiresAt":"2026-09-25T12:30:00Z""#))

        let endless = Self.snapshot()
        #expect(try !#require(CodexBarCLI.encodeJSON(SyncStatusPayload(endless), pretty: false)).contains("expiresAt"))
        #expect(!CodexBarCLI.syncStatusText(endless).contains("Sync ends"))
        #expect(!CodexBarCLI.syncStatusText(endless).contains("Sync has ended"))
    }

    @Test
    func `text after a failed refresh starts with how old the data is and why`() {
        let fresh = CodexBarCLI.syncStatusText(Self.snapshot())
        let stale = Self.snapshot(refreshedAt: Self.now.addingTimeInterval(-7200), failure: Self.offline)
        #expect(CodexBarCLI.syncStatusText(stale)
            == "Stale: showing data from 2 h ago. \(Self.offline.message)\n\n\(fresh)")

        let undated = Self.snapshot(refreshedAt: nil, failure: Self.offline)
        #expect(CodexBarCLI.syncStatusText(undated)
            == "Stale: showing data of unknown age. \(Self.offline.message)\n\n\(fresh)")
    }

    @Test
    func `JSON adds refreshedAt beside the status fields and no error when fresh`() throws {
        let object = try Self.json(Self.snapshot())
        #expect(Set(object.keys) == [
            "generatedAt", "reportingDay", "today", "machines", "total", "errors", "refreshedAt",
        ])
        #expect(object["refreshedAt"] as? String == "2026-09-24T12:30:00Z")
        #expect(object["today"] as? String == "2026-09-24")
        #expect((object["machines"] as? [Any])?.count == 2)
        #expect((object["errors"] as? [Any])?.count == 1)
    }

    @Test
    func `JSON after a failed refresh keeps the status fields and says why`() throws {
        let object = try Self.json(Self.snapshot(
            refreshedAt: Self.now.addingTimeInterval(-7200),
            failure: Self.offline))
        #expect(object["error"] as? String == Self.offline.message)
        #expect(object["reason"] as? String == "network")
        #expect(object["refreshedAt"] as? String == "2026-09-24T10:30:00Z")
        #expect((object["machines"] as? [Any])?.count == 2)
        #expect((object["errors"] as? [Any])?.count == 1)
    }

    @Test
    func `each Reporting Day flag replaces only its own half`() throws {
        let berlin4 = MachineSyncReportingDay(timeZone: "Europe/Berlin", startHour: 4)
        func merged(
            _ options: [String: [String]],
            saved: MachineSyncReportingDay?) throws -> MachineSyncReportingDay
        {
            try CodexBarCLI.syncStatusReportingDay(Self.values(options), saved: saved)
        }

        #expect(try merged([:], saved: nil) == MachineSyncReportingDay())
        #expect(try merged([:], saved: berlin4) == berlin4)
        #expect(try merged(["timezone": ["UTC"]], saved: berlin4)
            == MachineSyncReportingDay(timeZone: "UTC", startHour: 4))
        #expect(try merged(["dayStart": ["6"]], saved: berlin4)
            == MachineSyncReportingDay(timeZone: "Europe/Berlin", startHour: 6))
        #expect(try merged(["timezone": ["UTC"], "dayStart": ["6"]], saved: berlin4)
            == MachineSyncReportingDay(timeZone: "UTC", startHour: 6))
    }

    @Test
    func `unusable Reporting Day flags are refused`() {
        #expect(throws: SyncStatusArgumentError(message: "--day-start takes an hour from 0 to 23.")) {
            try CodexBarCLI.syncStatusReportingDay(Self.values(["dayStart": ["six"]]), saved: nil)
        }
        let invalid = SyncStatusArgumentError(
            message: "Invalid Reporting Day: use an IANA timezone (e.g. Europe/Berlin) and a start hour 0-23.")
        for options in [["dayStart": ["24"]], ["timezone": ["Mars/Olympus"]]] {
            #expect(throws: invalid) {
                try CodexBarCLI.syncStatusReportingDay(Self.values(options), saved: nil)
            }
        }
    }

    @Test
    func `the command reads the group and falls back to the last good data`() async throws {
        let context = MachineSyncTestContext(now: Self.now)
        defer { context.cleanup() }
        try await context.create()
        _ = try await context.push()
        let values = Self.values(["timezone": ["UTC"], "dayStart": ["4"]])

        // Never read before: nothing to show, so the command fails with this.
        context.server.failNextWithNetworkError()
        let first = try await CodexBarCLI.readSyncStatus(values, environment: context.environment)
        #expect(first.status == nil)
        #expect(first.failure?.reason == "network")

        let fresh = try await CodexBarCLI.readSyncStatus(values, environment: context.environment)
        #expect(fresh.failure == nil)
        #expect(fresh.status?.machines.count == 1)
        #expect(fresh.status?.reportingDay.timeZone == "UTC")
        #expect(fresh.status?.reportingDay.startHour == 4)

        context.server.failNextWithNetworkError()
        let stale = try await CodexBarCLI.readSyncStatus(values, environment: context.environment)
        #expect(stale.status?.machines.count == 1)
        #expect(stale.refreshedAt == Self.now)
        #expect(stale.failure?.reason == "network")
    }

    @Test
    func `last seen reads as a relative time`() {
        #expect(CodexBarCLI.syncLastSeenText(nil, now: Self.now) == "never")
        #expect(CodexBarCLI.syncLastSeenText(Self.now.addingTimeInterval(-30), now: Self.now) == "just now")
        #expect(CodexBarCLI.syncLastSeenText(Self.now.addingTimeInterval(-90000), now: Self.now) == "1 d ago")
    }
}
