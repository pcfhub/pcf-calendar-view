import * as React from 'react';
import { IInputs, IOutputs } from './generated/ManifestTypes';
import { CalendarViewControl, Edge, IProps, Metadata, Row, MoveOutcome } from './components/CalendarViewControl';
import {
    Behavior,
    DEFAULT_WORK_HOURS,
    ROLES,
    Wall,
    behaviorOf,
    compareWall,
    dateForWrite,
    dayKey,
    formParameterDay,
    formParameterTime,
    formatOf,
    optionColors,
    shiftDays,
    shiftMinutes,
    valueForApi,
    wallKey,
    wallOf,
    windowFilter,
    workHoursOf,
} from './components/calendar';

type DataSet = ComponentFramework.PropertyTypes.DataSet;
type Column = ComponentFramework.PropertyHelper.DataSetApi.Column;

/**
 * The write half of a dataset record, which the type definitions do not
 * declare and a model-driven host supplies.
 *
 * Measured on a real subgrid by `pcf-data-table` (text, number, **date** and
 * Choice cells, 2026-09-11): `setValue` then one `save()` commits, needs no
 * `<uses-feature>` and so no install-time prompt, and is the route that
 * exists on a host where `webAPI` does not. **`setValue` returns
 * `undefined`** — chaining `.then` off it is a synchronous `TypeError`
 * outside every `.catch`. **`isEditable` is a Promise**, so an unawaited call
 * is truthy for every column.
 */
interface EditableRecord {
    setValue(columnName: string, value: unknown): unknown;
    save(): Promise<unknown>;
    isEditable(columnName: string): Promise<boolean> | boolean;
}

/** The record as something that can be written to, or `null`. Detected on the three methods actually called. */
function editableRecord(record: unknown): EditableRecord | null {
    const candidate = record as EditableRecord | undefined;

    return candidate
        && typeof candidate.setValue === 'function'
        && typeof candidate.save === 'function'
        && typeof candidate.isEditable === 'function'
        ? candidate
        : null;
}

type FormOpener = (options: Record<string, unknown>, parameters?: Record<string, string>) => Promise<unknown>;

/**
 * `navigation.openForm`, or `null` on a host without one. The bag is typed
 * non-optional and its members go missing one at a time — canvas has the
 * bag and not this method — so the method is what is checked.
 */
/**
 * Whether this host is one where a model-driven-only API means anything.
 *
 * **`typeof x.method === 'function'` is not that test.** Measured with a host
 * probe on a real canvas app, 2026-09-22: **fifteen of fifteen** platform
 * surfaces are published there, `navigation.openForm` among them, and the ones
 * safe to call throw `Method not implemented.` from the call itself.
 *
 * `getClientUrl` refuses by throwing, and a thrown refusal is an answer once it
 * is caught. It is undocumented — absent from the API reference entirely —
 * which is why it is read defensively and why the `Xrm` global is tried after
 * it.
 */
function modelDrivenHost(context: ComponentFramework.Context<IInputs>): boolean {
    const ask = <T>(call: () => T): T | undefined => {
        try {
            return call();
        } catch {
            return undefined;
        }
    };

    const page = (context as { page?: { getClientUrl?: unknown } }).page;
    const fromPage = typeof page?.getClientUrl === 'function'
        ? ask(() => (page.getClientUrl as () => unknown)())
        : undefined;
    const fromGlobal = ask(() => (globalThis as {
        Xrm?: { Utility?: { getGlobalContext?: () => { getClientUrl?: () => unknown } } };
    }).Xrm?.Utility?.getGlobalContext?.()?.getClientUrl?.());

    return [fromPage, fromGlobal].some((url) => typeof url === 'string' && url !== '');
}

/**
 * The quick create opener, or `null` on a host that cannot open a form.
 *
 * **`typeof navigation.openForm === 'function'` is not that test.** It passes
 * on canvas, where the method exists and refuses — so the plus icon was drawn
 * in an app that has no forms at all, and pressing it could only fail.
 *
 * The method has to exist **and** the host has to be one where it means
 * anything. See `modelDrivenHost`.
 */
function formOpener(context: ComponentFramework.Context<IInputs>): FormOpener | null {
    const navigation = (context as { navigation?: { openForm?: unknown } }).navigation;

    if (!navigation || typeof navigation.openForm !== 'function') {
        return null;
    }

    return modelDrivenHost(context) ? (navigation.openForm as FormOpener).bind(navigation) : null;
}

/** `mode.contextInfo` — untyped, the parent record on a form subgrid; absent on a main grid. */
function parentReference(
    context: ComponentFramework.Context<IInputs>,
): { entityType: string; id: string } | null {
    const info = (context.mode as { contextInfo?: { entityTypeName?: unknown; entityId?: unknown } })
        .contextInfo;

    return info && typeof info.entityTypeName === 'string' && typeof info.entityId === 'string'
        ? { entityType: info.entityTypeName, id: info.entityId }
        : null;
}

