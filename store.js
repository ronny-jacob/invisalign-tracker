/* ============================================================
 * Store — persistence + raw event source of truth
 * ============================================================
 * localStorage is the single source of truth.
 * Every UI screen reads via store.onChange().
 * No derived state is persisted; everything is recomputable
 * from raw events via rules.js.
 * ============================================================ */

(function (global) {
  'use strict';

  const KEY = 'invisalign-tracker.v1';
  const RULE_VERSION = '1.0.0';

  /* ---- schema ----
   * {
   *   schemaVersion: 1,
   *   ruleVersion: '1.0.0',
   *   events: [
   *     {
   *       id: 'ev_xxx',
   *       date: 'YYYY-MM-DD',         // local date (per timezone)
   *       tray: 5,
   *       eventNumber: 1,             // per-day ordering
   *       duration: 35,               // whole minutes
   *       startTs: null | ms,
   *       endTs: null | ms,
   *       createdTs: ms,
   *       editedTs: null | ms,
   *       editHistory: [
   *         { ts: ms, from: <min>, to: <min> }
   *       ]
   *     }
   *   ],
   *   settings: {
   *     theme: 'system' | 'light' | 'dark',
   *     timezone: 'Asia/Kolkata',     // IANA
   *     currentTray: 5,
   *     totalTrays: 14,
   *     tray1Days: 11,
   *     tray2Days: 11,
   *     trayOnwardDays: 10,
   *     tray6Date: '2026-09-20',
   *     tray6GateDate1: '2026-09-18',
   *     tray6GateDate2: '2026-09-19',
   *     notificationsEnabled: false
   *   }
   * }
   */

  const defaultSettings = () => ({
    theme: 'system',
    timezone: 'Asia/Kolkata',
    currentTray: 1,
    totalTrays: 14,
    tray1Days: 11,
    tray2Days: 11,
    trayOnwardDays: 10,
    // Map of tray number → start date (YYYY-MM-DD).
    // Auto-populated from the first event of each tray on load if empty.
    trayStarts: {},
    tray6Date: '2026-09-20',
    tray6GateDate1: '',
    tray6GateDate2: '',
    // Personal gate (opt-in, default off). The user — or their
    // orthodontist — may define two dates that must both classify
    // as Perfect before advancing to a new tray. Default off; new
    // users won't see any gate UI unless they enable it in Settings.
    gateEnabled: false,
    gateName: 'Personal Gate',
    gateDate1: '',
    gateDate2: '',
    notificationsEnabled: false,
    onboarded: false,        // first-run onboarding flag
    medicalDisclaimerAck: false,
  });

  function emptyState() {
    return {
      schemaVersion: 1,
      ruleVersion: RULE_VERSION,
      events: [],
      settings: defaultSettings(),
    };
  }

  function load() {
    try {
      const raw = localStorage.getItem(KEY);
      if (!raw) return emptyState();
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object') return emptyState();
      parsed.events = Array.isArray(parsed.events) ? parsed.events : [];
      parsed.settings = Object.assign(defaultSettings(), parsed.settings || {});
      if (!parsed.settings.trayStarts || typeof parsed.settings.trayStarts !== 'object') {
        parsed.settings.trayStarts = {};
      }
      // Backfill tray start dates from existing events if missing.
      backfillTrayStarts(parsed);
      // Migration: pre-existing users with events are considered onboarded.
      // The 'onboarded' flag was added later; treat absent as 'already done'.
      if (parsed.settings.onboarded === undefined && parsed.events.length > 0) {
        parsed.settings.onboarded = true;
      }
      return parsed;
    } catch (err) {
      console.warn('Store: failed to load, starting fresh', err);
      return emptyState();
    }
  }

  // For every tray number that has events but no recorded start date,
  // record the earliest event date as the inferred tray start. This is
  // a best-guess: the first logged event of a tray ≈ the day it began.
  function backfillTrayStarts(s) {
    const starts = s.settings.trayStarts;
    const byTray = {};
    for (const e of s.events) {
      const t = e.tray;
      if (!byTray[t] || e.date < byTray[t]) byTray[t] = e.date;
    }
    let changed = false;
    for (const t of Object.keys(byTray)) {
      if (!starts[t]) {
        starts[t] = byTray[t];
        changed = true;
      }
    }
    // Also: if currentTray has no recorded start, default to today so
    // the day-counter is meaningful from the moment of upgrade.
    if (!starts[String(s.settings.currentTray)]) {
      starts[String(s.settings.currentTray)] = todayKey();
      changed = true;
    }
    return changed;
  }

  function save(state) {
    try {
      localStorage.setItem(KEY, JSON.stringify(state));
    } catch (err) {
      console.warn('Store: failed to save', err);
    }
  }

  /* ---- change notification ---- */
  const listeners = new Set();
  function subscribe(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  }
  function emit() {
    for (const fn of listeners) {
      try { fn(state); } catch (err) { console.warn('listener error', err); }
    }
  }

  let state = emptyState();
  // Populate from localStorage after all functions are declared so that
  // backfillTrayStarts → todayKey can read state.settings.timezone safely.
  state = load();

  /* ---- date helpers ----
   * We bucket events by the user's local date (per settings.timezone).
   * For simplicity in MVP we use the device's local date but
   * use the IANA timezone for "today" derivation. */

  function todayKey() {
    // Use Intl to derive YYYY-MM-DD in the configured timezone
    const tz = state.settings.timezone || 'Asia/Kolkata';
    const fmt = new Intl.DateTimeFormat('en-CA', {
      timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
    });
    return fmt.format(new Date());
  }

  function eventsForDate(dateKey) {
    return state.events
      .filter(e => e.date === dateKey)
      .sort((a, b) => a.eventNumber - b.eventNumber);
  }

  function allDatesSorted() {
    const set = new Set(state.events.map(e => e.date));
    return Array.from(set).sort();
  }

  /* ---- mutations ---- */

  function newId() {
    return 'ev_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  }

  function addRemoval(date, duration, opts) {
    duration = Math.floor(duration);
    if (!Number.isFinite(duration) || duration <= 0 || duration > 1440) {
      throw new Error('Invalid input. Enter a whole number of minutes.');
    }
    opts = opts || {};
    if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      throw new Error('Invalid date. Use YYYY-MM-DD.');
    }
    const existing = eventsForDate(date);
    const now = Date.now();
    const isToday = date === todayKey();

    // Tray assignment: prefer explicit opts.tray; otherwise infer from
    // the day. Today uses the current tray (unchanged behaviour).
    // Past dates use trayForDate() so backfilled removals slot into
    // the right tray band.
    let tray;
    if (opts.tray !== undefined) tray = opts.tray;
    else if (isToday) tray = state.settings.currentTray;
    else tray = trayForDate(date);

    // Start/end timestamps:
    //   - timer path: opts.startTs + opts.endTs are exact (real ms).
    //   - today, manual: endTs ≈ now, startTs ≈ endTs − duration.
    //   - past day, manual with startTs: use it; endTs = startTs + duration.
    //   - past day, manual without startTs: default to local noon of that
    //     day, offset by 1 min per existing event so two backfilled
    //     events on the same day don't overlap visually.
    let startTs, endTs;
    if (opts.startTs != null && opts.endTs != null) {
      startTs = opts.startTs;
      endTs = opts.endTs;
    } else if (isToday) {
      endTs = opts.endTs != null ? opts.endTs : now;
      startTs = opts.startTs != null ? opts.startTs : (endTs - duration * 60_000);
    } else {
      if (opts.startTs != null) {
        startTs = opts.startTs;
        endTs = startTs + duration * 60_000;
      } else {
        startTs = nowOnDay(date, existing.length);
        endTs = startTs + duration * 60_000;
      }
    }

    const event = {
      id: newId(),
      date,
      tray,
      eventNumber: existing.reduce((m, e) => Math.max(m, e.eventNumber || 0), 0) + 1,
      duration,
      startTs,
      endTs,
      createdTs: now,
      editedTs: null,
      editHistory: [],
    };
    state.events.push(event);
    // If this is the first event of this tray, record its date as the
    // tray start. Best-effort: user can correct in Settings.
    if (tray != null && !state.settings.trayStarts[String(tray)]) {
      state.settings.trayStarts[String(tray)] = event.date;
    }
    save(state);
    emit();
    return event;
  }

  function undoLastRemoval(date) {
    const todays = eventsForDate(date);
    if (todays.length === 0) return null;
    const last = todays[todays.length - 1];
    state.events = state.events.filter(e => e.id !== last.id);
    todays.slice(0, -1).forEach((e, i) => { e.eventNumber = i + 1; });
    save(state);
    emit();
    return last;
  }

  function editRemoval(id, newDuration) {
    newDuration = Math.floor(newDuration);
    if (!Number.isFinite(newDuration) || newDuration <= 0 || newDuration > 1440) {
      throw new Error('Invalid input. Enter a whole number of minutes.');
    }
    const ev = state.events.find(e => e.id === id);
    if (!ev) throw new Error('Event not found.');
    const from = ev.duration;
    if (from === newDuration) return ev;
    ev.editHistory.push({ ts: Date.now(), from, to: newDuration });
    ev.duration = newDuration;
    // Keep the start–end window consistent with the new duration.
    // For backfilled events the startTs was set to noon of the day;
    // without this, day-detail rows would show a stale endTs and
    // the displayed "X – Y min" range would be wrong.
    if (ev.startTs != null) {
      ev.endTs = ev.startTs + newDuration * 60_000;
    }
    ev.editedTs = Date.now();
    save(state);
    emit();
    return ev;
  }

  function deleteRemoval(id) {
    const before = state.events.length;
    const victim = state.events.find(e => e.id === id);
    state.events = state.events.filter(e => e.id !== id);
    if (state.events.length !== before) {
      // Keep per-day numbering contiguous (1..n) so a later add can't
      // collide with a surviving event.
      eventsForDate(victim.date).forEach((e, i) => { e.eventNumber = i + 1; });
      save(state);
      emit();
      return true;
    }
    return false;
  }

  function updateSettings(patch) {
    state.settings = Object.assign({}, state.settings, patch || {});
    // Note: we do NOT auto-set trayStarts[currentTray] = today here.
    // That would clobber inferred dates. Instead:
    //   - backfillTrayStarts() on load infers from earliest event per tray
    //   - addRemoval() infers the start date from the first event of a tray
    //   - setTrayStartDate() lets the user correct any inference manually
    save(state);
    emit();
  }

  function setTrayStartDate(tray, dateKey) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dateKey || '')) {
      throw new Error('Invalid date. Use YYYY-MM-DD.');
    }
    const t = String(tray);
    state.settings.trayStarts = Object.assign({}, state.settings.trayStarts);
    state.settings.trayStarts[t] = dateKey;
    save(state);
    emit();
    return state.settings.trayStarts[t];
  }

  // Compute the schedule for a given tray.
  // Returns { startDate, durationDays, daysElapsed, daysRemaining,
  //   expectedSwitchDate, isOverdue, isComplete }.
  function traySchedule(tray) {
    const s = state.settings;
    const startDate = (s.trayStarts && s.trayStarts[String(tray)]) || null;
    const durationDays = trayScheduleDuration(tray);
    if (!startDate) {
      return {
        startDate: null, durationDays, daysElapsed: 0, daysRemaining: durationDays,
        expectedSwitchDate: null, isOverdue: false, isComplete: false,
      };
    }
    const today = todayKey();
    const daysElapsed = daysBetween(startDate, today);
    const daysRemaining = Math.max(0, durationDays - daysElapsed);
    const expectedSwitchDate = addDays(startDate, durationDays);
    const isComplete = daysElapsed >= durationDays;
    const isOverdue = daysElapsed > durationDays;
    return { startDate, durationDays, daysElapsed, daysRemaining, expectedSwitchDate, isOverdue, isComplete };
  }

  function trayScheduleDuration(tray) {
    const s = state.settings;
    const t = Number(tray);
    if (t === 1) return s.tray1Days;
    if (t === 2) return s.tray2Days;
    return s.trayOnwardDays;
  }

  /* ----------------------------------------------------------
   * History-window helpers.
   *
   * Used by the failure softening logic in rules.js. The caller
   * specifies a `today` and a window of past days; we return the
   * events in that window (excluding today).
   * ---------------------------------------------------------- */

  function historyEventsExcludingToday(todayKeyValue, pastDays) {
    pastDays = Math.max(0, Math.floor(pastDays || 0));
    const out = [];
    if (!todayKeyValue) return out;
    for (let i = 1; i <= pastDays; i++) {
      const d = addDays(todayKeyValue, -i);
      for (const e of eventsForDate(d)) out.push(e);
    }
    return out;
  }

  // Returns the tray number that was active on a given day, or null
  // if the date is before any recorded tray start. Used to assign
  // the correct tray to backfilled removals so History rows and
  // tray grouping stay accurate.
  function trayForDate(dateKey) {
    if (!dateKey) return null;
    const starts = state.settings.trayStarts || {};
    const entries = Object.keys(starts)
      .map(k => ({ tray: Number(k), date: starts[k] }))
      // Only integer tray numbers are valid; defensive against
      // corrupted localStorage with fractional or NaN keys.
      .filter(e => Number.isInteger(e.tray) && e.tray > 0 && e.date);
    if (entries.length === 0) return null;
    entries.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.tray - b.tray));
    let active = null;
    for (const e of entries) {
      if (e.date <= dateKey) active = e.tray;
      else break;
    }
    return active;
  }

  // Epoch ms for wall-clock time hh:mm on `dateKey` in the configured
  // timezone (state.settings.timezone). Everything the app displays goes
  // through that timezone, so timestamps must be built in it too —
  // building them in the device's zone shifts every backfilled time
  // whenever the device zone differs from the setting.
  function zonedTs(dateKey, hh, mm) {
    const [y, m, d] = dateKey.split('-').map(Number);
    const tz = state.settings.timezone || 'Asia/Kolkata';
    const wall = Date.UTC(y, m - 1, d, hh, mm, 0, 0);
    try {
      const fmt = new Intl.DateTimeFormat('en-US', {
        timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric',
        day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric',
      });
      const offsetAt = (ts) => {
        const p = {};
        for (const part of fmt.formatToParts(new Date(ts))) p[part.type] = Number(part.value);
        return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - ts;
      };
      // Two passes settle the offset across a DST boundary.
      let ts = wall - offsetAt(wall);
      ts = wall - offsetAt(ts);
      return ts;
    } catch (err) {
      return new Date(y, m - 1, d, hh, mm, 0, 0).getTime();
    }
  }

  // Noon (configured timezone) for a given day key, plus optional
  // minute offset. Backfilled events use this as a sensible default when
  // the user doesn't provide an approximate time.
  function nowOnDay(dateKey, offsetMinutes) {
    return zonedTs(dateKey, 12, 0) + (offsetMinutes || 0) * 60_000;
  }

  function daysBetween(a, b) {
    // a, b are YYYY-MM-DD; returns inclusive difference (today - start).
    const [ay, am, ad] = a.split('-').map(Number);
    const [by, bm, bd] = b.split('-').map(Number);
    const da = new Date(ay, am - 1, ad).getTime();
    const db = new Date(by, bm - 1, bd).getTime();
    return Math.round((db - da) / 86_400_000);
  }

  function addDays(dateKey, n) {
    const [y, m, d] = dateKey.split('-').map(Number);
    const date = new Date(y, m - 1, d + n);
    const yy = date.getFullYear();
    const mm = String(date.getMonth() + 1).padStart(2, '0');
    const dd = String(date.getDate()).padStart(2, '0');
    return `${yy}-${mm}-${dd}`;
  }

  function clearAll() {
    state = emptyState();
    save(state);
    emit();
  }

  function trayStartsKnown() {
    const starts = state.settings.trayStarts || {};
    return Object.keys(starts)
      .map(Number)
      .filter(n => Number.isFinite(n))
      .sort((a, b) => a - b);
  }

  /* ----------------------------------------------------------
   * Tray-out timer
   *
   * Uses Date.now() as the source of truth (not setInterval) so the
   * elapsed time is correct even after the OS throttles the JS
   * thread, after screen lock, after browser backgrounding, or
   * after a refresh — the timer state lives in localStorage.
   * ---------------------------------------------------------- */

  const LONG_RUNNING_MIN = 120; // 2h — beyond this, prompt on stop

  function getTimer() {
    const t = state.timer || { running: false, startedAt: null };
    if (!t.running) return { running: false, startedAt: null, elapsedMs: 0, elapsedMinutes: 0 };
    const startedAt = t.startedAt;
    if (!startedAt) return { running: false, startedAt: null, elapsedMs: 0, elapsedMinutes: 0 };
    const elapsedMs = Math.max(0, Date.now() - startedAt);
    return { running: true, startedAt, elapsedMs, elapsedMinutes: Math.floor(elapsedMs / 60_000) };
  }

  function startTimer() {
    state.timer = { running: true, startedAt: Date.now() };
    save(state);
    emit();
    return state.timer;
  }

  function stopTimer() {
    const t = getTimer();
    state.timer = { running: false, startedAt: null };
    save(state);
    emit();
    return t;
  }

  function discardTimer() {
    state.timer = { running: false, startedAt: null };
    save(state);
    emit();
  }

  function exportJSON() {
    return JSON.stringify({
      schemaVersion: state.schemaVersion,
      ruleVersion: state.ruleVersion,
      exportedAt: new Date().toISOString(),
      events: state.events,
      settings: state.settings,
      timer: state.timer,
    }, null, 2);
  }

  function exportCSV() {
    // Per spec §31: date, tray, event number, duration minutes,
    // total out, worn minutes, removal count, status
    const byDate = new Map();
    for (const e of state.events) {
      if (!byDate.has(e.date)) byDate.set(e.date, []);
      byDate.get(e.date).push(e);
    }
    const dates = Array.from(byDate.keys()).sort();
    const lines = ['date,tray,event_number,duration_minutes,total_out,worn_minutes,removal_count,status'];
    const R = global.Rules;
    for (const d of dates) {
      const evts = byDate.get(d).sort((a, b) => a.eventNumber - b.eventNumber);
      const durations = evts.map(x => x.duration);
      const total = durations.reduce((a, b) => a + b, 0);
      const worn = 1440 - total;
      const status = R.classifyDayWithSoftening(
        evts, historyEventsExcludingToday(d, 7), d).status;
      evts.forEach((e, i) => {
        lines.push([d, e.tray, e.eventNumber, e.duration, total, worn, evts.length, status].join(','));
      });
    }
    return lines.join('\n');
  }

  function importJSON(text) {
    const parsed = JSON.parse(text);
    if (!parsed || !Array.isArray(parsed.events)) {
      throw new Error('Invalid file: missing events[]');
    }
    const validDate = (d) => typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d);
    parsed.events.forEach((e, i) => {
      const dur = e && Math.floor(e.duration);
      if (!e || !validDate(e.date) || !Number.isFinite(dur) || dur <= 0 || dur > 1440) {
        throw new Error('Invalid file: event ' + (i + 1) + ' has a bad date or duration');
      }
    });
    state = emptyState();
    state.events = parsed.events.map(e => ({
      id: e.id || newId(),
      date: e.date,
      tray: e.tray || 1,
      eventNumber: e.eventNumber || 1,
      duration: Math.floor(e.duration),
      startTs: e.startTs || null,
      endTs: e.endTs || null,
      createdTs: e.createdTs || Date.now(),
      editedTs: e.editedTs || null,
      editHistory: Array.isArray(e.editHistory) ? e.editHistory : [],
    }));
    if (parsed.settings) {
      state.settings = Object.assign(defaultSettings(), parsed.settings);
    }
    if (!state.settings.trayStarts || typeof state.settings.trayStarts !== 'object') {
      state.settings.trayStarts = {};
    }
    backfillTrayStarts(state);
    if (parsed.timer) {
      state.timer = parsed.timer;
    }
    save(state);
    emit();
    return state;
  }

  /* ---- seed for first-run demo (only if completely empty + explicit) ---- */
  function seedDemo() {
    if (state.events.length > 0) return;
    const today = todayKey();
    addRemoval(today, 35);
  }

  /* ---- public API ---- */

  global.Store = {
    load, save,
    subscribe,
    todayKey,
    eventsForDate, allDatesSorted,
    historyEventsExcludingToday,
    trayForDate, nowOnDay, zonedTs,
    addRemoval, undoLastRemoval, editRemoval, deleteRemoval,
    updateSettings, setTrayStartDate, clearAll,
    traySchedule, trayStartsKnown,
    getTimer, startTimer, stopTimer, discardTimer,
    LONG_RUNNING_MIN,
    exportJSON, exportCSV, importJSON,
    seedDemo,
    get state() { return state; },
  };
})(typeof window !== 'undefined' ? window : globalThis);
