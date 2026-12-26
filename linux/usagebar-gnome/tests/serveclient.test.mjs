import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

import {
    ACTION_TOKEN_HEADER,
    addKeyRequest,
    removeRequest,
} from '../usagebar@felipearosr.github.io/accountactions.js';
import {REASON_NOT_PAIRED, REASON_UNSUPPORTED, ServeClient, ServeError} from '../usagebar@felipearosr.github.io/serveclient.js';

// A client on a fake transport: `sent` holds each request with its answer().
function harness() {
    const sent = [];
    const h = {sent, port: 42001};
    h.client = new ServeClient({
        transport: (request, cb) => {
            sent.push({
                request,
                raw: cb,
                json: (payload, status = 200) => cb({status, body: JSON.stringify(payload)}),
            });
        },
        port: () => h.port,
    });
    return h;
}

// A consumer that records its calls.
function recorder() {
    const calls = [];
    const cb = (...args) => calls.push(args);
    return {calls, cb};
}

function assertServeError(call, {message, status = null, reason = null, timedOut = false}) {
    const [result, error] = call;
    assert.equal(result, null);
    assert.ok(error instanceof ServeError);
    assert.deepEqual({message: error.message, status: error.status, reason: error.reason, timedOut: error.timedOut},
        {message, status, reason, timedOut});
}

test('each method asks for its own route', () => {
    const h = harness();
    const cb = () => {};
    h.client.usage({accountRows: false}, cb);
    h.client.usage({accountRows: true}, cb);
    h.client.cost({provider: 'open router&x', days: 30}, cb);
    h.client.health(cb);
    h.client.syncStatus({refresh: false}, cb);
    h.client.syncStatus({refresh: true}, cb);
    h.client.syncPush(cb);
    h.client.accountKinds(cb);
    h.client.accounts('open router&x', cb);
    assert.deepEqual(h.sent.map(({request}) => `${request.method} ${request.url}`), [
        'GET http://127.0.0.1:42001/usage',
        'GET http://127.0.0.1:42001/usage?accounts=all',
        'GET http://127.0.0.1:42001/cost?provider=open%20router%26x&days=30',
        'GET http://127.0.0.1:42001/health',
        'GET http://127.0.0.1:42001/sync/status',
        'GET http://127.0.0.1:42001/sync/status?refresh=1',
        'POST http://127.0.0.1:42001/sync/push',
        'GET http://127.0.0.1:42001/accounts/kinds',
        'GET http://127.0.0.1:42001/accounts?provider=open%20router%26x',
    ]);
    for (const {request} of h.sent) {
        assert.equal(request.headers, null);
        assert.equal(request.body, null);
        assert.equal(request.timeoutSecs, null);
    }
});

test('usage and cost answer rows, and an empty list for anything else', () => {
    const h = harness();
    const {calls, cb} = recorder();
    h.client.usage({}, cb);
    h.sent[0].json([{provider: 'claude'}]);
    h.client.usage({}, cb);
    h.sent[1].json({provider: 'claude'});
    h.client.cost({provider: 'codex', days: 7}, cb);
    h.sent[2].json(null);
    assert.deepEqual(calls, [[[{provider: 'claude'}], null], [[], null], [[], null]]);
});

test('health answers a report, or null without an error when the CLI sends none', () => {
    const h = harness();
    const {calls, cb} = recorder();
    h.client.health(cb);
    h.sent[0].json({status: 'ok', capabilities: ['machineSync']});
    h.client.health(cb);
    h.sent[1].json({status: 'ok'});
    assert.equal(calls[0][0].capabilities.has('machineSync'), true);
    assert.equal(calls[0][1], null);
    assert.deepEqual(calls[1], [null, null]);
});

test('sync status and account kinds hand over the payload as sent', () => {
    const h = harness();
    const {calls, cb} = recorder();
    h.client.syncStatus({}, cb);
    h.sent[0].json({paired: true});
    h.client.accountKinds(cb);
    h.sent[1].json({providers: {}});
    assert.deepEqual(calls, [[{paired: true}, null], [{providers: {}}, null]]);
});

test('identical calls share one request while it is out', () => {
    const h = harness();
    const first = recorder();
    const second = recorder();
    h.client.usage({accountRows: true}, first.cb);
    h.client.usage({accountRows: true}, second.cb);
    assert.equal(h.sent.length, 1);
    h.sent[0].json({error: 'busy'}, 503);
    assertServeError(first.calls[0], {message: 'busy', status: 503});
    assert.deepEqual([first.calls.length, second.calls.length], [1, 1]);
    assert.equal(second.calls[0][1], first.calls[0][1]);
    h.client.usage({accountRows: true}, first.cb);
    assert.equal(h.sent.length, 2);
});

