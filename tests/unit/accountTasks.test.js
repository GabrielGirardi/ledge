// Unit tests for accountTasks.js. Run: gjs -m tests/unit/accountTasks.test.js
import System from 'system';

import {tasksForToday} from '../../extension/ledge@gabrielgirardi.github.io/accountTasks.js';

let failures = 0;
const check = (name, actual, expected) => {
    const [a, e] = [JSON.stringify(actual), JSON.stringify(expected)];
    if (a !== e) {
        failures++;
        print(`FAIL ${name}: got ${a}, expected ${e}`);
    } else {
        print(`ok   ${name}`);
    }
};

// 20 Nov 2026, 10:30 local time.
const now = new Date(2026, 10, 20, 10, 30);
const day = (d, hour = 0) => new Date(2026, 10, d, hour).getTime();
const names = tasks => tasksForToday(tasks, now).map(t => t.text);

check('due later is left out',
    names([{text: 'next week', due: day(27)}, {text: 'tomorrow', due: day(21)}]), []);
check('today, overdue, and undated are kept, overdue first, undated last',
    names([
        {text: 'someday', due: null},
        {text: 'today', due: day(20)},
        {text: 'last week', due: day(13)},
        {text: 'today at five', due: day(20, 17)},
    ]),
    ['last week', 'today', 'today at five', 'someday']);
check('the last minute of today is today',
    names([{text: 'late', due: day(20, 23) + 59 * 60000}]), ['late']);
check('undated but starting later is left out',
    names([{text: 'starts tomorrow', due: null, start: day(21)}, {text: 'started', due: null, start: day(19)}]),
    ['started']);
check('undated keep their order', names([{text: 'a', due: null}, {text: 'b', due: null}]), ['a', 'b']);

if (failures)
    System.exit(1);
