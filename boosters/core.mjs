// Booster counting rules. Pure functions: no network, no files, no clock of their own.
//
// - The unit is one boost, not one person. Only MAX_SLOTS boosts (20) hold a place and can earn tickets. The rest wait.
// - Order is the date of the boost (Discord's "boosted the server" message, or premium_since). A boost keeps its place
//   until it stops. A free place goes to the oldest boost waiting. Stopping and boosting again goes to the back.
// - One batch a month for everyone, on PAYOUT_DAY (the 25th). A boost earns 5,000 tickets if at the end of that day it
//   holds a place AND has been on without a break for MIN_DAYS (30) days. A boost that leaves starts again at zero.
//   The days are counted from the date Discord gives, also for boosts made before the bot started. No part amounts.
//   A batch is never more than MAX_SLOTS boosts. All days are whole UTC days, so the list is made by the first read after
//   payout day has ended.
// - Discord gives a bot one date per member (premium_since), never the number of boosts. The number comes from the boost
//   messages: one per boost. A message seen once is remembered, even if it is deleted later.
// - Discord tells nobody when one of two boosts is dropped. The server's total is the check. If only one member has more
//   than one boost, their oldest extra one is removed (after two reads agree), so what stays carries the later date: a
//   boost moved away and back starts its days again. If several do, nobody is moved and it is marked.
// - A number a person corrected by hand is never overwritten.

export const MAX_SLOTS = 20;
export const MAX_BOOSTS = 30;
export const TICKETS_PER_BOOST = 5000;
export const PAYOUT_DAY = 25;
export const MIN_DAYS = 30;
const DAY = 86_400_000;
const HOUR = 3_600_000;

export const emptyState = (guildId) => ({ version: 4, guildId, firstRun: null, lastRun: null, lastFullRead: null, serverBoosts: null, messageCursor: null, messagesFrom: null, excess: null, streaks: {}, slots: {}, known: [], batches: [], messages: [], appUsers: {}, board: null });

const day = (iso) => new Date(iso).toISOString().slice(0, 10); // always the UTC date

/** The boosts a member has in place, oldest first. The first one is the one premium_since stands for. */
function unitsOf(state, user) {
  const streak = state.streaks[user];
  const start = Date.parse(streak.start);
  const units = [{ key: `${user}@${streak.start}`, user, at: streak.start }];
  const messages = state.messages
    .filter((m) => m.user === user && Date.parse(m.at) >= start - HOUR)
    .sort((a, b) => a.at.localeCompare(b.at) || String(a.id).localeCompare(String(b.id)));
  let announced = false; // the message that announced the first boost is not a second boost
  for (const m of messages) {
    const atStart = Date.parse(m.at) <= start + HOUR;
    for (let k = 0; k < m.count; k++) {
      if (atStart && !announced) { announced = true; continue; }
      units.push({ key: `${m.id}:${k}`, user, at: atStart ? streak.start : m.at });
    }
  }
  return units.filter((u) => !streak.dropped?.includes(u.key)).slice(0, MAX_BOOSTS);
}

/** A day-of-the-month setting: 1 to 31, or "last". */
export function daySetting(value, fallback, name) {
  if (value == null || value === '') return fallback;
  if (/^last$/i.test(String(value))) return 'last';
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 31) throw new Error(`${name} must be "last" or a day from 1 to 31`);
  return n;
}

/** The batch paid in a given month (0 = January, may run over into other years). A day the month lacks means its last.
 *  `startedBy` is the latest day a boost can have started and still have its MIN_DAYS on payout day. */
export function batchFor(year, month, payoutDay = PAYOUT_DAY) {
  const last = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  const payout = Date.UTC(year, month, payoutDay === 'last' ? last : Math.min(payoutDay, last));
  return { payout: day(payout), startedBy: day(payout - MIN_DAYS * DAY) };
}

