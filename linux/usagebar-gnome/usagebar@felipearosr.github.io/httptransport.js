// The HTTP side of serveclient.js and statusfeeds.js: a transport over
// libsoup. It answers {status, body} for any HTTP answer and an error only
// when none came; what a status or a body means is the caller's business.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Soup from 'gi://Soup';

export class HttpTransport {
    constructor(defaultTimeoutSecs) {
        this._defaultTimeoutSecs = defaultTimeoutSecs;
        this._cancellable = new Gio.Cancellable();
        this._sessions = new Map();
    }

    // request: {method, url, headers, body, timeoutSecs}; cb(response, error)
    // is called once, or never after close().
    send({method, url, headers = null, body = null, timeoutSecs = null}, cb) {
        if (!this._cancellable)
            return;
        let failure = null;
        try {
            const msg = Soup.Message.new(method, url);
            if (!msg)
                throw new Error('Not a valid URL.');
            for (const [name, value] of Object.entries(headers ?? {}))
                msg.get_request_headers().append(name, value);
            // Only account actions send a body, always JSON. It can hold a
            // key, so it is never logged.
            if (body !== null) {
                msg.set_request_body_from_bytes('application/json',
                    new GLib.Bytes(new TextEncoder().encode(body)));
            }
            this._session(timeoutSecs ?? this._defaultTimeoutSecs).send_and_read_async(
                msg, GLib.PRIORITY_DEFAULT, this._cancellable,
                (session, res) => this._finish(session, res, msg, cb));
        } catch (e) {
            failure = this._error(e);
        }
        if (failure)
            cb(null, failure);
    }

    close() {
        this._cancellable?.cancel();
        this._cancellable = null;
        for (const session of this._sessions.values())
            session.abort();
        this._sessions.clear();
    }

    // The callback runs outside the try: what it throws must not come back to
    // it as a second, failed answer.
    _finish(session, res, msg, cb) {
        if (!this._cancellable)
            return;
        let response = null;
        let failure = null;
        try {
            const bytes = session.send_and_read_finish(res);
            // An empty body can arrive as null.
            const data = bytes.get_data() ?? new Uint8Array();
            response = {status: msg.get_status(), body: new TextDecoder().decode(data)};
        } catch (e) {
            failure = this._error(e);
        }
        cb(response, failure);
    }

    // One session per timeout, so a slow request never holds the ordinary
    // ones' connections.
    _session(timeout) {
        let session = this._sessions.get(timeout);
        if (!session) {
            session = new Soup.Session({timeout});
            this._sessions.set(timeout, session);
        }
        return session;
    }

    _error(e) {
        const error = new Error(e.message);
        error.timedOut = e instanceof GLib.Error &&
            e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.TIMED_OUT);
        return error;
    }
}