/** A GUID as the outputs spell it: unbraced, lower-case. `openForm` resolves it braced and upper-case. */
function bareGuid(raw: unknown): string | null {
    if (typeof raw !== 'string') {
        return null;
    }

    const trimmed = raw.trim().replace(/^\{|\}$/g, '').toLowerCase();

    return /^[0-9a-f-]{36}$/.test(trimmed) ? trimmed : null;
}

/** A day in minutes — what a whole-day move is, now that every move is in minutes. */
const DAY = 1440;

/** The platform's ceiling on a page. Not in the type definitions. */
const MAX_PAGE_SIZE = 250;

/**
 * The user's zone, as a function of the date, because DST is per date.
 *
 * `getTimeZoneOffsetMinutes(date)` is the platform's sign — minutes ahead of
 * UTC, `-300` for UTC-5 — and **the bare call answers the standard offset**
 * even on a day in daylight time (measured, `pcf-date-range-picker`). A host
 * without the method, which is the demo harness, falls back to the browser's
 * own zone, sign flipped to match.
 *
 * **Memoised per calendar day, in `cache`.** The dated call is not free on
 * every tenant: where the user's zone has no DST rule on file for the year
 * asked about, the platform's `getDSTAdjustmentMinutes` logs
 * `UserDateTimeUtils_getConstraintByYear_InvalidDate` to the console on
 * *every* call — and still answers (measured 2026-09-16, `-300`). A calendar
 * asks once per event per render, so opening a record produced one line per
 * event. One call per distinct **hour**, kept for the life of the control,
 * is the same answer with the noise bounded to the hours that carry events.
 *
 * Per hour since 0.3.0, per day before it. The test form's user turned out
 * to be in a zone with daylight saving (US Central, measured 2026-10-04 —
 * SPEC.md H6), and a cache keyed by the UTC day hands every instant of that
 * day the offset of the first one asked: on a transition day that is up to
 * five hours read with the neighbouring offset. A month view never shows it;
 * an hour grid draws those events an hour from where they are.
 */
function userOffsetOf(
    context: ComponentFramework.Context<IInputs>,
    cache: Map<string, number>,
): (date: Date) => number {
    const settings = context.userSettings as { getTimeZoneOffsetMinutes?: (date?: Date) => number } | undefined;

    if (settings && typeof settings.getTimeZoneOffsetMinutes === 'function') {
        const read = settings.getTimeZoneOffsetMinutes.bind(settings);

        return (date: Date): number => {
            const key = `${date.getUTCFullYear()}-${date.getUTCMonth()}-${date.getUTCDate()}T${date.getUTCHours()}`;
            const known = cache.get(key);

            if (known !== undefined) {
                return known;
            }

            const offset = read(date);
            const answer = typeof offset === 'number' && Number.isFinite(offset) ? offset : -date.getTimezoneOffset();

            cache.set(key, answer);

            return answer;
        };
    }

    return (date: Date): number => -date.getTimezoneOffset();
}

/**
 * A Dataverse view as a calendar.
 *
 * Everything that talks to the platform lives in this file. The component
 * never sees `context` or the dataset — every call reaches it as a callback
 * prop, so the whole platform surface can be read against the type
 * definitions in one pass.
 *
 * Three things shape the rest of this class.
 *
 * **The visible range is a server-side filter.** A month is a window, and a
 * view is not a month: it holds every appointment there is. So the component
 * tells this control what it is showing, the control asks the dataset for
 * exactly that — `setFilter` → `paging.reset()` → `refresh()`, guarded on the
 * window actually changing — and a month with more records than a page shows
 * a Load more. Where the host has no `filtering`, or the date operators are
 * not honoured, the calendar shows whatever the view loaded and says so.
 *
 * **This control writes.** Moving an event writes the start column (and the
 * end, shifted by the same days); resizing one on the timeline writes the
 * one column that moved — through the record where the record allows it,
 * through `webAPI.updateRecord` where it does not — and the event moves on
 * screen before the write resolves. `pending` holds what this control has
 * asserted and not yet seen confirmed, `reconcile()` retires entries as the
 * data catches up, and the `.catch()` puts an event back.
 *
 * **A date's meaning is decided by metadata that arrives late.** Whether a
 * value is a whole day or an instant in the user's zone is the column's
 * `Behavior`, read through `getEntityMetadata`, which is asynchronous where
 * `updateView` is not. So the component fetches it through `loadMetadata`
 * and holds it in React state, the way `pcf-kanban-board` holds its lanes;
 * this control keeps a copy for the writes. Until it lands, and on a host
 * with no `utils`, the value's own shape decides.
 */
/** A move or resize that was not sent — nothing to put back but the calendar's own placement. */
const NOT_SENT: MoveOutcome = { ok: false, message: null };

export class CalendarView implements ComponentFramework.ReactControl<IInputs, IOutputs> {
    private notifyOutputChanged!: () => void;
    private selectedDate = '';
    private openedRecordId = '';
    private movedRecordId = '';
    private createdRecordId = '';

