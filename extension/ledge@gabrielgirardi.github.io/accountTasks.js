// Tasks kept by Evolution Data Server: the task lists of GNOME Online Accounts
// (Google, Nextcloud, Microsoft), GNOME's To Do app, and Evolution. Imports
// nothing from GNOME Shell, so the unit tests can run it.
//
// The ECal bindings are optional: Ubuntu and Zorin ship them in a separate
// package, gir1.2-ecal-2.0. Without them, `available` is false and the To-do
// card shows only its own tasks.

import GLib from 'gi://GLib';
import Gio from 'gi://Gio';

const DAY_MS = 24 * 60 * 60 * 1000;
const NOT_COMPLETED = '(not (is-completed?))';
const CONNECT_TIMEOUT_S = 30;

let libs;

/** The ECal, EDataServer and ICalGLib bindings, or null when not installed. */
export async function loadTaskLibraries() {
    if (libs !== undefined)
        return libs;
    try {
        const [ECal, EDataServer, ICalGLib] = (await Promise.all([
            import('gi://ECal?version=2.0'),
            import('gi://EDataServer?version=1.2'),
            import('gi://ICalGLib?version=3.0'),
        ])).map(module => module.default);
        Gio._promisify(EDataServer.SourceRegistry, 'new', 'new_finish');
        Gio._promisify(ECal.Client, 'connect', 'connect_finish');
        for (const method of ['get_object_list_as_comps', 'get_view', 'get_timezone', 'modify_object'])
            Gio._promisify(ECal.Client.prototype, method, `${method}_finish`);
        libs = {ECal, EDataServer, ICalGLib};
    } catch {
        libs = null;
    }
    return libs;
}

/**
 * The tasks worth showing today, in the order to show them: overdue first,
 * then due today, then the ones with no date. Tasks due later, or with no
 * due date but a start date to come, stay out.
 *
 * @param {Array<{due: ?number, start: ?number}>} tasks `due` and `start` are
 *   the start of the day or an exact time, in milliseconds since the epoch,
 *   or null
 */
export function tasksForToday(tasks, now = new Date()) {
    const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1).getTime();
    const rank = t => (t.due === null ? 1 : 0);
    return tasks
        .filter(t => (t.due === null ? (t.start ?? 0) < tomorrow : t.due < tomorrow))
        .sort((a, b) => rank(a) - rank(b) || (a.due ?? 0) - (b.due ?? 0));
}

/**
 * An ICalGLib.Time as milliseconds since the epoch: local midnight for a
 * date. `zone` is the ICalGLib.Timezone its TZID names, if any.
 */
function toMs(time, zone) {
    if (time.is_date())
        return new Date(time.get_year(), time.get_month() - 1, time.get_day()).getTime();
    if (time.is_utc())
        return time.as_timet_with_zone(null) * 1000;
    if (zone)
        return time.as_timet_with_zone(zone) * 1000;
    // A floating time is local time.
    return new Date(time.get_year(), time.get_month() - 1, time.get_day(),
        time.get_hour(), time.get_minute(), time.get_second()).getTime();
}

/**
 * Follows every enabled task list and keeps `items`, the tasks to show today,
 * up to date. `onChange()` is called after every change.
 */
export class AccountTasks {
    constructor(onChange) {
        this.items = [];
        // null until the bindings have been looked for.
        this.available = null;
        this._onChange = onChange;
        this._lists = new Map();
        // Tasks checked or unchecked here stay where they are, as they were
        // left, until the panel opens again: otherwise the rows below would
        // jump under the pointer. id -> {task, done, before, request}
        this._pinned = new Map();
        this._cancellable = new Gio.Cancellable();
        this._registrySignals = [];
        this._start().catch(e => this._log(e));
    }

