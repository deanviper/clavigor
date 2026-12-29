// node --test boosters/boosters.test.mjs      (Node 20 or newer, nothing to install, nothing leaves the machine)
// Simulated Discord answers and a simulated clock. No boost is bought.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { applyReading, setBoosts, batchLists, batchFor, daySetting, emptyState, CSV_HEAD } from './core.mjs';
import { message, publish, readTemplate, safeName, ACCENT, COMPONENTS_V2, TEXT_LIMIT } from './leaderboard.mjs';
import { run } from './run.mjs';
import { set } from './set.mjs';

const DAY = 86_400_000;
const T0 = Date.parse('2026-12-01T00:00:00Z');
const iso = (d) => new Date(T0 + d * DAY).toISOString();
const at = (d, h = 1) => new Date(T0 + d * DAY + h * 3600_000);
const date = (d) => iso(d).slice(0, 10);
const G = '900000000000000001';
const id = (n) => String(800000000000000000n + BigInt(n));
const A = id(1), B = id(2);
const m = (who, since, name = 'Member') => ({ id: who, name, premium_since: since });
const reading = (boosters, messages = []) => ({ boosters, scanned: 500, messages });
const DEC = '2026-12-25', JAN = '2027-01-25';                // listed by the reads of day 25 and day 56; a boost must have started by day -6 and day 25
const num = (who) => Number(BigInt(who) - 800000000000000000n);
/** What each batch pays: { '2026-12-31': [[member number, boosts]] } */
const paid = (s) => Object.fromEntries(s.batches.map((b) => [b.payout, b.lines.map((l) => [num(l.id), l.boosts]).sort((a, b) => a[0] - b[0])]));

/** Read once a day from day `from` to day `to`; `who(d)` says who is boosting that day. */
function days(s, from, to, who, opts) {
  for (let d = from; d <= to; d++) s = applyReading(s, reading(who(d)), at(d), opts).state;
  return s;
}

test('one batch a month: nothing until payout day has ended, one list then, the next a month later', () => {
  let s = days(emptyState(G), 0, 24, () => [m(A, iso(-40))]);
  s = applyReading(s, reading([m(A, iso(-40))]), at(24, 23)).state;   // still the 25th
  assert.deepEqual(paid(s), {});
  s = days(s, 25, 25, () => [m(A, iso(-40))]);
  assert.deepEqual(paid(s), { [DEC]: [[1, 1]] });
  assert.equal(s.batches[0].startedBy, '2026-11-25');
  assert.equal(s.batches[0].lines[0].note, '');
  s = days(s, 26, 55, () => [m(A, iso(-40))]);
  assert.equal(s.batches.length, 1);
  s = days(s, 56, 56, () => [m(A, iso(-40))]);
  assert.deepEqual(paid(s)[JAN], [[1, 1]]);
});

test('a boost needs 30 days unbroken on payout day', () => {
  const who = () => [m(A, iso(-6)), m(B, iso(-5))];               // 25 and 26 November
  let s = days(emptyState(G), 0, 25, who);
  assert.deepEqual(paid(s), { [DEC]: [[1, 1]] });
  s = days(s, 26, 56, who);
  assert.deepEqual(paid(s)[JAN], [[1, 1], [2, 1]]);
});

test('boost on the 10th, off on the 26th, back on the 10th earns nothing on the next 25th', () => {
  const who = (d) => (d < 25 ? [m(A, iso(9))] : d < 40 ? [] : [m(A, iso(40))]);
  let s = days(emptyState(G), 9, 56, who);
  assert.deepEqual(paid(s), { [DEC]: [], [JAN]: [] });
  s = days(s, 57, 87, who);
  assert.deepEqual(paid(s)['2027-02-25'], [[1, 1]]);              // 46 days by then
});

test('off and on again between two hourly reads still starts the 30 days again', () => {
  let s = applyReading(emptyState(G), reading([m(A, iso(-40))]), at(10, 1)).state;
  const r = applyReading(s, reading([m(A, at(10, 1.5).toISOString())]), at(10, 2));   // Discord gives a new date
  assert.equal(r.summary.restarted, 1);
  s = days(r.state, 11, 25, () => [m(A, at(10, 1.5).toISOString())]);
  assert.deepEqual(paid(s), { [DEC]: [] });
});

test('a second boost moved away and back between reads starts its own days again', () => {
  const who = [m(A, iso(-40))];
  let s = applyReading(emptyState(G), { ...reading(who), messages: [msg(1, A, -40), msg(2, A, -40)], total: 2 }, at(0)).state;
  s = applyReading(s, { ...reading(who), messages: [msg(3, A, 20)], total: 2 }, at(20, 1)).state;   // same total, new message
  const r = applyReading(s, { ...reading(who), total: 2 }, at(20, 2));
  assert.equal(r.summary.removed, 1);
  assert.deepEqual(r.places.map((p) => p.since.slice(0, 10)), [date(-40), date(20)]);
  s = applyReading(r.state, { ...reading(who), total: 2 }, at(25)).state;
  assert.deepEqual(paid(s), { [DEC]: [[1, 1]] });
  s = applyReading(s, { ...reading(who), total: 2 }, at(56)).state;
  assert.deepEqual(paid(s)[JAN], [[1, 2]]);
});

test('boosts already on when the bot starts count from their real date', () => {
  assert.deepEqual(paid(days(emptyState(G), 24, 25, () => [m(A, iso(-200))])), { [DEC]: [[1, 1]] });
});

test('a second run the same day changes nothing on the list', () => {
  const who = () => [m(A, iso(-40))];
  const s = days(emptyState(G), 0, 25, who);
  const again = applyReading(s, reading(who()), at(25, 13));
  assert.equal(again.summary.newLines, 0);
  assert.deepEqual(again.state.batches, s.batches);
});

test('not boosting at the end of payout day earns nothing, and there are no part amounts', () => {
  let s = days(emptyState(G), 0, 24, () => [m(A, iso(-40)), m(B, iso(-40))]);   // both still there on the morning of the 25th
  s = days(s, 25, 25, () => [m(B, iso(-40))]);                                  // one stopped later that day
  assert.deepEqual(paid(s), { [DEC]: [[2, 1]] });
});