    /** The page size this control has already asked the platform for. See `applyPageSize`. */
    private appliedPageSize = 0;

    /** The window last sent to `setFilter`, as `first|last`, so a repaint never re-fetches. */
    private appliedRange = '';

    /** Column behaviours and option colours, once `loadMetadata` has resolved. */
    private metadata: Metadata | null = null;

    /** The user's offset per UTC day, so `getTimeZoneOffsetMinutes` is asked once per day rather than once per event per render. */
    private readonly offsetByDay = new Map<string, number>();

    /** Moves and resizes asserted locally and not yet confirmed: record id → where both ends now sit. */
    private readonly pending = new Map<string, { start: Wall; end: Wall | null }>();

    /** Events with a write in flight, so the component can show them as busy. */
    private readonly moving = new Set<string>();

    private moveError: string | null = null;

    /**
     * A record the quick create just made, followed into view: the id, and
     * how many rows were loaded when the last page was asked for (so one pass
     * asks once). See `followCreated`.
     */
    private following: { id: string; askedAt: number; asks: number } | null = null;

    public init(
        context: ComponentFramework.Context<IInputs>,
        notifyOutputChanged: () => void,
    ): void {
        // No container: a virtual control never receives one.
        this.notifyOutputChanged = notifyOutputChanged;

        // Without this `allocatedWidth` is -1 forever; with it the month grid
        // can decide between seven columns and a stacked layout.
        if (typeof context.mode.trackContainerResize === 'function') {
            context.mode.trackContainerResize(true);
        }
    }

    public updateView(context: ComponentFramework.Context<IInputs>): React.ReactElement {
        const dataset = context.parameters.records;

        this.applyPageSize(context, dataset);

        const start = this.roleColumn(dataset, ROLES.start);
        const end = this.roleColumn(dataset, ROLES.end);
        const title = this.roleColumn(dataset, ROLES.title);
        const color = this.roleColumn(dataset, ROLES.color);
        // 0.4.0: found by alias like the four above, and fetched whether or not the view carries them (SPEC.md G1, G3).
        const parent = this.roleColumn(dataset, ROLES.parent);
        const dependsOn = this.roleColumn(dataset, ROLES.dependsOn);
        const userOffset = userOffsetOf(context, this.offsetByDay);

        this.reconcile(dataset, start, end, userOffset);
        this.followCreated(dataset);

        const getString = (id: string): string => context.resources.getString(id);
        const names = (context.userSettings as { dateFormattingInfo?: IProps['names'] } | undefined)?.dateFormattingInfo;
        const view = context.parameters.defaultView.raw as string | null;
        // Off unless the maker turned it on: an installed calendar's week is untouched by the upgrade.
        const hourGrid = context.parameters.hourGrid.raw === true;
        const step = Number(context.parameters.slotMinutes.raw);

        const props: IProps = {
            rows: this.rows(dataset, start, end, title, color, parent, dependsOn),
            startFormat: formatOf(start?.dataType),
            endFormat: formatOf(end?.dataType),
            hasStart: start !== undefined,
            hasTitle: title !== undefined,
            hasEnd: end !== undefined,
            hasColor: color !== undefined,
            hasParent: parent !== undefined,
            hasDependsOn: dependsOn !== undefined,
            // Anything but `quarter` is the month an installed timeline has always shown.
            timelineSpan: context.parameters.timelineSpan?.raw === 'quarter' ? 'quarter' : 'month',
            canFilter: typeof dataset.filtering?.setFilter === 'function',
            canMove: (context.parameters.allowMove.raw ?? true) && this.canWrite(context, dataset),
            canCreate: (context.parameters.allowCreate.raw ?? true) && formOpener(context) !== null,
            openOnEventClick: context.parameters.openOnEventClick.raw ?? true,
            showTimes: context.parameters.showTimes.raw ?? true,
            // `day` exists only with the hour grid; without it a maker's `day` opens the week it sits in.
            defaultView: view === 'week' || view === 'timeline' ? view : view === 'day' ? (hourGrid ? 'day' : 'week') : 'month',
            hourGrid,
            slotMinutes: step === 15 || step === 60 ? step : 30,
            allocatedHeight: context.mode.allocatedHeight > 0 ? context.mode.allocatedHeight : null,
            loadWorkHours: hourGrid ? this.workHoursLoader(context) : null,
            weekStart: context.parameters.weekStart.raw,
            moving: [...this.moving],
            moveError: this.moveError,
            loading: dataset.loading,
            error: dataset.error,
            errorMessage: dataset.errorMessage,
            hasNextPage: dataset.paging.hasNextPage,
            loadedCount: (dataset.sortedRecordIds ?? []).length,
            allocatedWidth: context.mode.allocatedWidth > 0 ? context.mode.allocatedWidth : null,
            visible: context.mode.isVisible,
            disabled: context.mode.isControlDisabled,
            isRTL: context.userSettings.isRTL,
            theme: context.fluentDesignLanguage?.tokenTheme,
            title: dataset.getTitle(),
            names,
            userOffset,
            getString,
            metadataKey: start ? `${dataset.getTargetEntityType()}:${start.name}:${end?.name ?? ''}:${color?.name ?? ''}` : '',
            loadMetadata: this.metadataLoader(context, dataset, start, end, color),
            today: dayKey(this.todayWall(userOffset)),
            initialDay: (context.parameters.initialDate.raw ?? '').trim(),
            onRangeChange: (first: Wall, last: Wall): void => this.applyRange(dataset, start, end, first, last),
            onMove: (recordId: string, days: number): Promise<MoveOutcome> =>
                this.adjustEvent(context, dataset, recordId, days * DAY, days * DAY),
            onResize: (recordId: string, edge: Edge, days: number): Promise<MoveOutcome> =>
                this.adjustEvent(context, dataset, recordId, edge === 'start' ? days * DAY : 0, edge === 'end' ? days * DAY : 0),
            onShiftTime: (recordId: string, startMinutes: number, endMinutes: number): Promise<MoveOutcome> =>
                this.adjustEvent(context, dataset, recordId, startMinutes, endMinutes),
            onSelectDay: (day: Wall): void => this.selectDay(day),
            onCreate: (day: Wall): void => this.createEvent(context, dataset, day, null),
            onCreateAt: (start: Wall, end: Wall): void => this.createEvent(context, dataset, start, end),
            onOpenRecord: (id: string): void => this.openRecord(dataset, id),
            onLoadMore: (): void => this.loadMore(dataset),
        };

        return React.createElement(CalendarViewControl, props);
    }

