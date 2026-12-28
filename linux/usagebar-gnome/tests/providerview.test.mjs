import test from 'node:test';
import assert from 'node:assert/strict';

import {buildCards} from '../usagebar@felipearosr.github.io/accounts.js';
import {detailPayloadKey} from '../usagebar@felipearosr.github.io/providerview.js';

const NOW = Date.parse('2026-11-10T12:00:00Z');
const PERSONAL = 'token:6f0c2a9e-1b4d-4c8a-9e2f-0a1b2c3d4e5f';
const WORK = 'token:0d9e8f7a-6b5c-4d3e-8f1a-2b3c4d5e6f70';
const WINDOWS = [['first', 'primary'], ['second', 'secondary'], ['third', 'tertiary']];

const window = (usedPercent, windowMinutes) =>
    ({usedPercent, windowMinutes, resetsAt: '2026-11-10T15:00:00Z'});
const pace = expectedUsedPercent => ({
    summary: `Pace: 10% in deficit | Expected ${expectedUsedPercent}% used | Lasts until reset`,
    stage: 'ahead',
    expectedUsedPercent,
    deltaPercent: 10,
});

function claudeRow(extra = {}) {
    return {
        provider: 'claude',
        source: 'oauth',
        usage: {
            primary: window(30, 300),
            secondary: window(50, 10080),
            tertiary: window(70, 43200),
            updatedAt: '2026-11-10T11:59:00Z',
        },
        pace: {primary: pace(20), secondary: pace(40), tertiary: pace(60)},
        ...extra,
    };
}

function accountRow() {
    const account = (accountId, accountLabel, active) =>
        claudeRow({account: accountLabel, accountId, accountSource: 'token', accountLabel, active});
    const [card] = buildCards([account(PERSONAL, 'Personal', false), account(WORK, 'Work', true)],
        {accountRows: true, now: NOW});
    assert.equal(card.multi, true);
    return card.accounts.find(({id}) => id === PERSONAL).row;
}

// Changes one thing in a copy of the row; the two keys must differ.
function assertKeyChanges(makeRow, change, prepare = () => {}) {
    const before = makeRow();
    prepare(before);
    const after = structuredClone(before);
    change(after);
    assert.notDeepEqual(after, before);
    assert.notEqual(detailPayloadKey(after), detailPayloadKey(before));
}

for (const [name, makeRow] of [['single-account row', claudeRow], ['Provider Account row', accountRow]]) {
    test(`${name}: an equal row gives the same key`, () => {
        const row = makeRow();
        row.planDisplayName = 'Max 5x';
        assert.equal(detailPayloadKey(structuredClone(row)), detailPayloadKey(row));
    });

    test(`${name}: the key changes when only the plan label appears`, () => {
        assertKeyChanges(makeRow, row => { row.planDisplayName = 'Max 5x'; });
    });

    test(`${name}: the key changes when only the plan label changes`, () => {
        assertKeyChanges(makeRow, row => { row.planDisplayName = 'Max 20x'; },
            row => { row.planDisplayName = 'Max 5x'; });
    });

    for (const [from, to] of [['oauth', 'statusline'], ['statusline', 't3code']]) {
        test(`${name}: the key changes when only the feed source goes from ${from} to ${to}`, () => {
            assertKeyChanges(makeRow, row => { row.source = to; }, row => { row.source = from; });
        });
    }

    for (const [position, slot] of WINDOWS) {
        for (const [field, value] of Object.entries({
            summary: 'Pace: On pace | Lasts until reset',
            stage: 'onTrack',
            expectedUsedPercent: 25,
            deltaPercent: -10,
        })) {
            test(`${name}: the key changes when only the ${position} window's pace ${field} changes`, () => {
                assertKeyChanges(makeRow, row => { row.pace[slot][field] = value; });
            });
        }

        test(`${name}: the key still changes with the ${position} window's percent`, () => {
            assertKeyChanges(makeRow, row => { row.usage[slot].usedPercent += 1; });
        });
    }

    test(`${name}: the key still changes when an error appears`, () => {
        assertKeyChanges(makeRow, row => {
            row.error = {code: 1, kind: 'provider', message: 'The request failed'};
        });
    });
}