test('a payout day the job missed is listed when it is back, and marked', () => {
  let s = days(emptyState(G), 0, 22, () => [m(A, iso(-40))]);
  s = days(s, 28, 28, () => [m(A, iso(-40))]);
  assert.deepEqual(paid(s), { [DEC]: [[1, 1]] });
  assert.match(s.batches[0].lines[0].note, /listed 3 day/);
});

test('no batch for a payout day before the bot started, or before COUNT_FROM', () => {
  assert.deepEqual(paid(days(emptyState(G), 25, 25, () => [m(A, iso(-75))])), {});   // the 25th had passed
  const s = days(emptyState(G), 0, 56, () => [m(A, iso(-40))], { countFrom: date(40) });
  assert.deepEqual(Object.keys(paid(s)), [JAN]);
});

test('PAYOUT_DAY is a setting, 25 unless said otherwise', () => {
  assert.deepEqual(batchFor(2027, 1), { payout: '2027-02-25', startedBy: '2027-01-26' });
  assert.deepEqual(batchFor(2027, 0, 5), { payout: '2027-01-05', startedBy: '2026-12-06' });
  assert.deepEqual(batchFor(2027, 1, 'last'), { payout: '2027-02-28', startedBy: '2027-01-29' });
  assert.equal(batchFor(2027, 3, 31).payout, '2027-04-30');
  assert.deepEqual([daySetting('', 25, 'X'), daySetting('LAST', 25, 'X'), daySetting('5', 25, 'X')], [25, 'last', 5]);
  for (const bad of ['0', '32', '2.5', 'friday']) assert.throws(() => daySetting(bad, 25, 'PAYOUT_DAY'), /PAYOUT_DAY/);
  const s = days(emptyState(G), 0, 20, () => [m(A, iso(-20)), m(B, iso(-5))], { payoutDay: 20 });
  assert.deepEqual(paid(s), { '2026-12-20': [[1, 1]] });
});

test('the days are whole UTC days, whatever the machine clock zone', () => {
  const before = process.env.TZ; process.env.TZ = 'Asia/Manila';
  const who = reading([m(A, '2026-11-25T23:59:00Z'), m(B, '2026-11-26T00:10:00Z')]);
  let s = applyReading(emptyState(G), who, new Date('2026-12-25T23:23:00Z')).state;
  assert.deepEqual(paid(s), {});
  s = applyReading(s, who, new Date('2026-12-26T00:23:00Z')).state;
  assert.deepEqual(paid(s), { [DEC]: [[1, 1]] });
  process.env.TZ = before;
});

test('an empty read and a future date are refused', () => {
  assert.throws(() => applyReading(emptyState(G), { boosters: [], scanned: 0 }, at(0)), /empty/);
  const s = applyReading(emptyState(G), reading([m(A, iso(400))]), at(0)).state;
  assert.equal(s.streaks[A], undefined);
});

// ---------- the number of boosts comes from Discord's messages ----------
const msg = (n, user, d, count = 1) => ({ id: String(n), user, count, at: iso(d) });
const row = (s, payout = DEC, i = 1) => Object.fromEntries(batchLists(s)[payout].split('\r\n')[i].split(',').map((v, k) => [CSV_HEAD[k], v]));
const see = (s, d, boosters, more = {}) => applyReading(s, { ...reading(boosters), ...more }, at(d)).state;

test('two boost messages are two boosts: 10,000 tickets, with nobody typing anything', () => {
  let s = see(emptyState(G), 0, [m(A, iso(-40))], { messages: [msg(1, A, -40), msg(2, A, -40)], total: 2 });
  s = see(s, 25, [m(A, iso(-40))], { total: 2 });
  assert.equal(row(s).boosts, '2');
  assert.equal(row(s).raffle_tickets, '10000');
  assert.equal(row(s).counted_from, 'messages');
  assert.equal(row(s).check, '');
});

test('one message that says 3 is three boosts', () => {
  let s = see(emptyState(G), 0, [m(A, iso(-40))], { messages: [msg(1, A, -40, 3)], total: 3 });
  s = see(s, 25, [m(A, iso(-40))], { total: 3 });
  assert.equal(row(s).boosts, '3');
});

test('a message is counted once, stays counted if deleted later, and older boosts of a stopped streak are not counted', () => {
  let s = see(emptyState(G), 0, [m(A, iso(-40))], { messages: [msg(9, A, -40), msg(1, A, -40), msg(2, A, -40)], total: 2 });
  s = see(s, 5, [m(A, iso(-40))], { messages: [msg(1, A, -40)], total: 2 });   // message 2 was deleted, 1 read again
  s = see(s, 25, [m(A, iso(-40))], { messages: [], total: 2 });
  assert.equal(row(s).boosts, '2');
});

test('a second boost needs its own 30 days', () => {
  let s = see(emptyState(G), 0, [m(A, iso(-40))], { messages: [msg(1, A, -40)], total: 1 });
  s = see(s, 20, [m(A, iso(-40))], { messages: [msg(2, A, 20)], total: 2 });
  s = see(s, 25, [m(A, iso(-40))], { total: 2 });
  s = see(s, 56, [m(A, iso(-40))], { total: 2 });
  assert.deepEqual(paid(s), { [DEC]: [[1, 1]], [JAN]: [[1, 2]] });
});

test('a boost that may just have been dropped is settled before the batch is made', () => {
  let s = see(emptyState(G), 0, [m(A, iso(-40)), m(B, iso(-40))], { messages: [msg(1, A, -40), msg(2, A, 5), msg(3, B, -40)], total: 3 });
  let r = applyReading(s, { ...reading([m(A, iso(-40)), m(B, iso(-40))]), total: 2 }, at(25));
  assert.equal(r.places.length, 3);                               // one read is not enough to take a place away
  assert.equal(r.summary.removed, undefined);
  assert.equal(r.state.batches.length, 0);                        // and the list waits for the second read
  r = applyReading(r.state, { ...reading([m(A, iso(-40)), m(B, iso(-40))]), total: 2 }, at(25, 2));
  assert.equal(r.summary.removed, 1);
  assert.deepEqual(r.places.map((p) => p.id), [A, B]);
  assert.deepEqual(paid(r.state), { [DEC]: [[1, 1], [2, 1]] });
});