    /** Every output, and the empty string rather than `undefined` — which would mean "no change". */
    public getOutputs(): IOutputs {
        return {
            selectedDate: this.selectedDate,
            movedRecordId: this.movedRecordId,
            openedRecordId: this.openedRecordId,
            createdRecordId: this.createdRecordId,
        };
    }

    public destroy(): void {
        // The platform unmounts the React tree for a virtual control, and this
        // control holds no listeners, timers or observers of its own.
    }

    /** A `property-set` column, found by **alias**; read off the record by `name`. */
    private roleColumn(dataset: DataSet, alias: string): Column | undefined {
        return (dataset.columns ?? []).find((column) => column.alias === alias);
    }

    /** Today in the user's zone — the day the calendar opens on and highlights. */
    private todayWall(userOffset: (date: Date) => number): Wall {
        const now = new Date();
        const shifted = new Date(now.getTime() + userOffset(now) * 60_000);

        return {
            year: shifted.getUTCFullYear(),
            month: shifted.getUTCMonth(),
            day: shifted.getUTCDate(),
            hour: 0,
            minute: 0,
        };
    }

    /**
     * Whether this host can be written to at all — by either route. The
     * record's own write half is checked first, on the first loaded record,
     * because it costs nothing; `webAPI` is typed as always present and is
     * not, so the optional access is deliberately narrower than the type.
     */
    /**
     * Whether a move can be saved.
     *
     * **Two routes, and only the second needed a host test.** The dataset
     * record writes through `setValue`/`save`, which works wherever the record
     * can be written — canvas included — so that branch is left exactly as it
     * was. Gating the whole method would have withheld drag-to-move on canvas,
     * where it works.
     *
     * The Web API fallback is the one that lied: `updateRecord` exists on
     * canvas and refuses, so this returned `true` on a canvas host whose
     * records were not editable and the move could only fail.
     */
    private canWrite(context: ComponentFramework.Context<IInputs>, dataset: DataSet): boolean {
        const firstId = (dataset.sortedRecordIds ?? [])[0];

        if (firstId !== undefined && editableRecord(dataset.records[firstId]) !== null) {
            return true;
        }

        return typeof context.webAPI?.updateRecord === 'function' && modelDrivenHost(context);
    }

    /** Ask for a new page size, but only when it actually changed. Unset, adopt the host's and never call `setPageSize`. */
    private applyPageSize(context: ComponentFramework.Context<IInputs>, dataset: DataSet): void {
        const raw = context.parameters.pageSize.raw;

        // `0` is unset too: a canvas app hands an untouched whole number over
        // as `0`, never `null`, and the clamp below made that one event.
        if (raw === null || raw === undefined || raw <= 0) {
            this.appliedPageSize = dataset.paging.pageSize > 0 ? dataset.paging.pageSize : 0;

            return;
        }

        const wanted = Math.min(Math.max(Math.trunc(raw), 1), MAX_PAGE_SIZE);

        if (wanted === this.appliedPageSize) {
            return;
        }

        const previous = this.appliedPageSize;

        this.appliedPageSize = wanted;
        dataset.paging.setPageSize(wanted);

        if (previous > 0) {
            dataset.paging.reset();
        }

        dataset.refresh();
    }

