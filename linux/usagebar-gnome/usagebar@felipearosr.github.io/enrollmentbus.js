// D-Bus side of enrollmentlinks.js: the service the extension runs, and the
// call the preferences window makes to it.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {
    APPLICATION_XML,
    BUS_NAME,
    EnrollmentLinkInbox,
    LINKS_INTERFACE,
    LINKS_XML,
    OBJECT_PATH,
} from './enrollmentlinks.js';

const TAKE_TIMEOUT_MS = 5000;

export class EnrollmentLinkService {
    // onActivate: the entry was started without a link.
    constructor({onOpened, onActivate}) {
        this._inbox = new EnrollmentLinkInbox(onOpened);
        this._objects = [
            Gio.DBusExportedObject.wrapJSObject(APPLICATION_XML, {
                Activate: () => onActivate(),
                Open: uris => this._inbox.open(uris),
                ActivateAction: () => {},
            }),
            Gio.DBusExportedObject.wrapJSObject(LINKS_XML, {
                Take: () => this._inbox.take(),
            }),
        ];
        for (const object of this._objects)
            object.export(Gio.DBus.session, OBJECT_PATH);
        this._nameId = Gio.bus_own_name_on_connection(
            Gio.DBus.session, BUS_NAME, Gio.BusNameOwnerFlags.NONE, null, null);
    }

    destroy() {
        Gio.bus_unown_name(this._nameId);
        for (const object of this._objects)
            object.unexport();
        this._inbox.clear();
    }
}

// The link the user just opened, or '' when it was taken already.
export function takeEnrollmentLink() {
    return new Promise((resolve, reject) => {
        Gio.DBus.session.call(BUS_NAME, OBJECT_PATH, LINKS_INTERFACE, 'Take', null,
            new GLib.VariantType('(s)'), Gio.DBusCallFlags.NO_AUTO_START, TAKE_TIMEOUT_MS, null,
            (connection, res) => {
                try {
                    const [link] = connection.call_finish(res).deepUnpack();
                    resolve(link);
                } catch (e) {
                    reject(e);
                }
            });
    });
}