test('a total that is out of step for one read removes nothing', () => {
  let s = see(emptyState(G), 0, [m(A, iso(-40))], { messages: [msg(1, A, -40), msg(2, A, -40)], total: 1 });
  s = see(s, 1, [m(A, iso(-40))], { total: 2 });
  s = see(s, 25, [m(A, iso(-40))], { total: 2 });
  assert.equal(row(s).boosts, '2');
});

test('two members have extra boosts and one is dropped: nobody is moved, both are marked', () => {
  let s = see(emptyState(G), 0, [m(A, iso(-40)), m(B, iso(-40))], { messages: [msg(1, A, -40, 2), msg(2, B, -40, 2)], total: 4 });
  let r = applyReading(s, { ...reading([m(A, iso(-40)), m(B, iso(-40))]), total: 3 }, at(25));
  r = applyReading(r.state, { ...reading([m(A, iso(-40)), m(B, iso(-40))]), total: 3 }, at(25, 2));
  assert.equal(r.summary.ambiguous, 2);
  assert.equal(r.places.length, 4);
  assert.ok(r.places.every((p) => /does not say whose/.test(p.check)));
  assert.ok(r.state.batches[0].lines.every((l) => l.boosts === 2 && /check/.test(l.note)));
  const fixed = setBoosts(r.state, { id: B, removeOne: true, by: 'mod' }, at(26)).state;
  const after = applyReading(fixed, { ...reading([m(A, iso(-40)), m(B, iso(-40))]), total: 3 }, at(26, 2));
  assert.equal(after.places.length, 3);
  assert.equal(after.summary.ambiguous, undefined);
  assert.throws(() => setBoosts(after.state, { id: B, removeOne: true, by: 'mod' }, at(26)), /only one boost/i);
});

test('boosts with no message (before messages were on) count as 1 and are reported', () => {
  const first = applyReading(emptyState(G), { ...reading([m(A, iso(-35))]), total: 2 }, at(0));
  const r = applyReading(first.state, { ...reading([m(A, iso(-35))]), total: 2 }, at(25));
  assert.equal(r.state.batches[0].lines[0].boosts, 1);
  assert.equal(r.summary.unexplained, 1);
  assert.match(r.state.batches[0].lines[0].note, /1 more boost/);
});

test('channel not readable: 1 and marked, filled in once it can be read', () => {
  let s = see(emptyState(G), 0, [m(A, iso(-40))], { readable: false });
  s = see(s, 25, [m(A, iso(-40))], { readable: false, total: 2 });
  assert.equal(row(s).boosts, '1');
  assert.equal(row(s).counted_from, 'assumed');
  assert.match(row(s).check, /could not be read/);
  s = see(s, 26, [m(A, iso(-40))], { messages: [msg(1, A, -40), msg(2, A, -40)], total: 2 });
  assert.equal(row(s).boosts, '2');
  assert.equal(row(s).counted_from, 'messages');
});

test('a number corrected by hand is never overwritten', () => {
  let s = see(emptyState(G), 0, [m(A, iso(-40))], { readable: false });
  s = see(s, 25, [m(A, iso(-40))], { readable: false });
  s = setBoosts(s, { id: A, boosts: 4, by: 'mod' }, at(26)).state;
  s = see(s, 27, [m(A, iso(-40))], { messages: [msg(1, A, -40)], total: 1 });
  assert.equal(row(s).boosts, '4');
  assert.equal(row(s).counted_from, 'hand');
});

test('a name cannot run as a spreadsheet formula, and commas and quotes are safe', () => {
  const s = days(emptyState(G), 0, 25, () => [m(A, iso(-40), '=HYPERLINK("http://x","y"),z')]);
  assert.ok(batchLists(s)[DEC].includes(`"'=HYPERLINK(""http://x"",""y""),z",${A}`));
});

test('bad input to the set form is refused', () => {
  const s = days(emptyState(G), 0, 25, () => [m(A, iso(-40))]);
  for (const bad of [{ boosts: -1 }, { boosts: 31 }, { boosts: 2.5 }, { boosts: 'two' }, { boosts: '' }, { id: 'abc' }, { month: 'May' }, { month: '2030-01' }]) {
    assert.throws(() => setBoosts(s, { id: A, boosts: 2, by: 'x', ...bad }, at(26)), JSON.stringify(bad));
  }
  assert.throws(() => setBoosts(s, { id: B, boosts: 2, by: 'x' }, at(26)), /no line/);
  assert.throws(() => setBoosts(s, { id: B, removeOne: true, by: 'x' }, at(26)), /not boosting/);
});

// ---------- 20 places and a queue ----------
/** Members 1..n, member k boosting since day k-1. */
const crowd = (n, gone = [], since = {}) => (d) => Array.from({ length: n }, (_, i) => i + 1)
  .filter((k) => (since[k] ?? k - 1) <= d && !gone.some(([who, from]) => who === k && d >= from && !(since[k] > from && d >= since[k])))
  .map((k) => m(id(k), iso(since[k] !== undefined && d >= since[k] ? since[k] : k - 1), 'm' + k));
/** Daily reads from day 0 to `to`, keeping the last view of places and queue. */
function live(to, who, s = emptyState(G), from = 0) {
  let r;
  for (let d = from; d <= to; d++) { r = applyReading(s, reading(who(d)), at(d)); s = r.state; }
  return r;
}
const nums = (list) => list.map((p) => num(p.id));

