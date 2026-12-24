import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

import {
    APPLICATION_XML,
    BUS_NAME,
    EnrollmentLinkInbox,
    LINKS_XML,
    OBJECT_PATH,
} from '../usagebar@felipearosr.github.io/enrollmentlinks.js';

const read = path => readFileSync(new URL(path, import.meta.url), 'utf8');
const LINK = 'codexbar-sync-enroll://sync.example.com#tok_1';

test('an opened link is taken once, and the newest one wins', () => {
    let opened = 0;
    const inbox = new EnrollmentLinkInbox(() => opened++);
    assert.equal(inbox.take(), '');
    inbox.open([LINK]);
    inbox.open([`${LINK}2`]);
    assert.equal(opened, 2);
    assert.equal(inbox.take(), `${LINK}2`);
    assert.equal(inbox.take(), '');
});

test('nothing opened announces nothing, and clear forgets the link', () => {
    let opened = 0;
    const inbox = new EnrollmentLinkInbox(() => opened++);
    inbox.open([]);
    assert.equal(opened, 0);
    inbox.open([LINK]);
    inbox.clear();
    assert.equal(inbox.take(), '');
});

test('the desktop entry reaches the service and never puts the link in a command line', () => {
    const entry = read(`../../packaging/${BUS_NAME}.desktop`);
    assert.equal(OBJECT_PATH, `/${BUS_NAME.replaceAll('.', '/')}`);
    assert.match(entry, /^DBusActivatable=true$/m);
    assert.doesNotMatch(entry, /^(Try)?Exec=/m);
    assert.match(entry,
        /^MimeType=x-scheme-handler\/codexbar-sync-enroll;x-scheme-handler\/codexbar-sync-enroll\+http;$/m);
    assert.match(APPLICATION_XML, /"org\.freedesktop\.Application"/);
    assert.match(LINKS_XML, /name="Take"/);
});

test('the link never goes to GSettings or a log', () => {
    for (const file of ['enrollmentlinks.js', 'enrollmentbus.js'])
        assert.doesNotMatch(read(`../usagebar@felipearosr.github.io/${file}`), /console\.|log\(|logError|set_string/);
});
