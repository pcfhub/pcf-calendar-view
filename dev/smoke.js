/*
 * Drives the real built bundle outside a browser.
 *
 *     npm run build && npm run smoke
 *
 * What it does: installs the DOM and the platform globals, loads
 * `out/controls/CalendarView/bundle.js` the way a form would, binds it to a
 * twelve-record view with three pages in it, and asserts what the control did —
 * both what it rendered and what it asked the platform for.
 *
 * Why it exists alongside `npm start` and `dev/harness.html`: half of what a
 * dataset control does is ask the platform for things, and a rendered table
 * shows none of it. Whether a sort *replaced* the order or appended to it,
 * whether a page turn asked for page two or for "one more page", whether a page
 * size change settles or loops — those are decisions, they are what regresses,
 * and here they are assertions with an exit code.
 *
 * Why no test framework: there is none in this repository, and adding one to
 * run a handful of assertions against a bundle would be a dependency, a config
 * file and a second build pipeline for something `node` already does. It also
 * runs the **built bundle** rather than the TypeScript sources, which is the
 * part worth checking. CI runs it after the msbuild pack, so there it drives
 * the production bundle.
 *
 * **What passing here does NOT mean.** Every record below is supplied by this
 * file. It cannot tell you that a real view hands over what this fixture hands
 * over, that server-side sorting sorts the same way, that `openDatasetItem`
 * opens anything, or that the control looks right. Keep those in SPEC.md under
 * "Not verified".
 *
 * **The quirks default to the platform's observed misbehaviour, not to its
 * documentation**, and that is load-bearing. See the header of `dev/host.js`:
 * a harness modelling the platform as written down passes a control that cannot
 * page on a real form.
 *
 * ---
 *
 * **The assertions below the divider are a worked example. Replace them.**
 * Everything above the divider is plumbing that works for any dataset control;
 * the examples exercise the scaffolded table and are meant to be thrown away
 * with it.
 */

const fs = require('fs');
const vm = require('vm');
const path = require('path');

const root = path.join(__dirname, '..');
const dom = require('./dom.js');
const host = require('./host.js');
const clock = require('./clock.js');
const fixture = require('./fixture.js');

const BUNDLE = path.join(root, 'out', 'controls', 'CalendarView', 'bundle.js');

if (!fs.existsSync(BUNDLE)) {
    console.error('\n  No bundle at out/controls/CalendarView. Run npm run build first.\n');
    process.exit(1);
}

/* ----------------------------------------------------------- the platform */

dom.install(global);

/*
 * Time, replaced with something the test drives.
 *
 * `vm.runInThisContext` below evaluates the bundle in *this* realm, so the
 * `Date`, `setInterval` and `setTimeout` the control closes over are the ones
 * installed here — no injectable clock parameter, and therefore no production
 * code bent to suit a harness.
 *
 * A dataset control is likelier to want a timer than a field control is: an
 * auto-refreshing view, a debounce around `dataset.refresh()`, a countdown in a
 * cell. A control with none is unaffected — nothing schedules and
 * `time.pending()` stays at zero — but the teardown assertion at the bottom of
 * this file is written against it either way.
 */
// Mid-September, so `today` lands in the month the fixture populates.
const time = clock.install(Date.UTC(2026, 8, 14, 12, 0, 0), global);

const registration = host.captureRegistration(global);

const source = fs.readFileSync(BUNDLE, 'utf8');

/*
 * The platform libraries, supplied under the names the bundle actually asks
 * for — read out of the bundle rather than written down here.
 *
 * A `<platform-library>` entry becomes a webpack external, and the global it
 * compiles to carries a version in its name. **That version is not the one the
 * manifest declares.** `pcf-scripts` maps a declared version onto the platform
 * build it supports, so Fluent `9.46.2` arrives as `FluentUIReactv940` and
 * React `16.14.0` as `Reactv16`. Hardcoding either is a trap that springs on
 * the next version bump, with a `ReferenceError` naming a global that appears
 * nowhere in the repository.
 *
 * A standard control has no externals at all, in which case both lists are
 * empty and nothing below runs.
 */
const reactGlobals = [...new Set(source.match(/\bReactv[\w]*\b/g) || [])];
const fluentGlobals = [...new Set(source.match(/\bFluentUIReact[\w]*\b/g) || [])];

let React = null;

if (reactGlobals.length > 0) {
    React = require(path.join(root, 'node_modules', 'react'));
    reactGlobals.forEach((name) => {
        global[name] = React;
    });
}

/*
 * Fluent is stubbed rather than loaded: every component resolves to its own
 * name as an element type, so the props the control passed survive for
 * inspection. These assertions are about the control's decisions, not about how
 * Fluent renders them — and Fluent 9 ships no UMD build to load anyway.
 */
/*
 * **A stand-in component per name, not the name as the element type.** React
 * lower-cases an unknown element, so `MenuItem` became `<menuitem>` — which
 * HTML treats as a void element, and `renderToStaticMarkup` throws rather
 * than give it children. Every capitalised export is therefore a function
 * component rendering a `<div data-fluent="Name">` with the string, number
 * and boolean props the control passed — className, aria-*, title, disabled
 * — so `renderDeep` can look for them; a lower-case export (`webLightTheme`,
 * `tokens`) is a plain object. Found by `pcf-calendar-view`, whose move menu
 * was the first `MenuItem` a suite tried to render.
 */
const standIns = new Map();

function fluentStandIn(name) {
    if (!standIns.has(name)) {
        const StandIn = (props) => {
            const passed = { 'data-fluent': name };

            Object.keys(props || {}).forEach((key) => {
                const value = props[key];

                if (key !== 'children' && ['string', 'number', 'boolean'].includes(typeof value)) {
                    passed[key] = value;
                }
            });

            return React.createElement('div', passed, props.children);
        };

        StandIn.displayName = name;
        standIns.set(name, StandIn);
    }

    return standIns.get(name);
}

const fluent = new Proxy({}, {
    get: (_target, name) => {
        if (typeof name !== 'string') {
            return undefined;
        }

        return /^[A-Z]/.test(name) ? fluentStandIn(name) : {};
    },
});

fluentGlobals.forEach((name) => {
    global[name] = fluent;
});

vm.runInThisContext(source, { filename: 'bundle.js' });

/**
 * Render what a virtual control returned, executing the component body.
 *
 * **`updateView` only *builds* an element.** A virtual control's component does
 * not run until something renders it, so an assertion that reads props alone
 * cannot see a crash inside the component — and half of what a React dataset
 * control does lives there. That is not hypothetical: the `dataset.sorting`
 * crash below is in the component, and a props-only suite passes against the
 * broken control.
 *
 * `react-dom/server` needs no DOM and no browser. Fluent is stubbed, so its
 * components render as their own names and the markup is meaningless — the
 * point is entirely whether rendering threw.
 *
 * Returns `null` for a standard control, which has no element and no react-dom.
 */
function renderDeep(element) {
    if (element === undefined || element === null || React === null) {
        return null;
    }

    let server = null;

    try {
        server = require(path.join(root, 'node_modules', 'react-dom', 'server'));
    } catch (error) {
        return null;
    }

    // React's development warnings about unknown element types would bury the
    // report; the assertions are about throwing, not about tag names.
    const warn = console.error;
    console.error = () => {};

    try {
        return server.renderToStaticMarkup(element);
    } finally {
        console.error = warn;
    }
}

/* ---------------------------------------------------------------- harness */

const results = [];

function check(label, ok, detail) {
    results.push({ ok, label, detail });
}

// `getString` returns a marked key rather than a real string, so an assertion
// can tell "read from the .resx" apart from "hardcoded in the source".
const marked = (key) => `resx:${key}`;

/**
 * Bind a fresh control to a fresh view and render until it settles.
 *
 * The returned handle exposes both halves: what was drawn (or, for a virtual
 * control, what was passed down), and what the platform was asked to do.
 */
/**
 * Every control bound and not yet destroyed.
 *
 * A suite that binds and walks away is testing something other than what it
 * says: an abandoned control keeps its interval and its `document` listeners,
 * so the next section's counts include them. That is the leak the teardown
 * assertion exists to catch, and asserting it from inside one proves nothing.
 */
const live = [];

function disposeAll() {
    while (live.length > 0) {
        live.pop().destroy();
    }
}

/*
 * The manifest's inputs at their declared defaults — what a maker who touched
 * nothing hands the control. No `pageSize`: that property carries no
 * `default-value`, so leaving it out is the state the adopt-the-host path
 * needs to be reachable at all.
 */
const INPUTS = {
    defaultView: 'month',
    weekStart: 'auto',
    initialDate: null,
    allowMove: true,
    allowCreate: true,
    openOnEventClick: true,
    showTimes: true,
    hourGrid: false,
    slotMinutes: '30',
};

function bind(options) {
    const settings = { ...options, inputs: { ...INPUTS, ...((options || {}).inputs || {}) } };
    const handle = host.createHost(fixture, { getString: marked, ...settings });
    const container = dom.createElement('div');
    const instance = new registration.ctor();

    let notifications = 0;

    instance.init(handle.context, () => {
        notifications += 1;
    }, {}, container);

    let driven = host.drive(instance, handle, 10);

    const view = {
        instance,
        container,
        handle,
        get driven() {
            return driven;
        },
        /** The props a virtual control passed down; `{}` for a standard one. */
        props: () => (driven.element && driven.element.props) || {},
        calls: () => handle.state.calls,
        /** How many times the control said its outputs changed. */
        notifications: () => notifications,
        outputs: () => (instance.getOutputs ? instance.getOutputs() : {}),
        find: (selector) => container.querySelector(selector),
        findAll: (selector) => container.querySelectorAll(selector),
        /** Let the platform catch up after something the control asked for. */
        settle: () => {
            driven = host.drive(instance, handle, 10);

            return driven;
        },
        /** Unmount, as the platform does when the form closes or navigates. */
        destroy: () => {
            instance.destroy();

            const at = live.indexOf(view);

            if (at !== -1) {
                live.splice(at, 1);
            }
        },
    };

    live.push(view);

    return view;
}

check('bundle registered a control', typeof registration.ctor === 'function');

if (typeof registration.ctor !== 'function') {
    report();
}