test('20 places, the rest wait in the order they boosted', () => {
  const r = live(21, crowd(22));
  assert.deepEqual(nums(r.places), Array.from({ length: 20 }, (_, i) => i + 1));
  assert.deepEqual(nums(r.queue), [21, 22]);
  assert.deepEqual(r.batch, { payout: DEC, startedBy: '2026-11-25' });
  assert.deepEqual([r.summary.spots, r.summary.waiting], [20, 2]);
});

test('stopping mid-month frees the place and the next in line moves up', () => {
  const who = crowd(22, [[5, 25]]);
  const r = live(25, who);
  assert.ok(!nums(r.places).includes(5) && nums(r.places).includes(21));
  assert.deepEqual(nums(r.queue), [22]);
  const later = live(61, who, r.state, 26);
  const jan = paid(later.state)[JAN].map((x) => x[0]);
  assert.ok(jan.includes(21) && !jan.includes(5) && !jan.includes(22));
});

const three = (gone) => (d) => [1, 2, 3].filter((k) => !(gone && k === 1 && d >= gone)).map((k) => m(id(k), iso(k - 41), 'm' + k));

test('moving up before payout day earns that batch, when the boost has its 30 days', () => {
  const s = days(emptyState(G), 2, 25, three(23), { maxSlots: 2 });
  assert.deepEqual(paid(s), { [DEC]: [[2, 1], [3, 1]] });
});

test('waiting on payout day pays nothing, then or later', () => {
  const s = days(emptyState(G), 2, 56, three(40), { maxSlots: 2 });
  assert.deepEqual(paid(s), { [DEC]: [[1, 1], [2, 1]], [JAN]: [[2, 1], [3, 1]] });
});

test('a batch is never more than the spots, not even by hand', () => {
  const many = Array.from({ length: 25 }, (_, i) => m(id(i + 1), iso(-40), 'm' + (i + 1)));
  let s = see(see(emptyState(G), 0, many), 25, many);
  assert.equal(s.batches[0].lines.reduce((n, l) => n + l.boosts, 0), 20);
  assert.throws(() => setBoosts(s, { id: id(1), boosts: 2, by: 'x' }, at(26)), /more than the 20 spots/);
  s = setBoosts(s, { id: id(2), boosts: 0, by: 'x' }, at(26)).state;
  s = setBoosts(s, { id: id(1), boosts: 2, by: 'x' }, at(26)).state;
  assert.equal(s.batches[0].lines.reduce((n, l) => n + l.boosts, 0), 20);
});

test('two boosts across the line: one holds the last place, one waits', () => {
  const boosters = [...crowd(19)(30), m(id(50), iso(25), 'Two')];
  const s = see(emptyState(G), 30, boosters, { messages: [msg(1, id(50), 25, 2)], total: 21 });
  const r = applyReading(s, { ...reading(boosters), total: 21 }, at(61));
  assert.equal(r.places.filter((p) => p.id === id(50)).length, 1);
  assert.equal(r.queue.filter((p) => p.id === id(50)).length, 1);
  assert.deepEqual(paid(r.state)[JAN].filter((x) => x[0] === 50), [[50, 1]]);
});

test('stopping and boosting again goes to the back of the line', () => {
  const who = crowd(22, [[1, 23]], { 1: 26 });
  const r = live(30, who);
  assert.deepEqual(nums(r.queue), [22, 1].slice(-r.queue.length));
  assert.equal(nums(r.queue).at(-1), 1);
  assert.ok(!nums(r.places).includes(1));
});

test('MAX_SLOTS is a setting, and lowering it keeps the oldest places', () => {
  const r = live(10, crowd(5));
  const low = applyReading(r.state, reading(crowd(5)(10)), at(11), { maxSlots: 2 });
  assert.deepEqual([nums(low.places), nums(low.queue)], [[1, 2], [3, 4, 5]]);
});

// ---------- the message ----------
const texts = (components) => components[0].components.filter((c) => c.type === 10).map((c) => c.content);
const all = (components) => texts(components).join('\n');
const length = (components) => texts(components).reduce((n, t) => n + t.length, 0);
// A fixed wording for the tests, so that editing message.md never breaks them.
const WORDS = `<!-- a note, not shown -->
# {amplifier_laugh} Title
Intro.
---
## {amplifier} How
{spots} spots, {min_days} days, counted on the {payout_day}.
---
## {clavigor} Board
-# {taken} of {spots} · {next_date}
{leaderboard}
---
## Waiting Line
{waiting_line}
---
-# Foot
`;

test('one container: banner on top, then the file, cut at each divider', () => {
  const view = applyReading(emptyState(G), reading([m(A, iso(-40)), m(B, iso(-40))]), at(1), { maxSlots: 1 });
  const c = message(view, { template: WORDS.replace(/\n/g, '\r\n'), emoji: { amplifier: '<:amplifier:11>', amplifier_laugh: '<a:amplifier_laugh:12>', clavigor: '<:clavigor:13>' } });
  assert.equal(c.length, 1);
  assert.deepEqual([c[0].type, c[0].accent_color], [17, ACCENT]);
  assert.equal(ACCENT, 0x2b3bff);
  assert.deepEqual(c[0].components.map((x) => x.type), [12, 10, 14, 10, 14, 10, 14, 10, 14, 10]);
  assert.equal(c[0].components[0].items[0].media.url, 'attachment://banner.jpg');
  const [head, how, board, waiting, foot] = texts(c);
  assert.equal(head, '# <a:amplifier_laugh:12> Title\nIntro.');
  assert.equal(how, '## <:amplifier:11> How\n1 spots, 30 days, counted on the 25th.');
  assert.match(board, new RegExp(`^## <:clavigor:13> Board\\n-# 1 of 1 · <t:\\d+:d>\\n1\\. <@${A}> · since <t:\\d+:d>$`));
  assert.match(waiting, new RegExp(`^## Waiting Line\\n1\\. <@${B}> · since <t:\\d+:d>$`));
  assert.equal(foot, '-# Foot');
  assert.equal(texts(message(view, { template: WORDS }))[1].split('\n')[0], '## How', 'no emoji uploaded: a plain heading');
});