/** Apply one complete, successful read of the server. Returns a new state; the old one is not touched.
 *  `countFrom` (YYYY-MM-DD): no batch before that day is ever listed (set it to the launch date). */
export function applyReading(state, { boosters, scanned, messages = [], total = null, readable = true }, now, { countFrom = null, maxSlots = MAX_SLOTS, payoutDay = PAYOUT_DAY } = {}) {
  // A server always has members. Zero means the read went wrong, so refuse it.
  if (!scanned) throw new Error('the member list came back empty');
  const next = structuredClone(state);
  const summary = { boosters: boosters.length, scanned, newLines: 0, started: 0, restarted: 0, ended: 0 };
  const seenMessages = new Set(next.messages.map((m) => m.id));
  for (const m of messages) if (!seenMessages.has(m.id)) { next.messages.push(m); seenMessages.add(m.id); }

  const seen = new Set();
  for (const b of boosters) {
    const ps = Date.parse(b.premium_since);
    // An unreadable date, or one in the future, never creates or extends a count.
    if (!Number.isFinite(ps) || ps > now.getTime() + DAY || seen.has(b.id)) continue;
    seen.add(b.id);
    let streak = next.streaks[b.id];
    if (!streak) { streak = next.streaks[b.id] = { start: new Date(ps).toISOString(), dropped: [] }; summary.started++; }
    // A start date later than the last time we saw them boosting: they stopped and started again.
    else if (ps > Date.parse(streak.lastSeen)) { streak = next.streaks[b.id] = { start: new Date(ps).toISOString(), dropped: [] }; summary.restarted++; }
    streak.lastSeen = now.toISOString();
    streak.name = b.name ?? null;
  }
  // Not boosting any more, or gone from the server: their boosts and places end. Lines already listed stay.
  for (const id of Object.keys(next.streaks)) if (!seen.has(id)) { delete next.streaks[id]; summary.ended++; }

  // The check against the server's total.
  const mine = new Map(Object.keys(next.streaks).map((id) => [id, unitsOf(next, id)]));
  const count = () => [...mine.values()].reduce((s, u) => s + u.length, 0);
  const excess = total == null ? 0 : Math.max(0, count() - total);
  const several = [...mine].filter(([, u]) => u.length > 1).map(([id]) => id);
  const doubt = new Set();   // boosts that may be gone: they earn nothing new until the next read settles it
  let ambiguous = [];
  next.excess = null;
  if (excess && several.length === 1) {
    const user = several[0], units = mine.get(user);
    const suspect = units.slice(1, 1 + Math.min(excess, units.length - 1)); // the oldest extras: the later dates stay
    // Removing a boost cannot be taken back, so it takes two reads that agree (a new boost can show up out of step).
    const agreed = state.excess?.user === user ? Math.min(suspect.length, state.excess.n) : 0;
    const gone = suspect.slice(0, agreed);
    next.streaks[user].dropped.push(...gone.map((u) => u.key));
    mine.set(user, unitsOf(next, user));
    const left = suspect.slice(gone.length);
    if (left.length) { next.excess = { user, n: left.length }; for (const u of left) doubt.add(u.key); }
    if (gone.length) summary.removed = gone.length;
  } else if (excess && several.length > 1) ambiguous = several;

  const attributed = count();
  if (total != null) summary.serverBoosts = next.serverBoosts = total;
  const unexplained = total != null && total > attributed ? total - attributed : 0; // boosts with no message
  if (unexplained) summary.unexplained = unexplained;
  if (excess) summary.excess = excess;
  if (ambiguous.length) summary.ambiguous = ambiguous.length;

  // Places. Whoever holds one keeps it. Free places go to the oldest boosts waiting.
  const units = [...mine.values()].flat().sort((a, b) => a.at.localeCompare(b.at) || a.user.localeCompare(b.user));
  const slots = {};
  let taken = 0;
  for (const u of units) if (next.slots[u.key] && taken < maxSlots) { slots[u.key] = next.slots[u.key]; taken++; }
  const before = new Set(state.known);
  for (const u of units) {
    if (taken >= maxSlots) break;
    if (slots[u.key]) continue;
    // Seen waiting on an earlier read: the place is theirs from now. A boost we had never seen had it from the start.
    slots[u.key] = before.has(u.key) ? now.toISOString() : u.at;
    taken++;
  }
  next.slots = slots;
  next.known = units.map((u) => u.key);

  const noteFor = (user) => !readable ? 'boost messages could not be read: there may be more boosts'
    : ambiguous.includes(user) ? `the server has ${excess} fewer boost(s) than counted and Discord does not say whose: check`
      : unexplained ? `the server has ${unexplained} more boost(s) than the messages show: check` : '';
  const slotted = units.filter((u) => slots[u.key]);
  const inBatch = (u, batch) => day(u.at) <= batch.startedBy;
  // Lines listed while the channel could not be read are confirmed now, never going over the number of spots.
  const latest = next.batches.at(-1);
  if (readable && latest) for (const line of latest.lines) {
    if (line.source !== 'assumed' || !next.streaks[line.id]) continue;
    const mine = slotted.filter((u) => u.user === line.id && inBatch(u, latest)).length;
    const others = latest.lines.reduce((s, l) => s + l.boosts, 0) - line.boosts;
    Object.assign(line, { boosts: Math.max(line.boosts, Math.min(mine, latest.maxSlots - others)), source: 'messages', note: noteFor(line.id) });
  }

  // The batch: taken once, at the first read after payout day has ended, never for a day before the bot started.
  next.firstRun ||= now.toISOString();
  const today = day(now), year = now.getUTCFullYear(), month = now.getUTCMonth();
  const listed = (b) => next.batches.some((x) => x.payout.slice(0, 7) === b.payout.slice(0, 7)); // one a month
  let due = batchFor(year, month, payoutDay);
  if (due.payout >= today) due = batchFor(year, month - 1, payoutDay);
  const late = Math.round((Date.parse(today) - Date.parse(due.payout)) / DAY) - 1; // 0: the day right after
  // A boost that may just have been dropped is settled by the next read, so on the first day that read is waited for.
  const wait = doubt.size && late === 0;
  if (!wait && !listed(due) && due.payout >= day(next.firstRun) && (!countFrom || due.payout >= countFrom)) {
    const lines = new Map();
    for (const u of slotted) {
      if (doubt.has(u.key) || !inBatch(u, due)) continue;
      const line = lines.get(u.user);
      if (line) { line.boosts++; continue; }
      const note = [noteFor(u.user), late ? `listed ${late} day(s) after payout day` : ''].filter(Boolean).join('; ');
      lines.set(u.user, { id: u.user, name: next.streaks[u.user].name, since: u.at, boosts: 1, source: readable ? 'messages' : 'assumed', note, setBy: null, setAt: null });
    }
    next.batches.push({ ...due, takenAt: now.toISOString(), maxSlots, lines: [...lines.values()] });
    summary.batch = due.payout;
    summary.newLines = lines.size;
  }
  next.lastRun = now.toISOString();

  let upcoming = null;
  for (let i = 0; i < 120 && !upcoming; i++) {
    const b = batchFor(year, month + i, payoutDay);
    if (b.payout >= today && (!countFrom || b.payout >= countFrom) && !listed(b)) upcoming = b;
  }

  const who = (u) => ({ id: u.user, name: next.streaks[u.user].name, since: u.at, check: noteFor(u.user) });
  const places = slotted.map(who);
  const queue = units.filter((u) => !slots[u.key]).map(who);
  Object.assign(summary, { boosts: attributed, spots: places.length, waiting: queue.length });
  return { state: next, summary, places, queue, maxSlots, batch: upcoming };
}