test('other parameters and another port never share', () => {
    const h = harness();
    const plain = recorder();
    const accounts = recorder();
    h.client.usage({}, plain.cb);
    h.client.usage({accountRows: true}, accounts.cb);
    h.client.cost({provider: 'claude', days: 30}, () => {});
    h.client.cost({provider: 'codex', days: 30}, () => {});
    assert.equal(h.sent.length, 4);
    h.sent[1].json([1]);
    assert.deepEqual([plain.calls, accounts.calls], [[], [[[1], null]]]);
    h.port = 42002;
    h.client.usage({}, () => {});
    assert.equal(h.sent.length, 5);
    assert.equal(h.sent[4].request.url, 'http://127.0.0.1:42002/usage');
});

test('a callback can start the same request again', () => {
    const h = harness();
    const again = recorder();
    h.client.usage({}, () => h.client.usage({}, again.cb));
    h.sent[0].json([]);
    assert.equal(h.sent.length, 2);
    // A second answer to the first request doesn't reach the new one.
    h.sent[0].json(['late']);
    assert.equal(again.calls.length, 0);
    h.sent[1].json(['new']);
    assert.deepEqual(again.calls, [[['new'], null]]);
});

test('a throwing consumer is called once and the others still get the result', t => {
    const logged = t.mock.method(console, 'error', () => {});
    const h = harness();
    const throwing = t.mock.fn(() => {
        throw new Error('render bug');
    });
    const other = recorder();
    h.client.usage({}, throwing);
    h.client.usage({}, other.cb);
    h.sent[0].json([]);
    assert.equal(throwing.mock.callCount(), 1);
    assert.deepEqual(throwing.mock.calls[0].arguments, [[], null]);
    assert.deepEqual(other.calls, [[[], null]]);
    assert.equal(logged.mock.callCount(), 1);
});

test('without a port the error comes synchronously, once', t => {
    const logged = t.mock.method(console, 'error', () => {});
    const h = harness();
    h.port = 0;
    const {calls, cb} = recorder();
    h.client.usage({}, cb);
    assert.equal(calls.length, 1);
    assertServeError(calls[0], {message: 'serve not running'});
    const throwing = t.mock.fn(() => {
        throw new Error('render bug');
    });
    h.client.health(throwing);
    assert.equal(throwing.mock.callCount(), 1);
    assert.equal(logged.mock.callCount(), 1);
    assert.equal(h.sent.length, 0);
});

test('every failure is a ServeError', () => {
    const cases = [
        [cb => cb({status: 409, body: '{"error":"Switch failed.","reason":"busy"}'}),
            {message: 'Switch failed.', status: 409, reason: 'busy'}],
        [cb => cb({status: 500, body: '{"error":" ","reason":7}'}),
            {message: 'Serve answered HTTP 500.', status: 500}],
        [cb => cb({status: 404, body: 'Not found'}), {message: 'Serve answered HTTP 404.', status: 404}],
        [cb => cb({status: 502, body: 'null'}), {message: 'Serve answered HTTP 502.', status: 502}],
        [cb => cb(null, new Error('Connection refused')), {message: 'Connection refused'}],
        [cb => cb(null, Object.assign(new Error('Socket I/O timed out'), {timedOut: true})),
            {message: 'Socket I/O timed out', timedOut: true}],
        [cb => cb({status: 200, body: '<html>'}), {message: 'Serve’s answer wasn’t valid JSON.'}],
    ];
    for (const [answer, expected] of cases) {
        const h = harness();
        const {calls, cb} = recorder();
        h.client.accountKinds(cb);
        answer(h.sent[0].raw);
        assert.equal(calls.length, 1);
        assertServeError(calls[0], expected);
    }
});

test('a transport that throws fails the call once', () => {
    const answers = [null, {status: 200, body: '[]'}];
    for (const response of answers) {
        const client = new ServeClient({
            transport: (_request, cb) => {
                if (response)
                    cb(response);
                throw new Error('bad transport');
            },
            port: () => 42001,
        });
        const {calls, cb} = recorder();
        client.usage({}, cb);
        client.usage({}, cb);
        assert.equal(calls.length, 2);
        if (response)
            assert.deepEqual(calls[0], [[], null]);
        else
            assertServeError(calls[0], {message: 'bad transport'});
    }
});

