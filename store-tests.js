/* Store regression tests (Node, no browser needed).
 *   node store-tests.js
 * Run under other device zones to cover the timezone cases:
 *   TZ=America/Los_Angeles node store-tests.js
 */
'use strict';
const path = require('path');
const mem = {};
global.localStorage = {
  getItem: k => (k in mem ? mem[k] : null),
  setItem: (k, v) => { mem[k] = String(v); },
  removeItem: k => { delete mem[k]; },
};
global.window = globalThis;
require(path.join(__dirname, 'rules.js'));
require(path.join(__dirname, 'store.js'));
const S = window.Store, R = window.Rules;

let pass = 0, fail = 0;
function t(name, fn) {
  try { fn(); pass++; }
  catch (e) { fail++; console.log('FAIL ' + name + '\n     ' + e.message); }
}
function eq(a, b, m) {
  if (JSON.stringify(a) !== JSON.stringify(b)) {
    throw new Error((m || 'expected equal') + ': got ' + JSON.stringify(a) + ', want ' + JSON.stringify(b));
  }
}
function ok(c, m) { if (!c) throw new Error(m || 'expected truthy'); }
function throws(fn, re) {
  try { fn(); } catch (e) { if (!re || re.test(e.message)) return; throw new Error('wrong error: ' + e.message); }
  throw new Error('expected throw');
}
const D = '2026-12-01';
const nums = d => S.eventsForDate(d).map(e => e.eventNumber);

t('eventNumber stays unique after delete + add', () => {
  S.clearAll();
  [10, 20, 30].forEach(m => S.addRemoval(D, m, { tray: 1 }));
  S.deleteRemoval(S.eventsForDate(D)[0].id);
  S.addRemoval(D, 5, { tray: 1 });
  eq(nums(D), [1, 2, 3]);
});
t('eventNumber renumbers after undo', () => {
  S.clearAll();
  [10, 20].forEach(m => S.addRemoval(D, m, { tray: 1 }));
  S.undoLastRemoval(D);
  S.addRemoval(D, 7, { tray: 1 });
  eq(nums(D), [1, 2]);
});
t('undo removes the event that was just added', () => {
  S.clearAll();
  [10, 20, 30].forEach(m => S.addRemoval(D, m, { tray: 1 }));
  S.deleteRemoval(S.eventsForDate(D)[0].id);
  const added = S.addRemoval(D, 5, { tray: 1 });
  S.undoLastRemoval(D);
  ok(!S.eventsForDate(D).some(e => e.id === added.id));
  eq(S.eventsForDate(D).map(e => e.duration), [20, 30]);
});
t('rejects 0, negative, NaN and > 1440 minutes', () => {
  S.clearAll();
  [0, -5, NaN, 1441].forEach(v => throws(() => S.addRemoval(D, v, { tray: 1 }), /Invalid input/));
  const ev = S.addRemoval(D, 30, { tray: 1 });
  throws(() => S.editRemoval(ev.id, 1441), /Invalid input/);
});
t('CSV status matches the app (softened) status', () => {
  S.clearAll();
  S.addRemoval('2026-12-03', 45, { tray: 1 });
  const row = S.exportCSV().split('\n')[1];
  ok(row.endsWith(',IMPERFECT'), row);
});
t('CSV status stays FAILURE for a second red in the window', () => {
  S.clearAll();
  S.addRemoval('2026-12-02', 45, { tray: 1 });
  S.addRemoval('2026-12-03', 45, { tray: 1 });
  const rows = S.exportCSV().split('\n').slice(1);
  ok(rows[1].endsWith(',FAILURE'), rows[1]);
});
t('import rejects bad dates / durations and keeps existing data', () => {
  S.clearAll();
  S.addRemoval(D, 30, { tray: 1 });
  throws(() => S.importJSON(JSON.stringify({ events: [{ date: 'x', duration: 'abc' }] })), /Invalid file/);
  throws(() => S.importJSON(JSON.stringify({ events: [{ date: D }] })), /Invalid file/);
  eq(S.eventsForDate(D).length, 1, 'existing data must survive a failed import');
});
t('import tolerates trayStarts:null', () => {
  S.clearAll();
  S.importJSON(JSON.stringify({ events: [{ date: D, duration: 30, tray: 2 }], settings: { trayStarts: null } }));
  eq(typeof S.state.settings.trayStarts, 'object');
  ok(S.state.settings.trayStarts['2'], 'start inferred from events');
  S.addRemoval('2026-12-02', 10);
});
t('zonedTs: wall-clock in the configured zone, any device zone', () => {
  S.clearAll();
  S.updateSettings({ timezone: 'Asia/Kolkata' });
  eq(new Date(S.zonedTs(D, 12, 0)).toISOString(), '2026-12-01T06:30:00.000Z');
  S.updateSettings({ timezone: 'America/New_York' });
  eq(new Date(S.zonedTs(D, 12, 0)).toISOString(), '2026-12-01T17:00:00.000Z');
  eq(new Date(S.zonedTs('2026-07-01', 12, 0)).toISOString(), '2026-07-01T16:00:00.000Z', 'DST');
});
t('backfilled noon renders as 12:00 in the configured zone', () => {
  S.clearAll();
  S.updateSettings({ timezone: 'Asia/Kolkata' });
  const shown = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit',
  }).format(new Date(S.nowOnDay(D, 0)));
  eq(shown, '12:00');
});

console.log(`store-tests: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
