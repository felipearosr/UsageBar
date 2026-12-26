#if canImport(Glibc)
import Foundation
import Glibc
import Testing
@testable import CodexBarCore

/// #255: `serve` grew because the memory each cost scan freed stayed in glibc's arenas.
struct FreedHeapMemoryLinuxTests {
    /// Small blocks a scan frees, and the few that outlive it and keep glibc from shrinking the heap by itself.
    private final class Blocks: @unchecked Sendable {
        static let size = 1024
        static let count = 32 * 1024
        static let pinInterval = 1024

        /// Written by the scan job, read after it has ended.
        private(set) var freed: [UInt] = []
        private var pins: [UnsafeMutableRawPointer] = []

        func allocateAndFree() {
            let blocks = (0..<Self.count).map { _ in
                let block = malloc(Self.size)!
                memset(block, 1, Self.size)
                return block
            }
            for (index, block) in blocks.enumerated() {
                if index % Self.pinInterval == Self.pinInterval - 1 {
                    self.pins.append(block)
                } else {
                    self.freed.append(UInt(bitPattern: block))
                    free(block)
                }
            }
        }

        /// The share of the freed blocks' pages that still take up memory.
        func residentShare() -> Double {
            let pageSize = UInt(sysconf(Int32(_SC_PAGESIZE)))
            let pages = Set(self.freed.map { $0 / pageSize * pageSize })
            let resident = pages.count { page in
                var state: UInt8 = 0
                return mincore(UnsafeMutableRawPointer(bitPattern: page)!, Int(pageSize), &state) == 0 && state & 1 == 1
            }
            return Double(resident) / Double(pages.count)
        }

        deinit { self.pins.forEach { free($0) } }
    }

    @Test
    func `a finished scan gives the memory it freed back to the system`() async throws {
        let queue = DispatchQueue(label: "freed-heap-memory-finished")
        let blocks = Blocks()

        let shareDuringScan = try await CostUsageScanExecutor.run(on: queue) { _ in
            blocks.allocateAndFree()
            return blocks.residentShare()
        }
        queue.sync {} // The memory goes back after the result has been delivered.

        #expect(shareDuringScan > 0.9, "the allocator must have kept the freed memory, or this test shows nothing")
        #expect(blocks.residentShare() < 0.5)
    }

    @Test
    func `a cancelled scan gives the memory it freed back to the system`() async throws {
        let queue = DispatchQueue(label: "freed-heap-memory-cancelled")
        let blocks = Blocks()
        let (started, startedContinuation) = AsyncStream.makeStream(of: Void.self)

        let scan = Task {
            try await CostUsageScanExecutor.run(on: queue) { checkCancellation in
                blocks.allocateAndFree()
                startedContinuation.finish()
                while true {
                    try checkCancellation()
                    usleep(1000)
                }
            }
        }
        for await _ in started {}
        scan.cancel()
        await #expect(throws: CancellationError.self) { try await scan.value }
        queue.sync {}

        #expect(blocks.residentShare() < 0.5)
    }
}
#endif