    async _start() {
        const found = await loadTaskLibraries();
        if (this._cancellable.is_cancelled())
            return;
        this.available = Boolean(found);
        if (!found) {
            this._onChange();
            return;
        }
        this._libs = found;
        this._registry = await found.EDataServer.SourceRegistry.new(this._cancellable);
        if (this._cancellable.is_cancelled())
            return;
        for (const signal of ['source-added', 'source-removed', 'source-enabled', 'source-disabled'])
            this._registrySignals.push(this._registry.connect(signal, () => this._syncLists()));
        this._syncLists();
    }

    /** Opens the lists newly enabled and closes the ones gone. */
    _syncLists() {
        const {EDataServer} = this._libs;
        const enabled = this._registry.list_enabled(EDataServer.SOURCE_EXTENSION_TASK_LIST);
        const uids = new Set(enabled.map(source => source.get_uid()));
        for (const [uid, list] of this._lists) {
            if (!uids.has(uid)) {
                this._close(list);
                this._lists.delete(uid);
            }
        }
        for (const source of enabled) {
            if (!this._lists.has(source.get_uid())) {
                const list = {source, tasks: [], view: null, viewSignals: [], zones: new Map()};
                this._lists.set(source.get_uid(), list);
                this._open(list).catch(e => this._log(e, source));
            }
        }
        this._publish();
    }

    async _open(list) {
        const {ECal} = this._libs;
        list.client = await ECal.Client.connect(list.source, ECal.ClientSourceType.TASKS,
            CONNECT_TIMEOUT_S, this._cancellable);
        if (!this._isOpen(list))
            return;
        const result = await list.client.get_view(NOT_COMPLETED, this._cancellable);
        const view = Array.isArray(result) ? result[0] : result;
        if (!this._isOpen(list)) {
            view.stop();
            return;
        }
        list.view = view;
        for (const signal of ['objects-added', 'objects-modified', 'objects-removed'])
            list.viewSignals.push(view.connect(signal, () => this._reload(list).catch(e => this._log(e, list.source))));
        view.start();
        await this._reload(list);
    }

    _isOpen(list) {
        return !this._cancellable.is_cancelled() && this._lists.get(list.source.get_uid()) === list;
    }

    /** Reads the list's open tasks again; a view says what changed, not what is left. */
    async _reload(list) {
        const {ICalGLib} = this._libs;
        const generation = list.generation = (list.generation ?? 0) + 1;
        // [comps] when there are tasks, but [false, []] when there are none.
        const result = await list.client.get_object_list_as_comps(NOT_COMPLETED, this._cancellable);
        const comps = (result.find(Array.isArray) ?? []).filter(comp =>
            comp.get_status() !== ICalGLib.PropertyStatus.CANCELLED &&
            // A repeating task is due again and again; its due date says
            // little, and checking it off here would end the whole series.
            !comp.has_recurrences());
        const tasks = [];
        for (const comp of comps) {
            const text = comp.get_summary()?.get_value()?.replace(/\s+/g, ' ').trim();
            if (!text)
                continue;
            const due = comp.get_due();
            const start = comp.get_dtstart();
            tasks.push({
                id: `${list.source.get_uid()}\u0000${comp.get_uid()}`,
                text,
                // eslint-disable-next-line no-await-in-loop
                due: due?.get_value() ? toMs(due.get_value(), await this._zone(list, due)) : null,
                // eslint-disable-next-line no-await-in-loop
                start: start?.get_value() ? toMs(start.get_value(), await this._zone(list, start)) : null,
                dateOnly: due?.get_value()?.is_date() ?? false,
                list: list.source.get_display_name(),
                comp,
                client: list.client,
            });
        }
        if (!this._isOpen(list) || generation !== list.generation)
            return;
        list.tasks = tasks;
        this._publish();
    }