test('account actions carry the token and a JSON body, and are never shared', () => {
    const h = harness();
    const first = recorder();
    const second = recorder();
    const add = addKeyRequest({provider: 'openrouter', label: 'Work', token: 'sk-fake'});
    h.client.accountAction(add, {actionToken: 'secret', timeoutSecs: 90}, first.cb);
    h.client.accountAction(add, {actionToken: 'secret', timeoutSecs: 90}, second.cb);
    assert.equal(h.sent.length, 2);
    assert.deepEqual(h.sent[0].request, {
        method: 'POST',
        url: 'http://127.0.0.1:42001/accounts/add',
        headers: {[ACTION_TOKEN_HEADER]: 'secret'},
        body: '{"provider":"openrouter","token":"sk-fake","label":"Work"}',
        timeoutSecs: 90,
    });
    h.sent[1].json({ok: true});
    assert.deepEqual([first.calls, second.calls], [[], [[{ok: true}, null]]]);
    h.client.accountAction(removeRequest({provider: 'openrouter', accountId: 'token:1'}),
        {actionToken: 'secret'}, () => {});
    assert.equal(h.sent[2].request.timeoutSecs, null);
});

test('two account lists for one provider are two requests, each with its own answer', () => {
    const h = harness();
    const before = recorder();
    const after = recorder();
    h.client.accounts('openrouter', before.cb);
    h.client.accounts('openrouter', after.cb);
    assert.equal(h.sent.length, 2);
    h.sent[0].json([{accountId: 'token:a'}]);
    assert.deepEqual([before.calls, after.calls], [[[[{accountId: 'token:a'}], null]], []]);
    h.sent[1].json([]);
    assert.deepEqual(after.calls, [[[], null]]);
});

test('nothing fires after close', () => {
    const h = harness();
    const {calls, cb} = recorder();
    h.client.usage({}, cb);
    h.client.close();
    h.sent[0].json([]);
    h.client.usage({}, cb);
    h.port = 0;
    h.client.health(cb);
    assert.equal(h.sent.length, 1);
    assert.deepEqual(calls, []);
});

test('a callback that closes the client silences the other sharers', () => {
    const h = harness();
    const {calls, cb} = recorder();
    h.client.usage({}, () => h.client.close());
    h.client.usage({}, cb);
    h.sent[0].json([]);
    assert.deepEqual(calls, []);
});

// ---------- capabilities ----------

const WITH_SYNC = {status: 'ok', capabilities: ['machineSync']};
const WITHOUT_SYNC = {status: 'ok', capabilities: []};

test('the report and support are up to date before the caller hears', () => {
    const h = harness();
    const seen = [];
    assert.deepEqual([h.client.report, h.client.syncSupport], [null, 'unknown']);
    h.client.health(report => seen.push([h.client.report === report, h.client.syncSupport]));
    h.sent[0].json(WITH_SYNC);
    h.client.health(report => seen.push([h.client.report === report, h.client.syncSupport]));
    h.sent[1].json(WITHOUT_SYNC);
    assert.deepEqual(seen, [[true, 'available'], [true, 'needs-upgrade']]);
});

test('a failed health keeps the last report, a CLI that sends none clears it', () => {
    const h = harness();
    h.client.health(() => {});
    h.sent[0].json(WITH_SYNC);
    h.client.health(() => {});
    h.sent[1].json({error: 'busy'}, 503);
    assert.equal(h.client.syncSupport, 'available');
    h.client.health(() => {});
    h.sent[2].json({status: 'ok'});
    assert.deepEqual([h.client.report, h.client.syncSupport], [null, 'unknown']);
});

test('without a report /sync/status probes, and a 404 ends all sync requests', () => {
    const h = harness();
    const {calls, cb} = recorder();
    h.client.syncStatus({}, cb);
    h.sent[0].json({error: 'busy'}, 503);
    assert.equal(h.client.syncSupport, 'unknown');
    h.client.syncStatus({}, cb);
    h.sent[1].json({paired: false});
    assert.equal(h.client.syncSupport, 'available');
    h.client.syncStatus({}, (_result, error) => calls.push([h.client.syncSupport, error.status, error.reason]));
    h.sent[2].json({error: 'Not found'}, 404);
    assert.deepEqual(calls[2], ['needs-upgrade', 404, REASON_UNSUPPORTED]);
    h.client.syncStatus({refresh: true}, cb);
    h.client.syncPush(cb);
    assert.equal(h.sent.length, 3);
    assert.equal(calls.length, 5);
    for (const call of calls.slice(3))
        assertServeError(call, {message: 'This codexbar has no Machine Sync.', reason: REASON_UNSUPPORTED});
});