    /**
     * Fetch the window the component is showing.
     *
     * `setFilter` records, `refresh()` fetches, and the two are one round
     * trip — never two refreshes in a row, because a second in flight is
     * dropped (measured, `pcf-data-table`). Guarded on the window changing,
     * because the component reports its range from an effect that runs on
     * every mount, and a control that re-fetched on each would loop through
     * the `updateView` the refresh itself triggers.
     *
     * Called from an effect, never from `updateView`.
     */
    private applyRange(dataset: DataSet, start: Column | undefined, end: Column | undefined, first: Wall, last: Wall): void {
        const filtering = dataset.filtering;

        if (!start || !filtering || typeof filtering.setFilter !== 'function') {
            return;
        }

        const key = `${dayKey(first)}|${dayKey(last)}`;

        if (key === this.appliedRange) {
            return;
        }

        this.appliedRange = key;
        filtering.setFilter(windowFilter(start.name, end?.name ?? null, first, last) as unknown as ComponentFramework.PropertyHelper.DataSetApi.FilterExpression);
        dataset.paging.reset();
        dataset.refresh();
    }

    /**
     * Drop the overrides the data has caught up with: the record now reports
     * the days this control asked for — **both** of them — or has left the
     * view, which is what a window filter does to an event dragged out of
     * the month.
     *
     * Both, because a resize moves the end alone: the start day already
     * agrees on the very next pass, and an override retired on the start
     * would snap the bar back to its old length until the refresh landed.
     * An unasked `updateView` after `save()` still carries the old value
     * (measured, `pcf-kanban-board`), so retiring against data is the only
     * honest rule.
     *
     * **To the minute for a time, by the day for a whole day** (0.3.0). An
     * hour grid moves 9:00 to 10:00 without changing the day, and a rule
     * comparing days retired that override on the very next pass — the old
     * value — and the event jumped back until the refresh. A whole-day
     * column is written at midday and read back as a day, so its minutes
     * never agree and only its day can.
     *
     * Reads only. Called from `updateView`, so a mutator here would loop.
     */
    private reconcile(dataset: DataSet, start: Column | undefined, end: Column | undefined, userOffset: (date: Date) => number): void {
        if (this.pending.size === 0 || !start) {
            return;
        }

        for (const [id, wanted] of [...this.pending]) {
            const record = dataset.records[id];

            if (!record) {
                this.pending.delete(id);
                continue;
            }

            const agrees = (actual: Wall | null, want: Wall, allDay: boolean): boolean =>
                actual !== null && (allDay ? dayKey(actual) === dayKey(want) : wallKey(actual) === wallKey(want));
            const actualStart = wallOf(record.getValue(start.name), this.metadata?.startBehavior ?? 'unknown', userOffset);
            const startAgrees = agrees(actualStart, wanted.start, formatOf(start.dataType) === 'date');

            if (!startAgrees) {
                continue;
            }

            if (!end || !wanted.end) {
                this.pending.delete(id);
                continue;
            }

            const actualEnd = wallOf(record.getValue(end.name), this.metadata?.endBehavior ?? 'unknown', userOffset);

            if (agrees(actualEnd, wanted.end, formatOf(end.dataType) === 'date')) {
                this.pending.delete(id);
            }
        }
    }

    /**
     * Every loaded record as a row the component turns into an event, with
     * any pending move applied as a `Date` the reader takes as-is.
     *
     * The raw values are handed over unread: which day they mean depends on
     * metadata the component may not have yet, so the conversion happens
     * there, once per render, against whatever it knows.
     */
    private rows(
        dataset: DataSet,
        start: Column | undefined,
        end: Column | undefined,
        title: Column | undefined,
        color: Column | undefined,
        parent: Column | undefined,
        dependsOn: Column | undefined,
    ): Row[] {
        if (!start || !title) {
            return [];
        }

        const built: Row[] = [];

        for (const id of dataset.sortedRecordIds ?? []) {
            const record = dataset.records[id];

            if (!record) {
                continue;
            }

            const override = this.pending.get(id);

            built.push({
                id,
                title: record.getFormattedValue(title.name),
                start: override ? dateForWrite(override.start, false) : record.getValue(start.name),
                end: end ? (override ? (override.end ? dateForWrite(override.end, false) : null) : record.getValue(end.name)) : null,
                colorValue: color ? record.getValue(color.name) : null,
                colorLabel: color ? record.getFormattedValue(color.name) : null,
                parent: parent ? record.getValue(parent.name) : null,
                dependsOn: dependsOn ? record.getValue(dependsOn.name) : null,
            });
        }

        return built;
    }