/* -------------------------------------------------------------- helpers */

const flush = () => new Promise((resolve) => setImmediate(resolve));

/** A wall clock at midnight, the way the component hands days to the control. */
const W = (year, month, day) => ({ year, month: month - 1, day, hour: 0, minute: 0 });

const SEPTEMBER = { first: W(2026, 8, 30), last: W(2026, 10, 3) };

/** The rendered markup, or `''` where nothing rendered. */
const markup = (view) => renderDeep(view.driven.element) || '';

/** The inner HTML of one day cell. */
function cell(html, day) {
    const match = new RegExp(`<td[^>]*data-day="${day}"[^>]*>([\\s\\S]*?)</td>`).exec(html);

    return match ? match[1] : null;
}

/** The event titles drawn on one day, from the `title=` each chip carries. */
function titlesOn(html, day) {
    const inner = cell(html, day);

    if (inner === null) {
        return null;
    }

    return [...inner.matchAll(/class="CalendarView-eventTitle"[^>]*title="([^"]*)"/g)].map((hit) => hit[1]);
}

/** A local `Date` with these components — what `dateForWrite` hands `setValue`. */
const local = (year, month, day, hour, minute) => new Date(year, month - 1, day, hour, minute, 0, 0);

/* ----------------------------------------------------------- the basics */

const plain = bind({});

check(
    'settles instead of refreshing forever',
    !plain.driven.looping && plain.driven.passes === 1,
    `${plain.driven.passes} passes, calls: ${plain.calls().join(' ')}`,
);

/*
 * **A canvas app hands an unset whole number over as `0`, never `null`** — the
 * formula Studio writes for it, and `Blank()` arrives the same way. The clamp
 * to one row then drew one event of the month.
 */
for (const unset of [0, -1]) {
    const zeroPage = bind({ host: 'canvas', inputs: { pageSize: unset } });

    check(
        `a page size of ${unset} is unset, as a canvas app hands it over: nothing asked for, every event loaded`,
        zeroPage.calls().filter((call) => call.startsWith('setPageSize')).length === 0
            && zeroPage.props().rows.length === plain.props().rows.length,
        `${zeroPage.props().rows.length} rows against ${plain.props().rows.length}, calls: ${zeroPage.calls().join(' ')}`,
    );
}

check('finds the four roles by alias', plain.props().hasStart && plain.props().hasTitle && plain.props().hasEnd && plain.props().hasColor, JSON.stringify({
    start: plain.props().hasStart, title: plain.props().hasTitle, end: plain.props().hasEnd, color: plain.props().hasColor,
}));

check('and reads each role\'s format off its column', plain.props().startFormat === 'datetime' && plain.props().endFormat === 'datetime', `${plain.props().startFormat} / ${plain.props().endFormat}`);

check('hands the loaded rows over unread, one per record', plain.props().rows.length === 5 && typeof plain.props().rows[0].start === 'string', `${plain.props().rows.length} rows, start is a ${typeof (plain.props().rows[0] || {}).start}`);

check('does not fetch from updateView — the window comes from the component, from an effect', !plain.calls().some((call) => call.startsWith('filtering.setFilter')), plain.calls().join(' '));

const noStart = bind({ columns: fixture.columns.map((column) => (column.alias === 'startField' ? { ...column, alias: 'scheduledstart' } : column)) });

check('with no start role there is no calendar, and it says so', noStart.props().hasStart === false && markup(noStart).includes('resx:CalendarView_NoStart'), markup(noStart).slice(0, 200));

/* ------------------------------------------------------------ the window */

const windowed = bind({});

windowed.props().onRangeChange(SEPTEMBER.first, SEPTEMBER.last);

const setFilter = windowed.calls().find((call) => call.startsWith('filtering.setFilter'));
const filterOrder = ['filtering.setFilter', 'paging.reset', 'refresh'].map((name) => windowed.calls().findIndex((call) => call.startsWith(name)));

check('the visible range is asked for server-side: setFilter, then reset, then one refresh', Boolean(setFilter) && filterOrder[0] < filterOrder[1] && filterOrder[1] < filterOrder[2], windowed.calls().join(' '));

check('and exactly one refresh, because a second in flight is dropped', windowed.calls().filter((call) => call === 'refresh').length === 1, windowed.calls().join(' '));

const expression = windowed.handle.dataset.filtering.getFilter();

check(
    'as start ≤ last AND (end ≥ first OR end IS NULL), the Or nested as a child filter',
    Boolean(expression)
        && expression.filterOperator === 0
        && expression.conditions.length === 1
        && expression.conditions[0].attributeName === 'scheduledstart'
        && expression.conditions[0].conditionOperator === 26
        && expression.conditions[0].value === '2026-10-03'
        && Array.isArray(expression.filters)
        && expression.filters[0].filterOperator === 1
        && expression.filters[0].conditions.some((c) => c.attributeName === 'scheduledend' && c.conditionOperator === 27 && c.value === '2026-08-30')
        && expression.filters[0].conditions.some((c) => c.attributeName === 'scheduledend' && c.conditionOperator === 12),
    JSON.stringify(expression),
);

windowed.settle();

check('after which the rows are the ones in the window — the October and August events gone, the endless one kept', windowed.props().rows.every((row) => row.id !== 'e5' && row.id !== 'e12') && windowed.handle.dataset.paging.totalResultCount === 9, `${windowed.props().rows.map((row) => row.id).join(',')} of ${windowed.handle.dataset.paging.totalResultCount}`);

check('a month bigger than a page offers Load more', windowed.props().hasNextPage === true && windowed.props().loadedCount === 5, `hasNextPage ${windowed.props().hasNextPage}, ${windowed.props().loadedCount} loaded`);

windowed.props().onLoadMore();
windowed.settle();

check('which loads the rest without turning the page', windowed.props().rows.length === 9 && windowed.calls().some((call) => call === 'loadNextPage'), `${windowed.props().rows.length} rows`);

windowed.props().onRangeChange(SEPTEMBER.first, SEPTEMBER.last);

check('the same window again is not a second fetch', windowed.calls().filter((call) => call === 'refresh').length === 1, windowed.calls().join(' '));

const noEnd = bind({ columns: fixture.columns.map((column) => (column.alias === 'endField' ? { ...column, alias: 'scheduledend' } : column)) });

noEnd.props().onRangeChange(SEPTEMBER.first, SEPTEMBER.last);

const noEndExpression = noEnd.handle.dataset.filtering.getFilter();

check('without an end role the window is first ≤ start ≤ last, no child filter', Boolean(noEndExpression) && noEndExpression.conditions.length === 2 && !noEndExpression.filters, JSON.stringify(noEndExpression));

const unfilterable = bind({ quirks: { filteringAbsent: true } });

unfilterable.props().onRangeChange(SEPTEMBER.first, SEPTEMBER.last);

check('a host with no filtering is told, not fetched from', unfilterable.props().canFilter === false && !unfilterable.calls().some((call) => call === 'refresh') && markup(unfilterable).includes('resx:CalendarView_NoFilter'), unfilterable.calls().join(' '));

/* ---------------------------------------------------------- placement */

/*
 * The whole reason the rig has a user zone. 02:30Z on the 15th is the evening
 * of the 14th for a user at UTC-5 and lunchtime on the 15th at UTC+10, and
 * the browser running this suite is in neither — so a control reading the
 * browser's zone fails one of these two whatever machine it runs on.
 */
const west = bind({ userTimeZoneOffset: -300 });
const east = bind({ userTimeZoneOffset: 600 });

check('places a timed event by the day in the *user\'s* zone: UTC-5 puts the 02:30Z dinner on the 14th', (titlesOn(markup(west), '2026-09-14') || []).includes('Board dinner'), JSON.stringify(titlesOn(markup(west), '2026-09-14')));

check('and UTC+10 puts the same instant on the 15th', (titlesOn(markup(east), '2026-09-15') || []).includes('Board dinner') && !(titlesOn(markup(east), '2026-09-14') || []).includes('Board dinner'), JSON.stringify(titlesOn(markup(east), '2026-09-15')));

