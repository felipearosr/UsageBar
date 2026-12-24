import Foundation
@testable import CodexBarCore
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
import Testing

struct MachineSyncSessionTests {
    private static let now = MachineSyncTestContext.utc(2026, 9, 24, 12, 30)

    @Test
    func `a Machine without settings is not paired`() {
        let context = MachineSyncTestContext(now: Self.now)
        defer { context.cleanup() }

        #expect(throws: MachineSyncError.notPaired) {
            try MachineSyncSession.open(environment: context.environment)
        }
    }

    @Test
    func `settings without a Pairing Link are not paired`() throws {
        let context = MachineSyncTestContext(now: Self.now)
        defer { context.cleanup() }
        let settings = MachineSyncSettings(machineID: MachineSyncMachineID.generate(), displayName: "desk")
        try context.store.saveSettings(settings)

        #expect(!settings.isPaired)
        #expect(try settings.parsedPairingLink == nil)
        #expect(throws: MachineSyncError.notPaired) {
            try MachineSyncSession.open(environment: context.environment)
        }
    }

    @Test
    func `a paired Machine gets its settings, keys, a working client, and its cache`() async throws {
        let context = MachineSyncTestContext(now: Self.now)
        defer { context.cleanup() }
        let created = try await context.create()

        let session = try MachineSyncSession.open(environment: context.environment)

        #expect(session.settings == created.settings)
        #expect(session.settings.isPaired)
        #expect(try session.settings.parsedPairingLink == created.link)
        #expect(session.link == created.link)
        #expect(session.keys.groupIDBase64URL == created.link.keys.groupIDBase64URL)
        #expect(session.keys.encKey == created.link.keys.encKey)

        // The server only answers for a group it knows, at the address in the link.
        let requestsBefore = context.server.requests.count
        let page = try await session.client.changes(keys: session.keys, since: nil, limit: 1)
        #expect(page.blobs.isEmpty)
        #expect(context.server.requests.count == requestsBefore + 1)
        let url = try #require(context.server.requests.last?.url)
        #expect(url.absoluteString.hasPrefix("https://sync.example.com/base/v1/groups/"))

        // The cache is read when asked for, so one saved after opening is still found.
        #expect(session.loadCache() == nil)
        var cache = MachineSyncCache(groupID: session.keys.groupIDBase64URL)
        cache.cursor = "7"
        try context.store.saveCache(cache)
        #expect(session.loadCache()?.groupID == session.keys.groupIDBase64URL)
        #expect(session.loadCache()?.cursor == "7")
    }

    @Test
    func `a cache from another Sync Group is discarded`() async throws {
        let context = MachineSyncTestContext(now: Self.now)
        defer { context.cleanup() }
        try await context.create()
        try context.store.saveCache(MachineSyncCache(groupID: "another-group"))

        let session = try MachineSyncSession.open(environment: context.environment)

        #expect(try context.store.loadCache() != nil)
        #expect(session.loadCache() == nil)
    }

    @Test
    func `an unreadable cache file is discarded`() async throws {
        let context = MachineSyncTestContext(now: Self.now)
        defer { context.cleanup() }
        try await context.create()
        try Data("not json".utf8).write(to: context.store.cacheURL)

        let session = try MachineSyncSession.open(environment: context.environment)

        #expect(session.loadCache() == nil)
    }

    @Test
    func `a saved link that can't be parsed fails to open but can still be left`() throws {
        let context = MachineSyncTestContext(now: Self.now)
        defer { context.cleanup() }
        let machineID = MachineSyncMachineID.generate()
        try context.store.saveSettings(MachineSyncSettings(
            machineID: machineID,
            displayName: "desk",
            pairingLink: "codexbar-sync://sync.example.com#broken"))

        #expect(throws: MachineSyncPairingLinkError.invalidRootKey) {
            try MachineSyncSession.open(environment: context.environment)
        }

        let left = try MachineSyncManager.leave(environment: context.environment)

        #expect(!left.isPaired)
        #expect(try context.store.loadSettings() == MachineSyncSettings(machineID: machineID, displayName: "desk"))
    }
}