test('a report beats the probe', () => {
    const h = harness();
    const {calls, cb} = recorder();
    h.client.health(() => {});
    h.sent[0].json(WITH_SYNC);
    h.client.syncStatus({}, cb);
    h.sent[1].json({error: 'Not found'}, 404);
    assert.equal(h.client.syncSupport, 'available');
    assertServeError(calls[0], {message: 'Not found', status: 404});
});

test('a push answered 409 without a reason means not paired', () => {
    const h = harness();
    const {calls, cb} = recorder();
    h.client.syncPush(cb);
    h.sent[0].json({error: 'Machine Sync is off.'}, 409);
    h.client.syncPush(cb);
    h.sent[1].json({error: 'Later.', reason: 'push_in_progress'}, 409);
    h.client.syncPush(cb);
    h.sent[2].json({error: 'Failed.'}, 502);
    assertServeError(calls[0], {message: 'Machine Sync is off.', status: 409, reason: REASON_NOT_PAIRED});
    assertServeError(calls[1], {message: 'Later.', status: 409, reason: 'push_in_progress'});
    assertServeError(calls[2], {message: 'Failed.', status: 502});
});

test('a restart forgets the probe and keeps the report', () => {
    const h = harness();
    h.client.syncStatus({}, () => {});
    h.sent[0].json({error: 'Not found'}, 404);
    h.client.serveRestarted();
    assert.equal(h.client.syncSupport, 'unknown');
    h.client.health(() => {});
    h.sent[1].json(WITH_SYNC);
    h.client.serveRestarted();
    assert.equal(h.client.syncSupport, 'available');
});

test('answers from before a restart set nothing and are not shared', () => {
    const h = harness();
    const old = recorder();
    const fresh = recorder();
    h.client.health(old.cb);
    h.client.syncStatus({}, old.cb);
    h.client.serveRestarted();
    h.client.health(fresh.cb);
    h.client.syncStatus({}, fresh.cb);
    assert.equal(h.sent.length, 4);
    h.sent[0].json(WITHOUT_SYNC);
    h.sent[1].json({error: 'Not found'}, 404);
    assert.equal(old.calls.length, 2);
    assert.equal(fresh.calls.length, 0);
    assert.deepEqual([h.client.report, h.client.syncSupport], [null, 'unknown']);
    h.sent[2].json(WITH_SYNC);
    h.sent[3].json({paired: true});
    assert.equal(fresh.calls.length, 2);
    assert.equal(h.client.syncSupport, 'available');
});

test('running follows the port', () => {
    const h = harness();
    assert.equal(h.client.running, true);
    h.port = 0;
    assert.equal(h.client.running, false);
});

test('extension.js spells no serve address or route of its own', () => {
    const source = readFileSync(
        new URL('../usagebar@felipearosr.github.io/extension.js', import.meta.url), 'utf8');
    const offenders = source.split('\n')
        .filter(line => !/^\s*\/\//.test(line))
        .filter(line => /127\.0\.0\.1|['"`]\/(usage|cost|health|sync|accounts)\b/.test(line))
        // Antigravity's own language server, asked through curl; not serve.
        .filter(line => !line.includes('exa.language_server_pb.LanguageServerService'));
    assert.deepEqual(offenders, []);
});

test('an account action is pending until serve answers or the wait runs out', () => {
    const h = harness();
    const request = removeRequest({provider: 'openrouter', accountId: 'token:1'});
    const cb = () => {};
    assert.equal(h.client.actionPending, false);
    h.client.accountAction(request, {}, cb);
    h.client.accountAction(request, {}, cb);
    h.client.usage({}, cb);
    h.sent[0].json({}, 500);
    assert.equal(h.client.actionPending, true);
    h.sent[1].raw(null, {timedOut: true});
    assert.equal(h.client.actionPending, false);
    h.port = 0; // nothing goes out, so nothing is pending
    h.client.accountAction(request, {}, cb);
    assert.equal(h.client.actionPending, false);
});
