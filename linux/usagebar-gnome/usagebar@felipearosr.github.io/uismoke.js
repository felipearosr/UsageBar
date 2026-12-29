// The UI smoke: drives the popover, the panel and the cost dashboard of a
// running extension, checks what they show and writes a JSON result.
// linux/test-devkit-ui.sh runs it and lists its variables.
//
// It does not ship. extension.js loads it only when USAGEBAR_UI_SMOKE_RESULT
// is set, in a marked block that tools/ego-zip.py cuts out of every build, and
// nothing else imports it.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {soleAccount} from './accountactions.js';
import {capName} from './brandtext.js';
import {createCliRunner} from './cliprocess.js';
import {FakeServe} from './fakeserve.js';
import {logoPackDir} from './logoinstall.js';
import {LOGO_PROMPT} from './logopack.js';
import {spendScopeOptions} from './machinesync.js';
import {INSTALL_URL, MISSING_CLI} from './onboarding.js';
import {colorHex} from './panelmetrics.js';
import {PANEL_POSITIONS, panelPlacement} from './panelposition.js';
import {PROVIDER_META} from './providermeta.js';
import {buildCostDateRange} from './renderstate.js';
import {chartPoints, TREND_CHART_DAYS} from './spendview.js';

// Starts the UI smoke and returns the host it runs the extension with.
// helpers: what the checks compare against, from extension.js.
export function startUISmoke(extension, resultPath, helpers) {
    const {COST_HISTORY_DAYS, appThemeIsLight, localDateKey, panelBox} = helpers;
    const generation = extension._generation;
    // A fake serve in front of the CLI under test (fakeserve.js): the
    // steps below give it canned answers, everything else goes to the
    // real one, and `requests` lists all that was sent since the start.
    const serveTransport = extension._serveTransport;
    const serve = new FakeServe((request, cb) => serveTransport.send(request, cb));
    const connectLive = () =>
        extension._connectServe(serve.client({port: () => extension._supervisor?.port}));
    connectLive();
    // The run's host: none of the user's files, stand-ins for the terminal
    // and uv (nothing else is ever found), and no notification or link
    // leaves the run.
    const notified = []; // titles
    const opened = []; // links
    const standIns = {
        'xdg-terminal-exec': GLib.getenv('USAGEBAR_UI_SMOKE_TERMINAL'),
        uv: GLib.getenv('USAGEBAR_UI_SMOKE_UV'),
    };
    // The missing-CLI state, also on a machine that has a CLI.
    const noCli = GLib.getenv('USAGEBAR_UI_SMOKE_NO_CLI') === '1';
    const host = {
        readTextFile: () => Promise.resolve({missing: true}),
        feedStatus: () => null,
        cliConfig: () => null,
        findProgram: name => standIns[name] || null,
        notify: title => notified.push(title),
        openUri: uri => opened.push(uri),
        createCli: () => createCliRunner(noCli ? {find: () => null} : {}),
    };
    // The run's assertions so far, and whether its result is out.
    let progress = [];
    let finished = false;
    // An error thrown in a timer or a screenshot callback ends the run
    // with that error; nobody else would catch it, and the run would only
    // time out.
    const guarded = callback => {
        try {
            callback();
        } catch (error) {
            finish(progress, error);
        }
    };
    // A rebuilt actor has no position until a frame lays it out.
    const laidOut = () => Main.uiGroup.get_children()
        .every(child => !child.mapped || child.has_allocation());
    // Runs `callback` after `delay` ms, once what the last step changed is
    // laid out: on a loaded host no frame may have passed by then. It
    // waits at most 5 s more, so a check that needs the layout still runs
    // and reports what is missing. Chain steps rather than start two
    // timers together: a late first one leaves the second no frame. One still
    // pending when the extension is disabled does nothing.
    const later = (delay, callback, waits = 0) => {
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, delay, () => {
            if (!finished && generation === extension._generation && extension._indicator) {
                if (waits < 100 && !laidOut())
                    later(50, callback, waits + 1);
                else
                    guarded(callback);
            }
            return GLib.SOURCE_REMOVE;
        });
    };
    // Shell.Screenshot crashes a nested `gnome-shell --devkit`, so the
    // devkit runs the smoke with USAGEBAR_UI_SMOKE_SCREENSHOTS=0.
    const screenshots = GLib.getenv('USAGEBAR_UI_SMOKE_SCREENSHOTS') !== '0';
    const finish = (assertions, error = null) => {
        if (finished)
            return;
        finished = true;
        const failures = assertions.filter(assertion => !assertion.ok);
        const result = {
            ok: !error && failures.length === 0,
            assertions,
            ...(error ? {error: error.message ?? String(error), stack: error.stack} : {}),
        };
        if (!screenshots) {
            GLib.file_set_contents(resultPath, JSON.stringify(result, null, 2));
            console.log(`usagebar-ui-smoke: ${result.ok ? 'PASS' : 'FAIL'}`);
            return;
        }
        const screenshotPath = GLib.build_filenamev([
            GLib.path_get_dirname(resultPath),
            'cost-dashboard.png',
        ]);
        try {
            const stream = Gio.File.new_for_path(screenshotPath).replace(
                null,
                false,
                Gio.FileCreateFlags.REPLACE_DESTINATION,
                null);
            const screenshot = new Shell.Screenshot();
            screenshot.screenshot(false, stream, (source, screenshotResult) => {
                try {
                    source.screenshot_finish(screenshotResult);
                    stream.close(null);
                } catch (screenshotError) {
                    result.ok = false;
                    result.screenshotError = screenshotError.message ?? String(screenshotError);
                }
                GLib.file_set_contents(resultPath, JSON.stringify(result, null, 2));
                console.log(`usagebar-ui-smoke: ${result.ok ? 'PASS' : 'FAIL'}`);
            });
        } catch (screenshotError) {
            result.ok = false;
            result.screenshotError = screenshotError.message ?? String(screenshotError);
            GLib.file_set_contents(resultPath, JSON.stringify(result, null, 2));
            console.log('usagebar-ui-smoke: FAIL');
        }
    };
    const assertion = (name, ok, details = {}) => ({name, ok: Boolean(ok), ...details});
    // Extra full-stage screenshot next to the result; best-effort.
    const capture = (fileName, then) => {
        const callback = () => guarded(then);
        if (!screenshots) {
            callback();
            return;
        }
        try {
            const stream = Gio.File.new_for_path(GLib.build_filenamev([
                GLib.path_get_dirname(resultPath), fileName])).replace(
                null, false, Gio.FileCreateFlags.REPLACE_DESTINATION, null);
            new Shell.Screenshot().screenshot(false, stream, (source, res) => {
                try {
                    source.screenshot_finish(res);
                    stream.close(null);
                } catch {
                    // ignored: only the final screenshot is required
                }
                callback();
            });
        } catch {
            callback();
        }
    };
    const painted = (name, actor) => {
        const [x, y] = actor?.get_transformed_position?.() ?? [0, 0];
        const state = {
            visible: actor?.visible ?? false,
            mapped: actor?.mapped ?? false,
            width: actor?.get_width?.() ?? 0,
            height: actor?.get_height?.() ?? 0,
            paintOpacity: actor?.get_paint_opacity?.() ?? 0,
            x,
            y,
        };
        const onStage = state.x < global.stage.width && state.y < global.stage.height &&
            state.x + state.width > 0 && state.y + state.height > 0;
        return assertion(name, state.visible && state.mapped && state.width > 0 &&
            state.height > 0 && state.paintOpacity > 0 && onStage, {...state, onStage});
    };

    // Provider marks: logos when icons/ is present. Without them
    // (USAGEBAR_HIDE_PROVIDER_ICONS=1, the extensions.gnome.org build) a
    // mark standing alone becomes the provider's name, and one printed
    // next to the name is left out.
    const logosHidden = GLib.getenv('USAGEBAR_HIDE_PROVIDER_ICONS') === '1';
    const descendants = actor => actor
        ? [actor, ...actor.get_children().flatMap(descendants)] : [];
    const noGenericIcons = (name, root) => assertion(name, !descendants(root).some(actor =>
        actor instanceof St.Icon && actor.icon_name === 'application-x-executable-symbolic'));
    // A logo is any icons/ file other than our own usagebar-* glyphs.
    // A provider logo: from an icons folder, or its light-palette copy.
    const isLogo = actor => actor instanceof St.Icon &&
        actor.gicon instanceof Gio.FileIcon &&
        ['icons', 'light-logos'].includes(actor.gicon.get_file().get_parent()?.get_basename()) &&
        !(actor.gicon.get_file().get_basename() ?? '').startsWith('usagebar-');
    const nameMarks = root => descendants(root)
        .filter(actor => actor.has_style_class_name?.('usagebar-provider-name'))
        .map(actor => actor.text);
    // `names`: the provider names `root` should print in place of logos.
    const markAssertions = (where, root, names) => {
        const shown = nameMarks(root);
        const out = [noGenericIcons(`${where} has no generic icons`, root)];
        if (logosHidden) {
            out.push(assertion(`${where} draws no logos`, !descendants(root).some(isLogo)));
            out.push(assertion(`${where} names providers in place of logos`,
                shown.length === names.length && names.every(name => shown.includes(name)),
                {expected: names, actual: shown}));
        } else {
            out.push(assertion(`${where} prints no provider names in place of logos`,
                shown.length === 0, {actual: shown}));
        }
        return out;
    };
    // Calls back once a /usage asked for now has landed, or with an error
    // after 10 s; a fetch already out lands first. While /usage still waits
    // for /health, and until `arrived` says so, it asks again.
    const afterUsage = (then, arrived = () => extension._usage.state.lastFetchAt > 0, attempt = 0) => {
        extension._usage.refreshAfterChange().then(() => later(0, () => {
            if (arrived())
                then();
            else if (attempt < 100)
                later(100, () => afterUsage(then, arrived, attempt + 1));
            else
                then(new Error('the /usage rows never arrived'));
        }));
    };
    // Has serve answer /usage with `rows` and /cost with `reports` until
    // serve.clear(), and calls back once the extension shows them. Reports
    // need a newly connected monitor: it has asked for no cost yet.
    const serveRows = (rows, then, reports = []) => {
        const wanted = rows.map(row => row.provider).join();
        serve.answer('GET /usage', rows);
        serve.answerCosts(reports);
        afterUsage(error => {
            if (!error)
                extension._render();
            then(error);
        }, () => extension._usage.state.rows.map(row => row.provider).join() === wanted &&
            reports.every(report => extension._usage.state.costs.some(cost => cost.provider === report.provider)));
    };

    // Machines tab against canned GET /sync/status answers: two Machines
    // active at once, then a failed refresh, then unpaired.
    const machinesSmoke = (assertions, done) => {
        const machinesBox = () => extension._indicator._detailBox.get_children()
            .find(child => child._usagebarMachineCards);
        const iso = new Date().toISOString();
        const spend = costUSD => ({costUSD, costIncomplete: false, totalTokens: 0, requests: 0});
        const today = localDateKey();
        // One provider's synced Spend today, for `daily`.
        const dayProvider = (provider, cost, modelName) => ({
            provider,
            totalCost: cost,
            costIncomplete: false,
            inputTokens: cost * 800,
            outputTokens: cost * 200,
            cacheReadTokens: 0,
            cacheCreationTokens: 0,
            totalTokens: cost * 1000,
            requests: 1,
            modelBreakdowns: [{modelName, cost, totalTokens: cost * 1000}],
        });
        const machine = (id, thisMachine, cost, provider, daily) => ({
            machineId: id,
            displayName: id,
            isThisMachine: thisMachine,
            active: true,
            retired: false,
            lastSeen: iso,
            today: spend(cost / 3),
            last30Days: spend(cost),
            models: [{provider, model: `${id}-model`, spend: spend(cost)}],
            days: [{date: today, spend: spend(cost / 3)}],
            coverage: {from: '2026-06-25', to: '2026-09-24'},
            daily: [{date: today, providers: daily}],
        });
        extension._indicator._closeCostPanel();
        // A client, Machine Sync state and usage monitor of their own, so an
        // answer the live ones still wait for changes nothing here; new live
        // ones follow at the end.
        const setSync = answer => {
            serve.answer('GET /sync/status', answer);
            extension._sync.tick();
            extension._render();
        };
        serve.answer('GET /health', {status: 'ok', capabilities: ['machineSync']});
        serve.answer('POST /sync/push', {status: 'pushed', uploaded: []});
        serve.answer('GET /usage', []);
        // The canned answers need no serve, so they also come while the
        // real one is restarting and has no port.
        extension._connectServe(serve.client({port: () => extension._supervisor?.port || 1}));
        setSync({
            paired: true,
            refreshedAt: iso,
            status: {
                today,
                total: {today: spend(10 / 3), last30Days: spend(10)},
                errors: [],
                // qa-laptop (this Machine) synced the same $6 its local
                // report holds; the dashboard must not count it twice.
                machines: [
                    machine('qa-laptop', true, 6, 'claude',
                        [dayProvider('claude', 6, 'qa-shared-model')]),
                    machine('qa-desk', false, 4, 'codex',
                        [dayProvider('claude', 1, 'qa-shared-model'), dayProvider('codex', 3, 'qa-desk-model')]),
                ],
            },
        });
        extension._indicator.menu.open();
        extension._indicator._tabButtons.get('machines').emit('clicked', 1);
        later(400, () => {
            try {
                const box = machinesBox();
                const cards = [...(box?._usagebarMachineCards?.values() ?? [])];
                assertions.push(assertion('the Machines tab stays hidden (its content is the Spend dropdown)',
                    !extension._indicator._tabButtons.get('machines').get_parent()?.get_parent()?.visible));
                assertions.push(assertion('Machines tab lists both Machines', cards.length === 2,
                    {actual: cards.length}));
                cards.forEach((card, i) => assertions.push(painted(`Machine card ${i + 1} is painted`, card)));
                assertions.push(assertion('both Machines show as active', cards.length === 2 &&
                    cards.every(card => card._usagebarDot.has_style_class_name('usagebar-machine-dot-active'))));
                assertions.push(assertion('fresh data is not greyed',
                    box?._usagebarContent.opacity === 255));
                assertions.push(assertion('no "covers this Machine only" note', !descendants(box)
                    .some(actor => actor instanceof St.Label && actor.text.includes('this Machine only'))));
                assertions.push(...markAssertions('Machines tab', box, []));
            } catch (error) {
                done(error);
                return;
            }
            // Drill into one Machine, then into All Machines, like a provider.
            const openDetail = (select, name, file, next) => {
                select();
                later(200, () => {
                    try {
                        const detailCard = machinesBox()?._usagebarMachineDetail;
                        assertions.push(painted(`${name} detail is painted`, detailCard));
                        assertions.push(assertion(`${name} detail has a chart`, !!detailCard?.get_children()
                            .some(child => child.has_style_class_name?.('usagebar-chart-wrap'))));
                    } catch (error) {
                        done(error);
                        return;
                    }
                    capture(file, () => {
                        extension._selectMachine(null);
                        next();
                    });
                });
            };
            // Opening a Machine points the Providers tab's spend at it;
            // its picker switches Machines and back to this one.
            const labelsOf = actor => actor ? [
                ...(actor instanceof St.Label ? [actor.text] : []),
                ...actor.get_children().flatMap(labelsOf),
            ] : [];
            const openPicker = () => extension._indicator._scopeHost._usagebarScopeToggle?.emit('clicked', 1);
            const pickStep = next => {
                later(0, () => {
                    let buttons;
                    try {
                        buttons = extension._indicator._scopeHost._usagebarScopeButtons ?? [];
                        assertions.push(assertion('Providers tab has a Machine picker',
                            buttons.length === 3, {actual: buttons.length}));
                        assertions.push(painted('Machine dropdown list is painted', buttons[0]));
                        assertions.push(assertion('opening All Machines selects All in the picker',
                            !!buttons[0]?.has_style_class_name('selected')));
                        const summary = labelsOf(extension._overviewView?.summaryButton);
                        assertions.push(assertion('spend summary follows All Machines',
                            summary.some(text => text.includes('all Machines')) &&
                            summary.includes('$10'), {summary}));
                    } catch (error) {
                        done(error);
                        return;
                    }
                    capture('providers-scope-picker.png', () => {
                        buttons[2].emit('clicked', 1);
                        later(300, () => {
                            try {
                                const summary = labelsOf(extension._overviewView?.summaryButton);
                                assertions.push(assertion('picking qa-desk shows only its spend',
                                    summary.some(text => text.includes('· qa-desk')) &&
                                    summary.includes('$4.00') && !summary.some(text => text.includes('all Machines')),
                                    {summary}));
                            } catch (error) {
                                done(error);
                                return;
                            }
                            assertions.push(assertion('picking a Machine closes the dropdown',
                                !extension._indicator._scopeHost._usagebarScopeButtons.length));
                            capture('providers-scoped.png', () => {
                                openPicker();
                                extension._indicator._scopeHost._usagebarScopeButtons[1].emit('clicked', 1);
                                later(300, () => {
                                    try {
                                        const summary = labelsOf(extension._overviewView?.summaryButton);
                                        // This Machine's own report alone, named after it.
                                        assertions.push(assertion('picking this Machine restores its cost reports',
                                            extension._spend.scope === 'this' && summary.includes('$6.00') &&
                                            summary.some(text => text.includes('· qa-laptop')) &&
                                            !summary.some(text => text.includes('qa-desk') ||
                                                text.includes('all Machines')), {summary}));
                                    } catch (error) {
                                        done(error);
                                        return;
                                    }
                                    extension._indicator._tabButtons.get('machines').emit('clicked', 1);
                                    later(200, next);
                                });
                            });
                        });
                    });
                });
            };
            // The dashboard's own Machine scope switch, with the All
            // Machines dashboard open: picking qa-desk redraws it and the
            // spend row for qa-desk alone, the range and chart metric
            // keep it, a Machine that leaves falls back to All Machines,
            // many Machines turn it into a dropdown, and reopening the
            // menu starts on All Machines again.
            const panelRefs = () => extension._indicator._costPanel.child?._usagebarSmoke;
            const selectedScope = refs => [...(refs?.scopeButtons ?? new Map())]
                .filter(([, button]) => button.has_style_class_name('selected')).map(([id]) => id);
            const dashboardScopeStep = after => {
                const fullPayload = extension._sync.payload;
                let refs;
                let baseWidth;
                try {
                    refs = panelRefs();
                    baseWidth = refs?.panel.get_width() ?? 0;
                    assertions.push(assertion('dashboard scope switch is segmented while it fits',
                        refs?.scopeMode === 'segmented', {actual: refs?.scopeMode ?? null}));
                    assertions.push(painted('dashboard scope switch is painted', refs?.scopeSwitch));
                    assertions.push(assertion('scope switch lists All Machines, then each Machine',
                        JSON.stringify([...refs.scopeButtons.keys()]) === '["all","this","qa-desk"]',
                        {actual: [...refs.scopeButtons.keys()]}));
                    for (const [id, button] of refs.scopeButtons)
                        assertions.push(painted(`scope switch entry ${id} is painted`, button));
                    assertions.push(assertion('the dashboard starts on All Machines',
                        JSON.stringify(selectedScope(refs)) === '["all"]', {actual: selectedScope(refs)}));
                } catch (error) {
                    done(error);
                    return;
                }
                refs.scopeButtons.get('qa-desk').emit('clicked', 1);
                later(300, () => {
                    try {
                        const scoped = panelRefs();
                        assertions.push(painted('qa-desk dashboard is painted', scoped?.panel));
                        assertions.push(assertion('picking qa-desk changes the dashboard total',
                            scoped?.totalLabel.text === '$4.00*', {actual: scoped?.totalLabel.text ?? null}));
                        assertions.push(assertion('qa-desk dashboard holds only its providers',
                            JSON.stringify(scoped?.providerNames) === '["codex","claude"]',
                            {actual: scoped?.providerNames ?? null}));
                        assertions.push(assertion('qa-desk is selected in the switch',
                            JSON.stringify(selectedScope(scoped)) === '["qa-desk"]',
                            {actual: selectedScope(scoped)}));
                        const summary = labelsOf(extension._overviewView?.summaryButton);
                        assertions.push(assertion('spend row follows and names the dashboard scope',
                            summary.some(text => text.includes('· qa-desk')) && summary.includes('$4.00'),
                            {summary}));
                    } catch (error) {
                        done(error);
                        return;
                    }
                    capture('dashboard-scope-machine.png', () => {
                        panelRefs().rangeButtons.get(7).emit('clicked', 1);
                        later(250, () => {
                            try {
                                const ranged = panelRefs();
                                assertions.push(assertion('a range change keeps the scope',
                                    extension._indicator._costPanel._usagebarRangeDays === 7 &&
                                    JSON.stringify(selectedScope(ranged)) === '["qa-desk"]' &&
                                    ranged.totalLabel.text === '$4.00*',
                                    {selected: selectedScope(ranged), total: ranged?.totalLabel.text}));
                                ranged.metricButtons.get('tokens').emit('clicked', 1);
                                assertions.push(assertion('a chart metric change keeps the scope',
                                    extension._spend.scope === 'qa-desk' &&
                                    ranged.chartTitle.text === 'Daily tokens'));
                                // qa-desk leaves the Sync Group.
                                setSync({...fullPayload, status: {...fullPayload.status,
                                    machines: fullPayload.status.machines.filter(m => m.machineId !== 'qa-desk')}});
                                const fallen = panelRefs();
                                assertions.push(assertion('a Machine that left falls back to All Machines',
                                    extension._spend.scope === 'all' &&
                                    JSON.stringify([...fallen.scopeButtons.keys()]) === '["all","this"]' &&
                                    JSON.stringify(selectedScope(fallen)) === '["all"]' &&
                                    fallen.totalLabel.text === '$6.00*',
                                    {keys: [...(fallen?.scopeButtons.keys() ?? [])],
                                        total: fallen?.totalLabel.text}));
                                // Many Machines: a dropdown, and the header stays inside the panel.
                                const many = Array.from({length: 8}, (_, i) => machine(
                                    `qa-workstation-${i + 1}`, false, 1, 'codex',
                                    [dayProvider('codex', 1, 'qa-desk-model')]));
                                setSync({...fullPayload, status: {...fullPayload.status,
                                    machines: [...fullPayload.status.machines, ...many]}});
                            } catch (error) {
                                done(error);
                                return;
                            }
                            later(300, () => {
                                let crowded;
                                try {
                                    crowded = panelRefs();
                                    assertions.push(assertion('many Machines turn the switch into a dropdown',
                                        crowded?.scopeMode === 'dropdown' && !crowded.scopeSwitch.visible,
                                        {actual: crowded?.scopeMode ?? null}));
                                    assertions.push(painted('scope dropdown is painted', crowded?.scopeToggle));
                                    const [px] = crowded.panel.get_transformed_position();
                                    const [hx] = crowded.header.get_transformed_position();
                                    assertions.push(assertion('the header does not overflow the panel',
                                        crowded.panel.get_width() === baseWidth &&
                                        hx + crowded.header.get_width() <= px + crowded.panel.get_width(),
                                        {panel: crowded.panel.get_width(), baseWidth,
                                            header: crowded.header.get_width()}));
                                    crowded.scopeToggle.emit('clicked', 1);
                                } catch (error) {
                                    done(error);
                                    return;
                                }
                                later(200, () => {
                                    try {
                                        assertions.push(painted('scope dropdown list is painted',
                                            crowded.scopeList));
                                        assertions.push(assertion('the dropdown lists every Machine',
                                            crowded.scopeItems.size === 11, {actual: crowded.scopeItems.size}));
                                    } catch (error) {
                                        done(error);
                                        return;
                                    }
                                    capture('dashboard-scope-dropdown.png', () => {
                                        crowded.scopeItems.get('qa-workstation-3').emit('clicked', 1);
                                        later(300, () => {
                                            try {
                                                const picked = panelRefs();
                                                const summary = labelsOf(extension._overviewView?.summaryButton);
                                                assertions.push(assertion('the dropdown picks a Machine',
                                                    extension._spend.scope === 'qa-workstation-3' &&
                                                    picked?.totalLabel.text === '$1.00*' &&
                                                    summary.some(text => text.includes('· qa-workstation-3')),
                                                    {total: picked?.totalLabel.text, summary}));
                                                // Reopening the menu starts on All Machines.
                                                setSync(fullPayload);
                                                extension._spend.pick('qa-desk');
                                                extension._indicator.menu.close();
                                                extension._indicator.menu.open();
                                                assertions.push(assertion('opening the menu resets to All Machines',
                                                    extension._spend.scope === 'all'));
                                            } catch (error) {
                                                done(error);
                                                return;
                                            }
                                            later(300, after);
                                        });
                                    });
                                });
                            });
                        });
                    });
                });
            };
            // Synced data the dashboard lacks or holds stale, with the
            // All Machines dashboard open: qa-desk's Coverage starts 20
            // days ago and the payload is 10 minutes old. The 90-day
            // range names qa-desk, the 7-day one doesn't; the Machines
            // tab's banner shows and the other Machines' part is greyed,
            // all of it in qa-desk's scope, none of it in this Machine's.
            const dashboardSyncStep = after => {
                const fullPayload = extension._sync.payload;
                const daysAgo = n => {
                    const date = new Date();
                    date.setDate(date.getDate() - n);
                    return localDateKey(date);
                };
                const pickScope = id => panelRefs().scopeButtons.get(id).emit('clicked', 1);
                // The rebuilt spend row the dashboard hangs off needs a
                // layout before a range change places the panel by it, and
                // the new panel one before it is checked.
                const pickRange = (days, then) => later(300, () => {
                    panelRefs().rangeButtons.get(days).emit('clicked', 1);
                    later(300, then);
                });
                try {
                    setSync({...fullPayload, status: {...fullPayload.status, machines: [
                        ...fullPayload.status.machines, {...machine('qa-new', false, 0, 'codex', []), models: []}]}});
                    assertions.push(assertion('a Machine that joins without Spend is in the open dashboard\'s switch',
                        !!panelRefs()?.scopeButtons.has('qa-new'),
                        {actual: [...panelRefs()?.scopeButtons.keys() ?? []]}));
                    setSync({
                        ...fullPayload,
                        refreshedAt: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
                        status: {...fullPayload.status, machines: fullPayload.status.machines.map(m =>
                            m.machineId === 'qa-desk' ? {...m, coverage: {from: daysAgo(20), to: today}} : m)},
                    });
                } catch (error) {
                    done(error);
                    return;
                }
                pickRange(90, () => {
                    try {
                        const refs = panelRefs();
                        assertions.push(painted('stale dashboard is painted', refs?.panel));
                        assertions.push(assertion('stale sync data shows the Machines-tab banner',
                            !!refs?.syncBanner?.has_style_class_name('usagebar-machines-banner') &&
                            refs.syncBanner.text.includes('Machine data is out of date.'),
                            {actual: refs?.syncBanner?.text ?? null}));
                        assertions.push(painted('dashboard sync banner is painted', refs?.syncBanner));
                        assertions.push(assertion('the other Machines\' part is greyed, this one\'s is not',
                            refs?.syncedTotalLabel?.opacity < 255 && refs.syncedBars.length > 0 &&
                            refs.syncedBars.every(bar => bar.opacity < 255) && refs.body.opacity === 255,
                            {synced: refs?.syncedTotalLabel?.opacity ?? null, body: refs?.body.opacity}));
                        assertions.push(assertion('90 days: a note names the Machine with short Coverage',
                            !!refs?.coverageNote?.text.startsWith('qa-desk\'s synced history starts'),
                            {actual: refs?.coverageNote?.text ?? null}));
                        assertions.push(painted('short Coverage note is painted', refs?.coverageNote));
                    } catch (error) {
                        done(error);
                        return;
                    }
                    capture('dashboard-stale.png', () => {
                        panelRefs().rangeButtons.get(7).emit('clicked', 1);
                        later(250, () => {
                            try {
                                assertions.push(assertion('7 days: no short Coverage note',
                                    panelRefs()?.coverageNote === null));
                                pickScope('qa-desk');
                            } catch (error) {
                                done(error);
                                return;
                            }
                            later(300, () => {
                                try {
                                    const refs = panelRefs();
                                    assertions.push(assertion('another Machine\'s stale dashboard is greyed',
                                        !!refs?.syncBanner && refs.body.opacity < 255,
                                        {body: refs?.body.opacity}));
                                    pickScope('this');
                                } catch (error) {
                                    done(error);
                                    return;
                                }
                                later(300, () => {
                                    try {
                                        const refs = panelRefs();
                                        assertions.push(assertion('this Machine\'s dashboard shows no sync notice',
                                            refs?.syncBanner === null && refs.coverageNote === null &&
                                            refs.body.opacity === 255));
                                        // Back to fresh data, All Machines and 30 days.
                                        pickScope('all');
                                        setSync(fullPayload);
                                    } catch (error) {
                                        done(error);
                                        return;
                                    }
                                    pickRange(30, after);
                                });
                            });
                        });
                    });
                });
            };
            // This Machine's local cost report: the same $6 qa-laptop
            // synced, so the All Machines total is $10, not $16.
            const scopeStep = next => serveRows([{provider: 'claude', usage: {primary: {usedPercent: 40}}}], error => {
                if (error) {
                    done(error);
                    return;
                }
                extension._indicator._tabButtons.get('providers').emit('clicked', 1);
                later(300, () => {
                    try {
                        assertions.push(painted('Machine dropdown is painted',
                            extension._indicator._scopeHost._usagebarScopeToggle));
                        const summary = labelsOf(extension._overviewView?.summaryButton);
                        assertions.push(assertion('spend row covers all Machines, this one once',
                            summary.some(text => text.includes('all Machines')) &&
                            summary.includes('$10'), {summary}));
                    } catch (error) {
                        done(error);
                        return;
                    }
                    // The dashboard it opens combines both Machines.
                    extension._overviewView.summaryButton.emit('clicked', 1);
                    later(400, () => {
                        try {
                            const refs = extension._indicator._costPanel.child?._usagebarSmoke;
                            assertions.push(painted('All Machines cost dashboard is painted', refs?.panel));
                            assertions.push(assertion('dashboard total counts both Machines, this one once',
                                refs?.totalLabel.text === '$10*', {actual: refs?.totalLabel.text ?? null}));
                            assertions.push(assertion('dashboard splits both Machines by provider',
                                JSON.stringify(refs?.providerNames) === '["claude","codex"]',
                                {actual: refs?.providerNames ?? null}));
                            assertions.push(assertion('a model on two Machines is one breakdown row',
                                JSON.stringify(refs?.modelNames) === '["qa-shared-model","qa-desk-model"]',
                                {actual: refs?.modelNames ?? null}));
                            assertions.push(assertion('fresh data with full Coverage: no note, no banner',
                                refs?.syncBanner === null && refs?.coverageNote === null &&
                                refs?.syncedTotalLabel === null));
                            const {child} = extension._indicator._costPanel;
                            const refreshedAt = new Date(Date.now() + 1000).toISOString();
                            setSync({...extension._sync.payload, refreshedAt});
                            assertions.push(assertion('a sync read with nothing new keeps the open dashboard',
                                !!child && extension._indicator._costPanel.child === child));
                        } catch (error) {
                            done(error);
                            return;
                        }
                        capture('dashboard-all-machines.png', () => dashboardSyncStep(() => dashboardScopeStep(() => {
                            extension._indicator._closeCostPanel();
                            openPicker();
                            later(300, () => pickStep(next));
                        })));
                    });
                });
            }, [{
                provider: 'claude',
                source: 'qa-fixture',
                last30DaysCostUSD: 6,
                totals: {totalCost: 6},
                daily: [{
                    date: today, totalCost: 6, totalTokens: 6000, inputTokens: 4800, outputTokens: 1200,
                    modelBreakdowns: [{modelName: 'qa-shared-model', cost: 6, totalTokens: 6000}],
                }],
            }]);
            const staleStep = () => {
                setSync({...extension._sync.payload, error: "Couldn't reach the Sync Server", reason: 'network'});
                later(200, () => {
                    try {
                        const staleBox = machinesBox();
                        assertions.push(assertion('failed refresh keeps the last good data',
                            staleBox?._usagebarMachineCards.size === 2));
                        assertions.push(assertion('stale data is greyed',
                            staleBox?._usagebarContent.opacity < 255,
                            {opacity: staleBox?._usagebarContent.opacity}));
                        assertions.push(assertion('stale data shows a banner', staleBox?.get_children()
                            .some(child => child.has_style_class_name?.('usagebar-machines-banner'))));
                    } catch (error) {
                        done(error);
                        return;
                    }
                    capture('machines-stale.png', () => {
                        try {
                            setSync({paired: false});
                            assertions.push(assertion('tab strip is hidden when not paired',
                                !extension._indicator._tabItem.visible));
                            assertions.push(assertion('unpairing returns to the Providers tab',
                                extension._view === 'providers'));
                            extension._spend.pick('all'); // the default: All Machines while paired
                            extension._render();
                            const summary = labelsOf(extension._overviewView?.summaryButton);
                            assertions.push(assertion('unpaired, the spend row is this Machine\'s alone',
                                summary.includes('$6.00') &&
                                !summary.some(text => text.includes('Machines')), {summary}));
                            extension._indicator.menu.close();
                            serve.clear();
                            connectLive();
                            extension._spend.pick('all');
                            afterUsage(done);
                        } catch (error) {
                            done(error);
                        }
                    });
                });
            };
            // The Sync Group ends in two days: a notice in the
            // popover even with one Machine, data that isn't greyed, and
            // one notification however often it's read.
            const expiryStep = () => {
                const before = notified.length;
                let titles;
                extension._settings.reset('notified-sync-expiry');
                const {status} = extension._sync.payload;
                const expiresAt = new Date(Date.now() + 47 * 3600 * 1000).toISOString();
                try {
                    for (const generatedAt of ['first', 'second'])
                        setSync({...extension._sync.payload, status: {
                            ...status, expiresAt, generatedAt, machines: status.machines.slice(0, 1),
                        }});
                } finally {
                    titles = notified.slice(before);
                    extension._settings.reset('notified-sync-expiry');
                }
                later(200, () => {
                    try {
                        assertions.push(assertion('an expiring Sync Group notifies once',
                            titles.length === 1 && titles[0] === 'Sync ends in 2 days', {actual: titles}));
                        const {_noticeItem: item, _noticeLabel: label} = extension._indicator;
                        assertions.push(assertion('an expiring Sync Group of one Machine shows a notice',
                            item.visible && label.text.startsWith('⚠ Sync ends in 2 days ('),
                            {actual: label.text}));
                        assertions.push(painted('expiry notice is painted', label));
                        assertions.push(assertion('expiry does not grey the data',
                            machinesBox()?._usagebarContent.opacity === 255));
                    } catch (error) {
                        done(error);
                        return;
                    }
                    capture('sync-expiry.png', () => {
                        setSync({...extension._sync.payload, status});
                        assertions.push(assertion('without an expiry there is no notice',
                            !extension._indicator._noticeItem.visible));
                        staleStep();
                    });
                });
            };
            capture('machines-tab.png', () => {
                openDetail(() => machinesBox()._usagebarMachineCards.get('qa-desk').emit('clicked', 1),
                    'Machine', 'machines-detail.png', () => openDetail(() => extension._selectMachine('all'),
                        'All Machines', 'machines-all.png', () => later(200, () => {
                            assertions.push(assertion('back returns to the Machines list',
                                machinesBox()?._usagebarMachineCards.size === 2));
                            scopeStep(expiryStep);
                        })));
            });
        });
    };

    // Machine Sync support of the CLI under test. Without it (upstream's
    // CLI, or the stub with STUB_CODEXBAR_SYNC=0) the popover has no
    // Machines tab and sends no /sync/* requests; the Machines fixture
    // smoke then has nothing to show and is skipped.
    // USAGEBAR_UI_SMOKE_EXPECT_SYNC=0|1 asserts which case this run is.
    const expectSync = GLib.getenv('USAGEBAR_UI_SMOKE_EXPECT_SYNC');
    const steps = []; // filled once the smoke starts
    const syncSupportSmoke = (assertions, done, attempt = 0) => {
        const support = extension._sync.support;
        if (support === 'unknown' && attempt < 40) {
            later(250, () => syncSupportSmoke(assertions, done, attempt + 1));
            return;
        }
        if (expectSync === '0' || expectSync === '1') {
            const wanted = expectSync === '1' ? 'available' : 'needs-upgrade';
            assertions.push(assertion(`Machine Sync support is ${wanted}`, support === wanted,
                {actual: support}));
        }
        if (support !== 'needs-upgrade') {
            done();
            return;
        }
        steps.splice(steps.indexOf(machinesSmoke), 1);
        const syncRequests = () => serve.requests.filter(request => request.includes(' /sync/')).length;
        const before = syncRequests();
        if (extension._sync.report) {
            // The report answered first, so not even a probe was sent.
            assertions.push(assertion('a report without machineSync sends no /sync/* request',
                before === 0, {actual: before}));
        }
        extension._indicator.menu.open();
        for (let i = 0; i < 3; i++)
            extension._sync.tick();
        extension._view = 'machines'; // a stale selection falls back to Providers
        extension._render();
        later(400, () => {
            try {
                assertions.push(assertion('no /sync/* requests without Machine Sync',
                    syncRequests() === before, {before, after: syncRequests()}));
                assertions.push(assertion('no Machines tab without Machine Sync',
                    !extension._indicator._tabItem.visible));
                assertions.push(assertion('popover stays on Providers without Machine Sync',
                    extension._view === 'providers'));
            } catch (error) {
                done(error);
                return;
            }
            capture('no-machine-sync.png', () => {
                extension._indicator.menu.close();
                done();
            });
        });
    };

    // Chips in batches small enough for the 1024px headless panel, so
    // nothing is squeezed in the screenshots.
    const markBatches = [
        {mode: 'ring-percent', providers: ['claude', 'codex']},
        {mode: 'ring-percent', providers: ['alibabatokenplan']},
        {mode: 'ring-percent', providers: ['opencodego']},
        {mode: 'name-percent', providers: ['gemini']},
    ];
    // Every panel-position value moves the indicator to its box and slot
    // live, keeping its statusArea entry, and its popover opens inside the
    // monitor there. Then the value the smoke started with comes back.
    const panelPositionSmoke = (assertions, done, queue = null,
        initial = extension._settings.get_string('panel-position')) => {
        const values = queue ?? [...PANEL_POSITIONS.map(p => p.value), initial];
        const value = values.shift();
        const finishStep = (error = null) => {
            extension._indicator.menu.close();
            if (error)
                extension._settings.set_string('panel-position', initial);
            done(error);
        };
        extension._settings.set_string('panel-position', value);
        later(150, () => {
            try {
                const {box, index} = panelPlacement(value);
                const container = extension._indicator.container;
                const parent = container.get_parent();
                const target = panelBox(box);
                const at = index < 0
                    ? target.get_last_child() : target.get_child_at_index(index);
                assertions.push(assertion(`panel position ${value} places the indicator`,
                    parent === target && at === container &&
                    Main.panel.statusArea[extension.uuid] === extension._indicator && container.visible,
                    {box: ['left', 'center', 'right'].find(name => panelBox(name) === parent) ?? null,
                        index: parent?.get_children().indexOf(container) ?? null}));
                if (!values.length) {
                    finishStep();
                    return;
                }
                extension._indicator.menu.open();
            } catch (error) {
                finishStep(error);
                return;
            }
            later(300, () => {
                try {
                    const popover = extension._indicator.menu.actor;
                    const monitor = Main.layoutManager.findMonitorForActor(extension._indicator.container);
                    const [x, y] = popover.get_transformed_position();
                    const [width, height] = popover.get_transformed_size();
                    assertions.push(assertion(`popover at panel position ${value} stays on the monitor`,
                        popover.visible && width > 0 && x >= monitor.x && y >= monitor.y &&
                        x + width <= monitor.x + monitor.width &&
                        y + height <= monitor.y + monitor.height,
                        {x, y, width, height, monitor: [monitor.x, monitor.y, monitor.width, monitor.height]}));
                    extension._indicator.menu.close();
                } catch (error) {
                    finishStep(error);
                    return;
                }
                panelPositionSmoke(assertions, done, values, initial);
            });
        });
    };
    const markSmoke = (assertions, done, batch = 0) => {
        const {mode, providers} = markBatches[batch];
        extension._settings.set_string('chip-display-mode', mode);
        const rows = providers.map(provider => ({provider, usage: {primary: {usedPercent: 40}}}));
        const finishStep = (error = null) => {
            extension._settings.reset('chip-display-mode');
            serveRows([], () => {
                serve.clear();
                connectLive(); // the canned costs count for nothing
                extension._usage.refresh();
                done(error);
            });
        };
        const checkMarks = () => {
            let marks;
            try {
                marks = new Map(providers.map(provider => [provider,
                    extension._indicator._panelEntries.get(provider)?.box.get_first_child()]));
                for (const [provider, mark] of marks) {
                    const name = PROVIDER_META[provider].name;
                    if (mode === 'name-percent' && logosHidden) {
                        assertions.push(assertion('name-percent chip prints its name once',
                            !mark?.has_style_class_name?.('usagebar-provider-name') &&
                            extension._indicator._panelEntries.get(provider)?.label?.text === 'Gemini 40%'));
                    } else if (logosHidden || provider === 'alibabatokenplan') {
                        assertions.push(assertion(`${provider} panel chip shows its name`,
                            mark instanceof St.Label && mark.has_style_class_name('usagebar-provider-name') &&
                            mark.text === capName(name) && /color: #[0-9a-f]{6}/.test(mark.get_style() ?? ''),
                            {actual: mark?.text ?? null, style: mark?.get_style?.() ?? null}));
                    } else {
                        assertions.push(assertion(`${provider} panel chip shows its logo`, isLogo(mark)));
                    }
                }
                assertions.push(noGenericIcons('panel chips have no generic icons',
                    extension._indicator._chipBox));
            } catch (error) {
                finishStep(error);
                return;
            }
            later(300, () => {
                try {
                    for (const [provider, mark] of marks)
                        assertions.push(painted(`${provider} panel mark is painted`, mark));
                } catch (error) {
                    finishStep(error);
                    return;
                }
                capture(`${logosHidden ? 'panel-names' : 'panel-logos'}-${batch + 1}.png`, () => {
                    if (batch + 1 < markBatches.length) {
                        markSmoke(assertions, done, batch + 1);
                        return;
                    }
                    finishStep();
                });
            });
        };
        serveRows(rows, error => {
            if (error)
                finishStep(error);
            else
                checkMarks();
        });
    };

    // Shows the open detail of a Claude row whose session resets in `hours`.
    const showDetail = (usedPercent, hours, rest = {}) => {
        const resetsAt = new Date(Date.now() + hours * 3600000 + 30000).toISOString();
        extension._rows = [{provider: 'claude', usage: {primary: {usedPercent, resetsAt}}, ...rest}];
        extension._selectedProvider = 'claude';
        extension._render();
    };
    const detailActors = () => descendants(extension._indicator._detailBox);
    const control = id => detailActors().find(actor => actor._usagebarControlId === id);

    // Five minutes with unchanged data: the open detail keeps every widget, and
    // only its texts follow the clock. Renders at each minute, then at now.
    const keepsWidgets = (name, assertions) => {
        const realNow = Date.now;
        extension._render();
        const before = detailActors();
        const texts = () => detailActors().filter(actor => actor instanceof St.Label).map(actor => actor.text);
        const shown = texts();
        const kept = () => {
            const actors = detailActors();
            return actors.length === before.length && actors.every((actor, index) => actor === before[index]);
        };
        const minutes = [];
        let changed = [];
        try {
            for (let minute = 1; minute <= 5; minute++) {
                Date.now = () => realNow() + minute * 60000;
                extension._render();
                minutes.push(kept());
            }
            changed = texts().filter((text, index) => text !== shown[index]);
        } finally {
            Date.now = realNow;
            extension._render();
        }
        assertions.push(assertion(`${name}: an unchanged detail keeps its widgets for five minutes`,
            before.length > 20 && minutes.every(Boolean), {actors: before.length, minutes}));
        assertions.push(assertion(`${name}: its countdowns still move`,
            changed.length > 0, {changed}));
    };

    // Focus stays on a button of the head and of the error banner while a
    // countdown changes, and moves to its successor when its section is rebuilt.
    const detailFocus = assertions => {
        const throttled = {stale: true, error: {message: '429 rate limited'}};
        const expired = {stale: true, error: {message: 'Token expired, log in again'}};
        const countdown = () => detailActors().find(actor => actor instanceof St.Label &&
            /3|2/.test(actor.text) && actor.get_parent().style_class === 'usagebar-window-foot')?.text;
        for (const [where, id, rebuilt] of [
            ['head', 'back', {...throttled, source: 'statusline'}],
            ['error banner', 'details:', expired],
        ]) {
            showDetail(42, 3, throttled);
            const button = control(id);
            const before = countdown();
            button?.grab_key_focus();
            showDetail(42, 2, throttled);
            assertions.push(assertion(`focus stays on a ${where} button across a countdown change`,
                button && global.stage.get_key_focus() === button && control(id) === button && before !== countdown(),
                {before, after: countdown()}));
            showDetail(42, 2, rebuilt);
            const successor = control(id);
            assertions.push(assertion(`focus moves to the same ${where} button when its section is rebuilt`,
                successor && successor !== button && global.stage.get_key_focus() === successor));
        }
    };

    // An open chart tooltip survives a countdown change and a new percentage,
    // and closes on leaving.
    const detailTooltip = assertions => {
        showDetail(42, 3);
        const slot = detailActors().find(actor => actor._segs);
        slot?.set_hover(true);
        const tooltip = extension._indicator._tooltip;
        const opened = tooltip.visible;
        const kept = () => tooltip.visible && detailActors().includes(slot);
        const texts = () => detailActors().filter(actor => actor instanceof St.Label).map(actor => actor.text);
        const resets = () => texts().filter(text => /^Resets in /.test(text)).join();
        const before = resets();
        showDetail(42, 2);
        assertions.push(assertion('an open chart tooltip survives a countdown change',
            opened && kept() && before !== resets(), {opened, kept: kept(), before, after: resets()}));
        showDetail(57, 2);
        const percents = detailActors().filter(actor => actor.has_style_class_name?.('usagebar-worst'))
            .map(actor => actor.text);
        assertions.push(assertion('an open chart tooltip survives a new percentage',
            kept() && percents.join() === '57%', {kept: kept(), percents}));
        extension._selectedProvider = null;
        extension._render();
        assertions.push(assertion('leaving the detail closes its tooltip', !tooltip.visible));
    };

    // On a card with several accounts the focus stays on an account's button
    // across a refresh, follows it when the block is rebuilt, and goes to the
    // next control when the account is gone.
    const accountFocus = (assertions, next) => {
        const card = extension._accountCards.get('openrouter');
        const [first, last] = card.accounts;
        const id = `rename:${first.id}`;
        const button = control(id);
        button?.grab_key_focus();
        const focused = () => global.stage.get_key_focus();
        const show = accounts => {
            extension._accountCards = new Map(extension._accountCards)
                .set('openrouter', {...card, accounts});
            extension._render();
        };
        extension._usage.refreshAfterChange().then(() => {
            extension._render();
            assertions.push(assertion("focus stays on an account's button across a refresh",
                button && focused() === button && control(id) === button));
            show([{...first, active: !first.active}, last]);
            const successor = control(id);
            assertions.push(assertion("focus moves to the same account's button when its block is rebuilt",
                successor && successor !== button && focused() === successor));
            show([{...last, ordinal: 1}, {...last, id: 'token:another', ordinal: 2}]);
            assertions.push(assertion('focus moves to the next control when the account is gone',
                !control(id) && focused() && focused() === control(`rename:${last.id}`),
                {focus: focused()?._usagebarControlId ?? null}));
            show(card.accounts);
        }).then(next, next);
    };

    // The popover's All tab, then one provider's detail view, over fixture
    // rows (the offline stub CLI reports none); runs after the cost
    // smoke so the All tab's spend summary has data too.
    const popoverSmoke = (assertions, done) => {
        const liveRows = extension._rows;
        const done_ = error => {
            extension._rows = liveRows;
            extension._selectedProvider = null;
            extension._render();
            done(error);
        };
        extension._indicator._closeCostPanel();
        extension._indicator.menu.open();
        const allTab = () => {
            let rows;
            try {
                const box = extension._indicator._detailBox;
                rows = descendants(box).filter(actor => actor._usagebarRowState);
                assertions.push(assertion('All tab lists providers', rows.length > 0,
                    {actual: rows.length}));
                assertions.push(...markAssertions('All tab', box, []));
                const tags = descendants(box)
                    .filter(actor => actor.has_style_class_name?.('usagebar-plan-tag') && actor.visible)
                    .map(actor => actor.text);
                assertions.push(assertion('All tab tags each plan beside its name',
                    JSON.stringify(tags) === JSON.stringify(['Max 20x', 'Plus']), {actual: tags}));
                if (logosHidden) {
                    assertions.push(assertion('All tab rows leave out the icon slot',
                        !descendants(box).some(actor =>
                            actor.has_style_class_name?.('usagebar-compact-icon-wrap'))));
                }
            } catch (error) {
                done_(error);
                return;
            }
            capture('popover-all.png', () => {
                if (!rows.length) {
                    extension._indicator.menu.close();
                    done_();
                    return;
                }
                extension._selectedProvider = rows[0]._usagebarRowState.provider;
                extension._render();
                later(300, () => {
                    try {
                        const box = extension._indicator._detailBox;
                        assertions.push(...markAssertions('provider detail', box, []));
                        const head = descendants(box)
                            .find(actor => actor.has_style_class_name?.('usagebar-detail-head'));
                        assertions.push(painted('provider detail header is painted', head));
                        // The fixture's Claude pace splits each window bar
                        // in two; only the session is over pace.
                        const bars = descendants(box)
                            .filter(actor => actor.has_style_class_name?.('usagebar-bar'));
                        const pieces = bars.map(bar => bar.get_children());
                        assertions.push(assertion('pace splits each window bar in two',
                            pieces.length === 2 && pieces.every(p => p.length === 2),
                            {pieces: pieces.map(p => p.length)}));
                        const deficit = descendants(bars[0])
                            .find(actor => actor.has_style_class_name?.('usagebar-pace-deficit'));
                        assertions.push(painted('usage past the pace point is painted', deficit));
                        assertions.push(assertion('a window under pace has no deficit fill',
                            !descendants(bars[1]).some(actor =>
                                actor.has_style_class_name?.('usagebar-pace-deficit') && actor.visible)));
                        if (logosHidden) {
                            assertions.push(assertion('provider detail header leaves out the icon slot',
                                !descendants(head).some(actor =>
                                    actor.has_style_class_name?.('usagebar-compact-icon-wrap'))));
                        }
                    } catch (error) {
                        done_(error);
                        return;
                    }
                    capture('popover-detail.png', () => {
                        try {
                            detailFocus(assertions);
                            showDetail(42, 3);
                            keepsWidgets('single account', assertions);
                            detailTooltip(assertions);
                        } catch (error) {
                            done_(error);
                            return;
                        }
                        extension._selectedProvider = null;
                        extension._indicator.menu.close();
                        done_();
                    });
                });
            });
        };
        // Opening refetches from the CLI; install the fixtures after that
        // has landed.
        const installRows = () => {
            extension._rows = [
                // Pace splits both bars: the session over pace, the week under.
                {provider: 'claude', usage: {primary: {usedPercent: 42}, secondary: {usedPercent: 18},
                    loginMethod: 'Claude Max 20x'},
                pace: {
                    primary: {stage: 'behind', deltaPercent: 8, expectedUsedPercent: 34,
                        summary: '8% in deficit | Expected 34% used | Runs out in 1h 40m'},
                    secondary: {stage: 'ahead', deltaPercent: -12, expectedUsedPercent: 30,
                        summary: '12% in reserve | Expected 30% used | Lasts until reset'},
                }},
                {provider: 'codex', usage: {primary: {usedPercent: 73}, identity: {loginMethod: 'plus'}}},
                {provider: 'opencodego', usage: {primary: {usedPercent: 12}, loginMethod: 'API key'}},
                {provider: 'alibabatokenplan', usage: {primary: {usedPercent: 95}}},
            ];
            extension._view = 'providers';
            extension._selectedProvider = null;
            extension._render();
            later(300, () => allTab());
        };
        afterUsage(error => error ? done_(error) : installRows());
    };

    // Run with USAGEBAR_UI_SMOKE_NO_CLI=1: the popover shows
    // the install empty state, and its button opens the install page.
    const missingCliSmoke = assertions => {
        extension._indicator.menu.open();
        later(400, () => {
            try {
                const refs = extension._indicator._detailBox.get_children()
                    .find(child => child._usagebarOnboarding)?._usagebarOnboarding;
                assertions.push(painted('missing-CLI title is painted', refs?.title));
                assertions.push(assertion('missing-CLI title text',
                    refs?.title.text === MISSING_CLI.title, {actual: refs?.title.text ?? null}));
                assertions.push(painted('missing-CLI explanation is painted', refs?.body));
                assertions.push(painted('install button is painted', refs?.button));
                assertions.push(assertion('install button label',
                    refs?.button.label === MISSING_CLI.button, {actual: refs?.button.label ?? null}));
                assertions.push(assertion('no status line replaces the empty state',
                    !extension._indicator._statusItem.visible,
                    {actual: extension._indicator._statusLabel.text}));
                capture('missing-cli.png', () => {
                    try {
                        refs.button.emit('clicked', 1);
                        assertions.push(assertion('install button opens the install page',
                            opened.length === 1 && opened[0] === INSTALL_URL, {actual: opened}));
                        assertions.push(assertion('install button closes the menu',
                            !extension._indicator.menu.isOpen));
                        finish(assertions);
                    } catch (error) {
                        finish(assertions, error);
                    }
                });
            } catch (error) {
                finish(assertions, error);
            }
        });
    };

    // Run with USAGEBAR_UI_SMOKE_ISSUES=1 against the stub CLI with
    // STUB_CODEXBAR_ISSUES=1: the All tab leads with one issues banner,
    // rows show short labels, and Details opens the grouped dialog.
    const issuesSmoke = assertions => {
        let waited = 0;
        const ready = () => {
            if (!(extension._rows ?? []).some(row => row.error) && waited < 15000) {
                waited += 250;
                later(250, ready);
                return;
            }
            try {
                extension._indicator.menu.open();
                extension._render();
            } catch (error) {
                finish(assertions, error);
                return;
            }
            later(600, () => {
                try {
                    const view = extension._overviewView;
                    const headline = descendants(view?.issuesHost)
                        .find(actor => actor.style_class === 'usagebar-issues-headline');
                    assertions.push(painted('issues banner is painted', headline));
                    assertions.push(assertion('issues banner headline',
                        headline?.text === '2 providers need you to act', {actual: headline?.text ?? null}));
                    const subtitles = descendants(view?.rowsBox)
                        .filter(actor => actor.style_class?.includes('usagebar-compact-subtitle'))
                        .map(actor => actor.text);
                    assertions.push(assertion('rows show short issue labels, not raw errors',
                        subtitles.includes('Sign-in expired') &&
                        !subtitles.some(text => text.includes('{')), {actual: subtitles}));
                } catch (error) {
                    finish(assertions, error);
                    return;
                }
                // Show one row's hover box so the screenshot shows its edges.
                extension._overviewView?.rows.get('claude')?.rowBox.add_style_pseudo_class('hover');
                capture('issues-popover.png', () => {
                    // The open machine list, when this Machine is paired.
                    if (spendScopeOptions(extension._sync?.payload).length) {
                        extension._scopeOpen = true;
                        extension._render();
                    }
                    later(400, () => capture('issues-scope.png', () => {
                        extension._scopeOpen = false;
                        openDialog();
                    }));
                });
            });
        };
        const openDialog = () => {
            try {
                extension._showIssues();
            } catch (error) {
                finish(assertions, error);
                return;
            }
            later(600, () => {
                try {
                    const cards = descendants(extension._issuesDialog)
                        .filter(actor => actor.style_class === 'usagebar-issue-card');
                    assertions.push(assertion('Details dialog lists every issue',
                        cards.length === 6, {actual: cards.length}));
                    const toggle = descendants(cards[0])
                        .find(actor => actor.style_class === 'usagebar-issue-toggle');
                    toggle?.emit('clicked', 1);
                } catch (error) {
                    finish(assertions, error);
                    return;
                }
                later(300, () => capture('issues-dialog.png', () => {
                    extension._issuesDialog?.close();
                    // The provider views: one failing, one healthy.
                    const shots = ['codex', 'opencodego'];
                    const shoot = () => {
                        const provider = shots.shift();
                        if (!provider) {
                            finish(assertions);
                            return;
                        }
                        extension._indicator.menu.open();
                        extension._selectedProvider = provider;
                        extension._render();
                        later(600, () => capture(`issues-provider-${provider}.png`, shoot));
                    };
                    later(400, shoot);
                }));
            });
        };
        ready();
    };

    // Run with USAGEBAR_UI_SMOKE_ACCOUNTS=1 against the stub CLI with
    // STUB_CODEXBAR_ACCOUNTS=1: serve advertises Provider Account rows,
    // and the OpenRouter card shows two accounts, Work active with its
    // Quota and Personal with only its own error.
    const accountsSmoke = assertions => {
        let waited = 0;
        const ready = () => {
            const {accountKinds} = extension._usage.state;
            if ((!extension._accountCards?.get('openrouter')?.multi || !accountKinds) && waited < 15000) {
                waited += 250;
                later(250, ready);
                return;
            }
            try {
                assertions.push(assertion('usage was asked for account rows',
                    extension._usage.state.accountRows === true,
                    {actual: String(extension._usage.state.accountRows)}));
                assertions.push(assertion('one overview row per provider',
                    extension._rows.filter(row => row.provider === 'openrouter').length === 1,
                    {actual: extension._rows.map(row => row.provider)}));
                extension._indicator.menu.open();
                extension._selectedProvider = 'openrouter';
                extension._render();
            } catch (error) {
                finish(assertions, error);
                return;
            }
            later(600, () => {
                try {
                    const box = extension._indicator._detailBox;
                    const heads = descendants(box)
                        .filter(actor => actor.style_class === 'usagebar-account-head');
                    const labels = heads.map(head => descendants(head)
                        .filter(actor => actor instanceof St.Label).map(actor => actor.text));
                    assertions.push(assertion('one block per account', heads.length === 2, {labels}));
                    assertions.push(assertion('Work is marked active, Personal is not',
                        labels[1]?.includes('Work') && labels[1]?.includes('Active') &&
                        labels[0]?.includes('Personal') && !labels[0]?.includes('Active'), {labels}));
                    // Personal's key failed: no Quota, so no "updated" time for it.
                    assertions.push(assertion('only the account with Quota shows its freshness',
                        labels[1]?.some(text => /^updated /.test(text)) &&
                        !labels[0]?.some(text => /^updated /.test(text)), {labels}));
                    const headLabel = descendants(box)
                        .find(actor => actor.style_class?.includes('usagebar-account-headlabel'));
                    assertions.push(assertion('the head % names the active account',
                        headLabel?.text === 'Work', {actual: headLabel?.text ?? null}));
                    const banners = descendants(box)
                        .filter(actor => actor.style_class?.includes('usagebar-provider-issue') &&
                            actor.style_class.includes('usagebar-issues-banner'));
                    assertions.push(assertion('only the failing account has an error', banners.length === 1,
                        {actual: banners.length}));
                    if (heads[0])
                        assertions.push(painted('first account block is painted', heads[0]));
                    const addButtons = descendants(box)
                        .filter(actor => actor.style_class?.includes('usagebar-account-add'));
                    assertions.push(assertion('the popover leaves Add account… to Settings',
                        addButtons.length === 0, {actual: addButtons.map(button => button.label)}));
                    assertions.push(assertion('Settings is told OpenRouter can add an account',
                        extension._settings.get_strv('account-add-providers').includes('openrouter'),
                        {actual: extension._settings.get_strv('account-add-providers')}));
                    const rowButtons = descendants(box)
                        .filter(actor => actor.style_class?.includes('usagebar-account-action'));
                    assertions.push(assertion('each key account offers rename and remove',
                        rowButtons.length === 4, {actual: rowButtons.map(button => button.accessible_name)}));
                } catch (error) {
                    finish(assertions, error);
                    return;
                }
                capture('accounts-provider-openrouter.png', () => {
                    keepsWidgets('several accounts', assertions);
                    accountFocus(assertions, error => {
                        if (error)
                            finish(assertions, error);
                        else
                            privateLabels();
                    });
                });
            });
        };
        // Hide Personal Info: ordinals by account id (Work's sorts
        // first), blocks still in row order, and no raw label is left.
        const privateLabels = () => {
            const wasHidden = extension._settings.get_boolean('hide-personal-info');
            const restore = () => extension._settings.set_boolean('hide-personal-info', wasHidden);
            try {
                extension._settings.set_boolean('hide-personal-info', true);
                extension._render();
            } catch (error) {
                restore();
                finish(assertions, error);
                return;
            }
            later(600, () => {
                try {
                    const box = extension._indicator._detailBox;
                    const texts = descendants(box).filter(actor => actor instanceof St.Label)
                        .map(actor => actor.text);
                    const labels = descendants(box)
                        .filter(actor => actor.style_class === 'usagebar-account-head')
                        .map(head => descendants(head).filter(actor => actor instanceof St.Label)
                            .map(actor => actor.text));
                    assertions.push(assertion('Hide Personal Info shows ordinal labels in row order',
                        labels[0]?.includes('Account 2') && !labels[0]?.includes('Active') &&
                        labels[1]?.includes('Account 1') && labels[1]?.includes('Active'), {labels}));
                    assertions.push(assertion('no raw account label is rendered',
                        !texts.some(text => /\b(Work|Personal)\b/.test(text)), {texts}));
                    const headLabel = descendants(box)
                        .find(actor => actor.style_class?.includes('usagebar-account-headlabel'));
                    assertions.push(assertion('the head names the active account by ordinal',
                        headLabel?.text === 'Account 1', {actual: headLabel?.text ?? null}));
                } catch (error) {
                    restore();
                    finish(assertions, error);
                    return;
                }
                capture('accounts-private-openrouter.png', () => {
                    restore();
                    if (GLib.getenv('USAGEBAR_UI_SMOKE_CLAUDE_SWAP') === '1')
                        claudeSwapSmoke(assertions);
                    else
                        accountActionsSmoke(assertions);
                });
            });
        };
        ready();
    };

    // Waits for `done()` (60 polls, about 15 s), then runs `then`.
    const waitFor = (done, then) => {
        let waited = 0;
        const poll = () => {
            if (!done() && waited < 15000) {
                waited += 250;
                later(250, poll);
                return;
            }
            then();
        };
        poll();
    };
    const openrouterLabels = () => extension._accountCards?.get('openrouter')?.accounts.map(a => a.label) ?? [];
    // Fills the account dialog's fields and submits it the way Enter does.
    const submitAccountDialog = (dialog, values) => {
        const entries = descendants(dialog).filter(actor => actor instanceof St.Entry);
        values.forEach((value, index) => {
            entries[index].text = value;
        });
        (entries[entries.length - 1] ?? null)?.clutter_text.emit('activate');
        return entries.length;
    };

    // Add, rename and remove a key account through the dialogs against the
    // stub serve, which keeps the accounts in memory: each change must
    // close its dialog and refresh the card on its own.
    const accountActionsSmoke = assertions => {
        let dialog;
        try {
            const action = extension._addAccountAction('openrouter');
            assertions.push(assertion('Add account… dispatches on the key kind', action?.kind === 'key',
                {actual: action?.kind ?? null}));
            dialog = extension._showAddKeyDialog(action);
            const entries = descendants(dialog).filter(actor => actor instanceof St.Entry);
            assertions.push(assertion('the add dialog asks for a label and a key', entries.length === 2,
                {actual: entries.length}));
            entries[0].text = 'Side project';
            entries[1].text = 'fake-smoke-key';
        } catch (error) {
            finish(assertions, error);
            return;
        }
        later(400, () => capture('accounts-add-dialog.png', () => {
            try {
                submitAccountDialog(dialog, ['Side project', 'fake-smoke-key']);
            } catch (error) {
                finish(assertions, error);
                return;
            }
            // The dialog fades out while the card refreshes: either can end first.
            waitFor(() => !extension._accountDialog && openrouterLabels().includes('Side project'), () => {
                assertions.push(assertion('the card refreshes with the added account',
                    openrouterLabels().join(',') === 'Personal,Work,Side project',
                    {labels: openrouterLabels()}));
                assertions.push(assertion('the add dialog closed', !extension._accountDialog));
                const added = extension._accountCards?.get('openrouter')?.accounts.at(-1);
                try {
                    submitAccountDialog(extension._showRenameAccountDialog('openrouter', added), ['Hobby']);
                } catch (error) {
                    finish(assertions, error);
                    return;
                }
                waitFor(() => openrouterLabels().includes('Hobby'), () => {
                    assertions.push(assertion('rename changes only that account',
                        openrouterLabels().join(',') === 'Personal,Work,Hobby', {labels: openrouterLabels()}));
                    const personal = extension._accountCards?.get('openrouter')?.accounts[0];
                    try {
                        extension._showRemoveAccountDialog('openrouter', personal);
                        extension._accountDialog?.usagebarConfirm?.emit('clicked', 1);
                    } catch (error) {
                        finish(assertions, error);
                        return;
                    }
                    waitFor(() => !openrouterLabels().includes('Personal'), () => {
                        assertions.push(assertion('remove deletes only that account',
                            openrouterLabels().join(',') === 'Work,Hobby', {labels: openrouterLabels()}));
                        try {
                            extension._indicator.menu.open();
                            extension._selectedProvider = 'openrouter';
                            extension._render();
                        } catch (error) {
                            finish(assertions, error);
                            return;
                        }
                        later(600, () => capture('accounts-after-actions.png', () => soleAccountSmoke(assertions)));
                    });
                });
            });
        }));
    };

    // Down to one key account (#181): its card has no account blocks, and
    // still offers rename and remove. Removing it leaves neither.
    const soleAccountSmoke = assertions => {
        const sole = () => {
            const row = extension._rows.find(r => r.provider === 'openrouter');
            return row ? soleAccount(row, !!extension._accountCards.get('openrouter')?.multi,
                extension._usage.state.accountLists.get('openrouter')) : null;
        };
        const actionButtons = () => descendants(extension._indicator._detailBox)
            .filter(actor => actor.style_class?.includes('usagebar-account-action'));
        const attempt = step => {
            try {
                step();
            } catch (error) {
                finish(assertions, error);
            }
        };
        const checkCard = () => {
            assertions.push(assertion('the only account left is known by its label',
                sole()?.label === 'Hobby', {actual: sole()}));
            const blocks = descendants(extension._indicator._detailBox)
                .filter(actor => actor.style_class === 'usagebar-account-head');
            const names = actionButtons().map(button => button.accessible_name);
            assertions.push(assertion('a single-account card offers rename and remove, without account blocks',
                blocks.length === 0 && names.join(',') === 'Rename,Remove',
                {blocks: blocks.length, names}));
            if (actionButtons()[0])
                assertions.push(painted('the rename button is painted', actionButtons()[0]));
            capture('accounts-single.png', () => attempt(() => {
                submitAccountDialog(extension._showRenameAccountDialog('openrouter', sole()), ['Main']);
                waitFor(() => !extension._accountDialog && sole()?.label === 'Main', () => attempt(() => {
                    assertions.push(assertion('the only account can be renamed',
                        sole()?.label === 'Main', {actual: sole()}));
                    extension._showRemoveAccountDialog('openrouter', sole());
                    extension._accountDialog.usagebarConfirm.emit('clicked', 1);
                    const gone = () => !extension._rows.some(row => row.provider === 'openrouter');
                    waitFor(() => !extension._accountDialog && gone(), () => {
                        assertions.push(assertion('the only account can be removed', gone(),
                            {rows: extension._rows.map(row => row.provider)}));
                        finish(assertions);
                    });
                }));
            }));
        };
        attempt(() => {
            extension._showRemoveAccountDialog('openrouter', extension._accountCards.get('openrouter').accounts[0]);
            extension._accountDialog.usagebarConfirm.emit('clicked', 1);
            waitFor(() => !extension._accountDialog && sole()?.label === 'Hobby', () => attempt(() => {
                extension._indicator.menu.open();
                extension._selectedProvider = 'openrouter';
                extension._render();
                later(600, () => attempt(checkCard));
            }));
        });
    };

    // Run with USAGEBAR_UI_SMOKE_CODEX_ACCOUNTS=1 against the stub CLI with
    // STUB_CODEXBAR_CODEX_ACCOUNTS=1: the Codex card shows the everyday
    // login (active) and two managed accounts, one of them failing with
    // only its own error.
    const codexAccountsSmoke = assertions => {
        let waited = 0;
        const ready = () => {
            if (!extension._accountCards?.get('codex')?.multi && waited < 15000) {
                waited += 250;
                later(250, ready);
                return;
            }
            try {
                assertions.push(assertion('one Codex overview row',
                    extension._rows.filter(row => row.provider === 'codex').length === 1,
                    {actual: extension._rows.map(row => row.provider)}));
                extension._indicator.menu.open();
                extension._selectedProvider = 'codex';
                extension._render();
            } catch (error) {
                finish(assertions, error);
                return;
            }
            later(600, () => {
                try {
                    const box = extension._indicator._detailBox;
                    const heads = descendants(box)
                        .filter(actor => actor.style_class === 'usagebar-account-head');
                    const labels = heads.map(head => descendants(head)
                        .filter(actor => actor instanceof St.Label).map(actor => actor.text));
                    const block = email => labels.find(texts => texts.includes(email)) ?? [];
                    assertions.push(assertion('one block per Codex account', heads.length === 3, {labels}));
                    assertions.push(assertion('the everyday login is the active account',
                        block('me@example.com').includes('Active') &&
                        !block('work@example.com').includes('Active') &&
                        !block('old@example.com').includes('Active'), {labels}));
                    assertions.push(assertion('the failing managed account shows no freshness',
                        block('work@example.com').some(text => /^updated /.test(text)) &&
                        !block('old@example.com').some(text => /^updated /.test(text)), {labels}));
                    const headLabel = descendants(box)
                        .find(actor => actor.style_class?.includes('usagebar-account-headlabel'));
                    assertions.push(assertion('the head % names the everyday login',
                        headLabel?.text === 'me@example.com', {actual: headLabel?.text ?? null}));
                    const banners = descendants(box)
                        .filter(actor => actor.style_class?.includes('usagebar-provider-issue') &&
                            actor.style_class.includes('usagebar-issues-banner'));
                    assertions.push(assertion('only the failing managed account has an error',
                        banners.length === 1, {actual: banners.length}));
                } catch (error) {
                    finish(assertions, error);
                    return;
                }
                capture('accounts-provider-codex.png', () => {
                    if (GLib.getenv('USAGEBAR_UI_SMOKE_CODEX_ADD') === '1')
                        codexAddSmoke(assertions);
                    else
                        finish(assertions);
                });
            });
        };
        ready();
    };

    // USAGEBAR_UI_SMOKE_CODEX_ADD=1 (after the Codex accounts smoke), with
    // the stub serve started with an action token, STUB_CODEX_BIN naming a
    // fake codex and USAGEBAR_UI_SMOKE_TERMINAL a stand-in terminal: Add
    // account… on the Codex card runs `codexbar codex-accounts add`
    // (cli-login), and the card refreshes with the new managed account
    // once the helper exits.
    const codexAddSmoke = assertions => {
        const codexLabels = () => extension._accountCards?.get('codex')?.accounts.map(a => a.label) ?? [];
        const before = codexLabels().length;
        const added = () => {
            assertions.push(assertion('the card refreshes with the added Codex account',
                codexLabels().length === before + 1 && codexLabels().includes('added@example.com'),
                {labels: codexLabels()}));
            try {
                extension._indicator.menu.open();
                extension._selectedProvider = 'codex';
                extension._render();
            } catch (error) {
                finish(assertions, error);
                return;
            }
            later(600, () => capture('accounts-codex-added.png', () => finish(assertions)));
        };
        const clickAdd = () => {
            try {
                const action = extension._addAccountAction('codex');
                assertions.push(assertion('Add account… on the Codex card is cli-login',
                    action?.kind === 'cli-login', {actual: action?.kind ?? null}));
                assertions.push(assertion('Settings is told Codex can add an account',
                    extension._settings.get_strv('account-add-providers').includes('codex'),
                    {actual: extension._settings.get_strv('account-add-providers')}));
                // What Settings' Add account… button writes.
                extension._settings.set_string('account-add-request', `codex:${Date.now()}`);
            } catch (error) {
                finish(assertions, error);
                return;
            }
            waitFor(() => codexLabels().includes('added@example.com'), added);
        };
        // The kinds arrive after the capability report.
        waitFor(() => extension._addAccountAction('codex'), () => {
            try {
                extension._indicator.menu.open();
                extension._selectedProvider = 'codex';
                extension._render();
            } catch (error) {
                finish(assertions, error);
                return;
            }
            later(600, clickAdd);
        });
    };

    // Run with USAGEBAR_UI_SMOKE_ICON_SOURCE=1 against the stub CLI with
    // STUB_CODEXBAR_ACCOUNTS=3: OpenRouter has Work (active, 64%),
    // Personal (failing key) and Spare (12%). The panel chip follows the
    // active account, then the one with most headroom; notifications
    // name each account (by ordinal with Hide Personal Info) and don't
    // repeat.
    const iconSourceSmoke = assertions => {
        const chipPercent = () => extension._indicator._panelEntries.get('openrouter')?.state.percent ?? null;
        const restore = () => {
            for (const key of ['panel-icon-source', 'hide-personal-info',
                'notify-session-thresholds', 'notify-weekly-thresholds'])
                extension._settings.reset(key);
        };
        const done = (error = null) => {
            restore();
            finish(assertions, error);
        };
        let waited = 0;
        const ready = () => {
            if ((extension._accountCards?.get('openrouter')?.accounts.length ?? 0) < 3 && waited < 15000) {
                waited += 250;
                later(250, ready);
                return;
            }
            try {
                extension._render();
                assertions.push(assertion('the chip follows the active account by default',
                    chipPercent() === 64, {actual: chipPercent()}));
                extension._settings.set_string('panel-icon-source', 'most-headroom');
            } catch (error) {
                done(error);
                return;
            }
            later(400, () => {
                try {
                    assertions.push(assertion('most headroom picks the account with the lowest percent',
                        chipPercent() === 12, {actual: chipPercent()}));
                    const before = notified.length;
                    extension._settings.set_boolean('hide-personal-info', true);
                    extension._settings.set_value('notify-session-thresholds', new GLib.Variant('ai', [10]));
                    extension._settings.set_value('notify-weekly-thresholds', new GLib.Variant('ai', [10]));
                    extension._notified = new Map();
                    extension._maybeNotify();
                    const first = notified.slice(before);
                    extension._maybeNotify();
                    const titles = notified.slice(before);
                    const openrouter = first.filter(title => title.startsWith('OpenRouter'));
                    assertions.push(assertion('each account crossing notifies once, by ordinal',
                        openrouter.length === 2 &&
                        openrouter.some(title => title.startsWith('OpenRouter (Account 1) ')) &&
                        openrouter.some(title => title.startsWith('OpenRouter (Account 3) ')), {titles: first}));
                    assertions.push(assertion('a single-account provider keeps its title',
                        first.some(title => /^Claude Session \(5h\) at \d+%$/.test(title)), {titles: first}));
                    assertions.push(assertion('repeats stay suppressed', titles.length === first.length,
                        {titles}));
                    assertions.push(assertion('no raw label in a notification',
                        !first.some(title => /\b(Work|Personal|Spare)\b/.test(title)), {titles: first}));
                } catch (error) {
                    done(error);
                    return;
                }
                capture('icon-source-headroom.png', () => done());
            });
        };
        ready();
    };

    // With USAGEBAR_UI_SMOKE_CLAUDE_SWAP=1 and STUB_CODEXBAR_CLAUDE_SWAP=1,
    // after the OpenRouter card: the Claude card shows the two claude-swap
    // slots, the active one first and the other stale with its error.
    const claudeSwapSmoke = assertions => {
        const reauth = GLib.getenv('USAGEBAR_UI_SMOKE_CLAUDE_REAUTH');
        try {
            extension._selectedProvider = 'claude';
            extension._render();
        } catch (error) {
            finish(assertions, error);
            return;
        }
        later(600, () => {
            try {
                const box = extension._indicator._detailBox;
                const heads = descendants(box)
                    .filter(actor => actor.style_class === 'usagebar-account-head');
                const labels = heads.map(head => descendants(head)
                    .filter(actor => actor instanceof St.Label).map(actor => actor.text));
                // A lone slot is a plain card, without account blocks.
                const slots = reauth === 'sole' ? 0
                    : reauth === '1' || GLib.getenv('USAGEBAR_UI_SMOKE_CLAUDE_SWITCH') === '1' ? 3 : 2;
                assertions.push(assertion('one block per claude-swap slot', heads.length === slots, {labels}));
                if (slots) {
                    assertions.push(assertion('the active slot is marked active, the other stale',
                        labels[0]?.includes('Active') && !labels[0]?.includes('Stale') &&
                        labels[1]?.includes('Stale') && !labels[1]?.includes('Active'), {labels}));
                }
                assertions.push(assertion('one overview row for Claude',
                    extension._rows.filter(row => row.provider === 'claude').length === 1,
                    {actual: extension._rows.map(row => row.provider)}));
            } catch (error) {
                finish(assertions, error);
                return;
            }
            capture('accounts-provider-claude.png', () => {
                if (GLib.getenv('USAGEBAR_UI_SMOKE_CLAUDE_SWITCH') === '1')
                    claudeSwitchSmoke(assertions);
                else if (reauth === '1' || reauth === 'sole')
                    claudeReauthSmoke(assertions);
                else if (GLib.getenv('USAGEBAR_UI_SMOKE_CLAUDE_SWAP_ADD') === '1')
                    claudeSwapAddSmoke(assertions);
                else
                    panelMetricsSmoke(assertions);
            });
        });
    };

    // After the Claude card: extra percentages on the Claude chip, one
    // per pick in panel-metrics, each with its tag (panelmetrics.js).
    // The smoke's own dconf profile holds the setting.
    const panelMetricsSmoke = assertions => {
        const hasStyle = (actor, name) => String(actor?.style_class ?? '').split(/\s+/).includes(name);
        const done = (error = null) => {
            extension._settings.set_strv('panel-metrics', []);
            if (error)
                finish(assertions, error);
            else
                finish(assertions);
        };
        try {
            const catalog = extension._settings.get_strv('known-panel-metrics');
            assertions.push(assertion('the bar catalog lists both claude-swap slots, without emails',
                catalog.some(entry => entry.includes('"claude-swap:1"')) &&
                catalog.some(entry => entry.includes('"claude-swap:2"')) &&
                !catalog.some(entry => entry.includes('@')), {catalog}));
            extension._settings.set_strv('panel-metrics', [
                {p: 'claude', a: 'claude-swap:2', k: 'w0', letter: 'S', color: 'navy'},
                {p: 'claude', a: 'claude-swap:1', k: 'w1', letter: 'W', color: 'plum'},
                {p: 'claude', a: 'claude-swap:1', k: 'w0', letter: '', color: 'teal'},
                {p: 'claude', a: 'claude-swap:9', k: 'w0', letter: 'X', color: 'teal'},
            ].map(entry => JSON.stringify(entry)));
            extension._render();
        } catch (error) {
            done(error);
            return;
        }
        later(400, () => {
            try {
                const box = extension._indicator._panelEntries.get('claude')?.box;
                const extras = descendants(box).filter(actor => hasStyle(actor, 'usagebar-chip-extra'));
                const values = extras.map(extra => descendants(extra)
                    .find(actor => hasStyle(actor, 'usagebar-chip-extra-value'))?.text);
                const tags = descendants(box).filter(actor => hasStyle(actor, 'usagebar-chip-tag'))
                    .map(actor => actor.text);
                assertions.push(assertion('the Claude chip shows one extra per resolvable pick, in order',
                    JSON.stringify(values) === JSON.stringify(['31%', '62%', '88%']), {values}));
                assertions.push(assertion('tagged picks carry their letters, untagged ones none',
                    JSON.stringify(tags) === JSON.stringify(['S', 'W']), {tags}));
                const staleValue = descendants(extras[1]).find(actor => hasStyle(actor, 'usagebar-chip-extra-value'));
                assertions.push(assertion('the stale slot\'s extra is greyed',
                    hasStyle(staleValue, 'usagebar-fg-stale'), {actual: staleValue?.style_class ?? null}));
            } catch (error) {
                done(error);
                return;
            }
            capture('panel-metrics.png', () => overviewAccounts());
        });
        // The overview's Claude row: one metrics line per slot, each led
        // by its dot in the slot's tag color.
        const overviewAccounts = () => {
            try {
                extension._indicator._closeCostPanel();
                extension._indicator.menu.close();
            } catch (error) {
                done(error);
                return;
            }
            const checkRow = () => {
                try {
                    const row = extension._overviewView?.rows?.get('claude')?.rowBox;
                    const dots = descendants(row).filter(actor => hasStyle(actor, 'usagebar-compact-account-dot'))
                        .map(actor => actor._usagebarDotColor ?? '');
                    assertions.push(assertion('the overview Claude row has one dotted line per slot, in tag colors',
                        dots.length === 2 && dots[0].includes(colorHex('navy')) && dots[1].includes(colorHex('plum')),
                        {dots}));
                    // A layout bug once left the row 1px wide and the popover unpainted.
                    assertions.push(painted('the overview Claude row lays out at full width', row));
                } catch (error) {
                    done(error);
                    return;
                }
                capture('overview-accounts.png', () => done());
            };
            // Reopening lands on the All tab.
            later(300, () => {
                extension._indicator.menu.open();
                extension._render();
                later(700, checkRow);
            });
        };
    };

    // With USAGEBAR_UI_SMOKE_CLAUDE_SWAP_ADD=1 and STUB_CODEXBAR_CLAUDE_SWAP_ADD=1,
    // after the Claude card, through the stand-in terminal
    // (USAGEBAR_UI_SMOKE_TERMINAL, which exits at once) and stand-in uv
    // (USAGEBAR_UI_SMOKE_UV): Add account… detects claude-swap, which the
    // fake serve reports missing the first time, so the install offer shows.
    // Install runs the stand-in uv; its marker's status 0 detects again.
    // The next Add account… runs the stub's `claude add-account`, which
    // adds a third slot, and its marker refreshes the card.
    const claudeSwapAddSmoke = assertions => {
        const detects = () => serve.requests
            .filter(request => request === 'POST /accounts/claude-swap/detect').length;
        const tokens = []; // the action token each detect came with
        serve.answer('POST /accounts/claude-swap/detect', ({headers}) => {
            tokens.push(headers?.['X-UsageBar-Action-Token'] ?? null);
            return detects() > 1
                ? {installed: true, enabled: true, executablePath: '/stub/home/.local/bin/cswap'}
                : {installed: false, enabled: false, message: 'claude-swap is not installed.'};
        });
        const done = (error = null) => finish(assertions, error);
        // The argvs run in the stand-in terminal, from the log it writes.
        const terminalLog = GLib.build_filenamev([GLib.path_get_dirname(resultPath), 'terminal.log']);
        GLib.unlink(terminalLog); // from an earlier run in the same directory
        const launched = () => {
            if (!GLib.file_test(terminalLog, GLib.FileTest.EXISTS))
                return [];
            const [, bytes] = GLib.file_get_contents(terminalLog);
            return new TextDecoder().decode(bytes).split('\x1e').slice(0, -1).map(run => {
                const args = run.split('\x1f').slice(0, -1);
                // holdOpenArgv: sh -c <script> usagebar-login <marker> <argv…>
                return args.slice(args.indexOf('usagebar-login') + 2);
            });
        };
        const slots = () => extension._accountCards?.get('claude')?.accounts.length ?? 0;
        let action;
        try {
            action = extension._addAccountAction('claude');
            assertions.push(assertion('Add account… on Claude dispatches on the claude-swap kind',
                action?.kind === 'claude-swap', {actual: action?.kind ?? null}));
            assertions.push(assertion('Settings is told Claude can add an account',
                extension._settings.get_strv('account-add-providers').includes('claude'),
                {actual: extension._settings.get_strv('account-add-providers')}));
            // What Settings' Add account… button writes.
            extension._settings.set_string('account-add-request', `claude:${Date.now()}`);
        } catch (error) {
            done(error);
            return;
        }
        waitFor(() => !!extension._accountDialog, () => {
            const texts = extension._accountDialog
                ? descendants(extension._accountDialog).filter(actor => actor instanceof St.Label).map(a => a.text)
                : [];
            assertions.push(assertion('not installed opens the install offer',
                texts.includes('Install claude-swap'), {texts}));
            assertions.push(assertion('the offer can install with the uv it found',
                extension._accountDialog?.usagebarConfirm?.label === 'Install',
                {actual: extension._accountDialog?.usagebarConfirm?.label ?? null}));
            capture('claude-swap-install-offer.png', () => {
                try {
                    extension._accountDialog?.usagebarConfirm?.emit('clicked', 1);
                } catch (error) {
                    done(error);
                    return;
                }
                // Detect #1 chose the offer; #2 comes from the installer's marker.
                waitFor(() => detects() >= 2, () => {
                    const install = launched()[0] ?? [];
                    assertions.push(assertion('Install runs uv as a fixed argv',
                        install[0] === GLib.getenv('USAGEBAR_UI_SMOKE_UV') &&
                        install.slice(1).join(' ') === 'tool install claude-swap', {argv: install}));
                    assertions.push(assertion('the installer\'s marker runs detect again', detects() >= 2,
                        {detects: detects()}));
                    assertions.push(assertion('every detect carries the action token',
                        tokens.every(token => token && token === extension._supervisor?.actionToken)));
                    assertions.push(assertion('the offer closed', !extension._accountDialog));
                    const before = slots();
                    later(500, () => {
                        try {
                            extension._addAccount(action);
                        } catch (error) {
                            done(error);
                            return;
                        }
                        waitFor(() => slots() > before, () => {
                            const helper = launched()[1] ?? [];
                            assertions.push(assertion('installed opens codexbar claude add-account',
                                helper[0] === extension._binary && helper.slice(1).join(' ') === 'claude add-account',
                                {argv: helper}));
                            assertions.push(assertion('the helper\'s marker refreshes the card with the new slot',
                                slots() === before + 1, {before, after: slots()}));
                            assertions.push(assertion('nothing logs out',
                                !launched().some(argv => argv.some(part => /logout/i.test(part)))));
                            try {
                                extension._indicator.menu.open();
                                extension._selectedProvider = 'claude';
                                extension._render();
                            } catch (error) {
                                done(error);
                                return;
                            }
                            later(600, () => capture('claude-swap-added.png', () => done()));
                        });
                    });
                });
            });
        });
    };

    // With USAGEBAR_UI_SMOKE_CLAUDE_SWITCH=1 and STUB_CODEXBAR_CLAUDE_SWITCH=1,
    // after the claude-swap card: Switch on the spare slot shows both
    // progress phases, then spare is the active account; switching back
    // to work fails, and the error stays on work's row.
    const claudeSwitchSmoke = assertions => {
        const hasClass = (actor, name) => String(actor.style_class ?? '').split(/\s+/).includes(name);
        const box = () => extension._indicator._detailBox;
        const switchButtons = () => descendants(box()).filter(actor => hasClass(actor, 'usagebar-account-switch'));
        const texts = () => descendants(box()).filter(actor => actor instanceof St.Label).map(actor => actor.text);
        const activeId = () => extension._accountCards?.get('claude')?.accounts.find(a => a.active)?.id ?? null;
        const idle = () => !extension._accountSwitch?.phase;
        const step = (fileName, check, then) => {
            try {
                check();
            } catch (error) {
                finish(assertions, error);
                return;
            }
            capture(fileName, then);
        };
        try {
            const buttons = switchButtons();
            assertions.push(assertion('only the switchable inactive slot offers Switch', buttons.length === 1,
                {actual: buttons.map(button => button.accessible_name)}));
            buttons[0].emit('clicked', 1);
        } catch (error) {
            finish(assertions, error);
            return;
        }
        waitFor(() => texts().includes('Switching account…'), () => step('claude-switching.png', () => {
            assertions.push(assertion('the row shows Switching account…',
                texts().includes('Switching account…'), {texts: texts()}));
            assertions.push(assertion('Switch is disabled while switching',
                switchButtons().every(button => !button.reactive)));
        }, () => waitFor(() => texts().includes('Refreshing account status…'), () => step(
            'claude-refreshing.png', () => {
                assertions.push(assertion('the row shows Refreshing account status…',
                    texts().includes('Refreshing account status…'), {texts: texts()}));
            }, () => waitFor(() => idle() && activeId() === 'claude-swap:3', () => step(
                'claude-switched.png', () => {
                    assertions.push(assertion('the refreshed rows make spare the active account',
                        activeId() === 'claude-swap:3', {actual: activeId()}));
                    assertions.push(assertion('no progress is left once refreshed',
                        !texts().includes('Switching account…') &&
                        !texts().includes('Refreshing account status…'), {texts: texts()}));
                    const buttons = switchButtons();
                    assertions.push(assertion('work now offers Switch', buttons.length === 1 &&
                        buttons[0].reactive, {actual: buttons.map(button => button.accessible_name)}));
                    buttons[0].emit('clicked', 1);
                }, () => waitFor(() => idle() && texts().some(text => text.startsWith('Account switch failed')),
                    () => step('claude-switch-error.png', () => {
                        const error = descendants(box())
                            .filter(actor => hasClass(actor, 'usagebar-account-switch-error'));
                        assertions.push(assertion('the switch error shows on the row', error.length === 1 &&
                            error[0].text.startsWith('Account switch failed'),
                        {actual: error.map(label => label.text)}));
                        assertions.push(assertion('a failed switch leaves the active account alone',
                            activeId() === 'claude-swap:3', {actual: activeId()}));
                    }, () => finish(assertions)))))))));
    };

    // With USAGEBAR_UI_SMOKE_CLAUDE_REAUTH and STUB_CODEXBAR_CLAUDE_REAUTH
    // both 1 (three slots) or both sole (one, on a plain card), after the
    // claude-swap card: the active slot holds another account's login, and
    // Re-authenticate repairs it through both progress phases.
    const claudeReauthSmoke = assertions => {
        const hasClass = (actor, name) => String(actor.style_class ?? '').split(/\s+/).includes(name);
        const box = () => extension._indicator._detailBox;
        // The active slot's own block; a lone slot has the whole card. The
        // expired slot next to it keeps its error and its Sign in.
        const slot = () => descendants(box())
            .find(actor => hasClass(actor, 'usagebar-account-block-active')) ?? box();
        const buttons = (root, label) => descendants(root)
            .filter(actor => actor instanceof St.Button && actor.label === label);
        const names = list => list.map(button => button.accessible_name);
        const switchButtons = () => descendants(box()).filter(actor => hasClass(actor, 'usagebar-account-switch'));
        const texts = () => descendants(box()).filter(actor => actor instanceof St.Label).map(actor => actor.text);
        const issues = () => descendants(slot()).filter(actor => hasClass(actor, 'usagebar-provider-issue'));
        const switchErrors = () => descendants(box())
            .filter(actor => hasClass(actor, 'usagebar-account-switch-error')).map(label => label.text);
        // From serve's rows: a lone slot has no entry in _accountCards.
        const activeId = () => extension._usage.state.rows
            .find(row => row.provider === 'claude' && row.active)?.accountId ?? null;
        const progressing = () => texts().some(text =>
            text === 'Switching account…' || text === 'Refreshing account status…');
        const idle = () => !extension._accountSwitch?.phase && !progressing();
        const step = (fileName, check, then) => {
            try {
                check();
            } catch (error) {
                finish(assertions, error);
                return;
            }
            capture(fileName, then);
        };
        try {
            const offered = buttons(box(), 'Re-authenticate');
            assertions.push(assertion('only the active slot offers Re-authenticate',
                offered.length === 1 && buttons(slot(), 'Re-authenticate').length === 1,
                {actual: names(offered)}));
            assertions.push(assertion('the active slot shows its error', issues().length === 1,
                {actual: issues().length}));
            assertions.push(assertion('the wrong login offers no Sign in',
                buttons(slot(), 'Sign in').length === 0));
            offered[0].emit('clicked', 1);
        } catch (error) {
            finish(assertions, error);
            return;
        }
        waitFor(() => texts().includes('Switching account…'), () => step('claude-reauth-switching.png', () => {
            assertions.push(assertion('re-authenticating shows Switching account…',
                texts().includes('Switching account…'), {texts: texts()}));
            assertions.push(assertion('every switch button is disabled meanwhile',
                switchButtons().length > 0 && switchButtons().every(button => !button.reactive),
                {actual: names(switchButtons())}));
        }, () => waitFor(() => texts().includes('Refreshing account status…'), () => step(
            'claude-reauth-refreshing.png', () => {
                assertions.push(assertion('re-authenticating then shows Refreshing account status…',
                    texts().includes('Refreshing account status…'), {texts: texts()}));
            }, () => waitFor(() => idle() && !buttons(box(), 'Re-authenticate').length, () => step(
                'claude-reauthenticated.png', () => {
                    assertions.push(assertion('no progress is left once re-authenticated', idle(),
                        {texts: texts()}));
                    assertions.push(assertion('the same slot is still active',
                        activeId() === 'claude-swap:2', {actual: activeId()}));
                    assertions.push(assertion('the repaired slot no longer offers Re-authenticate',
                        buttons(box(), 'Re-authenticate').length === 0));
                    assertions.push(assertion('the repaired slot has no error',
                        issues().length === 0 && switchErrors().length === 0,
                        {issues: issues().length, switchErrors: switchErrors()}));
                }, () => finish(assertions)))))));
    };

    // Run with USAGEBAR_UI_SMOKE_LOGOS=1 against a logo pack served
    // locally (test-devkit-ui.sh): the All tab offers the download, "Not
    // now" hides the offer, and Download installs the logos, which the
    // panel and the All tab then draw.
    const logoSmoke = assertions => {
        const promptRefs = () => descendants(extension._indicator._detailBox)
            .find(actor => actor._usagebarLogoPrompt)?._usagebarLogoPrompt ?? null;
        const done = (error = null) => {
            serve.clear();
            finish(assertions, error);
        };
        const step = (delay, callback) => later(delay, () => {
            try {
                callback();
            } catch (error) {
                done(error);
            }
        });
        const packDir = Gio.File.new_for_path(logoPackDir());
        const fromPack = actor => isLogo(actor) &&
            actor.gicon.get_file().get_parent()?.equal(packDir);
        assertions.push(assertion('this build ships no logos', !extension._logos.bundled));
        assertions.push(assertion('no logo pack is installed yet', extension._logos.installed === null,
            {actual: extension._logos.installed}));
        assertions.push(assertion('a release version to download from', !!extension._logos.version,
            {actual: extension._logos.version}));
        const waitForDownload = triesLeft => step(200, () => {
            if (extension._logos.busy && triesLeft > 0) {
                waitForDownload(triesLeft - 1);
                return;
            }
            assertions.push(assertion('the download succeeds', !extension._logos.busy && !extension._logos.error,
                {error: extension._logos.error}));
            assertions.push(assertion('the pack is installed', extension._logos.installed === extension._logos.version,
                {actual: extension._logos.installed}));
            assertions.push(assertion('the setting names the pack',
                extension._settings.get_string('logo-pack-version') === extension._logos.version));
            step(300, () => {
                const box = extension._indicator._detailBox;
                assertions.push(assertion('the offer is gone', promptRefs() === null));
                for (const provider of ['claude', 'codex']) {
                    const mark = extension._indicator._panelEntries.get(provider)?.box.get_first_child();
                    assertions.push(assertion(`${provider} panel chip shows the downloaded logo`,
                        fromPack(mark)));
                }
                assertions.push(assertion('All tab rows show the downloaded logos',
                    descendants(box).filter(fromPack).length >= 2));
                capture('logos-downloaded.png', () => done());
            });
        });
        extension._indicator.menu.open();
        step(500, () => {
            serveRows([
                {provider: 'claude', usage: {primary: {usedPercent: 42}}},
                {provider: 'codex', usage: {primary: {usedPercent: 73}}},
            ], error => step(300, () => {
                if (error)
                    throw error;
                const refs = promptRefs();
                assertions.push(painted('logo offer title is painted', refs?.title));
                assertions.push(assertion('logo offer title text', refs?.title.text === LOGO_PROMPT.title,
                    {actual: refs?.title.text ?? null}));
                assertions.push(painted('Download button is painted', refs?.download));
                assertions.push(painted('Not now button is painted', refs?.dismiss));
                capture('logo-offer.png', () => step(0, () => {
                    refs.dismiss.emit('clicked', 1);
                    step(300, () => {
                        assertions.push(assertion('Not now hides the offer', promptRefs() === null));
                        assertions.push(assertion('Not now is remembered',
                            extension._settings.get_boolean('logo-prompt-dismissed')));
                        extension._settings.set_boolean('logo-prompt-dismissed', false);
                        step(300, () => {
                            const again = promptRefs();
                            assertions.push(assertion('the offer is back once reset', again !== null));
                            again.download.emit('clicked', 1);
                            assertions.push(assertion('Download shows progress',
                                extension._logos.busy, {actual: extension._logos.busy}));
                            waitForDownload(50);
                        });
                    });
                }));
            }));
        });
    };

    later(800, () => {
        const menuLabels = extension._indicator.menu._getMenuItems()
            .map(item => item.label?.text ?? '');
        const assertions = progress = [
            assertion('menu has no update item', menuLabels.length > 0 &&
                !menuLabels.some(text => /update/i.test(text)), {menuLabels}),
        ];
        if (extension._cliMissing) {
            missingCliSmoke(assertions);
            return;
        }
        if (GLib.getenv('USAGEBAR_UI_SMOKE_LOGOS') === '1') {
            logoSmoke(assertions);
            return;
        }
        if (GLib.getenv('USAGEBAR_UI_SMOKE_ISSUES') === '1') {
            issuesSmoke(assertions);
            return;
        }
        if (GLib.getenv('USAGEBAR_UI_SMOKE_ACCOUNTS') === '1') {
            accountsSmoke(assertions);
            return;
        }
        if (GLib.getenv('USAGEBAR_UI_SMOKE_CODEX_ACCOUNTS') === '1') {
            codexAccountsSmoke(assertions);
            return;
        }
        if (GLib.getenv('USAGEBAR_UI_SMOKE_ICON_SOURCE') === '1') {
            iconSourceSmoke(assertions);
            return;
        }
        steps.push(panelPositionSmoke, markSmoke, syncSupportSmoke, machinesSmoke);
        const next = error => {
            if (error)
                finish(assertions, error);
            else if (steps.length)
                steps.shift()(assertions, next);
            else
                costSmoke(assertions);
        };
        next();
    });

    const costSmoke = assertions => {
        try {
            const dates = buildCostDateRange(COST_HISTORY_DAYS);
            const providers = ['claude', 'codex', 'copilot', 'gemini', 'cursor'];
            const compact = extension._buildCompactRow({
                provider: 'claude',
                usage: {primary: {usedPercent: 25}},
            });
            assertions.push(assertion('overview row exposes a single details action',
                compact._usagebarRowState.contentBtn?.reactive === true));
            assertions.push(assertion('overview row tracks hover',
                compact._usagebarRowState.rowBox.reactive === true &&
                compact._usagebarRowState.rowBox.track_hover === true));
            assertions.push(...markAssertions('overview row', compact, []));
            assertions.push(assertion(logosHidden
                ? 'overview row leaves out the icon slot' : 'overview row draws its logo',
                descendants(compact).some(isLogo) === !logosHidden));
            compact.destroy();
            const trendReport = {
                historyDays: COST_HISTORY_DAYS,
                daily: dates.map(date => ({
                    date, totalCost: 1, totalTokens: 1, modelBreakdowns: [],
                })),
            };
            assertions.push(assertion('mini trend chart caps at 30 days',
                chartPoints(trendReport, localDateKey()).length === TREND_CHART_DAYS,
                {actual: chartPoints(trendReport, localDateKey()).length}));
            const reports = providers.map((provider, providerIndex) => ({
                provider,
                source: 'qa-fixture',
                totals: {totalCost: 1},
                daily: dates.map((date, dateIndex) => {
                    const active = dateIndex % (providerIndex + 3) === 0;
                    const totalTokens = active ? (providerIndex + 1) * (dateIndex + 1) * 1000 : 0;
                    const totalCost = active ? totalTokens / (providerIndex + 2) / 10000 : 0;
                    return {
                        date,
                        totalCost,
                        totalTokens,
                        inputTokens: Math.round(totalTokens * 0.8),
                        outputTokens: Math.round(totalTokens * 0.2),
                        modelBreakdowns: active ? [{
                            modelName: `qa-model-${providerIndex + 1}`,
                            cost: totalCost,
                            totalTokens,
                        }] : [],
                    };
                }),
            }));
            connectLive();
            serveRows(providers.map(provider => ({provider, usage: {primary: {usedPercent: 40}}})), error => {
                if (error)
                    finish(assertions, error);
                else
                    dashboardSmoke(assertions);
            }, reports);
        } catch (error) {
            finish(assertions, error);
        }
    };

    // The cost dashboard over the reports costSmoke gave serve.
    const dashboardSmoke = assertions => {
        extension._showCostPanel(extension._indicator, extension._spend.overview(30), 30);
        later(500, () => {
            try {
                const refs = extension._indicator._costPanel.child?._usagebarSmoke;
                // The app theme the run picked (system unless set).
                const system = extension._settings.get_string('app-theme') === 'system';
                assertions.push(assertion('app theme is applied to the popover',
                    extension._indicator.menu.box.has_style_class_name('usagebar-theme-system') === system));
                assertions.push(assertion('app theme is applied to the cost panel',
                    extension._indicator._costPanel.has_style_class_name('usagebar-theme-system') === system));
                // The light palette for `light`, and for `auto` or
                // `system` on a light shell.
                const light = appThemeIsLight(extension._settings.get_string('app-theme'),
                    Main.getStyleVariant?.());
                assertions.push(assertion('light palette follows the shell style',
                    [
                        extension._indicator.menu.box,
                        extension._indicator._scopeListHost,
                        extension._indicator._costPanel,
                    ]
                        .every(actor => actor.has_style_class_name('usagebar-light') === light),
                    {light, variant: Main.getStyleVariant?.() ?? null}));
                assertions.push(painted('cost panel is painted', refs?.panel));
                assertions.push(painted('dashboard header is painted', refs?.header));
                assertions.push(painted('day filter group is painted', refs?.rangeSwitch));
                for (const days of [1, 7, 30, 90])
                    assertions.push(painted(`${days}-day filter is painted`, refs?.rangeButtons.get(days)));
                assertions.push(painted('Cost tab is painted', refs?.metricButtons.get('cost')));
                assertions.push(painted('Tokens tab is painted', refs?.metricButtons.get('tokens')));
                assertions.push(painted('Model tab is painted', refs?.modelButton));
                assertions.push(painted('Day tab is painted', refs?.dayButton));
                assertions.push(...markAssertions('cost dashboard',
                    extension._indicator._costPanel, []));
                assertions.push(assertion('chart is capped at four providers',
                    refs?.chartProviderCount === 4,
                    {actual: refs?.chartProviderCount ?? null}));

                refs.metricButtons.get('tokens').emit('clicked', 1);
                refs.dayButton.emit('clicked', 1);
                later(150, () => {
                    try {
                        assertions.push(assertion('Tokens tab changes the chart',
                            refs.chartTitle.text === 'Daily tokens',
                            {actual: refs.chartTitle.text}));
                        assertions.push(assertion('Day tab changes the breakdown',
                            refs.dayTable.visible && !refs.modelTable.visible));
                        refs.rangeButtons.get(7).emit('clicked', 1);
                        later(250, () => {
                            try {
                                const next = extension._indicator._costPanel.child?._usagebarSmoke;
                                assertions.push(assertion('7-day filter changes the range',
                                    extension._indicator._costPanel._usagebarRangeDays === 7));
                                assertions.push(painted('selected 7-day filter remains painted',
                                    next?.rangeButtons.get(7)));
                                popoverSmoke(assertions, error => {
                                    if (error) {
                                        finish(assertions, error);
                                        return;
                                    }
                                    // The final screenshot is of the dashboard.
                                    extension._showCostPanel(extension._indicator, extension._spend.overview(30), 30);
                                    later(400, () => finish(assertions));
                                });
                            } catch (error) {
                                finish(assertions, error);
                            }
                        });
                    } catch (error) {
                        finish(assertions, error);
                    }
                });
            } catch (error) {
                finish(assertions, error);
            }
        });
    };

    return host;
}
