// Pure view helpers for the provider detail: no gi:// imports, so node can test them.

import {extraWindowsOf, feedBadge, paceOf} from './payload.js';

// What the detail card draws from a row, as one string: an open detail is
// rebuilt when this changes. Anything the card starts to draw from the row
// must be added here, or it only shows up at the next countdown step.
export function detailPayloadKey(row) {
    const usage = row.usage ?? {};
    const windowKey = window => window ? {
        usedPercent: window.usedPercent,
        resetsAt: window.resetsAt,
        resetDescription: window.resetDescription,
        windowMinutes: window.windowMinutes,
        isSyntheticPlaceholder: !!window.isSyntheticPlaceholder,
    } : null;
    const paceKey = pace => pace ? {
        summary: pace.summary,
        stage: pace.stage,
        expectedUsedPercent: pace.expectedUsedPercent,
        deltaPercent: pace.deltaPercent,
    } : null;
    const resetCredits = usage.codexResetCredits;
    return JSON.stringify({
        provider: row.provider,
        planDisplayName: row.planDisplayName,
        feedBadge: feedBadge(row),
        stale: !!row.stale,
        error: row.error ? {
            kind: row.error.kind,
            message: row.error.message,
            code: row.error.code,
        } : null,
        usage: {
            loginMethod: usage.loginMethod,
            identityLoginMethod: usage.identity?.loginMethod,
            primary: windowKey(usage.primary),
            secondary: windowKey(usage.secondary),
            tertiary: windowKey(usage.tertiary),
            extras: extraWindowsOf(row).map(x => ({
                id: x.id,
                title: x.title,
                window: windowKey(x.window),
            })),
            resetCredits: resetCredits ? {
                availableCount: resetCredits.availableCount,
                credits: (resetCredits.credits ?? []).map(c => ({
                    status: c.status,
                    expiresAt: c.expires_at,
                })),
            } : null,
        },
        pace: [0, 1, 2].map(slot => paceKey(paceOf(row, slot))),
        creditsRemaining: row.credits?.remaining,
    });
}