test('the message.md in the repository is a working one', () => {
  const view = applyReading(emptyState(G), reading([m(A, iso(-40))]), at(1));
  const c = message(view, { template: readTemplate() });
  assert.ok(length(c) <= TEXT_LIMIT);
  assert.ok(all(c).includes(`<@${A}>`) && !all(c).includes('{'));
});

test('a broken or too long message.md is refused with the reason', () => {
  const view = applyReading(emptyState(G), reading([m(A, iso(-40))]), at(1));
  const no = (template, why) => assert.throws(() => message(view, { template }), why);
  no('', /is empty/);
  no(WORDS.replace('Intro.', '{amplifer} Intro.'), /has \{amplifer\}/);
  no(WORDS.replace('{spots} spots', '{spots spots'), /\{ or \}/);
  no(WORDS.replace('{leaderboard}', ''), /needs \{leaderboard\} exactly once \(found 0\)/);
  no(WORDS + '{waiting_line}', /needs \{waiting_line\} exactly once \(found 2\)/);
  no('<!-- open\n' + WORDS.slice(WORDS.indexOf('#')), /never closed/);
  no(WORDS + 'x'.repeat(2600), /too long/);
  no(WORDS + '\n---\nx'.repeat(20), /too many/);
});

test('the waiting line says whether a spot is free, and a person with 2 boosts holds 2 lines', () => {
  const two = { ...reading([m(A, iso(-40))], [msg(1, A, -40), msg(2, A, -40)]), total: 2 };
  const view = applyReading(emptyState(G), two, at(1), { maxSlots: 3 });
  const [, , board, waiting] = texts(message(view, { template: WORDS }));
  assert.equal(board.split('\n').filter((l) => l.includes(`<@${A}>`)).length, 2);
  assert.equal(waiting, '## Waiting Line\nNobody is waiting. The next boost gets a spot.');
  const full = applyReading(emptyState(G), two, at(1), { maxSlots: 2 });
  assert.equal(texts(message(full, { template: WORDS }))[3], '## Waiting Line\nThe line is empty.');
  assert.match(texts(message(applyReading(emptyState(G), reading([]), at(1)), { template: WORDS }))[2], /0 of 20 .*\nNo boosts yet\.$/);
});

test('made-up names stay plain harmless text, and the sample label is one small line', () => {
  const view = applyReading(emptyState(G), reading([m(A, iso(-40), '@everyone [x](http://bad) **b** {spots}\nline')]), at(1));
  const marked = message({ ...view, places: [{ ...view.places[0], id: null }] }, { template: WORDS, sample: true });
  assert.ok(!all(marked).includes('[x](') && !all(marked).includes('http://'));
  assert.equal(texts(marked)[2].split('\n')[2], '-# Sample data: these names are made up.');
  assert.equal(all(marked).match(/Sample data/g).length, 1);
  assert.equal(safeName('a_b'), 'a\\_b');
  assert.equal(safeName(''), 'Member');
});

test('the dates in the words follow the settings', () => {
  const view = applyReading(emptyState(G), reading([m(A, iso(-40))]), at(1), { maxSlots: 7 });
  assert.match(texts(message(view, { template: WORDS, payoutDay: 2 }))[1], /7 spots, 30 days, counted on the 2nd\./);
  assert.match(texts(message(view, { template: WORDS, payoutDay: 'last' }))[1], /counted on the last day\./);
});

test('long lists are cut to fit 4000 characters; the words never are', () => {
  const many = Array.from({ length: 400 }, (_, i) => m(id(100 + i), iso(-40)));
  for (const maxSlots of [20, 100]) {
    const view = applyReading(emptyState(G), reading(many), at(1), { maxSlots });
    const long = (p) => ({ ...p, id: null, name: 'long name '.repeat(5) });
    const c = message({ ...view, places: view.places.map(long), queue: view.queue.map(long) }, { template: WORDS });
    assert.ok(length(c) <= TEXT_LIMIT, String(length(c)));
    assert.match(texts(c)[3], /and \d+ more in line$/);
    assert.equal(texts(c)[4], '-# Foot');
    if (maxSlots === 100) assert.match(texts(c)[2], /\nand \d+ more$/);
  }
});

