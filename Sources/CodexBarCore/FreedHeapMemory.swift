import Foundation
#if canImport(Glibc)
import Glibc
#endif

/// UsageBar: gives heap memory the process has freed back to the system.
///
/// glibc keeps an arena of its own for each busy thread and hands back only the free space at an arena's very end.
/// A cost scan frees tens or hundreds of megabytes on whichever threads it ran on, and one small allocation that
/// outlives it keeps the rest resident. The next scan often runs on other threads, so a `serve` that scans every few
/// minutes keeps growing although its live heap doesn't (#255). `malloc_trim` returns the free pages of every arena.
enum FreedHeapMemory {
    #if canImport(Glibc)
    /// Looked up by name because Swift's Glibc module leaves out `malloc.h`. A nil handle is `RTLD_DEFAULT`.
    private static let mallocTrim: (@convention(c) (Int) -> Int32)? = dlsym(nil, "malloc_trim").map {
        unsafeBitCast($0, to: (@convention(c) (Int) -> Int32).self)
    }
    #endif

    /// Does nothing where the allocator isn't glibc's: macOS and the static musl build.
    static func returnToSystem() {
        #if canImport(Glibc)
        _ = self.mallocTrim?(0)
        #endif
    }
}
