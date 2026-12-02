"""Seeds and reads the test shell's own task list through Evolution Data Server.

Run it on the test shell's bus, with its XDG dirs: it never sees real tasks.

    task_lists.py available          exit 0 when the ECal bindings are installed
    task_lists.py seed JSON          replace every task with [[summary, days from today or null, done], ...]
    task_lists.py status SUMMARY     print COMPLETED, OPEN, or MISSING
"""
import json
import sys
import uuid

import gi

try:
    gi.require_version("ECal", "2.0")
    gi.require_version("EDataServer", "1.2")
    gi.require_version("ICalGLib", "3.0")
    from gi.repository import ECal, EDataServer, ICalGLib
except (ImportError, ValueError):
    sys.exit(1)


def client():
    registry = EDataServer.SourceRegistry.new_sync(None)
    source = registry.ref_builtin_task_list()
    return ECal.Client.connect_sync(source, ECal.ClientSourceType.TASKS, 30, None)


def all_tasks(c):
    return c.get_object_list_as_comps_sync("#t", None)[1]


def seed(tasks):
    c = client()
    for comp in all_tasks(c):
        c.remove_object_sync(comp.get_uid(), None, ECal.ObjModType.ALL, ECal.OperationFlags.NONE, None)
    for summary, days, done in tasks:
        comp = ECal.Component.new()
        comp.set_new_vtype(ECal.ComponentVType.TODO)
        comp.set_uid(str(uuid.uuid4()))
        comp.set_summary(ECal.ComponentText.new(summary, None))
        if days is not None:
            due = ICalGLib.Time.new_today()
            due.adjust(days, 0, 0, 0)
            comp.set_due(ECal.ComponentDateTime.new(due, None))
        if done:
            comp.set_status(ICalGLib.PropertyStatus.COMPLETED)
        c.create_object_sync(comp.get_icalcomponent(), ECal.OperationFlags.NONE, None)


def status(summary):
    for comp in all_tasks(client()):
        if comp.get_summary().get_value() == summary:
            return "COMPLETED" if comp.get_status() == ICalGLib.PropertyStatus.COMPLETED else "OPEN"
    return "MISSING"


if __name__ == "__main__":
    command = sys.argv[1]
    if command == "seed":
        seed(json.loads(sys.argv[2]))
    elif command == "status":
        print(status(sys.argv[2]))