// ---------- the whole job, against a pretend Discord ----------
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'boosters-'));
const snapshot = (dir) => fs.existsSync(dir) ? fs.readdirSync(dir, { recursive: true }).filter((f) => fs.statSync(path.join(dir, f)).isFile()).sort().map((f) => `${f}:${fs.readFileSync(path.join(dir, f), 'utf8')}`).join('|') : '';
const json = (body, status = 200) => new Response(JSON.stringify(body), { status });
const member = (n, since) => ({ user: { id: id(n), username: 'user' + n }, premium_since: since });
const calls = [];
const EPOCH = 1420070400000;
const flake = (d, k = 0) => String((BigInt(T0 + d * DAY - EPOCH) << 22n) + BigInt(k));
const boostMsg = (d, who, k = 0, content = '', type = 8) => ({ id: flake(d, k), type, content, author: { id: who } });
const BOARD = '930000000000000001';
/** `board`: the pretend leaderboard channel, { messages: [], writes: [], deny: 0 } */
function discord({ pages = [[member(1, iso(-40))]], status = 200, membersStatus = 200, failPage = -1, system = [], channel = '910000000000000001', channelStatus = 200, flags = 0, total = null, board = { messages: [], writes: [], deny: 0 } } = {}) {
  let page = 0;
  return { sleep: async () => {}, fetchFn: async (url, init) => {
    calls.push({ url: String(url), method: init.method });
    if (status !== 200) return json({ message: 'no' }, status);
    const u = new URL(url);
    const one = u.pathname.match(/\/members\/(\d+)$/);
    if (one) { const found = pages.flat().find((x) => x.user.id === one[1]); return found ? json(found) : json({ code: 10007 }, 404); }
    if (u.pathname.endsWith('/members') && membersStatus !== 200) return json({}, membersStatus);
    if (u.pathname.endsWith('/members')) { const i = page++ % Math.max(1, pages.length); return i === failPage ? json({}, 401) : json(pages[i] || []); }
    if (u.pathname.endsWith('/users/@me')) return json({ id: 'bot' });
    if (u.pathname.endsWith('/applications/bot/emojis')) {
      if (init.method === 'GET') return json({ items: board.emojis || [] });
      (board.emojis ||= []).push({ id: String(950000000000000001n + BigInt(board.emojis?.length || 0)), name: JSON.parse(init.body).name, animated: JSON.parse(init.body).image.startsWith('data:image/webp') }); return json(board.emojis.at(-1));
    }
    if (u.pathname.includes(`/channels/${BOARD}/`)) {
      if (init.method === 'GET') return json(board.messages);
      const body = JSON.parse(init.body.get('payload_json'));
      body.file = init.body.get('files[0]');
      board.writes.push({ method: init.method, body });
      if (board.deny) return json({ code: 50013 }, board.deny);
      const stored = structuredClone(body.components);   // Discord turns attachment:// into its own address
      const media = stored[0].components[0].items[0].media;
      media.url = media.url.replace('attachment://', 'https://cdn.discordapp.com/attachments/1/2/') + '?ex=1';
      if (init.method === 'POST') { const msg = { id: String(940000000000000001n + BigInt(board.writes.length)), author: { id: 'bot' }, flags: body.flags, components: stored }; board.messages.push(msg); return json(msg); }
      const msg = board.messages.find((x) => u.pathname.endsWith('/' + x.id));
      if (!msg) return json({ code: 10008 }, 404);
      msg.components = stored; return json(msg);
    }
    if (u.pathname.endsWith('/messages')) {
      if (channelStatus !== 200) return json({}, channelStatus);
      const before = u.searchParams.get('before'), after = u.searchParams.get('after');
      const all = [...system].sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1));
      const hit = after ? all.filter((x) => BigInt(x.id) > BigInt(after)).slice(0, 100) : all.filter((x) => !before || BigInt(x.id) < BigInt(before)).slice(-100);
      return json(hit.reverse());
    }
    return json({ system_channel_id: channel, system_channel_flags: flags, premium_subscription_count: total ?? undefined, approximate_member_count: 500 });
  } };
}
const env = (dir, extra = {}) => ({ DATA_DIR: dir, HOLDER_DIR: path.join(dir, 'no-uploads'), GUILD_ID: G, DISCORD_BOT_TOKEN: 'test-token-not-real', ...extra });

test('the job reads every page, writes the lists, and only ever sends GET to discord.com', async () => {
  const dir = tmp(); calls.length = 0;
  const full = Array.from({ length: 1000 }, (_, i) => member(1000 + i, i === 3 ? iso(-40) : null));
  await run(env(dir), { now: at(24), io: discord({ pages: [full, [member(1, iso(-40))]] }) });
  const r = await run(env(dir), { now: at(25), io: discord({ pages: [full, [member(1, iso(-40))]] }) });
  assert.equal(r.scanned, 1001);
  assert.equal(r.newLines, 2);
  assert.ok(fs.existsSync(path.join(dir, 'lists', `${DEC}.csv`)));
  assert.ok(calls.every((c) => c.method === 'GET' && c.url.startsWith('https://discord.com/api/v10/')));
  assert.ok(calls.some((c) => c.url.includes(`after=${id(1999)}`)));
});

test('Discord down for a day changes nothing; the next day catches up with the right dates', async () => {
  const dir = tmp();
  await run(env(dir), { now: at(24), io: discord() });
  const before = snapshot(dir);
  await assert.rejects(run(env(dir), { now: at(25), io: discord({ status: 503 }) }), /503/);
  assert.equal(snapshot(dir), before);
  const r = await run(env(dir), { now: at(26), io: discord() });
  assert.equal(r.newLines, 1);
  assert.match(fs.readFileSync(path.join(dir, 'lists', `${DEC}.csv`), 'utf8'), /listed 1 day/);
});

test('a half-read list, a wrong token or the intent switched off change nothing and say why', async () => {
  const dir = tmp();
  await run(env(dir), { now: at(0), io: discord() });
  const before = snapshot(dir);
  const full = Array.from({ length: 1000 }, (_, i) => member(1000 + i, null));
  await assert.rejects(run(env(dir), { now: at(1), io: discord({ pages: [full, []], failPage: 1 }) }), /401.*token/);
  await assert.rejects(run(env(dir), { now: at(1), io: discord({ membersStatus: 403 }) }), /Server Members Intent/);
  await assert.rejects(run(env(dir), { now: at(1), io: discord({ pages: [[]] }) }), /empty/);
  assert.equal(snapshot(dir), before);
});

test('missing settings, another server, or lost memory stop the job', async () => {
  const dir = tmp();
  await assert.rejects(run(env(dir, { GUILD_ID: '' }), { io: discord() }), /GUILD_ID/);
  await assert.rejects(run(env(dir, { DISCORD_BOT_TOKEN: '' }), { io: discord() }), /TOKEN/);
  await assert.rejects(run(env(dir, { COUNT_FROM: 'January' }), { io: discord() }), /COUNT_FROM/);
  await assert.rejects(run(env(dir, { PAYOUT_DAY: '40' }), { io: discord() }), /PAYOUT_DAY/);
  await run(env(dir), { now: at(30), io: discord() });
  await assert.rejects(run(env(dir, { GUILD_ID: '900000000000000002' }), { io: discord() }), /another server/);
  fs.rmSync(path.join(dir, 'state.json'));
  await assert.rejects(run(env(dir), { now: at(31), io: discord() }), /state\.json is missing/);
});