    /**
     * A function the component can call to read the columns' metadata, or
     * `null` when there is nothing to read — no `utils`, which is canvas.
     *
     * Handed over rather than resolved here: `getEntityMetadata` is
     * asynchronous and `updateView` is not, and `notifyOutputChanged()` does
     * not repaint a control whose outputs did not change. The component holds
     * the answer in state; this control keeps a copy for the writes.
     */
    private metadataLoader(
        context: ComponentFramework.Context<IInputs>,
        dataset: DataSet,
        start: Column | undefined,
        end: Column | undefined,
        color: Column | undefined,
    ): (() => Promise<Metadata>) | null {
        if (!start || typeof context.utils?.getEntityMetadata !== 'function') {
            return null;
        }

        const entity = dataset.getTargetEntityType();
        const columns = [start.name, end?.name, color?.name].filter((name): name is string => typeof name === 'string');

        /*
         * **The executor is not ceremony.** A host can publish this method and
         * refuse to run it *synchronously* — canvas answers
         * `getEntityMetadata: Method not implemented.` from the call itself,
         * measured on a real canvas app 2026-09-21 against `pcf-data-table`.
         *
         * A synchronous throw is not a rejected promise: it never reaches the
         * `.catch` below, it escapes this loader, it escapes the effect that
         * calls it, and the studio replaces the whole calendar with *Error
         * loading control*. The `typeof … === 'function'` guard above passes,
         * because the method genuinely exists — existing is not working.
         *
         * A throw inside the executor rejects instead of propagating, which is
         * what the chain here was already written for.
         */
        return (): Promise<Metadata> =>
            new Promise<unknown>((resolve) => resolve(context.utils.getEntityMetadata(entity, columns)))
                .then((metadata: unknown) => {
                    const attributes = (metadata as { Attributes?: { get?: (name: string) => unknown } } | null)?.Attributes;
                    const node = (name: string | undefined): unknown =>
                        name && attributes && typeof attributes.get === 'function' ? attributes.get(name) : undefined;

                    const result: Metadata = {
                        startBehavior: behaviorOf(node(start.name)),
                        endBehavior: behaviorOf(node(end?.name)),
                        colors: optionColors(node(color?.name)),
                    };

                    this.metadata = result;

                    return result;
                })
                .catch((error: unknown) => {
                    console.warn(`CalendarView: could not read metadata for ${entity}. Dates are placed by their shape.`, error);

                    return { startBehavior: 'unknown' as Behavior, endBehavior: 'unknown' as Behavior, colors: new Map<number, string>() };
                });
    }

    /**
     * A function the component can call for the user's working day, or
     * `null` where there is nobody to ask — no Web API, a canvas app.
     *
     * `usersettings` through `webAPI`, one row by the user's id: measured
     * 2026-10-04 (SPEC.md H5) — 163–254 ms, `workdaystarttime` `"08:00"`
     * and `workdaystoptime` `"17:00"` as strings. Any refusal or odd value
     * resolves to 08:00–17:00 rather than failing: the working day decides
     * where the grid opens and what is shaded, nothing more. Inside an
     * executor for the reason `metadataLoader` gives — a host that throws
     * from the call rather than rejecting.
     */
    private workHoursLoader(context: ComponentFramework.Context<IInputs>): (() => Promise<{ start: number; end: number }>) | null {
        const api = context.webAPI;
        const id = bareGuid((context.userSettings as { userId?: unknown } | undefined)?.userId);

        if (typeof api?.retrieveMultipleRecords !== 'function' || id === null || !modelDrivenHost(context)) {
            return null;
        }

        return (): Promise<{ start: number; end: number }> =>
            new Promise<ComponentFramework.WebApi.RetrieveMultipleResponse>((resolve) =>
                resolve(api.retrieveMultipleRecords('usersettings', `?$select=workdaystarttime,workdaystoptime&$filter=systemuserid eq ${id}`)),
            )
                .then((result) => workHoursOf(result.entities[0]))
                .catch(() => DEFAULT_WORK_HOURS);
    }

    /** The day the user chose, as an output a canvas app can filter on. */
    private selectDay(day: Wall): void {
        const key = dayKey(day);

        if (key === this.selectedDate) {
            return;
        }

        this.selectedDate = key;
        this.notifyOutputChanged();
    }

