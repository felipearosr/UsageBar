// UsageBar — extension preferences (opened from the popover's
// Settings item or `gnome-extensions prefs`). Mirrors the macOS app's
// Preferences shape: General / Notifications / Providers, plus Machine Sync.

import Adw from 'gi://Adw';
import Gdk from 'gi://Gdk';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';
import Soup from 'gi://Soup';

import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

import {
    decodeCatalog,
    hexColor,
    isModelHidden,
    modelColors,
    modelKey,
    providerModels,
} from './modelprefs.js';
import {ICON_SOURCES} from './accounts.js';
import {PANEL_POSITIONS} from './panelposition.js';
import {
    MAX_LETTERS,
    TAG_COLORS,
    encodeMetrics,
    metricTitle,
    pickFor,
    readCatalog,
    readMetrics,
    updateMetrics,
} from './panelmetrics.js';
import {PROVIDER_META} from './providermeta.js';
import {moveProviderOrder, resolveProviderOrder} from './renderstate.js';
import {scopeOf, setScope} from './statusscopes.js';
import {INSTALL_URL} from './onboarding.js';
import {takeEnrollmentLink} from './enrollmentbus.js';
import {MachineSyncPage} from './syncpage.js';
import {readFeatureStates} from './syncprefs.js';
import {featureState, supportSummary} from './clicompat.js';
import {providersVerb, readCliInfo, setEnabledVerb, usageVerb} from './cli.js';
import {createCliRunner} from './cliprocess.js';
import {FRESH_MS, feedOriginLabel, forwardSnippet} from './statuslinefeed.js';
import {
    readFeedStatus,
    setFeedEnabled,
    unwireCaptureStatusLine,
    wireCaptureStatusLine,
} from './statuslinefeedfs.js';
import {logoPackState} from './logopack.js';
import {
    downloadLogoPack,
    hasBundledLogos,
    installedLogoPack,
    logoPackVersion,
    removeLogoPack,
} from './logoinstall.js';

// Read-only row: the resolved codexbar path, the version it reports, and
// whether it has every fork-only feature UsageBar uses.
function cliRow(cli) {
    const binary = cli.binary;
    const row = new Adw.ActionRow({
        title: 'CLI',
        subtitle: binary ? `${binary} · checking version…` : 'not found',
        subtitle_selectable: true,
    });
    const link = new Gtk.LinkButton({
        label: binary ? 'Install guide' : 'Install',
        uri: INSTALL_URL,
        valign: Gtk.Align.CENTER,
    });
    row.add_suffix(link);
    if (!binary)
        return row;
    let alive = true;
    row.connect('destroy', () => {
        alive = false;
    });
    let version = 'version unknown';
    let features = supportSummary({machineSync: featureState('machineSync')});
    const show = () => {
        if (alive)
            row.subtitle = `${binary} · ${version} · ${features}`;
    };
    show();
    (async () => {
        const info = await readCliInfo(cli);
        if (info.version)
            version = `version ${info.version}`;
        show();
        const states = await readFeatureStates(cli, info);
        // Nothing asks again, so what is unknown now stays unknown.
        features = Object.values(states).some(s => s.state === 'unknown')
            ? 'couldn’t check which features it has'
            : supportSummary(states, {version: info.report?.version});
        show();
    })().catch(logError);
    return row;
}

// Every provider the CLI knows, enabled state included. Without a list, `known`
// is false and the two bootstrap providers stand in: their enabled state is a
// guess, so their switches must not work.
async function allProviders(cli) {
    const list = (await cli.run(providersVerb()) ?? [])
        .filter(p => typeof p?.provider === 'string')
        .map(p => ({
            id: p.provider,
            name: p.displayName ?? PROVIDER_META[p.provider]?.name ?? p.provider,
            enabled: !!p.enabled,
        }));
    if (list.length)
        return {known: true, providers: list};
    return {known: false, providers: [
        {id: 'codex', name: 'Codex', enabled: true},
        {id: 'claude', name: 'Claude', enabled: true},
    ]};
}

// Which slice of the public status page the popover's incident-history
// strip tracks. The curated scope lists live in providermeta.js (generated);
// providers without one (or without a feed at all) track 'Everything'.
function statusScopeRow(settings, provider) {
    const meta = PROVIDER_META[provider];
    const scopes = meta?.statusScopes;
    if (!scopes || !meta?.statusFeed)
        return null;
    const row = new Adw.ComboRow({
        title: 'Status strip tracks',
        subtitle: 'Which part of the status page colors the history bars',
        model: Gtk.StringList.new(scopes),
    });
    row.selected = Math.max(0, scopes.indexOf(scopeOf(settings, provider)));
    row.connect('notify::selected', () => {
        setScope(settings, provider, scopes[row.selected]);
    });
    return row;
}

// Membership switch against a strv set key (hidden-chips, hidden-windows,
// notify-muted-providers): being in the list means hidden/muted, so the
// switch shows ON when the member is absent.
// Add account… for a provider whose serve can add one. The add flow runs in
// the shell (the extension holds serve's action token and watches the
// terminal), so this only asks it to start (account-add-request).
function addAccountRow(settings, provider, name) {
    const row = new Adw.ActionRow({
        title: 'Accounts',
        subtitle: `Add another ${name} account; it shows up in the popover`,
    });
    const button = new Gtk.Button({label: 'Add account…', valign: Gtk.Align.CENTER});
    button.connect('clicked', () =>
        settings.set_string('account-add-request', `${provider}:${GLib.get_monotonic_time()}`));
    row.add_suffix(button);
    row.activatable_widget = button;
    return row;
}

function strvMemberRow(settings, key, member, {title, subtitle = ''}) {
    const row = plainSwitchRow(title, subtitle, {  // titles embed CLI labels
        active: !new Set(settings.get_strv(key)).has(member),
    });
    row.connect('notify::active', () => {
        const set = new Set(settings.get_strv(key));
        if (row.active)
            set.delete(member);
        else
            set.add(member);
        settings.set_strv(key, [...set].sort());
    });
    return row;
}

// One switch per usage bar the extension has seen for this provider, from the
// `known-windows` catalog it publishes on render. Toggling off adds the bar's
// "provider:key" to `hidden-windows`, which removes it from the popover card.
// Empty until the popover has rendered at least once — then a hint row shows.
function windowToggleRows(settings, provider) {
    const known = settings.get_strv('known-windows')
        .map(s => {
            try {
                return JSON.parse(s);
            } catch {
                return null;
            }
        })
        .filter(e => e && e.p === provider);
    if (!known.length) {
        const hint = new Adw.ActionRow({
            title: 'Usage bars',
            subtitle: 'Open the popover once to list this provider’s bars here',
        });
        return [hint];
    }
    return known.map(e => strvMemberRow(settings, 'hidden-windows', `${e.p}:${e.k}`,
        {title: `Show ${e.l} bar`}));
}