test('boosts made before the bot started are read back from the channel history, page by page', async () => {
  const dir = tmp(); calls.length = 0;
  // two boosts on day 0, then 250 join messages, first read on day 30
  const system = [boostMsg(-40, id(1), 1), boostMsg(-40, id(1), 2), ...Array.from({ length: 250 }, (_, k) => boostMsg(1 + k / 20, id(500), k, '', 7)), boostMsg(-200, id(1), 3)];
  await run(env(dir), { now: at(24), io: discord({ system, total: 2 }) });
  const r = await run(env(dir), { now: at(25), io: discord({ system, total: 2 }) });
  assert.equal(r.channel, 'read');
  assert.equal(r.boosts, 2);
  assert.ok(calls.filter((c) => c.url.includes('/messages')).length >= 3, 'walked back several pages');
  const csv = fs.readFileSync(path.join(dir, 'lists', `${DEC}.csv`), 'utf8');
  assert.ok(csv.includes(',2,10000,,messages,'), csv);
});

test('after the first run only newer messages are asked for, and nothing is counted twice', async () => {
  const dir = tmp();
  const system = [boostMsg(-40, id(1), 1)];
  await run(env(dir), { now: at(1), io: discord({ system, total: 1 }) });
  calls.length = 0;
  system.push(boostMsg(2, id(1), 2));
  const r = await run(env(dir), { now: at(3), io: discord({ system, total: 2 }) });
  assert.equal(r.newBoostMessages, 1);
  assert.equal(r.boosts, 2);
  assert.ok(calls.some((c) => /messages\?limit=100&after=/.test(c.url)) && !calls.some((c) => /before=/.test(c.url)));
});

test('a hidden channel or no System Messages Channel is flagged, and counting goes on with 1', async () => {
  for (const opts of [{ channelStatus: 403 }, { channel: null }]) {
    const dir = tmp();
    await run(env(dir), { now: at(0), io: discord(opts) });
    const r = await run(env(dir), { now: at(25), io: discord(opts) });
    assert.equal(r.channel, 'NOT READ');
    assert.ok(r.note);
    assert.equal(r.newLines, 1);
    assert.match(fs.readFileSync(path.join(dir, 'spots.csv'), 'utf8'), /could not be read/);
  }
});

test('the channel answering with a server error stops the run, so nothing is listed as 1 by mistake', async () => {
  const dir = tmp();
  await assert.rejects(run(env(dir), { now: at(30), io: discord({ channelStatus: 500 }) }), /500/);
  assert.equal(snapshot(dir), '');
});

test('boost messages switched off is noted; the history that exists is still counted', async () => {
  const r = await run(env(tmp()), { now: at(30), io: discord({ flags: 2, system: [boostMsg(-40, id(1), 1, '2')], total: 2 }) });
  assert.match(r.note, /switched off/);
  assert.equal(r.boosts, 2);
});

test('the set form still works as an optional correction', async () => {
  const dir = tmp();
  for (const d of [0, 25]) await run(env(dir), { now: at(d), io: discord({ system: [boostMsg(-40, id(1), 1)], total: 1 }) });
  set({ DATA_DIR: dir, MEMBER_ID: ` ${id(1)} `, BOOSTS: '2', APP_USERNAME: 'member-one\n', GITHUB_ACTOR: 'mod' }, at(26));
  const csv = fs.readFileSync(path.join(dir, 'lists', `${DEC}.csv`), 'utf8');
  assert.ok(csv.includes(',2,10000,member-one,hand,,mod,'), csv);
});

test('one message: posted once, edited in place, left alone when unchanged, never pinging', async () => {
  const dir = tmp(), board = { messages: [], writes: [], deny: 0 };
  const go = (d, pages) => run(env(dir, { LEADERBOARD_CHANNEL_ID: BOARD }), { now: at(d), io: discord({ pages, board }) });
  assert.equal((await go(1)).leaderboard, 'posted');
  assert.equal((await go(2)).leaderboard, 'unchanged');
  assert.equal((await go(3, [[member(1, iso(-40)), member(2, iso(2))]])).leaderboard, 'edited');
  assert.deepEqual(board.writes.map((w) => w.method), ['POST', 'PATCH']);
  assert.equal(board.messages.length, 1);
  assert.deepEqual(board.emojis.map((e) => e.name), ['amplifier', 'amplifier_laugh', 'clavigor']);
  for (const { body } of board.writes) {
    assert.equal(body.flags, COMPONENTS_V2);
    assert.deepEqual(body.allowed_mentions, { parse: [] });
    assert.ok(!('content' in body) && !('embeds' in body));
    const name = body.components[0].components[0].items[0].media.url.slice('attachment://'.length);
    assert.deepEqual(body.attachments, [{ id: 0, filename: name }]);
    assert.ok(body.file.size > 0 && body.file.size < 500_000, String(body.file.size));
  }
});

test('an edited wording changes the message; a broken one leaves the old message and says why', async () => {
  const dir = tmp(), board = { messages: [], writes: [], deny: 0, emojis: [{ id: '961', name: 'amplifier_laugh', animated: true }] };
  await run(env(dir, { LEADERBOARD_CHANNEL_ID: BOARD }), { now: at(1), io: discord({ board }) });
  const view = applyReading(emptyState(G), reading([m(A, iso(-40))]), at(1));
  const send = (template) => publish({ token: 'test-token-not-real', channelId: BOARD, view, settings: { template } }, discord({ board }));
  assert.equal((await send(WORDS.replace('Intro.', 'Hello @everyone <@&900000000000000009>'))).did, 'edited');
  assert.match(texts(board.messages[0].components)[0], /<a:amplifier_laugh:961> Title\nHello @everyone/);
  assert.deepEqual(board.writes.at(-1).body.allowed_mentions, { parse: [] });
  const before = JSON.stringify(board.messages), writes = board.writes.length;
  await assert.rejects(send(WORDS.replace('{leaderboard}', '{leaderbord}')), /message\.md has \{leaderbord\}/);
  assert.equal(JSON.stringify(board.messages), before);
  assert.equal(board.writes.length, writes);
});

