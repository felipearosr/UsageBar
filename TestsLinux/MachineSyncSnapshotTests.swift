import Foundation
@testable import CodexBarCore
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
import Testing

struct MachineSyncSnapshotTests {
    private struct CancelledTransport: ProviderHTTPTransport {
        func data(for _: URLRequest) async throws -> (Data, URLResponse) {
            throw CancellationError()
        }
    }

    private static let now = MachineSyncTestContext.utc(2026, 9, 24, 12, 30)

    /// A paired Machine that pushed one $2 bucket at 09:00 UTC and hasn't read its Sync Group yet.
    private static func pushedContext() async throws -> MachineSyncTestContext {
        let context = MachineSyncTestContext(now: Self.now)
        context.spend.buckets = [MachineSyncTestContext.bucket(MachineSyncTestContext.utc(2026, 9, 24, 9), cost: 2)]
        try await context.create()
        _ = try await context.push()
        return context
    }

    private static func read(
        _ context: MachineSyncTestContext,
        refresh: Bool,
        reportingDay: MachineSyncReportingDay? = nil) async throws -> MachineSyncSnapshot
    {
        try await MachineSyncSnapshot.read(
            session: MachineSyncSession.open(environment: context.environment),
            refresh: refresh,
            reportingDay: reportingDay,
            environment: context.environment)
    }

    @Test
    func `a refresh shows what the server has`() async throws {
        let context = try await Self.pushedContext()
        defer { context.cleanup() }

        let snapshot = try await Self.read(context, refresh: true)

        #expect(snapshot.failure == nil)
        #expect(snapshot.refreshedAt == Self.now)
        let status = try #require(snapshot.status)
        #expect(status.generatedAt == Self.now)
        #expect(status.machines.map(\.isThisMachine) == [true])
        #expect(status.total.last30Days.costUSD == 2)
        // Nothing saved: the system timezone, with days starting at midnight.
        #expect(status.reportingDay.timeZone == TimeZone.current.identifier)
        #expect(status.reportingDay.startHour == 0)
    }

    @Test
    func `a failed refresh keeps the last good data and says why`() async throws {
        var context = try await Self.pushedContext()
        defer { context.cleanup() }
        _ = try await context.refresh()
        let cacheFile = try Data(contentsOf: context.store.cacheURL)

        context.now = Self.now.addingTimeInterval(600)
        context.server.failNextWithNetworkError()
        let snapshot = try await Self.read(context, refresh: true)

        #expect(snapshot.failure?.message.contains("Couldn't reach the Sync Server") == true)
        #expect(snapshot.failure?.reason == "network")
        // Still the time of the last successful read, while the status itself is computed now.
        #expect(snapshot.refreshedAt == Self.now)
        #expect(snapshot.status?.generatedAt == context.now)
        #expect(snapshot.status?.total.last30Days.costUSD == 2)
        #expect(try Data(contentsOf: context.store.cacheURL) == cacheFile)
    }

    @Test
    func `a failed first refresh has only the failure`() async throws {
        let context = try await Self.pushedContext()
        defer { context.cleanup() }

        context.server.failNextWithNetworkError()
        let snapshot = try await Self.read(context, refresh: true)

        #expect(snapshot.status == nil)
        #expect(snapshot.refreshedAt == nil)
        #expect(snapshot.failure?.reason == "network")
        #expect(try context.store.loadCache() == nil)
    }

    @Test
    func `a server error gives its code as the reason`() async throws {
        let context = try await Self.pushedContext()
        defer { context.cleanup() }

        context.server.failNext(FakeSyncServer.Failure(status: 429, code: "rate_limited"))
        let snapshot = try await Self.read(context, refresh: true)

        #expect(snapshot.failure?.reason == "rate_limited")
        #expect(snapshot.failure?.message == "The Sync Server is rate limiting requests. Try again later.")
    }

    @Test
    func `a cancelled refresh is thrown instead of reported`() async throws {
        let context = try await Self.pushedContext()
        defer { context.cleanup() }
        _ = try await context.refresh()
        let environment = MachineSyncEnvironment(
            store: context.store,
            transport: CancelledTransport(),
            spendSource: context.spend.source,
            clientVersion: "0.24.0",
            hostName: context.hostName,
            now: { Self.now })
        let session = try MachineSyncSession.open(environment: environment)

        await #expect(throws: CancellationError.self) {
            try await MachineSyncSnapshot.read(session: session, refresh: true, environment: environment)
        }
    }

    @Test
    func `without a refresh or a cache there is nothing to show and no request`() async throws {
        let context = try await Self.pushedContext()
        defer { context.cleanup() }
        let requests = context.server.requests.count

        let snapshot = try await Self.read(context, refresh: false)

        #expect(snapshot.status == nil)
        #expect(snapshot.refreshedAt == nil)
        #expect(snapshot.failure == nil)
        #expect(context.server.requests.count == requests)
    }

    @Test
    func `without a refresh the cache is shown and no request is made`() async throws {
        var context = try await Self.pushedContext()
        defer { context.cleanup() }
        _ = try await context.refresh()
        let requests = context.server.requests.count

        context.now = Self.now.addingTimeInterval(600)
        let snapshot = try await Self.read(context, refresh: false)

        #expect(snapshot.status?.total.last30Days.costUSD == 2)
        #expect(snapshot.refreshedAt == Self.now)
        #expect(snapshot.failure == nil)
        #expect(context.server.requests.count == requests)
    }

    @Test
    func `the saved Reporting Day applies unless one is passed`() async throws {
        let context = try await Self.pushedContext()
        defer { context.cleanup() }
        // At UTC+14 it is already the 25th, while the 09:00 UTC bucket is 23:00 on the 24th.
        _ = try MachineSyncManager.setReportingDay(
            MachineSyncReportingDay(timeZone: "Pacific/Kiritimati"),
            environment: context.environment)

        let saved = try #require(try await Self.read(context, refresh: true).status)
        #expect(saved.reportingDay.timeZone == "Pacific/Kiritimati")
        #expect(saved.today == "2026-09-25")
        #expect(saved.total.today.costUSD == nil)
        #expect(saved.machines.first?.days.map(\.date) == ["2026-09-24"])

        let utc = MachineSyncReportingDay(timeZone: "UTC")
        let overridden = try #require(try await Self.read(context, refresh: false, reportingDay: utc).status)
        #expect(overridden.reportingDay.timeZone == "UTC")
        #expect(overridden.today == "2026-09-24")
        #expect(overridden.total.today.costUSD == 2)
    }
}