// ----- Extra percentages on panel chips (panelmetrics.js) -----

let tagCssInstalled = false;

// Swatch and tag-preview colors, one class per tag color.
function installTagCss() {
    if (tagCssInstalled)
        return;
    tagCssInstalled = true;
    const css = [
        '.usagebar-swatch { min-width: 18px; min-height: 18px; padding: 0; border-radius: 5px; ' +
            'border: 2px solid transparent; box-shadow: none; }',
        '.usagebar-swatch:checked { border-color: @window_fg_color; }',
        '.usagebar-tag-preview { color: #ffffff; font-weight: bold; border-radius: 4px; ' +
            'padding: 1px 4px; font-size: 9pt; }',
        ...TAG_COLORS.map(color => `.usagebar-color-${color.id} { background: ${color.hex}; }`),
    ].join('\n');
    const provider = new Gtk.CssProvider();
    if (typeof provider.load_from_string === 'function')
        provider.load_from_string(css);
    else
        provider.load_from_data(css, -1);
    Gtk.StyleContext.add_provider_for_display(Gdk.Display.get_default(), provider,
        Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION);
}

// One bar of one account: a switch that adds it to the chip, the tag's
// letters and color, and a preview of the tag.
function panelMetricRow(settings, catalog, entry, multi, onChange) {
    const read = () => readMetrics(settings.get_strv('panel-metrics'));
    const write = patch => {
        settings.set_strv('panel-metrics', encodeMetrics(updateMetrics(read(), catalog, entry, patch)));
        onChange();
    };
    const pick = pickFor(read(), entry);
    const row = new Adw.ActionRow({title: metricTitle(entry, {multi}), use_markup: false});

    const preview = new Gtk.Label({valign: Gtk.Align.CENTER, tooltip_text: 'How the tag looks'});
    let previewColor = null;
    const showPreview = (letter, color) => {
        preview.label = letter;
        preview.visible = letter !== '';
        if (previewColor)
            preview.remove_css_class(`usagebar-color-${previewColor}`);
        previewColor = color;
        preview.add_css_class('usagebar-tag-preview');
        preview.add_css_class(`usagebar-color-${color}`);
    };
    showPreview(pick.letter, pick.color);
    row.add_suffix(preview);

    const letters = new Gtk.Entry({
        text: pick.letter,
        max_length: MAX_LETTERS,
        width_chars: 2,
        max_width_chars: 2,
        xalign: 0.5,
        valign: Gtk.Align.CENTER,
        tooltip_text: 'Tag letters; leave empty for no tag',
    });
    letters.connect('changed', () => {
        write({letter: letters.text});
        const current = pickFor(read(), entry);
        showPreview(current.letter, current.color);
    });
    row.add_suffix(letters);

    const swatches = new Gtk.Box({spacing: 4, valign: Gtk.Align.CENTER});
    let first = null;
    for (const color of TAG_COLORS) {
        const swatch = new Gtk.ToggleButton({
            active: color.id === pick.color,
            tooltip_text: color.name,
            css_classes: ['usagebar-swatch', `usagebar-color-${color.id}`],
            valign: Gtk.Align.CENTER,
        });
        if (first)
            swatch.set_group(first);
        first ??= swatch;
        swatch.connect('toggled', () => {
            if (!swatch.active)
                return;
            write({color: color.id});
            showPreview(pickFor(read(), entry).letter, color.id);
        });
        swatches.append(swatch);
    }
    row.add_suffix(swatches);

    const toggle = new Gtk.Switch({
        active: pick.on,
        valign: Gtk.Align.CENTER,
        tooltip_text: 'Show on the chip',
    });
    toggle.connect('notify::active', () => write({on: toggle.active}));
    row.add_suffix(toggle);
    row.activatable_widget = toggle;
    return row;
}

// "Extra percentages": per provider, every account × bar the extension has
// seen (its `known-panel-metrics` catalog), rebuilt when that changes.
function panelMetricsGroup(settings) {
    installTagCss();
    const group = new Adw.PreferencesGroup({
        title: 'Extra percentages',
        description: 'Add more usage bars next to a provider’s chip percent, from any of its ' +
            'accounts. Give each a 1–2 letter tag and a color to tell them apart; an empty tag ' +
            'shows the number alone. Accounts are numbered as the popover numbers them with Hide ' +
            'personal information on.',
    });
    const children = [];
    const build = () => {
        for (const child of children.splice(0))
            group.remove(child);
        const catalog = readCatalog(settings.get_strv('known-panel-metrics'));
        if (!catalog.length) {
            const hint = new Adw.ActionRow({
                title: 'No usage bars yet',
                subtitle: 'They appear here once UsageBar has fetched usage',
            });
            group.add(hint);
            children.push(hint);
            return;
        }
        for (const provider of [...new Set(catalog.map(entry => entry.p))]) {
            const entries = catalog.filter(entry => entry.p === provider);
            const multi = entries.some(entry => entry.a !== '');
            const expander = new Adw.ExpanderRow({
                title: PROVIDER_META[provider]?.name ?? provider,
                use_markup: false,
            });
            const updateSubtitle = () => {
                const metrics = readMetrics(settings.get_strv('panel-metrics'));
                const shown = entries.filter(entry => pickFor(metrics, entry).on).length;
                expander.subtitle = shown ? `${shown} on the chip` : 'Chip percent only';
            };
            for (const entry of entries)
                expander.add_row(panelMetricRow(settings, catalog, entry, multi, updateSubtitle));
            updateSubtitle();
            group.add(expander);
            children.push(expander);
        }
    };
    build();
    const changedId = settings.connect('changed::known-panel-metrics', build);
    group.connect('destroy', () => settings.disconnect(changedId));
    return group;
}

