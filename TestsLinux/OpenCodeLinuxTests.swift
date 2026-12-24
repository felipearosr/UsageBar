import CodexBarCore
import Foundation
import Testing
@testable import CodexBarCLI

#if canImport(SQLite3)
import SQLite3
#elseif canImport(CSQLite3)
import CSQLite3
#endif

#if canImport(SQLite3) || canImport(CSQLite3)
@Suite
struct OpenCodeLinuxTests {
    @Test
    func autoSourceDoesNotRequireWebSupport() {
        #expect(!CodexBarCLI.sourceModeRequiresWebSupport(.auto, provider: .opencode))
        #expect(CodexBarCLI.sourceModeRequiresWebSupport(.web, provider: .opencode))
    }

    @Test
    func localReaderLoadsOpenCodeDatabase() throws {
        let root = FileManager.default.temporaryDirectory
            .appendingPathComponent("OpenCodeLinuxTests-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: root) }
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)

        let databaseURL = root.appendingPathComponent("opencode.db")
        let authURL = root.appendingPathComponent("auth.json")
        let now = Date(timeIntervalSince1970: 1_800_000_000)
        let createdMs = Int64((now.timeIntervalSince1970 - 60) * 1000)
        try Self.createDatabase(at: databaseURL, createdMs: createdMs)

        let snapshot = try OpenCodeLocalUsageReader(authURL: authURL, databaseURL: databaseURL).fetch(now: now)

        #expect(snapshot.rollingUsagePercent == 50)
        #expect(snapshot.weeklyUsagePercent == 20)
    }

    @Test
    func `reads an idle WAL database whose sidecars cannot be recreated`() throws {
        let env = try Self.makeEnvironment()
        defer { try? FileManager.default.removeItem(at: env.root) }
        try Self.createDatabase(at: env.databaseURL, createdMs: Self.createdMs)
        try Self.configureIdleWAL(at: env.databaseURL)
        try Self.blockSidecars(for: env.databaseURL)
        #expect(try Self.journalHeaderIsWAL(at: env.databaseURL))
        #expect(!Self.sidecarsExist(for: env.databaseURL))

        let snapshot = try OpenCodeLocalUsageReader(authURL: env.authURL, databaseURL: env.databaseURL)
            .fetch(now: Self.now)

        #expect(snapshot.rollingUsagePercent == 50)
        #expect(snapshot.weeklyUsagePercent == 20)
    }

    /// Reads through the home directory, as the app does: a cache shared by both providers would show up here.
    @Test
    func `each provider counts only its own rows in a shared database`() throws {
        let env = try Self.makeEnvironment()
        defer { try? FileManager.default.removeItem(at: env.root) }
        let directory = env.root.appendingPathComponent(".local/share/opencode", isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let databaseURL = directory.appendingPathComponent("opencode.db")
        try Self.createDatabase(at: databaseURL, createdMs: Self.createdMs)
        try Self.insertMessage(into: databaseURL, id: "message-go", providerID: "opencode-go", cost: 3)

        let openCode = try OpenCodeLocalUsageReader(homeDirectory: env.root).fetch(now: Self.now)
        let openCodeGo = try OpenCodeGoLocalUsageReader(homeDirectory: env.root).fetch(now: Self.now)

        #expect(openCode.rollingUsagePercent == 50)
        #expect(openCode.weeklyUsagePercent == 20)
        #expect(openCodeGo.rollingUsagePercent == 25)
        #expect(openCodeGo.weeklyUsagePercent == 10)
    }

    @Test
    func `a message is counted from its steps, at the time each one ran`() throws {
        let env = try Self.makeEnvironment()
        defer { try? FileManager.default.removeItem(at: env.root) }
        let sixHoursEarlierMs = Self.createdMs - 6 * 60 * 60 * 1000
        try Self.createDatabase(at: env.databaseURL, createdMs: sixHoursEarlierMs)
        try Self.execute(
            """
            CREATE TABLE part (
              id TEXT PRIMARY KEY, message_id TEXT NOT NULL, time_created INTEGER NOT NULL, data TEXT NOT NULL
            );
            INSERT INTO part (id, message_id, time_created, data) VALUES
              ('part-1', 'message-1', \(sixHoursEarlierMs), '{"type":"step-finish","cost":6}'),
              ('part-2', 'message-1', \(Self.createdMs), '{"type":"step-finish","cost":3}');
            """,
            at: env.databaseURL)

        let snapshot = try OpenCodeLocalUsageReader(authURL: env.authURL, databaseURL: env.databaseURL)
            .fetch(now: Self.now)

        #expect(snapshot.rollingUsagePercent == 25)
        #expect(snapshot.weeklyUsagePercent == 30)
    }

    @Test
    func `no auth and no database is not detected`() throws {
        let env = try Self.makeEnvironment()
        defer { try? FileManager.default.removeItem(at: env.root) }

        #expect(throws: OpenCodeLocalUsageError.notDetected) {
            try OpenCodeLocalUsageReader(authURL: env.authURL, databaseURL: env.databaseURL).fetch(now: Self.now)
        }
    }