/** A person's correction. Any of:
 *  `appUsername`; `boosts` (0 to 30) for a month already listed (`month` YYYY-MM, or empty for the newest);
 *  `removeOne` to take away one of a member's extra boosts (when Discord could not say whose boost was dropped). */
export function setBoosts(state, { id, boosts = '', month = '', appUsername = '', removeOne = false, by }, now) {
  if (!/^\d{17,20}$/.test(id)) throw new Error('The Discord ID must be 17 to 20 digits');
  if (month && !/^\d{4}-\d{2}$/.test(month)) throw new Error('Month must be empty or YYYY-MM');
  const next = structuredClone(state);
  const done = [];
  const user = String(appUsername).replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 64);
  if (user) { next.appUsers[id] = user; done.push('the app username'); }
  if (removeOne) {
    if (!next.streaks[id]) throw new Error('This member was not boosting at the last read');
    const units = unitsOf(next, id);
    if (units.length < 2) throw new Error('Only one boost is counted for this member: there is nothing extra to remove');
    const gone = units[1]; // the oldest extra one, as above
    next.streaks[id].dropped.push(gone.key);
    delete next.slots[gone.key];
    done.push('one boost removed');
  }
  if (boosts !== '' && boosts != null) {
    const n = Number(boosts);
    if (!Number.isInteger(n) || n < 0 || n > MAX_BOOSTS) throw new Error(`The number of boosts must be from 0 to ${MAX_BOOSTS}`);
    const mine = next.batches.filter((b) => b.lines.some((l) => l.id === id));
    const batch = month ? mine.find((b) => b.payout.startsWith(month)) : mine.at(-1);
    if (!batch) throw new Error('This member has no line on the list for that month');
    const line = batch.lines.find((l) => l.id === id);
    const total = batch.lines.reduce((s, l) => s + l.boosts, 0) - line.boosts + n;
    if (total > batch.maxSlots) throw new Error(`That would make ${total} boosts in the batch, more than the ${batch.maxSlots} spots`);
    Object.assign(line, { boosts: n, source: 'hand', note: '', setBy: by, setAt: now.toISOString() });
    done.push(`the number for the ${batch.payout} batch`);
  }
  if (!done.length) throw new Error('Nothing to change: fill in a username or a number, or tick remove one boost');
  return { state: next, where: done.join(', ') };
}