// Models: one row per model the extension has seen for this provider, with
// its chart color on the left and an include switch on the right. Excluded
// models leave chart bars, legends and model lists; totals keep them.
function modelsExpanderRow(settings, provider) {
    const catalog = decodeCatalog(settings.get_strv('known-models'));
    const models = providerModels(catalog, provider);
    const expander = new Adw.ExpanderRow({title: 'Models', use_markup: false});
    if (!models.length) {
        expander.subtitle = 'None seen yet. Models appear once cost or Machine Sync data arrives.';
        expander.enable_expansion = false;
        return expander;
    }

    const brand = PROVIDER_META[provider]?.color ?? null;
    const overrides = () => settings.get_value('model-colors').deepUnpack();
    const ownOverrides = () => Object.keys(overrides()).filter(key => key.startsWith(`${provider}:`));
    const writeOverrides = next => settings.set_value('model-colors', new GLib.Variant('a{ss}', next));
    const updateSubtitle = () => {
        const hidden = new Set(settings.get_strv('hidden-models'));
        const shown = models.filter(model => !isModelHidden(hidden, provider, model)).length;
        expander.subtitle = shown === models.length
            ? `All ${models.length} included in charts and lists`
            : `${shown} of ${models.length} included in charts and lists`;
    };

    const buttons = new Map();
    let syncing = false;
    const syncColors = () => {
        const colors = modelColors(provider, {catalog, overrides: overrides(), brand});
        syncing = true;
        for (const [model, button] of buttons) {
            const rgba = new Gdk.RGBA();
            if (rgba.parse(colors.get(model)) && !rgba.equal(button.rgba))
                button.rgba = rgba;
        }
        syncing = false;
        resetButton.sensitive = ownOverrides().length > 0;
    };

    const hidden = new Set(settings.get_strv('hidden-models'));
    for (const model of models) {
        const key = modelKey(provider, model);
        const row = new Adw.ActionRow({title: model, use_markup: false});
        const button = new Gtk.ColorDialogButton({
            dialog: new Gtk.ColorDialog({title: `Chart color for ${model}`, with_alpha: false}),
            valign: Gtk.Align.CENTER,
            tooltip_text: 'Chart color',
        });
        button.connect('notify::rgba', () => {
            if (!syncing)
                writeOverrides({...overrides(), [key]: hexColor(button.rgba)});
        });
        buttons.set(model, button);
        row.add_prefix(button);

        const toggle = new Gtk.Switch({
            active: !hidden.has(key),
            valign: Gtk.Align.CENTER,
            tooltip_text: 'Include in charts and model lists',
        });
        toggle.connect('notify::active', () => {
            const next = new Set(settings.get_strv('hidden-models'));
            if (toggle.active)
                next.delete(key);
            else
                next.add(key);
            settings.set_strv('hidden-models', [...next].sort());
            updateSubtitle();
        });
        row.add_suffix(toggle);
        row.activatable_widget = toggle;
        expander.add_row(row);
    }

    const resetRow = new Adw.ActionRow({
        title: 'Default colors',
        subtitle: 'Largest model in the brand color, the rest from the palette',
    });
    const resetButton = new Gtk.Button({label: 'Reset', valign: Gtk.Align.CENTER});
    resetButton.connect('clicked', () => {
        const next = overrides();
        for (const key of ownOverrides())
            delete next[key];
        writeOverrides(next);
    });
    resetRow.add_suffix(resetButton);
    expander.add_row(resetRow);

    const changedId = settings.connect('changed::model-colors', syncColors);
    expander.connect('destroy', () => settings.disconnect(changedId));
    syncColors();
    updateSubtitle();
    return expander;
}

function spinRow(settings, key, title, subtitle, {lower = 1, upper = 100, step = 1} = {}) {
    const row = new Adw.SpinRow({
        title,
        subtitle,
        adjustment: new Gtk.Adjustment({
            lower,
            upper,
            step_increment: step,
            page_increment: step * 10,
        }),
    });
    settings.bind(key, row, 'value', Gio.SettingsBindFlags.DEFAULT);
    return row;
}

// Plain-text row: use_markup must be off before title/subtitle are set —
// passed together to the constructor, the text can be parsed as markup
// first ("Gemini 5h & weekly" renders blank).
function plainSwitchRow(title, subtitle = '', props = {}) {
    const row = new Adw.SwitchRow({use_markup: false, ...props});
    row.title = title;
    row.subtitle = subtitle;
    return row;
}

function switchRow(settings, key, title, subtitle = '') {
    const row = plainSwitchRow(title, subtitle);
    settings.bind(key, row, 'active', Gio.SettingsBindFlags.DEFAULT);
    return row;
}

function providerOrderGroup(settings, providers) {
    const group = new Adw.PreferencesGroup({
        title: 'Display order',
        description: 'Controls provider order in the panel and overview. ' +
            'Moving a provider turns off alphabetical sorting.',
    });
    let rows = [];
    let rebuildId = 0;
    const rebuild = () => {
        for (const row of rows)
            group.remove(row);
        const names = Object.fromEntries(providers.map(provider => [provider.id, provider.name]));
        const order = resolveProviderOrder(
            providers.map(provider => provider.id),
            settings.get_strv('provider-order'),
            settings.get_boolean('sort-alphabetical') ? names : null);
        const byId = new Map(providers.map(provider => [provider.id, provider]));
        rows = order.map((id, index) => {
            const provider = byId.get(id);
            const row = new Adw.ActionRow({title: provider.name, subtitle: provider.id});
            const addMoveButton = (direction, iconName, tooltip, sensitive) => {
                const button = new Gtk.Button({
                    icon_name: iconName,
                    tooltip_text: tooltip,
                    valign: Gtk.Align.CENTER,
                    sensitive,
                    css_classes: ['flat'],
                });
                button.connect('clicked', () => {
                    settings.set_strv('provider-order', moveProviderOrder(order, id, direction));
                    settings.set_boolean('sort-alphabetical', false);
                });
                row.add_suffix(button);
            };
            addMoveButton(-1, 'go-up-symbolic', `Move ${provider.name} up`, index > 0);
            addMoveButton(1, 'go-down-symbolic', `Move ${provider.name} down`,
                index < order.length - 1);
            group.add(row);
            return row;
        });
    };
    const queueRebuild = () => {
        if (rebuildId)
            return;
        rebuildId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            rebuildId = 0;
            rebuild();
            return GLib.SOURCE_REMOVE;
        });
    };
    rebuild();
    settings.connect('changed::provider-order', queueRebuild);
    settings.connect('changed::sort-alphabetical', queueRebuild);
    return group;
}

// Comma-separated percent list bound to an 'ai' key (e.g. "80, 95").
// Applied on the row's apply button / Enter; invalid input flags the row
// and writes nothing.
function thresholdListRow(settings, key, title) {
    const row = new Adw.EntryRow({title, show_apply_button: true});
    row.text = settings.get_value(key).deepUnpack().join(', ');
    row.connect('apply', () => {
        const parts = row.text.split(',').map(s => s.trim()).filter(Boolean);
        const nums = [...new Set(parts.map(Number))];
        const values = nums
            .filter(n => Number.isInteger(n) && n >= 1 && n <= 100)
            .sort((a, b) => a - b);
        // Empty, or the range filter dropped something: flag, write nothing.
        if (!values.length || values.length !== nums.length) {
            row.add_css_class('error');
            return;
        }
        row.remove_css_class('error');
        settings.set_value(key, new GLib.Variant('ai', values));
        row.text = values.join(', ');
    });
    return row;
}