test('lost memory edits the old message; a deleted one is posted again; a refusal keeps the count', async () => {
  const dir = tmp(), board = { messages: [], writes: [], deny: 0 };
  const go = (d, where = dir, pages) => run(env(where, { LEADERBOARD_CHANNEL_ID: BOARD }), { now: at(d), io: discord({ pages, board }) });
  await go(1);
  assert.equal((await go(2, tmp())).leaderboard, 'unchanged');
  assert.equal(board.messages.length, 1);
  assert.equal(board.emojis.length, 3);
  board.messages.splice(0, 1);
  assert.equal((await go(3, dir, [[member(2, iso(-40))]])).leaderboard, 'posted');
  board.deny = 403;
  await assert.rejects(go(30, dir, [[member(3, iso(-40))]]), /Attach Files/);
  assert.ok(fs.readFileSync(path.join(dir, 'lists', `${DEC}.csv`), 'utf8').includes(id(3)));
});

test('a failed or partial read leaves the files and the leaderboard untouched', async () => {
  const dir = tmp(), board = { messages: [], writes: [], deny: 0 };
  const go = (d, opts) => run(env(dir, { LEADERBOARD_CHANNEL_ID: BOARD }), { now: at(d), io: discord({ board, system: [boostMsg(-40, id(1), 1)], ...opts }) });
  await go(1);
  const before = snapshot(dir), writes = board.writes.length;
  const full = Array.from({ length: 1000 }, (_, i) => member(1000 + i, i < 3 ? iso(-40) : null));
  await assert.rejects(go(2, { pages: [full, []], failPage: 1 }), /401/);
  await assert.rejects(go(2, { channelStatus: 500 }), /500/);
  await assert.rejects(go(2, { channelStatus: 403 }), /cannot read the System Messages Channel/);
  await assert.rejects(go(2, { status: 503 }), /503/);
  assert.equal(snapshot(dir), before);
  assert.equal(board.writes.length, writes);
});

test('between the daily full reads only known boosters and new boost messages are looked up', async () => {
  const dir = tmp(), system = [boostMsg(-40, id(1), 1)];
  const go = (now, pages, total) => { calls.length = 0; return run(env(dir), { now, io: discord({ pages, system, total }) }); };
  const listed = () => calls.some((c) => c.url.includes('/members?limit=1000'));
  assert.equal((await go(at(1), [[member(1, iso(-40))]], 1)).read, 'every member');
  let r = await go(at(1, 2), [[member(1, iso(-40))]], 1);
  assert.equal(r.read, 'known boosters');
  assert.ok(!listed() && calls.some((c) => c.url.endsWith(`/members/${id(1)}`)));
  r = await go(at(1, 3), [[member(1, iso(-40)), member(2, at(1, 3).toISOString())]], 2);   // the total moved
  assert.equal(r.read, 'every member');
  assert.equal(r.spots, 2);
  r = await go(at(1, 4), [[member(2, at(1, 3).toISOString())]], 2);                       // one left the server
  assert.deepEqual([r.read, r.spots, r.ended], ['known boosters', 1, 1]);
  assert.equal((await go(at(3), [[member(2, at(1, 3).toISOString())]], 2)).read, 'every member');
});

test('the holder file fills in the app username on the booster lists', async () => {
  const dir = tmp(), uploads = tmp();
  fs.writeFileSync(path.join(uploads, 'holders-2027-01-15.csv'), `discord_id,app_username,standing\r\n${id(1)},member-one,none\r\n`);
  for (const d of [0, 25]) await run(env(dir, { HOLDER_DIR: uploads }), { now: at(d), io: discord() });
  assert.ok(fs.readFileSync(path.join(dir, 'lists', `${DEC}.csv`), 'utf8').includes(',member-one,'));
  assert.match(fs.readFileSync(path.join(dir, 'spots.csv'), 'utf8'), /,member-one,/);
});

test('the booster job never touches roles', () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  for (const f of ['core.mjs', 'discord.mjs', 'leaderboard.mjs', 'run.mjs', 'set.mjs', 'store.mjs']) assert.doesNotMatch(fs.readFileSync(path.join(here, f), 'utf8'), /\/roles\/|DELETE/, f);
});

// The memory branch, with a local pretend GitHub. Skipped where bash is not available.
const here = path.dirname(fileURLToPath(import.meta.url));
let bash = true; try { execFileSync('bash', ['-c', 'true']); } catch { bash = false; }
test('the data branch: first run, second run, nothing to save, and no start-from-zero when GitHub is unreachable', { skip: !bash }, () => {
  const root = tmp(), script = path.join(here, 'data-branch.sh').replace(/\\/g, '/');
  const git = (cwd, ...a) => execFileSync('git', a, { cwd, stdio: 'pipe' }).toString();
  const sh = (cwd, ...a) => execFileSync('bash', [script, ...a], { cwd, stdio: 'pipe' }).toString();
  git(root, 'init', '-q', '--bare', 'hub.git');
  const clone = (name) => {
    git(root, 'clone', '-q', 'hub.git', name);
    const dir = path.join(root, name);
    git(dir, 'config', 'user.email', 't@t'); git(dir, 'config', 'user.name', 't');
    return dir;
  };
  const one = clone('one');
  fs.writeFileSync(path.join(one, 'code.txt'), 'code'); git(one, 'add', '-A'); git(one, 'commit', '-qm', 'code'); git(one, 'push', '-q', 'origin', 'HEAD:main');
  sh(one, 'open');
  assert.deepEqual(fs.readdirSync(path.join(one, 'data')).filter((f) => f !== '.git'), []);   // no code on the memory branch
  fs.writeFileSync(path.join(one, 'data', 'state.json'), '{"a":1}');
  sh(one, 'save', 'first');
  const two = clone('two');
  git(two, 'checkout', '-q', '-B', 'main', 'origin/main');
  sh(two, 'open');
  assert.equal(fs.readFileSync(path.join(two, 'data', 'state.json'), 'utf8'), '{"a":1}');
  assert.match(sh(two, 'save', 'again'), /Nothing changed/);
  const three = clone('three');
  git(three, 'checkout', '-q', '-B', 'main', 'origin/main');
  git(three, 'remote', 'set-url', 'origin', path.join(root, 'gone.git'));
  assert.throws(() => sh(three, 'open'));
  assert.ok(!fs.existsSync(path.join(three, 'data')));
});
