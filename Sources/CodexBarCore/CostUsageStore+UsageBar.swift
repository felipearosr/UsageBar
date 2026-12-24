extension CostUsageStore {
    /// Parser hashes of released UsageBar builds whose Codex rows and checkpoints are still current, so an upgrade
    /// keeps the store instead of parsing every session log again. The fork's scanner hooks give its builds hashes
    /// that upstream's own list can't know. Add one here only when nothing about parsing changed since it.
    static let forkPredecessorParserHashes: Set<String> = [
        "f052dec8616864e3", // 1.1.0-rc.4 and rc.5: passing a row observer to the daily report changes no rows.
    ]
}