// Browser-cookie import is macOS-only, so on Linux web-backed providers need
// their session cookie pasted by hand. It lives in the CLI's config.json as
// cookieSource "manual" + cookieHeader — the CLI has no verb for it.
const COOKIE_PROVIDERS = {
    opencodego: {
        site: 'https://opencode.ai',
        cookie: 'auth',
        valueHint: 'a long string starting with <tt>Fe26.2**</tt>',
        without: 'Without it, bars are estimated from local OpenCode history against ' +
            'the plan’s dollar caps ($12 / 5 h, $30 / week, $60 / month) and miss ' +
            'usage from other machines.',
    },
    opencode: {
        site: 'https://opencode.ai',
        cookie: 'auth',
        valueHint: 'a long string starting with <tt>Fe26.2**</tt>',
        without: 'Without it, bars are estimated from local OpenCode history.',
    },
};

function configPath() {
    return GLib.build_filenamev([GLib.get_user_config_dir(), 'codexbar', 'config.json']);
}

function readConfig() {
    const [, bytes] = GLib.file_get_contents(configPath());
    return JSON.parse(new TextDecoder().decode(bytes));
}

function configEntry(config, id) {
    return config.providers?.find(p => p.id === id) ?? null;
}

// Accepts the bare value, "auth=…", or a whole Cookie header; the CLI keeps
// only the named cookie. Returns null for empty input.
function normalizeCookie(text, name) {
    const t = text.trim().replace(/^cookie:\s*/i, '');
    if (!t)
        return null;
    const asHeader = new RegExp(`(^|;\\s*)(__Host-)?${name}=`);
    return asHeader.test(t) ? t : `${name}=${t}`;
}

// null header removes the cookie (back to browser/auto behavior).
function writeCookie(id, header) {
    const config = readConfig();
    const entry = configEntry(config, id);
    if (!entry)
        throw new Error(`${id} is not in the codexbar config`);
    if (header) {
        entry.cookieSource = 'manual';
        entry.cookieHeader = header;
    } else {
        delete entry.cookieSource;
        delete entry.cookieHeader;
    }
    // 0600: the file now holds a session credential. The mode argument only
    // applies to new files, so tighten an existing one explicitly.
    GLib.file_set_contents_full(configPath(),
        new TextEncoder().encode(`${JSON.stringify(config, null, 2)}\n`),
        GLib.FileSetContentsFlags.CONSISTENT, 0o600);
    GLib.chmod(configPath(), 0o600);
}

const LOGO_ACTION_LABELS = {download: 'Download', update: 'Update', remove: 'Remove'};

// Provider logos: whether this install has them, with buttons to download,
// update or remove the logo pack (logopack.js). Writing logo-pack-version
// tells the extension to redraw.
function logoRow(settings, extensionDir, metadata) {
    const row = new Adw.ActionRow({title: 'Logos'});
    const buttons = new Gtk.Box({spacing: 6, valign: Gtk.Align.CENTER});
    row.add_suffix(buttons);
    const bundled = hasBundledLogos(extensionDir);
    const version = logoPackVersion(metadata);
    let session = null;
    let busy = false;
    let error = null;
    let closed = false;

    // An unchanged key doesn't emit, so clear it first when re-installing
    // the version it already names.
    const announce = installed => {
        if (installed && settings.get_string('logo-pack-version') === installed)
            settings.set_string('logo-pack-version', '');
        settings.set_string('logo-pack-version', installed);
    };
    const run = async action => {
        error = null;
        if (action === 'remove') {
            try {
                removeLogoPack();
                announce('');
            } catch (e) {
                error = e.message;
            }
            refresh();
            return;
        }
        busy = true;
        refresh();
        try {
            session ??= new Soup.Session({timeout: 60});
            await downloadLogoPack(session, version);
            announce(version);
        } catch (e) {
            error = e.message;
        }
        busy = false;
        refresh();
    };

    function refresh() {
        if (closed)
            return;
        const state = logoPackState({bundled, installed: installedLogoPack(), version});
        if (busy)
            row.subtitle = 'Downloading…';
        else if (error)
            row.subtitle = `Couldn’t download the logos: ${error}`;
        else
            row.subtitle = state.status;
        let child;
        while ((child = buttons.get_first_child()))
            buttons.remove(child);
        for (const action of state.actions) {
            const button = new Gtk.Button({label: LOGO_ACTION_LABELS[action], sensitive: !busy});
            if (action !== 'remove')
                button.add_css_class('suggested-action');
            button.connect('clicked', () => run(action));
            buttons.append(button);
        }
    }

    // The popover's own download lands here too.
    const changedId = settings.connect('changed::logo-pack-version', () => {
        if (!busy)
            refresh();
    });
    row.connect('destroy', () => {
        closed = true;
        settings.disconnect(changedId);
        session?.abort();
    });
    refresh();
    return row;
}

// Scrolls `row`'s page so the row sits at the top (or as close as the page
// allows). Waits for the window to be laid out and for an expander's opening
// animation, so the row's position and the page's height are final. It does
// not focus the row: focusing an expander makes the page scroll again, past it.
function revealRow(row) {
    const tickMs = 50;
    const settleTicks = 6; // after the row is on screen: the expander's animation
    let waited = 0;
    let settled = 0;
    GLib.timeout_add(GLib.PRIORITY_DEFAULT, tickMs, () => {
        if (!row.get_mapped()) {
            waited += 1;
            return waited < 40 ? GLib.SOURCE_CONTINUE : GLib.SOURCE_REMOVE;
        }
        if (settled < settleTicks) {
            settled += 1;
            return GLib.SOURCE_CONTINUE;
        }
        const scroller = row.get_ancestor(Gtk.ScrolledWindow.$gtype);
        const content = scroller?.get_child();
        if (content) {
            const [ok, , top] = row.translate_coordinates(content, 0, 0);
            if (ok) {
                const adjustment = scroller.get_vadjustment();
                const max = adjustment.get_upper() - adjustment.get_page_size();
                adjustment.set_value(Math.max(0, Math.min(top - 12, max)));
            }
        }
        return GLib.SOURCE_REMOVE;
    });
}

