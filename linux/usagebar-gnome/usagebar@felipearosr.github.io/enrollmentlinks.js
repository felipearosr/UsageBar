// Enrollment Links clicked in a browser. The desktop entry the .deb and .rpm
// install (linux/packaging/io.github.felipearosr.UsageBar.desktop) is D-Bus
// activated, so GIO calls `Open` on the name the extension owns instead of
// starting a command with the link in its arguments. The preferences window,
// another process, then takes the link over the same bus.
//
// The link holds a secret token: it stays in memory until it is taken, and is
// never logged or written to GSettings. No gi imports, for the Node tests;
// enrollmentbus.js has the D-Bus side.

// The entry's file name without `.desktop`; GIO derives the path from it.
export const BUS_NAME = 'io.github.felipearosr.UsageBar';
export const OBJECT_PATH = '/io/github/felipearosr/UsageBar';
export const LINKS_INTERFACE = 'io.github.felipearosr.UsageBar.EnrollmentLinks';

export const APPLICATION_XML = `<node>
  <interface name="org.freedesktop.Application">
    <method name="Activate"><arg type="a{sv}" direction="in"/></method>
    <method name="Open">
      <arg type="as" direction="in"/>
      <arg type="a{sv}" direction="in"/>
    </method>
    <method name="ActivateAction">
      <arg type="s" direction="in"/>
      <arg type="av" direction="in"/>
      <arg type="a{sv}" direction="in"/>
    </method>
  </interface>
</node>`;

export const LINKS_XML = `<node>
  <interface name="${LINKS_INTERFACE}">
    <method name="Take"><arg type="s" direction="out"/></method>
  </interface>
</node>`;

// Holds the last opened link until the preferences window takes it, once.
export class EnrollmentLinkInbox {
    constructor(onOpened) {
        this._onOpened = onOpened;
        this._link = '';
    }

    open(uris) {
        const link = uris.at(-1);
        if (!link)
            return;
        this._link = link;
        this._onOpened();
    }

    // '' when there is none.
    take() {
        const link = this._link;
        this._link = '';
        return link;
    }

    clear() {
        this._link = '';
    }
}