    /** The time zone an ECal.ComponentDateTime names, looked up once per list. */
    async _zone(list, dateTime) {
        const tzid = dateTime.get_tzid();
        if (!tzid || dateTime.get_value().is_date() || dateTime.get_value().is_utc())
            return null;
        if (!list.zones.has(tzid)) {
            const {ICalGLib} = this._libs;
            let zone = null;
            try {
                const result = await list.client.get_timezone(tzid, this._cancellable);
                zone = Array.isArray(result) ? result.find(z => z instanceof ICalGLib.Timezone) : result;
            } catch (e) {
                if (this._cancellable.is_cancelled())
                    throw e;
            }
            zone ??= ICalGLib.Timezone.get_builtin_timezone(tzid) ??
                ICalGLib.Timezone.get_builtin_timezone_from_tzid(tzid);
            list.zones.set(tzid, zone ?? null);
        }
        return list.zones.get(tzid);
    }

    _publish() {
        const open = [...this._lists.values()].flatMap(list => list.tasks);
        const today = tasksForToday(open.filter(task => !this._pinned.has(task.id)));
        // A task checked or unchecked here keeps its place: put it back where it was.
        const previous = this.items.map(item => item.id);
        const pinned = [...this._pinned.entries()]
            .sort(([a], [b]) => previous.indexOf(a) - previous.indexOf(b));
        for (const [id, entry] of pinned) {
            const task = {...open.find(t => t.id === id) ?? entry.task, done: entry.done};
            today.splice(Math.min(Math.max(previous.indexOf(id), 0), today.length), 0, task);
        }
        this.items = today.map(task => ({done: false, ...task}));
        this._onChange();
    }

    /** Marks a task done, or not done again, in its own list. */
    async setDone(id, done) {
        const task = this.items.find(item => item.id === id);
        if (!task || task.done === done)
            return;
        const {ECal} = this._libs;
        const comp = task.comp;
        const entry = this._pinned.get(id) ?? {
            task,
            // Unchecking puts back what the task said before, such as 40% done.
            before: {
                status: comp.get_status(),
                percent: comp.get_percent_complete(),
                completed: comp.get_completed(),
            },
            request: 0,
        };
        const request = ++entry.request;
        entry.done = done;
        this._pinned.set(id, entry);
        this._publish();
        // Its list was turned off meanwhile: leave it alone.
        if (![...this._lists.values()].some(list => list.client === task.client))
            return;

        this._mark(comp, done, entry.before);
        try {
            await task.client.modify_object(comp.get_icalcomponent(), ECal.ObjModType.THIS,
                ECal.OperationFlags.NONE, this._cancellable);
        } catch (e) {
            if (this._cancellable.is_cancelled())
                return;
            this._log(e, task.list);
            // Show it as it really is, unless another click has come since.
            if (entry.request === request && this._pinned.get(id) === entry) {
                this._mark(comp, !done, entry.before);
                entry.done = !done;
                this._publish();
            }
        }
    }

    /** Sets `comp` completed, or back to how it was `before`. */
    _mark(comp, done, before) {
        const {ICalGLib} = this._libs;
        if (done) {
            comp.set_status(ICalGLib.PropertyStatus.COMPLETED);
            comp.set_percent_complete(100);
            comp.set_completed(ICalGLib.Time.new_current_with_zone(ICalGLib.Timezone.get_utc_timezone()));
        } else {
            comp.set_status(before.status);
            comp.set_percent_complete(before.percent);
            comp.set_completed(before.completed);
        }
    }

        /** On opening the panel: tasks checked off earlier leave the card. */
    refresh() {
        if (this._pinned.size === 0)
            return;
        this._pinned.clear();
        this._publish();
    }

    /** `where` is a list's source or name. */
    _log(e, where) {
        if (e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
            return;
        const name = typeof where === 'string' ? where : where?.get_display_name();
        where = name ? ` (${name})` : '';
        console.warn(`Ledge: task lists${where}: ${e.message}`);
    }

    _close(list) {
        list.viewSignals.forEach(id => list.view.disconnect(id));
        list.view?.stop();
    }

    destroy() {
        this._cancellable.cancel();
        this._registrySignals.forEach(id => this._registry.disconnect(id));
        this._lists.forEach(list => this._close(list));
        this._lists.clear();
        this._onChange = () => {};
    }
}