export default class UsageBarPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();
        const cli = createCliRunner();
        // Our own symbolic icons (Machine Sync page), looked up by name.
        const iconTheme = Gtk.IconTheme.get_for_display(Gdk.Display.get_default());
        const iconDir = this.dir.get_child('icons').get_path();
        if (!iconTheme.get_search_path().includes(iconDir))
            iconTheme.add_search_path(iconDir);

        // --- General ---
        const general = new Adw.PreferencesPage({
            title: 'General',
            icon_name: 'preferences-system-symbolic',
        });

        const appearance = new Adw.PreferencesGroup({
            title: 'Appearance',
            description: 'Choose how UsageBar fits your desktop.',
        });
        const themeRow = new Adw.ComboRow({
            title: 'Theme',
            subtitle: 'Automatic follows GNOME\'s light or dark style',
            model: Gtk.StringList.new(['Automatic', 'Always dark', 'Always light']),
        });
        const THEMES = ['auto', 'codexbar', 'light'];
        // The older 'system' value also follows GNOME: show it as Automatic.
        const storedTheme = settings.get_string('app-theme');
        themeRow.selected = Math.max(0, THEMES.indexOf(storedTheme === 'system' ? 'auto' : storedTheme));
        themeRow.connect('notify::selected', () => {
            settings.set_string('app-theme', THEMES[themeRow.selected]);
        });
        appearance.add(themeRow);
        general.add(appearance);

        const panel = new Adw.PreferencesGroup({
            title: 'Panel',
            description: 'How usage chips appear in the top bar.',
        });
        const positionRow = new Adw.ComboRow({
            title: 'Position in top bar',
            model: Gtk.StringList.new(PANEL_POSITIONS.map(p => p.label)),
        });
        const positionValues = PANEL_POSITIONS.map(p => p.value);
        positionRow.selected = Math.max(0, positionValues.indexOf(settings.get_string('panel-position')));
        positionRow.connect('notify::selected', () => {
            settings.set_string('panel-position', positionValues[positionRow.selected]);
        });
        panel.add(positionRow);
        const modeRow = new Adw.ComboRow({
            title: 'Chip shows',
            model: Gtk.StringList.new([
                'Icon and progress ring',
                'Icon, ring, and percent',
                'Icon and percent',
                'Name, ring, and percent',
                'Severity dot only',
            ]),
        });
        const MODES = ['ring', 'ring-percent', 'percent', 'name-percent', 'dot'];
        modeRow.selected = Math.max(0, MODES.indexOf(settings.get_string('chip-display-mode')));
        modeRow.connect('notify::selected', () => {
            settings.set_string('chip-display-mode', MODES[modeRow.selected]);
        });
        panel.add(modeRow);
        const severityRow = new Adw.ComboRow({
            title: 'Highlight near limits',
            subtitle: 'How a chip\'s percent flags the warning and critical thresholds',
            model: Gtk.StringList.new(['Color the number', 'Dot before the number', 'Off']),
        });
        const SEVERITY_STYLES = ['color', 'dot', 'off'];
        severityRow.selected = Math.max(0,
            SEVERITY_STYLES.indexOf(settings.get_string('chip-severity-style')));
        severityRow.connect('notify::selected', () => {
            settings.set_string('chip-severity-style', SEVERITY_STYLES[severityRow.selected]);
        });
        panel.add(severityRow);
        const sourceRow = new Adw.ComboRow({
            title: 'With several accounts, show',
            subtitle: 'What a provider\'s chip reflects when it has more than one account',
            model: Gtk.StringList.new(['Active account', 'Account with most headroom']),
        });
        sourceRow.selected = Math.max(0, ICON_SOURCES.indexOf(settings.get_string('panel-icon-source')));
        sourceRow.connect('notify::selected', () => {
            settings.set_string('panel-icon-source', ICON_SOURCES[sourceRow.selected]);
        });
        panel.add(sourceRow);
        panel.add(switchRow(settings, 'merge-chips', 'Single merged chip',
            'One chip for the provider closest to its limit'));
        panel.add(switchRow(settings, 'show-reset-when-exhausted',
            'Show reset time when exhausted',
            'An exhausted chip counts down to the reset instead of showing 100%'));
        general.add(panel);
        general.add(panelMetricsGroup(settings));

        const popover = new Adw.PreferencesGroup({
            title: 'Popover',
            description: 'How usage is written on the cards.',
        });
        popover.add(switchRow(settings, 'bars-show-used', 'Bars show percent used',
            'Off shows percent remaining'));
        popover.add(switchRow(settings, 'absolute-reset-times', 'Absolute reset times',
            '"Resets 18:30" instead of "Resets in 3h"'));
        popover.add(switchRow(settings, 'show-credits-extras', 'Credits and extra limits',
            'Limit-reset credits and per-model or feature bars'));
        popover.add(switchRow(settings, 'hide-personal-info', 'Hide personal information',
            'Accounts show as "Account 1", "Account 2", and emails are hidden'));
        general.add(popover);

        const thresholds = new Adw.PreferencesGroup({
            title: 'Severity thresholds',
            description: 'Usage percent at which bars and panel chips change color.',
        });
        thresholds.add(spinRow(settings, 'warn-threshold',
            'Warn above', 'Yellow from this percent up', {upper: 99}));
        thresholds.add(spinRow(settings, 'crit-threshold',
            'Critical above', 'Red from this percent up', {upper: 99}));
        general.add(thresholds);

        const behavior = new Adw.PreferencesGroup({title: 'Behavior'});
        behavior.add(spinRow(settings, 'refresh-interval-secs', 'Refresh interval',
            'Seconds between backend fetches; applying restarts the backend',
            {lower: 60, upper: 3600, step: 30}));
        behavior.add(switchRow(settings, 'refresh-on-open', 'Refresh when opened',
            'Fetch fresh usage every time the popover opens'));
        behavior.add(switchRow(settings, 'status-checks-enabled', 'Provider status strips',
            'Poll public status pages for the incident history strips'));
        behavior.add(switchRow(settings, 'sort-alphabetical', 'Sort providers alphabetically',
            'Off keeps the codexbar config order'));
        general.add(behavior);

        const cliGroup = new Adw.PreferencesGroup({
            title: 'codexbar CLI',
            description: 'UsageBar reads usage through this command. Install or ' +
                'update it yourself; UsageBar never downloads it.',
        });
        cliGroup.add(cliRow(cli));
        general.add(cliGroup);

        const logos = new Adw.PreferencesGroup({
            title: 'Provider logos',
            description: 'Provider logos are their owners’ trademarks, so the ' +
                'extensions.gnome.org version of UsageBar leaves them out. ' +
                'UsageBar downloads them from its GitHub release only when you ' +
                'click Download.',
        });
        logos.add(logoRow(settings, this.dir, this.metadata));
        general.add(logos);
        window.add(general);

        // --- Notifications ---
        const notifications = new Adw.PreferencesPage({
            title: 'Notifications',
            icon_name: 'preferences-system-notifications-symbolic',
        });
        const quota = new Adw.PreferencesGroup({
            title: 'Quota warnings',
            description: 'Notify when a rate window crosses a threshold, ' +
                'once per threshold per reset cycle. Also notifies 3 days and 1 day before ' +
                'Machine Sync ends, if your Sync Group expires.',
        });
        const enabledRow = new Adw.SwitchRow({title: 'Notify on high usage'});
        settings.bind('notify-enabled', enabledRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        quota.add(enabledRow);
        for (const row of [
            thresholdListRow(settings, 'notify-session-thresholds',
                'Session window thresholds (%)'),
            thresholdListRow(settings, 'notify-weekly-thresholds',
                'Weekly window thresholds (%)'),
            switchRow(settings, 'notify-pace-enabled', 'Pace warnings',
                'Warn when the projection says a window runs out before reset'),
            switchRow(settings, 'notify-sound', 'Play sound'),
        ]) {
            settings.bind('notify-enabled', row, 'sensitive', Gio.SettingsBindFlags.GET);
            quota.add(row);
        }
        notifications.add(quota);
        window.add(notifications);

        // --- Providers ---
        const page = new Adw.PreferencesPage({
            title: 'Providers',
            icon_name: 'network-server-symbolic',
        });

        const catalog = new Adw.PreferencesGroup({
            title: 'Providers',
            description: cli.binary
                ? 'Enabling fetches through the codexbar CLI. Reopen ' +
                  'Settings to configure a newly enabled provider.'
                : 'codexbar CLI not found — install it to manage providers.',
        });
        if (!cli.binary) {
            const install = new Gtk.Button({
                label: 'Install instructions',
                valign: Gtk.Align.CENTER,
            });
            install.connect('clicked', () =>
                new Gtk.UriLauncher({uri: INSTALL_URL}).launch(window, null, null));
            catalog.set_header_suffix(install);
        }
        const loadingRow = new Adw.ActionRow({title: 'Loading providers…', sensitive: false});
        catalog.add(loadingRow);
        page.add(catalog);
        window.add(page);

        // --- Machine Sync ---
        const machineSync = new MachineSyncPage(window, cli, settings);
        const syncPage = machineSync.page;
        window.add(syncPage);
        // The extension asks for a page by setting `prefs-page`: "Sync
        // settings…" opens Machine Sync, an Enrollment Link clicked in a
        // browser opens it with that link, a rate-limited Claude card's
        // "Set up…" opens Providers scrolled to the open feed row. The window
        // may already be open (openPreferences then only raises it), so a
        // later request is honoured too.
        let claudeFeedRow = null;
        let feedRequested = false; // kept until the feed row exists
        const showRequestedFeed = () => {
            if (!feedRequested || !claudeFeedRow)
                return;
            feedRequested = false;
            claudeFeedRow.expanded = true;
            revealRow(claudeFeedRow);
        };
        const openEnrollmentLink = () => takeEnrollmentLink().then(link => {
            if (!link)
                return;
            window.present(); // the browser may cover a window already open
            machineSync.openLink(link);
        }).catch(e => console.warn(`UsageBar: couldn’t get the opened Enrollment Link: ${e.message}`));
        const showRequestedPage = () => {
            const requested = settings.get_string('prefs-page');
            if (!requested)
                return;
            settings.set_string('prefs-page', '');
            if (requested === 'sync' || requested === 'sync-link') {
                feedRequested = false;
                window.set_visible_page(syncPage);
                if (requested === 'sync-link')
                    openEnrollmentLink();
            } else if (requested === 'claude-feed') {
                window.set_visible_page(page);
                feedRequested = true;
                showRequestedFeed();
            }
        };
        const pageRequestId = settings.connect('changed::prefs-page', showRequestedPage);
        let closed = false;
        page.connect('destroy', () => {
            closed = true;
        });
        window.connect('close-request', () => {
            settings.disconnect(pageRequestId);
            closed = true;
            cli.close();
            return false;
        });
        showRequestedPage();

        allProviders(cli).then(({known, providers}) => {
            if (closed)
                return;
            if (known || !cli.binary)
                catalog.remove(loadingRow);
            else
                loadingRow.title = 'Couldn’t read the provider list. Reopen Settings to try again.';
            claudeFeedRow = this._addProviders({window, settings, cli, page, catalog, known, providers});
            showRequestedFeed();
        }).catch(e => console.warn(`UsageBar: couldn’t fill the Providers page: ${e.message}`));
    }

    // The parts of the Providers page that need the provider list. Returns the
    // Claude feed row, or null when Claude is off.
    _addProviders({window, settings, cli, page, catalog, known, providers}) {
        const byName = (a, b) => a.name.localeCompare(b.name);
        const enabledInConfigOrder = providers.filter(p => p.enabled);
        const enabled = [...enabledInConfigOrder].sort(byName);
        const disabled = providers.filter(p => !p.enabled).sort(byName);
        for (const p of enabled)
            catalog.add(this._providerToggleRow(cli, p, known));
        if (disabled.length) {
            const more = new Adw.ExpanderRow({
                title: 'More providers',
                subtitle: `${disabled.length} available`,
            });
            for (const p of disabled)
                more.add_row(this._providerToggleRow(cli, p, known));
            catalog.add(more);
        }
        page.add(providerOrderGroup(settings, enabledInConfigOrder));

        const costChart = new Adw.PreferencesGroup({
            title: 'Cost chart',
            description: 'Plot up to four eligible providers. When more are enabled, ' +
                'the providers with the highest cost appear.',
        });
        for (const {id, name} of enabled) {
            costChart.add(strvMemberRow(settings, 'hidden-cost-chart-providers', id, {
                title: name,
                subtitle: 'Show when cost data is available',
            }));
        }
        page.add(costChart);

        // Per-provider display settings, enabled providers only.
        let claudeFeedRow = null;
        const adders = new Set(settings.get_strv('account-add-providers'));
        for (const {id, name} of enabled) {
            const group = new Adw.PreferencesGroup({title: name});
            if (adders.has(id))
                group.add(addAccountRow(settings, id, name));
            group.add(strvMemberRow(settings, 'hidden-chips', id, {
                title: 'Show panel chip',
                subtitle: 'The popover card stays either way',
            }));
            group.add(strvMemberRow(settings, 'notify-muted-providers', id, {
                title: 'Notifications',
                subtitle: 'Quota and pace warnings from this provider',
            }));
            if (COOKIE_PROVIDERS[id])
                group.add(this._cookieRow(cli, id));
            if (id === 'claude') {
                claudeFeedRow = this._claudeFeedRow(window);
                group.add(claudeFeedRow);
            }
            if (id === 'antigravity') {
                group.add(switchRow(settings, 'antigravity-overview-gemini',
                    'Overview: Gemini models',
                    'Show Gemini 5h & weekly in All view (off shows Claude & GPT)'));
            }
            const scopeRow = statusScopeRow(settings, id);
            if (scopeRow)
                group.add(scopeRow);
            for (const row of windowToggleRows(settings, id))
                group.add(row);
            group.add(modelsExpanderRow(settings, id));
            page.add(group);
        }
        return claudeFeedRow;
    }

    // Claude Code statusLine feed (statuslinefeed.js): a switch that turns it
    // on, wires Claude Code's statusLine when the user has none (after asking),
    // shows the line to add when they have their own, and says whether
    // captures are arriving. Off by default; labelled as the user's own
    // statusLine data.
    _claudeFeedRow(window) {
        const expander = new Adw.ExpanderRow({
            title: 'Read quota from Claude Code',
            use_markup: false,
        });
        const toggle = plainSwitchRow('Use the statusLine feed',
            'Anthropic throttles the usage endpoint UsageBar polls. Claude Code already ' +
            'gets your 5-hour and weekly quota on every reply and passes it to its ' +
            'statusLine command; with this on, UsageBar reads it from there, and from ' +
            'T3 Code’s logs, which run Claude Code without a statusLine.');
        expander.add_row(toggle);

        // Shown when the user has a statusLine of their own that doesn't
        // forward yet: what to add, and a copy button.
        const snippetRow = new Adw.ActionRow({title: 'Forward your statusLine', use_markup: false});
        const copy = new Gtk.Button({
            icon_name: 'edit-copy-symbolic',
            tooltip_text: 'Copy the line',
            valign: Gtk.Align.CENTER,
            css_classes: ['flat'],
        });
        snippetRow.add_suffix(copy);
        expander.add_row(snippetRow);
        const snippet = new Gtk.Label({
            selectable: true,
            wrap: true,
            xalign: 0,
            css_classes: ['monospace'],
            margin_top: 10,
            margin_bottom: 10,
            margin_start: 12,
            margin_end: 12,
        });
        const codeRow = new Adw.PreferencesRow({activatable: false, child: snippet});
        expander.add_row(codeRow);
        copy.connect('clicked', () => {
            copy.get_clipboard().set_content(Gdk.ContentProvider.new_for_value(snippet.label));
            window.add_toast(new Adw.Toast({title: 'Copied', timeout: 2}));
        });

        const statusRow = new Adw.ActionRow({title: 'Status', use_markup: false});
        const recheck = new Gtk.Button({
            icon_name: 'view-refresh-symbolic',
            tooltip_text: 'Check again',
            valign: Gtk.Align.CENTER,
            css_classes: ['flat'],
        });
        statusRow.add_suffix(recheck);
        expander.add_row(statusRow);

        const ago = ms => {
            const min = Math.max(0, Math.round((Date.now() - ms) / 60000));
            if (min < 1)
                return 'just now';
            if (min < 60)
                return `${min} min ago`;
            const h = Math.round(min / 60);
            return h < 48 ? `${h} h ago` : `${Math.round(h / 24)} days ago`;
        };

        let status = null;
        let syncing = false;
        const refresh = () => {
            status = readFeedStatus();
            syncing = true;
            toggle.active = status.enabled;
            syncing = false;
            toggle.sensitive = status.hasClaude;

            const sl = status.statusLine;
            const needsSnippet = status.enabled && sl.kind === 'other' && !sl.forwards;
            snippetRow.visible = needsSnippet;
            codeRow.visible = needsSnippet;
            if (needsSnippet) {
                snippetRow.title = 'Forward your statusLine';
                snippetRow.subtitle = `Your statusLine (${status.userScript ?? sl.command}) is your own, ` +
                    'so UsageBar won’t change it. Add this line right after it reads stdin ' +
                    'into $input (add input=$(cat) first if it doesn’t). It prints nothing.';
                snippet.label = forwardSnippet(status.scriptPath);
            }

            const last = Number.isFinite(status.lastCaptureMs) ? ago(status.lastCaptureMs) : null;
            const origin = feedOriginLabel(status.lastCaptureOrigin);
            const use = 'Send a message in Claude Code or T3 Code.';
            const texts = {
                off: 'Off. Claude quota comes from the usage endpoint, which is often rate limited.',
                unwired: last
                    ? `Last capture ${last}. Your statusLine no longer forwards to UsageBar.`
                    : 'No captures yet: your statusLine doesn’t forward to UsageBar.',
                waiting: `Waiting for the first capture. ${use}`,
                fresh: `Working. Last capture ${last}, from ${origin}.`,
                stale: `Last capture ${last}, from ${origin}. Used when the endpoint is rate limited; ` +
                    `refreshes when you use Claude Code or T3 Code (fresh for ${FRESH_MS / 60000} min).`,
                old: `Last capture ${last}, too old to use. ${use}`,
            };
            statusRow.subtitle = status.settingsInvalid
                ? 'Claude Code’s settings.json is not valid JSON.'
                : texts[status.health];
            expander.subtitle = status.enabled
                ? (status.health === 'fresh' || status.health === 'stale'
                    ? `On · from ${feedOriginLabel(status.lastCaptureOrigin)}` : 'On · needs attention')
                : 'Off';
        };

        const fail = (heading, error) => {
            const dialog = new Adw.AlertDialog({heading, body: String(error?.message ?? error)});
            dialog.add_response('close', 'Close');
            dialog.present(window);
        };

        const turnOn = () => {
            try {
                setFeedEnabled(true);
            } catch (e) {
                fail('Couldn’t turn on the feed', e);
                refresh();
                return;
            }
            const current = readFeedStatus();
            if (current.statusLine.kind !== 'none') {
                refresh();
                return;
            }
            // No statusLine yet: offer to set one that only forwards.
            const dialog = new Adw.AlertDialog({
                heading: 'Set Claude Code’s statusLine?',
                body: 'Claude Code has no statusLine command. UsageBar can set one in ' +
                    '~/.claude/settings.json that forwards the quota to UsageBar and prints ' +
                    'nothing, so your Claude Code screen doesn’t change. A backup of ' +
                    'settings.json is kept next to it.',
            });
            dialog.add_response('cancel', 'Not now');
            dialog.add_response('set', 'Set statusLine');
            dialog.set_response_appearance('set', Adw.ResponseAppearance.SUGGESTED);
            dialog.set_default_response('set');
            dialog.connect('response', (_d, response) => {
                if (response === 'set') {
                    try {
                        wireCaptureStatusLine();
                    } catch (e) {
                        fail('Couldn’t change settings.json', e);
                    }
                }
                refresh();
            });
            dialog.present(window);
        };

        const turnOff = () => {
            try {
                setFeedEnabled(false);
                unwireCaptureStatusLine();
            } catch (e) {
                fail('Couldn’t turn off the feed', e);
            }
            refresh();
        };

        toggle.connect('notify::active', () => {
            if (syncing || !status || toggle.active === status.enabled)
                return;
            if (toggle.active)
                turnOn();
            else
                turnOff();
        });
        recheck.connect('clicked', refresh);
        // Captures arrive while the window is open; recheck now and then.
        const timer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 20, () => {
            refresh();
            return GLib.SOURCE_CONTINUE;
        });
        expander.connect('destroy', () => GLib.source_remove(timer));
        refresh();
        return expander;
    }

    // Paste-a-cookie section for web-backed providers, with step-by-step
    // instructions and a live check of whether the CLI accepted it. The
    // extension picks changes up itself (it watches config.json).
    _cookieRow(cli, id) {
        const spec = COOKIE_PROVIDERS[id];
        const host = GLib.Uri.parse(spec.site, GLib.UriFlags.NONE).get_host();
        // Plain text: the subtitle can carry CLI error messages.
        const expander = new Adw.ExpanderRow({title: `Exact usage from ${host}`, use_markup: false});
        let alive = true;
        expander.connect('destroy', () => {
            alive = false;
        });

        const savedCookie = () => {
            try {
                return configEntry(readConfig(), id)?.cookieHeader ?? null;
            } catch {
                return null;
            }
        };
        const refreshStatus = () => {
            if (!savedCookie()) {
                expander.subtitle = 'Off — bars are estimates from local history';
                return;
            }
            if (!cli.binary) {
                expander.subtitle = 'Cookie saved';
                return;
            }
            expander.subtitle = 'Checking the saved cookie…';
            // "web" means the cookie worked; auto mode falls back to "local"
            // estimates when it's missing or rejected.
            cli.run(usageVerb(id)).then(({source, error, failure}) => {
                if (!alive)
                    return;
                if (failure) {
                    expander.subtitle = 'Cookie saved, but it couldn’t be checked. Reopen Settings to try again.';
                    return;
                }
                expander.subtitle = source === 'web'
                    ? `Working — bars show exact usage from ${host}`
                    : `Cookie not accepted${error ? ` (${error})` : ''} — it may have ` +
                      'expired; paste a fresh one';
            });
        };

        const help = new Gtk.Label({
            label: `Browser cookie import only works on macOS, so on Linux paste your ${host} ` +
                'login cookie here.\n\n' +
                `1. Sign in at <a href="${spec.site}">${host}</a> in your browser.\n` +
                '2. Open developer tools (F12 or Ctrl+Shift+I).\n' +
                `3. Chrome / Edge: <b>Application</b> tab → Storage → Cookies → ${spec.site}\n` +
                `    Firefox: <b>Storage</b> tab → Cookies → ${spec.site}\n` +
                `4. Find the cookie named <b>${spec.cookie}</b> and copy its Value ` +
                `(${spec.valueHint}).\n` +
                '5. Paste it below and press Enter.\n\n' +
                'It’s saved to ~/.config/codexbar/config.json, readable only by you. ' +
                `Signing out of ${host} invalidates it — if the status above says it’s ` +
                `not accepted, repeat these steps.\n\n${spec.without}`,
            use_markup: true,
            wrap: true,
            xalign: 0,
            selectable: true,
            margin_top: 12,
            margin_bottom: 12,
            margin_start: 12,
            margin_end: 12,
        });
        expander.add_row(new Gtk.ListBoxRow({child: help, activatable: false}));

        const openRow = new Adw.ActionRow({
            title: `Open ${host}`,
            subtitle: 'Sign in there first',
            activatable: true,
        });
        openRow.add_suffix(new Gtk.Image({icon_name: 'adw-external-link-symbolic'}));
        openRow.connect('activated', () => Gio.AppInfo.launch_default_for_uri(spec.site, null));
        expander.add_row(openRow);

        const entry = new Adw.PasswordEntryRow({
            title: `Paste the “${spec.cookie}” cookie value`,
            show_apply_button: true,
        });
        entry.connect('apply', () => {
            const header = normalizeCookie(entry.text, spec.cookie);
            if (!header) {
                entry.add_css_class('error');
                return;
            }
            try {
                writeCookie(id, header);
                entry.remove_css_class('error');
                entry.text = '';
                refreshStatus();
            } catch (e) {
                entry.add_css_class('error');
                expander.subtitle = `Couldn’t save: ${e.message}`;
            }
        });
        expander.add_row(entry);

        const removeRow = new Adw.ActionRow({title: 'Remove saved cookie'});
        const removeBtn = new Gtk.Button({
            label: 'Remove',
            valign: Gtk.Align.CENTER,
            css_classes: ['destructive-action'],
        });
        removeBtn.connect('clicked', () => {
            try {
                writeCookie(id, null);
                refreshStatus();
            } catch (e) {
                expander.subtitle = `Couldn’t remove: ${e.message}`;
            }
        });
        removeRow.add_suffix(removeBtn);
        expander.add_row(removeRow);

        expander.expanded = !savedCookie(); // show the steps until it's set up
        refreshStatus();
        return expander;
    }

    // Enable/disable switch backed by `codexbar config enable|disable`;
    // reverts on failure. The extension notices success by itself — it
    // watches the CLI's config.json for changes.
    _providerToggleRow(cli, provider, known) {
        // CLI display names are plain text ("ai&").
        const row = plainSwitchRow(provider.name, provider.id, {
            active: provider.enabled,
            sensitive: known,
        });
        let alive = true;
        row.connect('destroy', () => {
            alive = false;
        });
        let reverting = false;
        const revert = () => {
            row.sensitive = true;
            reverting = true;
            row.active = !row.active;
            reverting = false;
        };
        row.connect('notify::active', () => {
            if (reverting)
                return;
            row.sensitive = false;
            cli.run(setEnabledVerb(provider.id, row.active)).then(({ok}) => {
                if (!alive)
                    return;
                if (ok)
                    row.sensitive = true;
                else
                    revert();
            });
        });
        return row;
    }
}