check('with its time formatted through the user\'s pattern, in that zone', cell(markup(west), '2026-09-14').includes('9:30 PM'), (cell(markup(west), '2026-09-14') || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').slice(0, 200));

const european = bind({ userTimeZoneOffset: 120, dateFormattingInfo: { shortTimePattern: 'HH:mm', firstDayOfWeek: 1 } });
const europeanMarkup = markup(european);

check('a 24-hour pattern renders as one', cell(europeanMarkup, '2026-09-15').includes('04:30'), (cell(europeanMarkup, '2026-09-15') || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').slice(0, 120));

check('and the week starts on the user\'s own first day', /<th[^>]*>Mon<\/th>/.test(europeanMarkup.split('</tr>')[0]), europeanMarkup.split('</tr>')[0].slice(-200));

check('unless the maker fixed it', /<th[^>]*>Sun<\/th>/.test(markup(bind({ userTimeZoneOffset: 120, dateFormattingInfo: { firstDayOfWeek: 1 }, inputs: { weekStart: 'sunday' } })).split('</tr>')[0]), '');

check('a multi-day event appears on every day it covers', ['2026-09-16', '2026-09-17', '2026-09-18'].every((day) => (titlesOn(markup(west), day) || []).includes('Offsite')), ['2026-09-16', '2026-09-17', '2026-09-18'].map((day) => JSON.stringify(titlesOn(markup(west), day))).join(' '));

check('marked as continuing on the days it did not start', /is-continued[^>]*>[\s\S]*?title="Offsite"/.test(cell(markup(west), '2026-09-17') || ''), (cell(markup(west), '2026-09-17') || '').slice(0, 200));

check('an end before its start is drawn as a single day, not backwards', (titlesOn(markup(west), '2026-09-22') || []).includes('Backwards booking') && !(titlesOn(markup(west), '2026-09-21') || []).includes('Backwards booking'), '');

check('a record with no start is not an event', !markup(west).includes('Unscheduled call'), '');

check('today wears aria-current', /aria-current="date"/.test(cell(markup(plain), '2026-09-14') || ''), (cell(markup(plain), '2026-09-14') || '').slice(0, 160));

/*
 * The offset call is memoised per hour (per day through 0.2.x). On a tenant
 * whose zone has no DST rule for the year, the platform logs an error on
 * *every* dated call (measured 2026-09-16), and a calendar that asks per
 * event per render produced one line per event on every repaint. Rendering
 * the component (which reads every row) three times over must cost one
 * call per distinct UTC hour, and never the bare call — which answers the
 * standard offset. Per hour since 0.3.0, because the test form's user is in
 * a zone with DST (SPEC.md H6) and a per-day key read up to five hours of a
 * transition day with the neighbouring offset — an hour out on an hour grid.
 */
const thrifty = bind({ userTimeZoneOffset: -300 });

markup(thrifty);
thrifty.settle();
markup(thrifty);
thrifty.settle();
markup(thrifty);

const offsetCalls = thrifty.calls().filter((call) => call.startsWith('userSettings.getTimeZoneOffsetMinutes'));

// Every UTC hour a loaded start or end falls in, plus now: the number of distinct answers the control can need.
const distinctHours = new Set(
    fixture.records.slice(0, 5)
        .flatMap((row) => [row.values.scheduledstart, row.values.scheduledend])
        .filter(Boolean)
        .map((iso) => iso.slice(0, 13))
        .concat(['2026-09-14T12']),
);

check('asks getTimeZoneOffsetMinutes once per distinct hour, however many renders', offsetCalls.length === distinctHours.size, `${offsetCalls.length} calls for ${distinctHours.size} distinct hours over three renders`);

check('and always with the date — the bare call is the standard offset', offsetCalls.every((call) => call.includes('"dated"')), offsetCalls.find((call) => !call.includes('"dated"')) || '');

const noNames = bind({ dateFormattingInfo: false });

check('a host that publishes no dateFormattingInfo still gets English names and h:mm tt', /<th[^>]*>Sun<\/th>/.test(markup(noNames)) && markup(noNames).includes('September 2026'), markup(noNames).slice(0, 300));

/* ------------------------------------------------ a Date Only column */

const dueColumns = fixture.columns.map((column) => {
    if (column.alias === 'startField') {
        return { ...column, alias: 'scheduledstart' };
    }

    if (column.name === 'cll_dueon') {
        return { ...column, alias: 'startField', isHidden: false };
    }

    if (column.alias === 'endField') {
        return { ...column, alias: 'scheduledend' };
    }

    return column;
});

const dueWest = bind({ columns: dueColumns, userTimeZoneOffset: -300 });
const dueEast = bind({ columns: dueColumns, userTimeZoneOffset: 600 });

check('a Date Only column reads as whole days from the UTC components, the same day in every zone', (titlesOn(markup(dueWest), '2026-09-14') || []).includes('Board dinner') && (titlesOn(markup(dueEast), '2026-09-14') || []).includes('Board dinner'), `${JSON.stringify(titlesOn(markup(dueWest), '2026-09-14'))} / ${JSON.stringify(titlesOn(markup(dueEast), '2026-09-14'))}`);

check('drawn all-day, with no time', /is-allDay/.test(cell(markup(dueWest), '2026-09-14') || '') && !/CalendarView-eventTime/.test(cell(markup(dueWest), '2026-09-14') || ''), '');

check('and the format is read off the column', dueWest.props().startFormat === 'date', dueWest.props().startFormat);

/* -------------------------------------------------------- capabilities */

check('offers moves where the record can be written', plain.props().canMove === true, String(plain.props().canMove));

check('and where only the Web API can', bind({ quirks: { editableAbsent: true } }).props().canMove === true, '');

check('but not where neither can', bind({ webAPI: false, quirks: { editableAbsent: true } }).props().canMove === false, '');

/*
 * **Canvas publishes `updateRecord` and refuses it.** Measured with a host
 * probe on a real canvas app, 2026-09-22: fifteen of fifteen surfaces present,
 * the callable ones throwing `Method not implemented.`
 *
 * So the Web API fallback in `canWrite` answered `true` on canvas, and a
 * calendar whose records were not editable offered a drag that could only
 * fail. The assertion above says "no webAPI" — a host this rig invents, which
 * canvas is not.
 *
 * The *dataset* route is untouched and still works on canvas, which is why
 * only the fallback is gated: withholding the whole thing would have taken
 * away a move that works there.
 */
check(
    'nor on canvas, where updateRecord exists and refuses',
    bind({ host: 'canvas', quirks: { editableAbsent: true } }).props().canMove === false,
    'the Web API fallback does not answer for canvas',
);

check(
    'while a canvas host with editable records still moves, through the dataset',
    bind({ host: 'canvas' }).props().canMove === true,
    'the dataset route is untouched',
);

check('nor when the maker turned moving off', bind({ inputs: { allowMove: false } }).props().canMove === false, '');

check('offers to create where the host has a form to open', plain.props().canCreate === true, '');

/*
 * **Canvas publishes `navigation.openForm` and refuses it.** Measured with a
 * host probe on a real canvas app, 2026-09-22: fifteen of fifteen platform
 * surfaces present, the callable ones throwing `Method not implemented.`
 *
 * This assertion passed for the wrong reason — the rig omitted the method on
 * canvas, so `formOpener` returned null without ever testing the host. On a
 * real canvas app the method exists, the guard passed, and the "+" was drawn
 * in an app with no forms at all. Reported 2026-09-22.
 *
 * What withholds it now is `modelDrivenHost`: an answer from `getClientUrl`
 * rather than the existence of a method.
 */
check('but not on canvas, where openForm exists and refuses', bind({ host: 'canvas' }).props().canCreate === false, '');

check('while a host that omits the method entirely is also withheld', bind({ openForm: false }).props().canCreate === false, '');

/*
 * **Canvas offers the metadata loader and then refuses it.** It publishes
 * `utils` and answers `getEntityMetadata: Method not implemented.` from the
 * call itself — measured on a real canvas app, 2026-09-21 — so the loader is a
 * function rather than `null`, and the refusal arrives when it is used.
 *
 * Asserted on the calendar rendering, which is what a reader sees. The loader
 * being absent was only ever a means to "no behaviour and no colours from
 * metadata", and this host reaches that by refusing rather than by omitting.
 */
check('a canvas host still gets a calendar, from what the view loaded', markup(bind({ host: 'canvas' })).includes('data-day="2026-09-14"'), '');

check('the default view is passed down', bind({ inputs: { defaultView: 'week' } }).props().defaultView === 'week' && /CalendarView--week/.test(markup(bind({ inputs: { defaultView: 'week' } }))), '');

check('a week view shows seven days and no more', (markup(bind({ inputs: { defaultView: 'week' } })).match(/data-day=/g) || []).length === 7, String((markup(bind({ inputs: { defaultView: 'week' } })).match(/data-day=/g) || []).length));

check('a month view shows whole weeks — five for September 2026, not a padded six', (markup(plain).match(/data-day=/g) || []).length === 35, String((markup(plain).match(/data-day=/g) || []).length));

check('opens on the initialDate the maker set', markup(bind({ inputs: { initialDate: '2026-03-10' } })).includes('March 2026') && (markup(bind({ inputs: { initialDate: '2026-03-10' } })).match(/data-day=/g) || []).length === 35, '');

check('and on today when it is empty or unreadable', markup(bind({ inputs: { initialDate: 'next tuesday' } })).includes('September 2026'), '');

check('hidden when the host says so', markup(bind({ visible: false })) === '', markup(bind({ visible: false })).slice(0, 80));

check('an error from the platform is shown as one', bind({ error: true }).props().error === true && /role="alert"/.test(markup(bind({ error: true }))), '');

/* --------------------------------------------------------- selection */

const selecting = bind({});

selecting.props().onSelectDay(W(2026, 9, 20));

check('selecting a day notifies and outputs it as yyyy-MM-dd', selecting.notifications() === 1 && selecting.outputs().selectedDate === '2026-09-20', JSON.stringify(selecting.outputs()));

selecting.props().onSelectDay(W(2026, 9, 20));

check('the same day again is not a second notification', selecting.notifications() === 1, String(selecting.notifications()));

const opening = bind({});

opening.props().onOpenRecord('e3');

check('opening an event goes through openDatasetItem with the named reference, and reports the id', opening.calls().some((call) => call.startsWith('openDatasetItem')) && opening.outputs().openedRecordId === 'e3', opening.calls().join(' '));

/* -------------------------------------------------------- timeline */

/*
 * The third view. One row per event, the days of the month across, a bar
 * from start to end — and the placement decisions are all in attributes the
 * markup carries: `data-day` on each column header, `data-from`/`data-to`
 * on each bar as 0-based day columns.
 */
const timeline = bind({ inputs: { defaultView: 'timeline' }, userTimeZoneOffset: -300 });
const timelineMarkup = markup(timeline);

/** The bars drawn, keyed by record id: their day columns and classes. */
function bars(html) {
    const found = {};

    for (const hit of html.matchAll(/class="(CalendarView-tlBar[^"]*)"[^>]*data-event="([^"]+)" data-from="(\d+)" data-to="(\d+)"/g)) {
        found[hit[2]] = { classes: hit[1], from: Number(hit[3]), to: Number(hit[4]) };
    }

    return found;
}

check('the timeline is passed down and drawn as one', timeline.props().defaultView === 'timeline' && /CalendarView--timeline/.test(timelineMarkup) && /class="CalendarView-timeline"/.test(timelineMarkup), timelineMarkup.slice(0, 200));

check('with the days of the month as columns — thirty for September, no padding weeks', (timelineMarkup.match(/CalendarView-tlHead[^>]*data-day="2026-09-/g) || []).length === 30 && !timelineMarkup.includes('data-day="2026-08-30"'), String((timelineMarkup.match(/data-day=/g) || []).length));

check('and a month heading, as the month view has', timelineMarkup.includes('September 2026'), '');

const rows = (timelineMarkup.match(/class="CalendarView-tlLabel"/g) || []).length;

check('one row per event that touches the month — the October review is not one', rows === 4 && !timelineMarkup.includes('Quarterly review'), `${rows} rows`);

const drawn = bars(timelineMarkup);

check('a three-day event is one bar spanning its days: the 16th to the 18th are columns 15 to 17', drawn.e2 && drawn.e2.from === 15 && drawn.e2.to === 17, JSON.stringify(drawn.e2));

check('an event with no end is a one-day bar', drawn.e3 && drawn.e3.from === drawn.e3.to && drawn.e3.from === 20, JSON.stringify(drawn.e3));

check('and the evening dinner sits on the 14th for a UTC-5 user', drawn.e1 && drawn.e1.from === 13, JSON.stringify(drawn.e1));

check('but on the 15th for one at UTC+10', bars(markup(bind({ inputs: { defaultView: 'timeline' }, userTimeZoneOffset: 600 }))).e1.from === 14, '');

check('an end before its start is a one-day bar, not one drawn backwards', drawn.e4 && drawn.e4.from === drawn.e4.to, JSON.stringify(drawn.e4));

check('the rows are in start order', timelineMarkup.indexOf('title="Board dinner"') < timelineMarkup.indexOf('title="Offsite"') && timelineMarkup.indexOf('title="Offsite"') < timelineMarkup.indexOf('title="Dentist"'), '');

check('today is a column with aria-current on its header', /CalendarView-tlHead is-today[^>]*data-day="2026-09-14"[^>]*>[\s\S]*?aria-current="date"/.test(timelineMarkup), '');

/*
 * The event that spans in from last month: a bar with no left edge to take
 * hold of, clipped at column 0. The fixture's October review (e5, on the
 * first page) is rebound as one that started 21 August and ends on the 2nd.
 */
const spanning = bind({
    inputs: { defaultView: 'timeline' },
    userTimeZoneOffset: -300,
    records: fixture.records.map((row) => (row.id === 'e5' ? { ...row, values: { ...row.values, scheduledstart: '2026-08-21T20:00:00Z', scheduledend: '2026-09-02T23:00:00Z' } } : row)),
});
const spanningBars = bars(markup(spanning));

check('an event that started last month is clipped at the first column and marked continued', spanningBars.e5 && spanningBars.e5.from === 0 && spanningBars.e5.to === 1 && /is-continued/.test(spanningBars.e5.classes), JSON.stringify(spanningBars.e5));

check('and has no start handle to drag, only an end one', (() => {
    const bar = /<div class="CalendarView-tlBar[^"]*is-continued[^"]*"[\s\S]*?<\/div>/.exec(markup(spanning));

    return Boolean(bar) && !bar[0].includes('is-start') && bar[0].includes('is-end');
})(), '');

check('the resize handles are offered where the record can be written and an end is bound', /CalendarView-tlHandle is-start/.test(timelineMarkup) && /CalendarView-tlHandle is-end/.test(timelineMarkup), '');

check('and not where the maker turned moving off', !/CalendarView-tlHandle/.test(markup(bind({ inputs: { defaultView: 'timeline', allowMove: false } }))), '');

check('nor where no end role is bound — there is no column for a resize to write', !/CalendarView-tlHandle/.test(markup(bind({ inputs: { defaultView: 'timeline' }, columns: fixture.columns.map((column) => (column.alias === 'endField' ? { ...column, alias: 'scheduledend' } : column)) }))), '');

check('the keyboard path offers the four resizes beside the two moves', (timelineMarkup.match(/resx:CalendarView_(StartEarlier|StartLater|EndEarlier|EndLater)/g) || []).length === 4 * rows, String((timelineMarkup.match(/resx:CalendarView_(StartEarlier|StartLater|EndEarlier|EndLater)/g) || []).length));

check('the timeline has a New button where the host can open a form', /CalendarView-new/.test(timelineMarkup) && timelineMarkup.includes('resx:CalendarView_New'), '');

check('and none on canvas', !/CalendarView-new/.test(markup(bind({ inputs: { defaultView: 'timeline' }, host: 'canvas' }))), '');

check('an empty month says so instead of drawing an empty grid', markup(bind({ inputs: { defaultView: 'timeline', initialDate: '2026-11-10' } })).includes('resx:CalendarView_NoEvents'), '');

check('a timeline reports the month as its window, first to last', (() => {
    const w = bind({ inputs: { defaultView: 'timeline' } });

    w.props().onRangeChange(W(2026, 9, 1), W(2026, 9, 30));

    const expression = w.handle.dataset.filtering.getFilter();

    return Boolean(expression) && expression.conditions[0].value === '2026-09-30' && expression.filters[0].conditions[0].value === '2026-09-01';
})(), '');

/*
 * Selecting a day is marked — W5 of the form walkthrough (2026-09-17): the
 * quick create opened on the pressed day while the calendar showed nothing
 * pressed. A static render cannot hold the selection across a click, so
 * the assertion is that the marker exists and is off until something is
 * selected: no cell wears is-selected on a fresh render, and the day
 * buttons carry aria-pressed="false", which is the attribute the marker
 * flips.
 */
check('no day is marked selected before one is pressed', !/is-selected/.test(timelineMarkup) && !/is-selected/.test(markup(plain)), '');

check('and every day button carries aria-pressed, the attribute a press flips', (timelineMarkup.match(/aria-pressed="false"/g) || []).length >= 30 && (markup(plain).match(/aria-pressed="false"/g) || []).length >= 35, `${(timelineMarkup.match(/aria-pressed="false"/g) || []).length} / ${(markup(plain).match(/aria-pressed="false"/g) || []).length}`);

/* ------------------------------------------------- the plan (0.4.0) */

/*
 * Parent and Depends on bound, the October quarter, `fixture.plan`. A static
 * render runs no effect, so what is asserted is the tree, the labels and the
 * layer's presence; the arrows' paths are measured in a browser, and
 * `dev/clicks.js` drags one into a conflict and collapses a parent.
 */
const PLAN_COLUMNS = fixture.columns.concat(fixture.plan.columns);
const planned = (inputs, extra) => bind({
    inputs: { defaultView: 'timeline', initialDate: '2026-10-05', timelineSpan: 'quarter', ...inputs },
    userTimeZoneOffset: -300,
    pageSize: 50,
    columns: PLAN_COLUMNS,
    records: fixture.plan.records,
    ...extra,
});
const plan = planned({});
const planMarkup = markup(plan);

/** The plan's rows in order: the title each label carries, its aria-level, and its aria-expanded. */
function planOrder(html) {
    return [...html.matchAll(/<div class="CalendarView-tlRow" role="row"(?: aria-level="(\d+)")?(?: aria-expanded="(true|false)")?><div class="CalendarView-tlLabel[^"]*"[^>]*>[\s\S]*?class="CalendarView-eventTitle"[^>]*title="([^"]*)"/g)]
        .map((hit) => `${hit[3]}${hit[1] ? `:${hit[1]}` : ''}${hit[2] === 'true' ? '+' : ''}`);
}

/** One row's markup, from its wrapper to the next, by the title its label carries. */
function planRow(html, title) {
    // The last row runs on into the arrow layer, whose markers carry is-conflict too; cut it there.
    const rows = html.split('<svg class="CalendarView-tlLinks"')[0].split('<div class="CalendarView-tlRow" role="row"');

    return rows.find((each) => each.includes(`title="${title}"`)) || '';
}

check('the two roles are read off the record and passed down raw, as the lookup the form hands over', (() => {
    const design = plan.props().rows.find((row) => row.id === 't2');
    const build = plan.props().rows.find((row) => row.id === 't4');

    return plan.props().hasParent && plan.props().hasDependsOn && design.parent.id.guid === 't1' && design.parent.name === 'Launch' && design.dependsOn === null && build.dependsOn.name === 'Design';
})(), '');

check('timelineSpan is passed down as quarter, and anything else as month', plan.props().timelineSpan === 'quarter' && planned({ timelineSpan: 'year' }).props().timelineSpan === 'month' && timeline.props().timelineSpan === 'month', '');

check('a quarter is October to December: 92 day columns, and the heading names both ends', (planMarkup.match(/CalendarView-tlHead[^>]*data-day="2026-1[0-2]-/g) || []).length === 92 && !planMarkup.includes('data-day="2026-09-30"') && !planMarkup.includes('data-day="2027-01-01"') && planMarkup.includes('October – December 2026'), String((planMarkup.match(/data-day=/g) || []).length));

check('with a band of month names over the days', (planMarkup.match(/class="CalendarView-tlMonth"/g) || []).length === 3, String((planMarkup.match(/class="CalendarView-tlMonth"/g) || []).length));

check('and a number on the 1st and on each week\'s first day only — Sunday in the rig — fifteen of the 92', (planMarkup.match(/class="CalendarView-dayNumber"[^>]*>\d+</g) || []).length === 15, String((planMarkup.match(/class="CalendarView-dayNumber"[^>]*>\d+</g) || []).length));

check('a month span is still the month', (markup(planned({ timelineSpan: 'month' })).match(/CalendarView-tlHead[^>]*data-day=/g) || []).length === 31, '');

check('with a Parent bound and a tree in range, the timeline is a treegrid', /role="treegrid"/.test(planMarkup) && !/role="grid"/.test(planMarkup), '');

check('the rows are a plan: each parent first, its children under it by start, a level deeper; a parent not loaded is a header; a loop is cut at its earliest row', planOrder(planMarkup).join(' | ') === 'Launch:1+ | Design:2+ | Wireframes:3 | Build:2 | Test:2 | Training:1+ | Write course:2 | Pilot:2 | Handover:1 | Loop A:1+ | Loop B:2 | Self:1', planOrder(planMarkup).join(' | '));

check('and aria-rowcount counts them, the header row of days included', /aria-rowcount="13"/.test(planMarkup), (/aria-rowcount="(\d+)"/.exec(planMarkup) || [])[1]);

check('the header row is named from the lookup, with a bracket over its tasks — 2 to 20 November, day columns 32 to 50', (() => {
    const header = planRow(planMarkup, 'Training');

    return /CalendarView-tlLabel is-header/.test(header) && /class="CalendarView-tlBracket"[^>]*style="grid-row:\d+;grid-column:34 \/ span 19"/.test(header);
})(), (/CalendarView-tlBracket[^>]*>/.exec(planRow(planMarkup, 'Training')) || [''])[0]);

check('and has nothing to drag, open or move: no bar, no title button, no menu', (() => {
    const header = planRow(planMarkup, 'Training');

    return !header.includes('CalendarView-tlBar') && !header.includes('<button type="button" class="CalendarView-eventTitle"') && !header.includes('CalendarView_MoveEvent');
})(), '');

check('every row with children has a collapse button, and only those', (planMarkup.match(/resx:CalendarView_Collapse/g) || []).length === 4 && !planMarkup.includes('resx:CalendarView_Expand'), String((planMarkup.match(/resx:CalendarView_Collapse/g) || []).length));

check('the levels are indented by a variable on the label', /CalendarView-tlLabel[^"]*" role="rowheader" style="[^"]*--CalendarView-tlLevel:2/.test(planRow(planMarkup, 'Wireframes')), '');

check('with Depends on bound, an arrow layer is laid over the grid and hidden from screen readers', /<svg class="CalendarView-tlLinks" aria-hidden="true"/.test(planMarkup), '');

// Each note carries its text twice — as text and as the title a cut-off one is read from — so these count the text.
check('a task whose predecessor is on screen says "After" to a screen reader only — the arrow says it to the eye', ['Build', 'Test', 'Handover', 'Loop B'].every((title) => /class="CalendarView-tlNote CalendarView-srOnly" title="resx:CalendarView_After">resx:CalendarView_After</.test(planRow(planMarkup, title))) && (planMarkup.match(/>resx:CalendarView_After</g) || []).length === 4, String((planMarkup.match(/>resx:CalendarView_After</g) || []).length));

check('a task that starts before its predecessor ends says so on screen, in the conflict colour', ['Pilot', 'Loop A'].every((title) => /class="CalendarView-tlNote is-conflict" title="resx:CalendarView_StartsBefore">resx:CalendarView_StartsBefore</.test(planRow(planMarkup, title))) && (planMarkup.match(/>resx:CalendarView_StartsBefore</g) || []).length === 2, String((planMarkup.match(/>resx:CalendarView_StartsBefore</g) || []).length));

check('starting the minute the predecessor ends is no conflict', !planRow(planMarkup, 'Handover').includes('is-conflict'), '');

check('and a minute earlier is one', planRow(markup(planned({}, { records: fixture.plan.records.map((row) => (row.id === 't12' ? { ...row, values: { ...row.values, scheduledstart: '2026-11-13T21:59:00Z' } } : row)) })), 'Handover').includes('is-conflict'), '');

check('an event that names itself as its own parent and predecessor is a plain top row with no note', planOrder(planMarkup).includes('Self:1') && !planRow(planMarkup, 'Self').includes('CalendarView-tlNote'), '');

/*
 * A whole-day predecessor runs to the end of its last day: a task on the
 * same day starts before it is over, one on the next day does not. Start
 * rebound to the Date Only column, no end.
 */
const allDay = planned({}, {
    columns: PLAN_COLUMNS.map((column) => (column.alias === 'startField' ? { ...column, alias: 'scheduledstart' } : column.alias === 'endField' ? { ...column, alias: 'scheduledend' } : column.name === 'cll_dueon' ? { ...column, alias: 'startField' } : column)),
    records: [
        { id: 'a1', values: { subject: 'Survey', cll_dueon: '2026-11-03T00:00:00.000Z', cll_parent: null, cll_after: null } },
        { id: 'a2', values: { subject: 'Same day', cll_dueon: '2026-11-03T00:00:00.000Z', cll_parent: null, cll_after: { etn: 'appointment', id: { guid: 'a1' }, name: 'Survey' } } },
        { id: 'a3', values: { subject: 'Next day', cll_dueon: '2026-11-04T00:00:00.000Z', cll_parent: null, cll_after: { etn: 'appointment', id: { guid: 'a1' }, name: 'Survey' } } },
    ],
});

check('a whole-day predecessor is over at the end of its day: the same day conflicts, the next does not', planRow(markup(allDay), 'Same day').includes('is-conflict') && !planRow(markup(allDay), 'Next day').includes('is-conflict') && planRow(markup(allDay), 'Next day').includes('CalendarView_After'), '');

check('with Parent bound but no tree in range, the timeline is the flat grid it was — no chevron room, no levels', (() => {
    const html = markup(bind({ inputs: { defaultView: 'timeline' }, userTimeZoneOffset: -300, columns: PLAN_COLUMNS }));

    return /role="grid"/.test(html) && !html.includes('CalendarView-tlToggle') && !html.includes('aria-level') && (html.match(/class="CalendarView-tlLabel"/g) || []).length === 4;
})(), '');

check('with neither role bound, no layer and no notes', !timelineMarkup.includes('CalendarView-tlLinks') && !timelineMarkup.includes('CalendarView-tlNote') && /role="grid"/.test(timelineMarkup), '');

check('the other views ignore both roles', (() => {
    const html = markup(planned({ defaultView: 'month' }));

    return html.includes('Launch') && !html.includes('CalendarView-tlLinks') && !html.includes('CalendarView_After') && !html.includes('CalendarView_StartsBefore') && !html.includes('treegrid');
})(), '');

check('every row is a role="row" — the header row of days and each plan row', (planMarkup.match(/class="CalendarView-tlRow" role="row"/g) || []).length === 13, String((planMarkup.match(/class="CalendarView-tlRow" role="row"/g) || []).length));

check('and the live region a move into a conflict is announced in is there, empty until one is', /<p class="CalendarView-srOnly" aria-live="polite"><\/p>/.test(planMarkup), '');

/*
 * A sticky start column cannot travel past the end of its own grid, so each
 * grid is at least as wide as its columns — at the scroll box's width the
 * labels scrolled away in a quarter's December and a 373px month's last week
 * (27 October 2026). Where it holds is the browser's; this pins the rule.
 */
check('the timeline and the hour grid are at least as wide as their columns, so the sticky start column holds across the whole scroll', /class="CalendarView-tlGrid" style="[^"]*min-width:calc\(var\(--CalendarView-tlLabel, 180px\) \+ 92 \* var\(--CalendarView-tlDay, 36px\)\)/.test(planMarkup) && /class="CalendarView-tlGrid" style="[^"]*min-width:calc\(var\(--CalendarView-tlLabel, 180px\) \+ 30 \* /.test(timelineMarkup) && /class="CalendarView-hoursGrid" style="[^"]*min-width:calc\(var\(--CalendarView-hoursAxis, 56px\) \+ 7 \* /.test(markup(bind({ inputs: { defaultView: 'week', hourGrid: true } }))), (/class="CalendarView-tlGrid" style="[^"]*"/.exec(planMarkup) || [''])[0]);

/* --------------------------------------------- an input changed after init */

/*
 * The hub's demo is a third host: it changes inputs on a mounted control
 * when a visitor switches preset, and 0.1.3 shipped a defaultView that was
 * read once at mount. The rig can now do the same. What it proves is the
 * control's half — the new value is read on the next pass and passed down,
 * with the platform naming it in updatedProperties — not the component's
 * effect that re-applies it, which a static render cannot hold state for.
 */
const switched = bind({});

check('opens in the month view', switched.props().defaultView === 'month', switched.props().defaultView);

switched.handle.setInput('defaultView', 'timeline');
switched.settle();

check('an input changed after init is read on the next pass rather than kept from the first', switched.props().defaultView === 'timeline' && /CalendarView--timeline/.test(markup(switched)), switched.props().defaultView);

check('and the pass that carried it settled in one', switched.driven.passes === 1 && !switched.driven.looping, `${switched.driven.passes} passes`);

switched.handle.setInput('initialDate', '2026-03-10');
switched.settle();

check('the same for initialDate', switched.props().initialDay === '2026-03-10' && markup(switched).includes('March 2026'), switched.props().initialDay);

/* ------------------------------------------------------- creating */

/* ---------------------------------------------------------- moving */

(async () => {
    const creating = bind({ contextInfo: { entityTypeName: 'account', entityId: 'p-1', entityRecordName: 'Fabrikam' }, openFormReturns: { savedEntityReference: [{ id: '{9B2F3C4D-0000-4000-8000-000000000042}', entityType: 'appointment' }] } });

    creating.props().onCreate(W(2026, 9, 20));
        await flush();

    const opened = creating.calls().find((call) => call.startsWith('navigation.openForm'));

    check('creating on a day opens the quick create with the day as a form parameter in the short date pattern of the user — never the ISO day, which a form reads as UTC midnight (measured 2026-09-16: 9/19 6:00 PM)', Boolean(opened) && opened.includes('"useQuickCreateForm":true') && opened.includes('"parameters":{"scheduledstart":"9/20/2026"}'), opened || 'no openForm');

    const european = bind({ dateFormattingInfo: { shortDatePattern: 'dd.MM.yyyy' } });

    european.props().onCreate(W(2026, 9, 5));
    await flush();

    check('in whatever short date pattern the user has', european.calls().some((call) => call.includes('"parameters":{"scheduledstart":"05.09.2026"}')), european.calls().filter((c) => c.startsWith('navigation.openForm')).join(' '));

    check('seeded from the parent record on a form subgrid', Boolean(opened) && opened.includes('"createFromEntity":{"entityType":"account","id":"p-1"}'), opened || '');

    check('and selects the day', creating.outputs().selectedDate === '2026-09-20', JSON.stringify(creating.outputs()));


    const moved = bind({ userTimeZoneOffset: -300 });

    moved.props().onMove('e1', 1);

    check('a move repaints immediately rather than waiting for the server', moved.notifications() >= 1 && moved.outputs().movedRecordId === 'e1', JSON.stringify(moved.outputs()));

    check('and selects the day the event landed on', moved.outputs().selectedDate === '2026-09-15', moved.outputs().selectedDate);

    moved.settle();

    check('placing the event on its new day before the write resolves', (titlesOn(markup(moved), '2026-09-15') || []).includes('Board dinner') && !(titlesOn(markup(moved), '2026-09-14') || []).includes('Board dinner'), JSON.stringify(titlesOn(markup(moved), '2026-09-15')));

    check('shown as busy', moved.props().moving.includes('e1'), JSON.stringify(moved.props().moving));

    await flush();

    const staged = moved.calls().filter((call) => call.startsWith('record.setValue'));

    // 21:30 on the 14th for a UTC-5 user, a day later: 21:30 on the 15th, as a
    // Date whose *local* components say so.
    const expectStart = local(2026, 9, 15, 21, 30).toISOString();
    const expectEnd = local(2026, 9, 15, 23, 30).toISOString();

    check(
        'writing the start through the record, a day later with the time of day kept',
        staged.some((call) => call === `record.setValue("scheduledstart=\\"${expectStart}\\"")`),
        staged.join(' ') || 'no record.setValue',
    );

    check('and the end, shifted by the same days so the duration holds', staged.some((call) => call === `record.setValue("scheduledend=\\"${expectEnd}\\"")`), staged.join(' '));

    check('then one save', moved.calls().filter((call) => call.startsWith('record.save')).length === 1, moved.calls().join(' '));

    check('and not the Web API, which this record did not need', !moved.calls().some((call) => call.startsWith('webAPI.updateRecord')), '');

    /*
     * **And no refresh, since 0.2.4.** A refresh starts the view again at its
     * first page, so each move dropped every event Load more had brought in
     * (found on a form by pcf-kanban-board, 2026-09-29). The override holds
     * the event until a fetch agrees.
     */
    check('and no refresh — it would drop what Load more brought in', !moved.calls().some((call) => call === 'refresh'), moved.calls().join(' '));

    const longMonth = bind({});

    longMonth.props().onRangeChange(SEPTEMBER.first, SEPTEMBER.last);
    longMonth.settle();
    longMonth.props().onLoadMore();
    longMonth.settle();

    const loadedRows = longMonth.props().rows.length;
    const fromPageTwo = longMonth.props().rows[loadedRows - 1].id;
    const landed = await longMonth.props().onMove(fromPageTwo, 1);

    longMonth.settle();

    check(
        'a move of an event Load more brought in keeps every loaded event',
        loadedRows === 9 && longMonth.props().rows.length === 9 && !longMonth.calls().slice(-6).some((call) => call === 'refresh'),
        `${loadedRows} loaded, then ${longMonth.props().rows.length}; ${longMonth.calls().slice(-6).join(' ')}`,
    );
    check('and reports that it landed', landed && landed.ok === true, JSON.stringify(landed));

    const refusedMove = await bind({ quirks: { saveRejects: true }, rejection: { message: 'Not that day.' } }).props().onMove('e1', 1);

    check('a refused move reports it, with the sentence to show', refusedMove && refusedMove.ok === false && /Not that day\./.test(String(refusedMove.message)), JSON.stringify(refusedMove));

    moved.settle();

    check('after which the event is placed from the record with no override left', (titlesOn(markup(moved), '2026-09-15') || []).includes('Board dinner') && !moved.props().moving.includes('e1'), '');

    /*
     * The Web API route, and the shape it wants. The control has not read
     * metadata here, so behaviour is unknown and the value is an instant —
     * the same instant a User Local column stores: the user's 21:30 on the
     * 15th at UTC-5 is 02:30Z on the 16th.
     */
    const readOnly = bind({ userTimeZoneOffset: -300, quirks: { readOnlyColumns: ['scheduledstart'] } });

    readOnly.props().onMove('e1', 1);
    await flush();

    const viaApi = readOnly.calls().find((call) => call.startsWith('webAPI.updateRecord'));

    check(
        'a column the record refuses to edit is written through the Web API instead, both columns in one call',
        Boolean(viaApi) && viaApi.includes('"scheduledstart":"2026-09-16T02:30:00.000Z"') && viaApi.includes('"scheduledend":"2026-09-16T04:30:00.000Z"'),
        viaApi || 'no updateRecord',
    );

    check('with nothing staged on the record', !readOnly.calls().some((call) => call.startsWith('record.setValue')), '');

    /*
     * A date-*formatted* column whose behaviour is unknown goes to the Web
     * API as an instant at the user's noon, never as a bare day: measured
     * 2026-09-16, a bare day into a User Local column formatted as Date Only
     * displayed the previous day. Only metadata saying Date Only earns the
     * bare day (the check below this one).
     */
    const dueUnknown = bind({ columns: dueColumns, userTimeZoneOffset: -300, quirks: { editableAbsent: true } });

    dueUnknown.props().onMove('e1', 2);
    await flush();

    const dueUnknownCall = dueUnknown.calls().find((call) => call.startsWith('webAPI.updateRecord'));

    check('a date-formatted column of unknown behaviour is written to the Web API as an instant at noon in the zone of the user, not a bare day', Boolean(dueUnknownCall) && dueUnknownCall.includes('"cll_dueon":"2026-09-16T17:00:00.000Z"'), dueUnknownCall || 'no updateRecord');

    /*
     * With metadata read, a Date Only column goes to the Web API as a bare
     * day — and a User Local one as the instant in the user's zone.
     */
    const dueApi = bind({ columns: dueColumns, userTimeZoneOffset: 600, quirks: { editableAbsent: true } });

    const metadata = await dueApi.props().loadMetadata();

    check('reads the start column\'s Behavior off the metadata node', metadata.startBehavior === 'dateonly', metadata.startBehavior);

    dueApi.props().onMove('e1', 2);
    await flush();

    const dueCall = dueApi.calls().find((call) => call.startsWith('webAPI.updateRecord'));

    check('and writes a Date Only column to the Web API as a bare day', Boolean(dueCall) && dueCall.includes('"cll_dueon":"2026-09-16"'), dueCall || 'no updateRecord');

    const viaRecordDue = bind({ columns: dueColumns, userTimeZoneOffset: 600 });

    viaRecordDue.props().onMove('e1', 2);
    await flush();

    const dueStaged = viaRecordDue.calls().find((call) => call.startsWith('record.setValue'));

    check('and through the record as a local Date anchored at midday', Boolean(dueStaged) && dueStaged.includes(local(2026, 9, 16, 12, 0).toISOString()), dueStaged || 'no setValue');

    const refused = bind({ userTimeZoneOffset: -300, quirks: { saveRejects: true } });

    refused.props().onMove('e1', 1);
    refused.settle();
    await flush();
    refused.settle();

    check('a refused save puts the event back and says so', (titlesOn(markup(refused), '2026-09-14') || []).includes('Board dinner') && refused.props().moveError !== null && refused.props().moveError.startsWith('resx:CalendarView_MoveFailed'), `${JSON.stringify(titlesOn(markup(refused), '2026-09-14'))} / ${refused.props().moveError}`);

    const zeroMove = bind({});

    zeroMove.props().onMove('e1', 0);
    await flush();

    check('dropping an event back on its own day is not a write', !zeroMove.calls().some((call) => call.startsWith('record.setValue')), zeroMove.calls().join(' '));

    /* ------------------------------------------------------ resizing */

    /*
     * A resize is a move of one end. It writes the one column that moved,
     * and the override holds until the data agrees on **both** days — the
     * start already agrees on the very next pass, and retiring on it alone
     * snapped the bar back to its old length until the refresh landed.
     */
    const resized = bind({ inputs: { defaultView: 'timeline' }, userTimeZoneOffset: -300 });

    resized.props().onResize('e2', 'end', 2);

    check('resizing an end repaints immediately and reports the record', resized.notifications() >= 1 && resized.outputs().movedRecordId === 'e2', JSON.stringify(resized.outputs()));

    resized.settle();

    check('with the bar two days longer before the write resolves', bars(markup(resized)).e2.to === 19 && bars(markup(resized)).e2.from === 15, JSON.stringify(bars(markup(resized)).e2));

    await flush();

    const resizeStaged = resized.calls().filter((call) => call.startsWith('record.setValue'));

    check('writing the end column only — the start is untouched', resizeStaged.length === 1 && resizeStaged[0].startsWith('record.setValue("scheduledend='), resizeStaged.join(' ') || 'no setValue');

    check('two days later with its time of day kept', resizeStaged[0].includes(local(2026, 9, 20, 11, 0).toISOString()), resizeStaged[0]);

    check('then one save', resized.calls().filter((call) => call.startsWith('record.save')).length === 1, '');

    resized.settle();

    check('the override holds across a refresh that still reports the old end', bars(markup(resized)).e2.to === 19 && !resized.props().moving.includes('e2'), JSON.stringify(bars(markup(resized)).e2));

    resized.handle.reread();
    resized.settle();

    check('and once the record agrees on both days the bar is drawn from data at the same place', bars(markup(resized)).e2.to === 19, JSON.stringify(bars(markup(resized)).e2));

    const startResized = bind({ userTimeZoneOffset: -300 });

    startResized.props().onResize('e2', 'start', 1);
    await flush();

    const startStaged = startResized.calls().filter((call) => call.startsWith('record.setValue'));

    check('resizing the start writes the start column only', startStaged.length === 1 && startStaged[0].includes(`scheduledstart=\\"${local(2026, 9, 17, 9, 0).toISOString()}`), startStaged.join(' ') || 'no setValue');

    const given = bind({ userTimeZoneOffset: -300 });

    given.props().onResize('e3', 'end', 2);
    await flush();

    const givenStaged = given.calls().find((call) => call.startsWith('record.setValue'));

    check('an event with no end that is resized is given one, measured from its start', Boolean(givenStaged) && givenStaged.includes(`scheduledend=\\"${local(2026, 9, 23, 10, 0).toISOString()}`), givenStaged || 'no setValue');

    const insideOut = bind({ userTimeZoneOffset: -300 });

    insideOut.props().onResize('e2', 'end', -5);
    await flush();

    check('an end dragged before its start is refused, not written', !insideOut.calls().some((call) => call.startsWith('record.setValue')) && insideOut.notifications() === 0, insideOut.calls().join(' '));

    const endless = bind({ userTimeZoneOffset: -300, columns: fixture.columns.map((column) => (column.alias === 'endField' ? { ...column, alias: 'scheduledend' } : column)) });

    endless.props().onResize('e2', 'end', 1);
    await flush();

    check('with no end role bound a resize is not a write', !endless.calls().some((call) => call.startsWith('record.setValue')), endless.calls().join(' '));

    const apiResized = bind({ userTimeZoneOffset: -300, quirks: { readOnlyColumns: ['scheduledend'] } });

    apiResized.props().onResize('e2', 'end', 1);
    await flush();

    const apiResizeCall = apiResized.calls().find((call) => call.startsWith('webAPI.updateRecord'));

    check('an end column the record refuses goes through the Web API, that column alone', Boolean(apiResizeCall) && apiResizeCall.includes('"scheduledend":"2026-09-19T16:00:00.000Z"') && !apiResizeCall.includes('scheduledstart'), apiResizeCall || 'no updateRecord');

    /* ------------------------------------------------------ the hour grid (0.3.0) */

    /*
     * Day and Week against the hours, behind `hourGrid` — off by default, so
     * an installed calendar's week is untouched. Everything placed here is
     * the user's wall clock (UTC−5 in these binds): Sprint planning is 14:00Z
     * on the 14th, so 09:00 to 10:00 for that user, and the Interview 16:30Z
     * is 11:30 to 12:15.
     */
    const HOURS = { defaultView: 'week', hourGrid: true, initialDate: '2026-09-14' };

    /**
     * Bind, then report the range the way the component's effect does on a
     * real host — a static render runs no effects — and let the fetch land.
     */
    function hours(options, first = W(2026, 9, 13), last = W(2026, 9, 19)) {
        const view = bind(options);

        view.props().onRangeChange(first, last);
        view.settle();

        return view;
    }

    /** Every event block the hour grid drew: id → its drawn minutes and lane. */
    function blocks(html) {
        const found = {};

        for (const hit of html.matchAll(/class="CalendarView-hoursEvent[^"]*" data-event="([^"]+)" data-start="(\d+)" data-end="(\d+)" data-lane="([^"]+)"/g)) {
            found[hit[1]] = { start: Number(hit[2]), end: Number(hit[3]), lane: hit[4] };
        }

        return found;
    }

    /** Every bar in the all-day row: id → its columns. */
    function allDay(html) {
        const found = {};

        for (const hit of html.matchAll(/class="CalendarView-allDayBar[^"]*"[^>]*data-event="([^"]+)" data-from="(\d+)" data-to="(\d+)"/g)) {
            found[hit[1]] = { from: Number(hit[2]), to: Number(hit[3]) };
        }

        return found;
    }

    const listWeek = bind({ inputs: { defaultView: 'week', initialDate: '2026-09-14' }, userTimeZoneOffset: -300 });
    const listMarkup = markup(listWeek);

    check('with hourGrid off the week is the list it was — no hours, no Day', !listMarkup.includes('CalendarView-hours') && !listMarkup.includes('resx:View_Day'), '');

    const hourWeek = hours({ inputs: HOURS, userTimeZoneOffset: -300 });
    const hourMarkup = markup(hourWeek);
    const drawnHours = blocks(hourMarkup);

    check('with it on, the week is drawn against the hours and Day is offered', hourMarkup.includes('CalendarView-hoursGrid') && hourMarkup.includes('resx:View_Day'), '');

    check('an event sits at its start and end in the user\'s zone', drawnHours.e8 && drawnHours.e8.start === 540 && drawnHours.e8.end === 600, JSON.stringify(drawnHours.e8));

    check('a 45-minute one too, to the minute', drawnHours.e9 && drawnHours.e9.start === 690 && drawnHours.e9.end === 735, JSON.stringify(drawnHours.e9));

    check('an evening one on the day it is for that user, not the UTC day', drawnHours.e1 && drawnHours.e1.start === 1290 && !(cell(hourMarkup, '2026-09-15') || '').includes('e1'), JSON.stringify(drawnHours.e1));

    check('a timed event crossing midnight goes in the all-day row, across its days', allDay(hourMarkup).e2 && allDay(hourMarkup).e2.from === 3 && allDay(hourMarkup).e2.to === 5 && !drawnHours.e2, JSON.stringify(allDay(hourMarkup)));

    check('the hour labels are the user\'s pattern', hourMarkup.includes('>1:00 PM<'), '');

    check('a 24-hour user gets 24-hour labels', markup(hours({ inputs: HOURS, userTimeZoneOffset: -300, dateFormattingInfo: { shortTimePattern: 'HH:mm' } })).includes('>13:00<'), '');

    check('the default view day is the week without the grid', bind({ inputs: { defaultView: 'day' } }).props().defaultView === 'week', bind({ inputs: { defaultView: 'day' } }).props().defaultView);

    const dayView = hours({ inputs: { ...HOURS, defaultView: 'day' }, userTimeZoneOffset: -300 }, W(2026, 9, 14), W(2026, 9, 14));
    const dayMarkup = markup(dayView);

    check('and Day with it, one day against its hours', dayView.props().defaultView === 'day' && Object.keys(blocks(dayMarkup)).sort().join(',') === 'e1,e8,e9', Object.keys(blocks(dayMarkup)).join(','));

    check('headed by the day itself', dayMarkup.includes('Monday 14 September 2026'), (/CalendarView-heading[^>]*>([^<]*)</.exec(dayMarkup) || [])[1]);

    /*
     * A move by time goes through the record as a `Date` whose local
     * components are the user's wall clock (SPEC.md H1: both columns, minutes
     * kept, one save, from a browser an hour off the user).
     */
    const timeMoved = hours({ inputs: HOURS, userTimeZoneOffset: -300 });

    timeMoved.props().onShiftTime('e8', 60, 60);
    await flush();

    const timeStaged = timeMoved.calls().filter((call) => call.startsWith('record.setValue'));

    check(
        'a move by an hour writes both columns through the record, an hour later on the same day',
        timeStaged.includes(`record.setValue("scheduledstart=\\"${local(2026, 9, 14, 10, 0).toISOString()}\\"")`)
            && timeStaged.includes(`record.setValue("scheduledend=\\"${local(2026, 9, 14, 11, 0).toISOString()}\\"")`),
        timeStaged.join(' ') || 'no record.setValue',
    );
    check('then one save', timeMoved.calls().filter((call) => call.startsWith('record.save')).length === 1, '');
    check('and reports the day it landed on', timeMoved.outputs().movedRecordId === 'e8' && timeMoved.outputs().selectedDate === '2026-09-14', JSON.stringify(timeMoved.outputs()));

    timeMoved.settle();

    /*
     * **The override is retired to the minute.** The save is followed by an
     * unasked pass still carrying the old value; a reconcile comparing days
     * retired this override on it — same day — and the event jumped back to
     * 9:00 until the data caught up.
     */
    check('the event holds at 10:00 across the pass that still reports 9:00', blocks(markup(timeMoved)).e8.start === 600, JSON.stringify(blocks(markup(timeMoved)).e8));

    timeMoved.handle.reread();
    timeMoved.settle();

    check('and once the record agrees it is drawn there from data — once, not twice', blocks(markup(timeMoved)).e8.start === 600 && blocks(markup(timeMoved)).e8.end === 660, JSON.stringify(blocks(markup(timeMoved)).e8));

    const timeApi = hours({ inputs: HOURS, userTimeZoneOffset: -300, quirks: { readOnlyColumns: ['scheduledstart'] } });

    timeApi.props().onShiftTime('e8', 90, 90);
    await flush();

    const timeApiCall = timeApi.calls().find((call) => call.startsWith('webAPI.updateRecord'));

    check(
        'through the Web API the instants are the user\'s 10:30 and 11:30 (SPEC.md H2)',
        Boolean(timeApiCall) && timeApiCall.includes('"scheduledstart":"2026-09-14T15:30:00.000Z"') && timeApiCall.includes('"scheduledend":"2026-09-14T16:30:00.000Z"'),
        timeApiCall || 'no updateRecord',
    );

    const endMoved = hours({ inputs: HOURS, userTimeZoneOffset: -300 });

    endMoved.props().onShiftTime('e9', 0, 30);
    await flush();

    const endStaged = endMoved.calls().filter((call) => call.startsWith('record.setValue'));

    check('dragging the bottom edge writes the end alone, by the step', endStaged.length === 1 && endStaged[0].includes(`scheduledend=\\"${local(2026, 9, 14, 12, 45).toISOString()}`), endStaged.join(' ') || 'no setValue');

    const endlessTimed = hours({ inputs: HOURS, userTimeZoneOffset: -300 }, W(2026, 9, 20), W(2026, 9, 26));

    endlessTimed.props().onShiftTime('e3', 30, 30);
    await flush();

    const endlessStaged = endlessTimed.calls().filter((call) => call.startsWith('record.setValue'));

    check('moving an event with no end leaves it with none', endlessStaged.length === 1 && endlessStaged[0].startsWith('record.setValue("scheduledstart='), endlessStaged.join(' ') || 'no setValue');

    const endlessResized = hours({ inputs: HOURS, userTimeZoneOffset: -300 }, W(2026, 9, 20), W(2026, 9, 26));

    endlessResized.props().onShiftTime('e3', 0, 60);
    await flush();

    const givenEnd = endlessResized.calls().find((call) => call.startsWith('record.setValue'));

    check('resizing one gives it an end, measured from its start', Boolean(givenEnd) && givenEnd.includes(`scheduledend=\\"${local(2026, 9, 21, 11, 0).toISOString()}`), givenEnd || 'no setValue');

    const upsideDown = hours({ inputs: HOURS, userTimeZoneOffset: -300 });

    upsideDown.props().onShiftTime('e8', 0, -120);
    await flush();

    check('an end dragged above its start is refused, not written', !upsideDown.calls().some((call) => call.startsWith('record.setValue')) && upsideDown.notifications() === 0, upsideDown.calls().join(' '));

    /* Two events that overlap share the column, half each. */
    const crowded = hours({ inputs: HOURS, userTimeZoneOffset: -300 });

    crowded.props().onShiftTime('e9', -120, -120);
    crowded.settle();

    const crowdedBlocks = blocks(markup(crowded));

    check('two events that overlap are drawn side by side', crowdedBlocks.e8.lane === '0/2' && crowdedBlocks.e9.lane === '1/2', JSON.stringify(crowdedBlocks));
    check('and one that does not keeps the whole width', crowdedBlocks.e1.lane === '0/1', JSON.stringify(crowdedBlocks.e1));

    /*
     * A slot opens the quick create with both columns as the user's wall
     * clock, `yyyy-MM-ddTHH:mm:00` (SPEC.md H3: parsed in the user's zone,
     * whatever the user's patterns).
     */
    const slotted = hours({ inputs: HOURS, userTimeZoneOffset: -300, dateFormattingInfo: { shortDatePattern: 'dd.MM.yyyy', shortTimePattern: 'HH:mm' } });

    slotted.props().onCreateAt({ year: 2026, month: 8, day: 15, hour: 14, minute: 0 }, { year: 2026, month: 8, day: 15, hour: 14, minute: 30 });
    await flush();

    const slotOpened = slotted.calls().find((call) => call.startsWith('navigation.openForm'));

    check(
        'a free slot opens the quick create with start and end as the user\'s wall clock, whatever the patterns',
        Boolean(slotOpened) && slotOpened.includes('"parameters":{"scheduledstart":"2026-09-15T14:00:00","scheduledend":"2026-09-15T14:30:00"}'),
        slotOpened || 'no openForm',
    );
    check('and selects that day', slotted.outputs().selectedDate === '2026-09-15', JSON.stringify(slotted.outputs()));

    /* The user's working day, from `usersettings` (SPEC.md H5). */
    const worker = bind({ inputs: HOURS });
    const day = await worker.props().loadWorkHours();

    check('reads the working day from the user\'s own usersettings row', day.start === 540 && day.end === 1080, JSON.stringify(day));
    check('by the user\'s id', worker.calls().some((call) => call.includes('webAPI.retrieveMultipleRecords') && call.includes('usersettings') && call.includes('systemuserid eq 00000000-0000-0000-0000-0000000000aa')), worker.calls().filter((call) => call.includes('retrieveMultipleRecords')).join(' '));

    const refusedDay = await bind({ inputs: HOURS, webApiFails: true }).props().loadWorkHours();

    check('a refused read is 08:00–17:00, not a failure', refusedDay.start === 480 && refusedDay.end === 1020, JSON.stringify(refusedDay));
    check('there is nothing to read in canvas', bind({ inputs: HOURS, host: 'canvas' }).props().loadWorkHours === null, '');
    check('nor with the grid off', bind({}).props().loadWorkHours === null, '');

    /*
     * **Daylight saving, read per hour.** US Central falls back at 07:00Z on
     * 1 November: 00:30 that night is −300, 09:00 that morning is −360. A
     * cache keyed by the UTC day answered both with whichever was asked
     * first, and drew one of them an hour out.
     */
    const central = (date) => (date.getTime() < Date.UTC(2026, 10, 1, 7) ? -300 : -360);
    const fallBack = bind({
        inputs: { ...HOURS, defaultView: 'day', initialDate: '2026-11-01' },
        userTimeZoneOffset: central,
        records: [
            { id: 'n1', values: { subject: 'Before the change', scheduledstart: '2026-11-01T05:30:00Z', scheduledend: '2026-11-01T06:00:00Z', prioritycode: 0 } },
            { id: 'n2', values: { subject: 'After it', scheduledstart: '2026-11-01T15:00:00Z', scheduledend: '2026-11-01T16:00:00Z', prioritycode: 0 } },
        ],
    });
    const fallBlocks = blocks(markup(fallBack));

    check('on the day the clocks change, both sides of it are placed by their own offset', fallBlocks.n1 && fallBlocks.n1.start === 30 && fallBlocks.n2 && fallBlocks.n2.start === 540, JSON.stringify(fallBlocks));

    /* ------------------------------------------------------ 0.3.1: the walkthrough's findings */

    /*
     * The root takes the host's width outright. With only a max-width the
     * form's shrink-to-fit cell sized it to the hour grid's minimum — 600px of
     * a 1,028px form (W, 2026-10-05).
     */
    const wide = hours({ inputs: HOURS, userTimeZoneOffset: -300, width: 1028 });

    check('the root is given the host\'s width, not only capped at it', /class="CalendarView CalendarView--week[^"]*" style="width:1028px"/.test(markup(wide)), (/class="CalendarView CalendarView--week[^"]*"[^>]*>/.exec(markup(wide)) || [''])[0]);

    /*
     * A created event is followed into view. The create ends with a refresh,
     * which starts the view at its first page; on a four-row subgrid the
     * event just saved was not drawn until Load more (W5, 2026-10-05). The
     * control keeps asking for the next page until the record is loaded.
     */
    const GUID = (n) => `00000000-0000-0000-0000-00000000000${n}`;
    const crowdedWeek = [1, 2, 3, 4, 5, 6].map((n) => ({
        id: GUID(n),
        values: { subject: `Meeting ${n}`, scheduledstart: `2026-09-1${n}T14:00:00Z`, scheduledend: `2026-09-1${n}T15:00:00Z`, prioritycode: 1 },
    }));
    const follower = hours({
        inputs: { ...HOURS, initialDate: '2026-09-11' },
        userTimeZoneOffset: -300,
        records: crowdedWeek,
        pageSize: 2,
        openFormReturns: { savedEntityReference: [{ id: `{${GUID(6).toUpperCase()}}`, entityType: 'appointment', name: 'Meeting 6' }] },
    }, W(2026, 9, 6), W(2026, 9, 19));

    const beforeCreate = follower.props().rows.map((row) => row.id);

    follower.props().onCreateAt({ year: 2026, month: 8, day: 16, hour: 9, minute: 0 }, { year: 2026, month: 8, day: 16, hour: 9, minute: 30 });
    await flush();

    for (let pass = 0; pass < 6; pass += 1) {
        follower.settle();
        await flush();
    }

    const afterCreate = follower.props().rows.map((row) => row.id);
    const pagesAsked = follower.calls().filter((call) => call.startsWith('loadNextPage')).length;

    check('the first page did not hold the event about to be created', !beforeCreate.includes(GUID(6)), beforeCreate.join(','));
    check('after the create the calendar loads pages until the new event is on screen', afterCreate.includes(GUID(6)), `${afterCreate.length} rows: ${afterCreate.join(',')}`);
    check('and stops there', pagesAsked >= 1 && pagesAsked <= 3, `${pagesAsked} loadNextPage calls`);

    const dismissed = hours({ inputs: HOURS, userTimeZoneOffset: -300, records: crowdedWeek, pageSize: 2 }, W(2026, 9, 6), W(2026, 9, 19));

    dismissed.props().onCreateAt({ year: 2026, month: 8, day: 16, hour: 9, minute: 0 }, { year: 2026, month: 8, day: 16, hour: 9, minute: 30 });
    await flush();
    dismissed.settle();
    await flush();
    dismissed.settle();

    check('a quick create dismissed without saving loads nothing more', !dismissed.calls().some((call) => call.startsWith('loadNextPage')), dismissed.calls().filter((call) => call.startsWith('loadNextPage')).join(' '));

    /* ------------------------------------------------------ metadata */

    const withMeta = bind({});
    const read = await withMeta.props().loadMetadata();

    check('asks getEntityMetadata for the three bound columns at once', withMeta.calls().some((call) => call.includes('utils.getEntityMetadata') && call.includes('"scheduledstart","scheduledend","prioritycode"')), withMeta.calls().join(' '));

    check('reads a User Local behaviour', read.startBehavior === 'userlocal' && read.endBehavior === 'userlocal', `${read.startBehavior} / ${read.endBehavior}`);

    check('and the option colours off the descriptor array, skipping the option with none', read.colors.get(2) === '#D13438' && read.colors.get(0) === '#8A8886' && !read.colors.has(1), JSON.stringify([...read.colors]));

    check('a host with no utils has nothing to load', bind({ utils: false }).props().loadMetadata === null, '');

    // The control warns on this path, by design; the suite's output is not the place to read it.
    const rejects = bind({ quirks: { metadataRejects: true } });
    const warn = console.warn;

    console.warn = () => {};

    const fallback = await rejects.props().loadMetadata();

    console.warn = warn;

    check('a rejected metadata read falls back to placing by shape rather than failing', fallback.startBehavior === 'unknown' && fallback.colors.size === 0, JSON.stringify(fallback));

    /* ------------------------------------------------------ teardown */

    disposeAll();

    const timersBefore = time.pending();
    const listeners = () => Object.values(dom.document.listeners).reduce((total, list) => total + list.length, 0);
    const listenersBefore = listeners();

    bind({}).destroy();

    check('destroy() releases every timer the control took', time.pending() === timersBefore, `${timersBefore} → ${time.pending()}`);
    check('and every document-level listener', listeners() === listenersBefore, `${listenersBefore} → ${listeners()}`);

    const rerendered = bind({});
    const afterFirst = time.pending();

    rerendered.settle();
    rerendered.settle();

    check('and re-rendering does not add another one', time.pending() === afterFirst, `${afterFirst} → ${time.pending()}`);

    /*
     * **A synchronous refusal has to arrive as a rejection.** Canvas throws
     * `getEntityMetadata` from the call, not as a rejected promise, so it never
     * reaches the loader's own `.catch` — it escapes the loader, escapes the
     * effect that calls it, and the studio replaces the calendar with *Error
     * loading control*.
     *
     * This has to **call** the loader. Rendering alone never invokes it and
     * passes against the broken control.
     */
    const canvasLoad = bind({ host: 'canvas' }).props().loadMetadata;
    let canvasThrew = false;
    let canvasResolved = null;

    if (typeof canvasLoad === 'function') {
        try {
            canvasResolved = await canvasLoad();
        } catch {
            canvasThrew = true;
        }
    }

    check(
        'a canvas metadata refusal reaches the loader catch instead of escaping it',
        typeof canvasLoad === 'function' && !canvasThrew
            && canvasResolved !== null && canvasResolved.startBehavior === 'unknown',
        typeof canvasLoad !== 'function'
            ? 'no loader built — the assertion never reached the call'
            : canvasThrew
                ? 'threw out of the call — this kills the control'
                : 'resolved to an unknown-behaviour reading',
    );

    disposeAll();
    report();
})().catch((error) => {
    check('the asynchronous checks ran at all', false, String((error && error.stack) || error));
    report();
});

function report() {
    const failed = results.filter((result) => !result.ok);

    for (const result of results) {
        const detail = result.detail ? `  — ${result.detail}` : '';

        console.log(`  ${result.ok ? 'ok  ' : 'FAIL'}  ${result.label}${detail}`);
    }

    console.log(
        failed.length > 0
            ? `\n  ${failed.length} of ${results.length} failed\n`
            : `\n  ${results.length} passed — the control's own decisions only; see SPEC.md for what a real view still has to confirm\n`,
    );

    process.exit(failed.length > 0 ? 1 : 0);
}
