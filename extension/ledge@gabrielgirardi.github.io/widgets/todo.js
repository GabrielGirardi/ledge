import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Pango from 'gi://Pango';
import St from 'gi://St';

import {gettext as _} from 'resource:///org/gnome/shell/extensions/extension.js';

import {AccountTasks} from '../accountTasks.js';
import {formatTime, timeLocale} from '../locale.js';
import {daysFromToday, parseReminder} from '../reminders.js';
import {cardShell} from './card.js';
import {VERTICAL} from '../compat.js';

const MAX_LENGTH = 200;

/**
 * "15:00" today, "Tomorrow 09:00", or the date for any other day. With
 * `dateOnly`, the day alone: "Today" or the date.
 */
function whenLabel(at, dateOnly = false) {
    const date = new Date(at);
    const time = dateOnly ? '' : formatTime(date);
    switch (daysFromToday(at)) {
    case 0:
        return dateOnly ? _('Today') : time;
    case 1:
        if (dateOnly)
            return _('Tomorrow');
        /* Translators: a reminder time on the next day, e.g. "Tomorrow 09:00" */
        return _('Tomorrow %s').format(time);
    default:
        return `${date.toLocaleDateString(timeLocale(), {day: 'numeric', month: 'numeric'})} ${time}`.trim();
    }
}

/**
 * A scroll view whose minimum height is its natural height (which the theme
 * caps with max-height). When the panel is taller than the screen, GNOME 46
 * lays the panel's content out at minimum heights, and a plain scroll view's
 * minimum is next to nothing: the list got squeezed to a row or two. With
 * this, the panel scrolls instead.
 */
const UnsqueezableScrollView = GObject.registerClass(
class UnsqueezableScrollView extends St.ScrollView {
    vfunc_get_preferred_height(forWidth) {
        const [, natural] = super.vfunc_get_preferred_height(forWidth);
        return [natural, natural];
    }
});

class TaskRow {
    constructor(item, {onToggle, onRemove}) {
        this.actor = new St.BoxLayout({style_class: 'ledge-todo-row', reactive: true, track_hover: true});

        this._check = new St.Button({
            style_class: 'ledge-todo-check',
            can_focus: true,
            y_align: Clutter.ActorAlign.CENTER,
            child: new St.Icon({icon_name: 'object-select-symbolic', style_class: 'ledge-todo-check-icon'}),
        });
        this._check.connect('clicked', () => onToggle(item.id));

        this._label = new St.Label({style_class: 'ledge-todo-text', x_expand: true, y_align: Clutter.ActorAlign.CENTER});
        this._label.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        this._time = new St.Label({style_class: 'ledge-todo-time', y_align: Clutter.ActorAlign.CENTER});

        this._remove = new St.Button({
            style_class: 'ledge-todo-remove',
            can_focus: true,
            y_align: Clutter.ActorAlign.CENTER,
            child: new St.Icon({icon_name: 'user-trash-symbolic'}),
            accessible_name: _('Delete task'),
        });
        this._remove.connect('clicked', () => onRemove(item.id));

        const syncRemove = () => {
            this._remove.opacity = this.actor.hover || this._remove.has_key_focus() ? 255 : 0;
        };
        this.actor.connect('notify::hover', syncRemove);
        this._remove.connect('key-focus-in', syncRemove);
        this._remove.connect('key-focus-out', syncRemove);
        syncRemove();

        this.actor.add_child(this._check);
        this.actor.add_child(this._label);
        this.actor.add_child(this._time);
        this.actor.add_child(this._remove);
        this.update(item);
    }

    setIndex(index) {
        this._check.name = `ledge:todo-check:${index}`;
        this._remove.name = `ledge:todo-trash:${index}`;
        this._label.name = `ledge:todo-text:${index}`;
        this._time.name = `ledge:todo-time:${index}`;
    }

    /**
     * `item` is a task of the card's own, or one from a task list (it has a
     * `list` name). Those are only ticked off here, never deleted.
     */
    update(item) {
        const escaped = GLib.markup_escape_text(item.text, -1);
        this._label.clutter_text.set_markup(item.done ? `<s>${escaped}</s>` : escaped);
        if (item.done) {
            this.actor.add_style_pseudo_class('checked');
            this._check.add_style_pseudo_class('checked');
        } else {
            this.actor.remove_style_pseudo_class('checked');
            this._check.remove_style_pseudo_class('checked');
        }
        this._check.accessible_name = item.done ? _('Mark as not done') : _('Mark as done');
        this._remove.visible = !item.list;
        if (item.list)
            this._updateListTask(item);
        else
            this._updateOwnTask(item);
    }

    _updateOwnTask(item) {
        this._showTime(item.at && !item.done ? whenLabel(item.at) : null, item.notified);
    }

    _updateListTask(item) {
        // A date alone is late from the next day; a time, from that time.
        const late = item.due !== null &&
            (item.dateOnly ? daysFromToday(item.due) < 0 : item.due <= Date.now());
        const label = item.due === null || item.done ? null : whenLabel(item.due, item.dateOnly);
        this._showTime(label, late);
    }