    /**
     * Move an event's ends, optimistically — by minutes since 0.3.0, a day
     * being 1,440 of them.
     *
     * A move is both ends by the same amount; a resize is one end and `0` for
     * the other, and writes only the column that moved. The month, week and
     * timeline move by whole days, which go through `shiftDays` exactly as
     * before; the hour grid moves by its step, through `shiftMinutes`. An end that was
     * empty and is resized is given one, measured from the start — the
     * user dragged the right edge of a one-day bar, and that is what it
     * means. An end resized to before its start is refused here as well as
     * clamped in the component.
     *
     * The override goes in and the output is notified *before* the write is
     * sent; the `.catch()` takes the override back out.
     *
     * **No `refresh()` afterwards, since 0.2.4.** One ran from `finally`
     * through 0.2.3, and a refresh starts the view again at its first page —
     * so every event **Load more** had brought in vanished on each move, as
     * `pcf-kanban-board` found on a form (2026-09-29, its 0.4.1). A landed
     * move is on screen through the override, which retires at the next fetch
     * that agrees; a refused one changes no output, so no render comes — the
     * component puts it back from the outcome this resolves with.
     */
    private adjustEvent(
        context: ComponentFramework.Context<IInputs>,
        dataset: DataSet,
        recordId: string,
        startMinutes: number,
        endMinutes: number,
    ): Promise<MoveOutcome> {
        const start = this.roleColumn(dataset, ROLES.start);
        const end = this.roleColumn(dataset, ROLES.end);
        const title = this.roleColumn(dataset, ROLES.title);
        const record = dataset.records[recordId];

        if (!start || !record || (startMinutes === 0 && endMinutes === 0) || !this.canWrite(context, dataset)) {
            return Promise.resolve(NOT_SENT);
        }

        // A resize needs an end column to write; without one the timeline never offers it.
        if (startMinutes !== endMinutes && !end) {
            return Promise.resolve(NOT_SENT);
        }

        const userOffset = userOffsetOf(context, this.offsetByDay);
        const startBehavior = this.metadata?.startBehavior ?? 'unknown';
        const endBehavior = this.metadata?.endBehavior ?? 'unknown';
        const current = this.pending.get(recordId);
        const fromStart = current?.start ?? wallOf(record.getValue(start.name), startBehavior, userOffset);

        if (!fromStart) {
            return Promise.resolve(NOT_SENT);
        }

        const fromEnd = current ? current.end : end ? wallOf(record.getValue(end.name), endBehavior, userOffset) : null;
        const shift = (wall: Wall, minutes: number): Wall =>
            minutes % DAY === 0 ? shiftDays(wall, minutes / DAY) : shiftMinutes(wall, minutes);
        const toStart = shift(fromStart, startMinutes);
        // A move of an event with no end leaves it with none; only a resize gives it one, measured from its start.
        const toEnd = endMinutes === 0 || (fromEnd === null && startMinutes === endMinutes)
            ? fromEnd
            : shift(fromEnd ?? fromStart, endMinutes);

        // To the minute: an hour grid can drag an end above its start without leaving the day.
        if (toEnd && compareWall(toEnd, toStart) < 0) {
            return Promise.resolve(NOT_SENT);
        }

        const startAllDay = formatOf(start.dataType) === 'date';
        const endAllDay = end ? formatOf(end.dataType) === 'date' : false;

        const label = title ? record.getFormattedValue(title.name) : recordId;

        this.pending.set(recordId, { start: toStart, end: toEnd });
        this.moving.add(recordId);
        this.moveError = null;
        this.movedRecordId = recordId;
        this.selectedDate = dayKey(toStart);
        this.notifyOutputChanged();

        const writes: { column: string; wall: Wall; behavior: Behavior; allDay: boolean }[] = [];

        if (startMinutes !== 0) {
            writes.push({ column: start.name, wall: toStart, behavior: startBehavior, allDay: startAllDay });
        }

        if (end && toEnd && endMinutes !== 0) {
            writes.push({ column: end.name, wall: toEnd, behavior: endBehavior, allDay: endAllDay });
        }

        return this.write(context, dataset, record, recordId, writes, userOffset)
            .then(
                (): MoveOutcome => ({ ok: true, message: null }),
                (error: unknown): MoveOutcome => {
                    this.pending.delete(recordId);
                    this.moveError = `${context.resources
                        .getString('CalendarView_MoveFailed')
                        .replace('{0}', label)} ${this.describe(error)}`;
                    this.notifyOutputChanged();

                    return { ok: false, message: this.moveError };
                },
            )
            .finally(() => {
                this.moving.delete(recordId);
            });
    }

    /**
     * The write itself, by whichever route this record allows.
     *
     * **Two routes, chosen per record.** `record.isEditable(column)` on the
     * first column written decides: `true` and every column goes through
     * `setValue` + one `save()`; `false`, or no write half at all, and the
     * whole change goes through one `webAPI.updateRecord` with the values
     * spelled the Web API's way. Never half and half — an end column written
     * by one route and a start by the other is two round trips that can
     * disagree. A resize writes one column, so the one column decides.
     *
     * `Promise.resolve().then(...)` rather than chaining off `setValue`,
     * which returns `undefined`.
     */
    private write(
        context: ComponentFramework.Context<IInputs>,
        dataset: DataSet,
        record: unknown,
        recordId: string,
        writes: { column: string; wall: Wall; behavior: Behavior; allDay: boolean }[],
        userOffset: (date: Date) => number,
    ): Promise<unknown> {
        const editable = editableRecord(record);
        const api = context.webAPI;
        const viaApi = (): Promise<unknown> => {
            if (typeof api?.updateRecord !== 'function') {
                return Promise.reject(new Error(context.resources.getString('CalendarView_ReadOnly')));
            }

            const body: Record<string, string> = {};

            for (const entry of writes) {
                body[entry.column] = valueForApi(entry.wall, entry.behavior, entry.allDay, userOffset);
            }

            return api.updateRecord(dataset.getTargetEntityType(), recordId, body);
        };

        if (!editable) {
            return viaApi();
        }

        return Promise.resolve()
            .then(() => editable.isEditable(writes[0].column))
            .then((allowed) => {
                if (allowed !== true) {
                    return viaApi();
                }

                for (const entry of writes) {
                    editable.setValue(entry.column, dateForWrite(entry.wall, entry.allDay));
                }

                return editable.save();
            });
    }