/** A cell that starts with = + - @ would run as a formula in Sheets or Excel, and names are typed by members. */
const cell = (v) => {
  let s = v == null ? '' : String(v).replace(/[\r\n]+/g, ' ');
  if (/^[=+\-@\t]/.test(s)) s = "'" + s;
  return /[",]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
};
export const table = (rows) => rows.map((r) => r.map(cell).join(',')).join('\r\n') + '\r\n';

export const CSV_HEAD = ['discord_name', 'discord_id', 'boost_started', 'payout_day', 'boosts', 'raffle_tickets', 'app_username', 'counted_from', 'check', 'boosts_set_by', 'boosts_set_on'];

/** One CSV per batch, named by its payout day: { "2027-01-31": "..." } */
export function batchLists(state) {
  return Object.fromEntries(state.batches.map((b) => [b.payout, table([CSV_HEAD, ...b.lines.map((l) => [
    l.name, l.id, day(l.since), b.payout, l.boosts, l.boosts * TICKETS_PER_BOOST,
    state.appUsers[l.id], l.source, l.note, l.setBy, l.setAt ? day(l.setAt) : '',
  ])])]));
}

/** The private list of who holds a spot and who is in line, for checking. */
export function placesList(state, places, queue) {
  const line = (label, p) => [label, p.name, p.id, day(p.since), state.appUsers[p.id], p.check];
  return table([['spot', 'discord_name', 'discord_id', 'boosting_since', 'app_username', 'check'],
    ...places.map((p, i) => line(i + 1, p)), ...queue.map((p, i) => line(`in line ${i + 1}`, p))]);
}