    _showTime(label, late) {
        this._time.visible = Boolean(label);
        if (!label)
            return;
        this._time.text = label;
        if (late)
            this._time.add_style_pseudo_class('due');
        else
            this._time.remove_style_pseudo_class('due');
    }
}

export class TodoWidget {
    /**
     * Renders `model`, a TodoModel that outlives the card, and the tasks of
     * the user's task lists, unless the `account-tasks` setting is off.
     */
    constructor(model, settings) {
        this.actor = cardShell('checkbox-checked-symbolic', _('To-do').toUpperCase());

        // Same picking fix as the panel's scroll view: clip on the scroll
        // view's allocation, not on the narrower page GNOME 46 reports.
        this._list = new St.BoxLayout({...VERTICAL, style_class: 'ledge-todo-list', clip_to_view: false});
        this._scroll = new UnsqueezableScrollView({
            style_class: 'ledge-todo-scroll vfade',
            name: 'ledge:todo-scroll',
            clip_to_allocation: true,
            hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.EXTERNAL,
            x_expand: true,
        });
        this._scroll.child = this._list;
        this.actor.add_child(this._scroll);

        this._entry = new St.Entry({
            style_class: 'ledge-todo-entry',
            hint_text: _('Add a task, e.g. Call Ana 15:00'),
            can_focus: true,
            x_expand: true,
            primary_icon: new St.Icon({icon_name: 'list-add-symbolic', style_class: 'ledge-todo-entry-icon'}),
            name: 'ledge:todo-entry',
        });
        this._entry.clutter_text.max_length = MAX_LENGTH;
        this._entry.clutter_text.connect('activate', () => this._add());
        this.actor.add_child(this._entry);

        this._footer = new St.BoxLayout({style_class: 'ledge-todo-footer'});
        this._summary = new St.Label({style_class: 'ledge-card-sub', x_expand: true, y_align: Clutter.ActorAlign.CENTER});
        this._clear = new St.Button({style_class: 'ledge-link-button', label: _('Clear completed'), can_focus: true, name: 'ledge:todo-clear'});
        this._clear.connect('clicked', () => {
            this._model.clearDone();
            this._accounts?.refresh();
        });
        this._footer.add_child(this._summary);
        this._footer.add_child(this._clear);
        this.actor.add_child(this._footer);

        this._model = model;
        this._rows = new Map();
        this._unsubscribe = model.subscribe(() => this._sync());

        this._settings = settings;
        this._accounts = null;
        this._settingId = settings.connect('changed::account-tasks', () => this._syncAccounts());
        this._syncAccounts();
        this._sync();
    }

    _syncAccounts() {
        const wanted = this._settings.get_boolean('account-tasks');
        if (wanted && !this._accounts) {
            this._accounts = new AccountTasks(() => this._sync());
        } else if (!wanted && this._accounts) {
            this._accounts.destroy();
            this._accounts = null;
            this._sync();
        }
    }

    /**
     * On opening: reminder labels say "Tomorrow" only until midnight, and
     * tasks ticked off in a task list leave the card.
     */
    refresh() {
        this._accounts?.refresh();
        this._sync();
    }

    _toggle(id) {
        const listTask = this._accounts?.items.find(item => item.id === id);
        if (listTask)
            this._accounts.setDone(id, !listTask.done);
        else
            this._model.toggle(id);
    }

    _add() {
        const {text, at} = parseReminder(this._entry.text);
        if (!text)
            return;
        this._entry.text = '';
        this._model.add(text, at);
        // Show the new task, which lands at the end of the list.
        GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
            const adjustment = this._scroll.vadjustment;
            adjustment.value = adjustment.upper - adjustment.page_size;
            return GLib.SOURCE_REMOVE;
        });
    }

    /**
     * Updates rows in place, in creation order. A finished task stays where
     * it is: moving it would put a different task under the pointer, and the
     * next click would toggle that one instead.
     */
    _sync() {
        const items = [...this._model.items, ...this._accounts?.items ?? []];
        const ids = new Set(items.map(i => i.id));
        for (const [id, row] of this._rows) {
            if (!ids.has(id)) {
                row.actor.destroy();
                this._rows.delete(id);
            }
        }
        items.forEach((item, index) => {
            let row = this._rows.get(item.id);
            if (!row) {
                row = new TaskRow(item, {
                    onToggle: id => this._toggle(id),
                    onRemove: id => this._model.remove(id),
                });
                this._rows.set(item.id, row);
            }
            row.update(item);
            row.setIndex(index);
            if (this._list.get_child_at_index(index) !== row.actor) {
                if (row.actor.get_parent())
                    this._list.set_child_at_index(row.actor, index);
                else
                    this._list.insert_child_at_index(row.actor, index);
            }
        });

        const done = items.filter(i => i.done).length;
        const total = items.length;
        this._scroll.visible = total > 0;
        this._footer.visible = total > 0;
        this._clear.visible = done > 0;
        if (total > 0 && done === total)
            this._summary.text = _('All done');
        else
            /* Translators: tasks finished out of all tasks, e.g. "2 of 5 done" */
            this._summary.text = _('%d of %d done').format(done, total);
    }

    destroy() {
        this._unsubscribe();
        this._settings.disconnect(this._settingId);
        this._accounts?.destroy();
        this.actor.destroy();
    }
}