    @Test
    func `an OpenCode key without a database reports unavailable history`() throws {
        let env = try Self.makeEnvironment()
        defer { try? FileManager.default.removeItem(at: env.root) }
        try Self.writeAuth(to: env.authURL, providerID: "opencode")

        #expect(throws: OpenCodeLocalUsageError.historyUnavailable("database not found")) {
            try OpenCodeLocalUsageReader(authURL: env.authURL, databaseURL: env.databaseURL).fetch(now: Self.now)
        }
    }

    @Test
    func `only an OpenCode Go key is not detected as OpenCode`() throws {
        let env = try Self.makeEnvironment()
        defer { try? FileManager.default.removeItem(at: env.root) }
        try Self.writeAuth(to: env.authURL, providerID: "opencode-go")

        #expect(throws: OpenCodeLocalUsageError.notDetected) {
            try OpenCodeLocalUsageReader(authURL: env.authURL, databaseURL: env.databaseURL).fetch(now: Self.now)
        }
    }

    @Test
    func `a file that is not a database reports a SQLite failure`() throws {
        let env = try Self.makeEnvironment()
        defer { try? FileManager.default.removeItem(at: env.root) }
        try Data(String(repeating: "not a database\n", count: 100).utf8).write(to: env.databaseURL)

        do {
            _ = try OpenCodeLocalUsageReader(authURL: env.authURL, databaseURL: env.databaseURL).fetch(now: Self.now)
            Issue.record("Expected a SQLite failure")
        } catch let OpenCodeLocalUsageError.sqliteFailed(message) {
            #expect(!message.isEmpty)
        }
    }

    private static let now = Date(timeIntervalSince1970: 1_800_000_000)
    private static let createdMs: Int64 = 1_799_999_940_000

    private static func makeEnvironment() throws -> (root: URL, authURL: URL, databaseURL: URL) {
        let root = FileManager.default.temporaryDirectory
            .appendingPathComponent("OpenCodeLinuxTests-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        return (root, root.appendingPathComponent("auth.json"), root.appendingPathComponent("opencode.db"))
    }

    private static func writeAuth(to url: URL, providerID: String) throws {
        try Data("{\"\(providerID)\":{\"type\":\"api\",\"key\":\"test-key\"}}".utf8).write(to: url)
    }

    private static func insertMessage(into url: URL, id: String, providerID: String, cost: Double) throws {
        let data = "{\"cost\":\(cost),\"providerID\":\"\(providerID)\",\"role\":\"assistant\"}"
        try Self.execute(
            "INSERT INTO message (id, time_created, data) VALUES ('\(id)', \(Self.createdMs), '\(data)');",
            at: url)
    }

    private static func configureIdleWAL(at url: URL) throws {
        try self.execute("PRAGMA journal_mode = WAL; PRAGMA wal_checkpoint(TRUNCATE);", at: url)
        for path in self.sidecarPaths(for: url) where FileManager.default.fileExists(atPath: path) {
            try FileManager.default.removeItem(atPath: path)
        }
    }

    /// Makes the ordinary open fail with SQLITE_CANTOPEN, as it does on macOS. SQLite on Linux would otherwise
    /// recreate the sidecars. Dangling links stop that even for root, which ignores directory permissions.
    private static func blockSidecars(for url: URL) throws {
        for path in self.sidecarPaths(for: url) {
            try FileManager.default.createSymbolicLink(atPath: path, withDestinationPath: "\(path)-missing/file")
        }
    }

    /// False for a dangling link, so a link from `blockSidecars` only counts once something was written through it.
    private static func sidecarsExist(for url: URL) -> Bool {
        self.sidecarPaths(for: url).contains { FileManager.default.fileExists(atPath: $0) }
    }

    /// Bytes 18 and 19 of a SQLite header are 2 while the database is in WAL mode.
    private static func journalHeaderIsWAL(at url: URL) throws -> Bool {
        try Array(Data(contentsOf: url).prefix(20).suffix(2)) == [2, 2]
    }

    private static func sidecarPaths(for url: URL) -> [String] {
        ["-wal", "-shm"].map { url.path + $0 }
    }

    private static func execute(_ sql: String, at url: URL) throws {
        var database: OpaquePointer?
        defer { sqlite3_close(database) }
        guard sqlite3_open(url.path, &database) == SQLITE_OK,
              sqlite3_exec(database, sql, nil, nil, nil) == SQLITE_OK
        else {
            throw OpenCodeLocalUsageError.sqliteFailed("fixture statement failed")
        }
    }

    private static func createDatabase(at url: URL, createdMs: Int64) throws {
        var database: OpaquePointer?
        guard sqlite3_open(url.path, &database) == SQLITE_OK else {
            sqlite3_close(database)
            throw OpenCodeLocalUsageError.sqliteFailed("open failed")
        }
        defer { sqlite3_close(database) }

        let data = "{\"time\":{\"created\":\(createdMs)},\"cost\":6,\"providerID\":\"opencode\",\"role\":\"assistant\"}"
        let sql = """
        CREATE TABLE message (id TEXT PRIMARY KEY, time_created INTEGER NOT NULL, data TEXT NOT NULL);
        INSERT INTO message (id, time_created, data) VALUES ('message-1', \(createdMs), '\(data)');
        """
        guard sqlite3_exec(database, sql, nil, nil, nil) == SQLITE_OK else {
            throw OpenCodeLocalUsageError.sqliteFailed("fixture creation failed")
        }
    }
}
#endif