    /**
     * Open the quick create form for a new event on a day — or, from the
     * hour grid, at a time with an end — and report the row it made.
     *
     * The day goes as a **form parameter** — the second argument, typed
     * `{ [key: string]: string }` — which is how a quick create arrives with
     * a column already set. `createFromEntity` seeds the parent so the row
     * lands in this subgrid. A dismissed form resolves
     * `{ savedEntityReference: null }`, so every read below is optional.
     *
     * **A slot sends both columns, as `yyyy-MM-ddTHH:mm:00`** (0.3.0):
     * measured on the quick create, a second date parameter in one call is
     * honoured, and that spelling is read as the user's wall clock whatever
     * the user's patterns (SPEC.md H3). The day's **+** keeps the short
     * date it has always sent; the end is only sent where the role is bound.
     */
    private createEvent(context: ComponentFramework.Context<IInputs>, dataset: DataSet, day: Wall, endAt: Wall | null): void {
        const open = formOpener(context);
        const start = this.roleColumn(dataset, ROLES.start);
        const end = this.roleColumn(dataset, ROLES.end);
        const names = (context.userSettings as { dateFormattingInfo?: IProps['names'] } | undefined)?.dateFormattingInfo;

        if (!open || !start) {
            return;
        }

        this.selectDay(day);

        const parameters: Record<string, string> = endAt
            ? { [start.name]: formParameterTime(day) }
            : { [start.name]: formParameterDay(day, names) };

        if (endAt && end) {
            parameters[end.name] = formParameterTime(endAt);
        }

        const parent = parentReference(context);
        const options: Record<string, unknown> = {
            entityName: dataset.getTargetEntityType(),
            useQuickCreateForm: true,
        };

        if (parent) {
            options.createFromEntity = { entityType: parent.entityType, id: parent.id };
        }

        void Promise.resolve()
            .then(() => open(options, parameters))
            .then((result) => {
                const saved = (result as { savedEntityReference?: { id?: unknown }[] | null } | undefined)
                    ?.savedEntityReference;
                const id = bareGuid(saved?.[0]?.id);

                if (id === null) {
                    return;
                }

                this.createdRecordId = id;
                this.following = { id, askedAt: -1, asks: 0 };
                this.notifyOutputChanged();
                dataset.refresh();
            })
            .catch((error: unknown) => {
                console.warn('[CalendarView] create failed', error);
            });
    }

    /**
     * Keep loading pages until the record the quick create made is on screen.
     *
     * A create ends with a refresh, and a refresh starts the view at its first
     * page — so on a subgrid of four rows a week, the event just saved was
     * not drawn until **Load more** was pressed (the form walkthrough's W5,
     * 2026-10-05). Asked from `updateView`, which is where the pages arrive:
     * one `loadNextPage()` per pass that has more rows than the last asked
     * at, never while loading, at most ten, and done as soon as the record is
     * loaded or there is nothing more to load. `loadNextPage()` with no
     * argument accumulates (measured), so nothing already loaded is lost.
     */
    private followCreated(dataset: DataSet): void {
        const follow = this.following;

        if (!follow) {
            return;
        }

        const loaded = (dataset.sortedRecordIds ?? []).map((id) => id.toLowerCase());

        if (loaded.includes(follow.id) || follow.asks >= 10) {
            this.following = null;

            return;
        }

        if (dataset.loading || !dataset.paging.hasNextPage || loaded.length <= follow.askedAt) {
            return;
        }

        follow.askedAt = loaded.length;
        follow.asks += 1;
        dataset.paging.loadNextPage();
    }

    /** A rejected platform call is not reliably an `Error`; take a message where there is one. */
    private describe(error: unknown): string {
        if (typeof error === 'object' && error !== null && 'message' in error) {
            return String((error as { message: unknown }).message);
        }

        return String(error);
    }

    /** `loadNextPage()` with **no argument**, so `sortedRecordIds` accumulates and the month fills in. */
    private loadMore(dataset: DataSet): void {
        if (!dataset.paging.hasNextPage) {
            return;
        }

        dataset.paging.loadNextPage();
    }

    /** Notify before opening, so the output is observable even where `openDatasetItem` does nothing. */
    private openRecord(dataset: DataSet, id: string): void {
        const record = dataset.records[id];

        if (!record) {
            return;
        }

        this.openedRecordId = id;
        this.notifyOutputChanged();
        dataset.openDatasetItem(record.getNamedReference());
    }
}
