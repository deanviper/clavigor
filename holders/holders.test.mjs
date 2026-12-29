// node --test holders/holders.test.mjs     (nothing to install, no token, nothing leaves the machine)
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateFeed, plan, changeLimit, unsafeRole } from './core.mjs';
import { getFeed } from './feed.mjs';
import { run } from './run.mjs';

const G = '900000000000000001', HOLDER = '920000000000000001', OTHER = '920000000000000002';
const NOW = new Date('2027-01-15T02:00:00Z');
const id = (n) => String(800000000000000000n + BigInt(n));
const row = (n, staked = 0, other = false) => ({ discord_id: id(n), staked, standing: other ? 'member' : '' });
const feed = (rows, more = {}) => ({ version: 1, generated_at: '2027-01-15T01:00:00Z', count: rows.length, rows, ...more });
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'holders-'));
const csv = (rows) => ['discord_id,app_username,standing,staked', ...rows.map((r) => [r.discord_id, r.app_username ?? '', r.standing ?? '', r.staked ?? ''].join(','))].join('\n') + '\n';
/** A folder holding one upload. */
const file = (content, date = '2027-01-15') => { const d = tmp(); fs.writeFileSync(path.join(d, `holders-${date}.csv`), typeof content === 'string' ? content : csv(content.rows)); return d; };

/** A pretend server: members, roles, and a record of every change. */
function server(members, { roles = [{ id: HOLDER, permissions: '0' }, { id: OTHER, permissions: '0' }], fail = 0 } = {}) {
  const people = new Map(members.map((m) => [m.id, { roles: [], username: 'user' + m.id.slice(-4), ...m }]));
  const writes = [];
  const json = (b, s = 200) => new Response(JSON.stringify(b), { status: s });
  return {
    people, writes,
    has: (n, role) => people.get(id(n)).roles.includes(role),
    fetchFn: async (url, init = {}) => {
      const u = new URL(url);
      assert.equal(u.host, 'discord.com');
      if ((init.method || 'GET') === 'GET') {
        if (u.pathname.endsWith('/roles')) return json(roles);
        return json([...people.values()].map((m) => ({ user: { id: m.id, username: m.username, bot: m.bot }, roles: m.roles })));
      }
      const [, member, role] = u.pathname.match(/members\/(\d+)\/roles\/(\d+)/);
      writes.push(`${init.method} ${member} ${role}`);
      if (fail) return json({}, fail);
      const m = people.get(member);
      m.roles = init.method === 'PUT' ? [...new Set([...m.roles, role])] : m.roles.filter((r) => r !== role);
      return new Response(null, { status: 204 });
    },
  };
}
const env = (dir, f, extra = {}) => ({ HOLDERS_ENABLED: 'true', GUILD_ID: G, DISCORD_BOT_TOKEN: 'test-token-not-real', HOLDER_DIR: f, DATA_DIR: dir, HOLDER_ROLE_ID: HOLDER, HOLDER_MIN_AMOUNT: '100000', ...extra });
const quiet = (s, extra = {}) => ({ now: NOW, fetchFn: s.fetchFn, sleep: async () => {}, log: () => {}, ...extra });
const members = (...n) => n.map((x) => ({ id: id(x) }));

test('switched off by default: nothing is read or changed', async () => {
  const s = server(members(1));
  const r = await run({ ...env(tmp(), '/no/such/folder'), HOLDERS_ENABLED: '' }, quiet(s));
  assert.equal(r.off, true);
  assert.equal(s.writes.length, 0);
});

test('a dry run prints who would get what and changes nothing, even while switched off', async () => {
  const s = server(members(1, 2)), dir = tmp(), lines = [];
  const r = await run({ ...env(dir, file(feed([row(1, 250000), row(2, 300000)]))), HOLDERS_ENABLED: '', DRY_RUN: 'true' }, quiet(s, { log: (l) => lines.push(l) }));
  assert.deepEqual([r.mode, r.add, r.remove], ['DRY RUN', 2, 0]);
  assert.deepEqual(lines, [`would ADD holder ${id(1)}`, `would ADD holder ${id(2)}`]);
  assert.equal(s.writes.length, 0);
  assert.ok(!fs.existsSync(path.join(dir, 'holders-state.json')));
  assert.ok(!lines.join().includes('250000'));
});

test('the Holder role is given at or above the minimum and taken back when no longer true', async () => {
  const s = server(members(1, 2, 3)), dir = tmp();
  await run(env(dir, file(feed([row(1, 100000), row(2, 99999, true), row(3, 0)]))), quiet(s));
  assert.ok(s.has(1, HOLDER) && !s.has(2, HOLDER) && !s.has(3, HOLDER));
  const r = await run(env(dir, file(feed([row(1, 5), row(2, 200000), row(3, 0)]))), quiet(s));
  assert.deepEqual([r.add, r.remove, r.done], [1, 1, 2]);
  assert.ok(!s.has(1, HOLDER) && s.has(2, HOLDER));
  assert.ok(s.writes.every((w) => w.endsWith(HOLDER)) && s.writes.some((w) => w.startsWith('DELETE ')), 'one role only, both ways');
});

test('a role someone was given by hand is left alone; an account that unlinks loses only what the job gave', async () => {
  const s = server([{ id: id(1), roles: [HOLDER, OTHER] }, { id: id(2), roles: [OTHER] }]), dir = tmp();
  await run(env(dir, file(feed([row(2, 500000)]))), quiet(s));
  assert.ok(s.has(1, HOLDER) && s.has(2, HOLDER));
  await run(env(dir, file(feed([row(3, 1)]))), quiet(s));
  assert.ok(s.has(1, HOLDER) && !s.has(2, HOLDER) && s.has(1, OTHER) && s.has(2, OTHER));
});

test('standing or a staked amount both work, and standing alone needs no minimum', async () => {
  const s = server(members(1, 2, 3, 4));
  const text = `\uFEFFDiscord_ID;App_Username;Standing\r\n${id(1)};"a;b";holder\r\n${id(2)};x;Holder + Member\r\n${id(3)};y;Member\r\n${id(4)};z;none\r\n`;
  await run(env(tmp(), file(text), { HOLDER_MIN_AMOUNT: '' }), quiet(s));
  assert.ok(s.has(1, HOLDER) && s.has(2, HOLDER) && !s.has(3, HOLDER) && !s.has(4, HOLDER));
  assert.ok(s.writes.every((w) => w.endsWith(HOLDER)), 'other roles are given by hand, never by the job');
  await assert.rejects(run(env(tmp(), file({ rows: [row(1, 500000)] }), { HOLDER_MIN_AMOUNT: '' }), quiet(s)), /HOLDER_MIN_AMOUNT/);
});

test('the newest upload wins, a misnamed file is refused and an empty folder waits', async () => {
  const s = server(members(1)), d = file({ rows: [row(1, 0)] }, '2027-01-10');
  fs.writeFileSync(path.join(d, 'holders-2027-01-14.csv'), csv([row(1, 200000)]));
  await run(env(tmp(), d), quiet(s));
  assert.ok(s.has(1, HOLDER));
  const wrong = tmp(); fs.writeFileSync(path.join(wrong, 'export.csv'), csv([row(1, 1)]));
  await assert.rejects(run(env(tmp(), wrong), quiet(s)), /holders-YYYY-MM-DD/);
  assert.match((await run(env(tmp(), tmp()), quiet(s))).waiting, /uploaded/);
});

test('a stale, older, future, half, empty, broken or shrunken list changes nothing', async () => {
  const s = server(members(1)), dir = tmp();
  const many = Array.from({ length: 30 }, (_, i) => row(i + 1, 200000, true));
  await run(env(dir, file({ rows: many }, '2027-01-14')), quiet(s));
  const writes = s.writes.length, state = fs.readFileSync(path.join(dir, 'holders-state.json'), 'utf8');
  const bad = [
    file({ rows: many }, '2026-12-01'),                                        // older than 31 days
    file({ rows: many }, '2027-01-12'),                                        // older than the last
    file({ rows: many }, '2027-01-20'),                                        // dated ahead
    file('discord_id,app_username,standing,staked\n'),                    // empty
    file({ rows: many.slice(0, 10) }),                                         // shrank
    file({ rows: many.map((r) => ({ ...r, staked: 1 })) }),                    // holders and totals collapsed
    file({ rows: many.map((r) => ({ ...r, discord_id: '8.00000E+17' })) }),    // a spreadsheet ruined the IDs
    file(csv(many).slice(0, 600) + ',"'),                                      // cut off
    file('id,name\n1,2\n'),                                                    // not this file
  ];
  for (const b of bad) await assert.rejects(run(env(dir, b), quiet(s)));
  assert.equal(s.writes.length, writes);
  assert.equal(fs.readFileSync(path.join(dir, 'holders-state.json'), 'utf8'), state);
});

test('a person can approve a list that really did shrink', async () => {
  const s = server(members(1)), dir = tmp();
  const many = Array.from({ length: 30 }, (_, i) => row(i + 1, 200000));
  await run(env(dir, file({ rows: many }, '2027-01-14'), { ALLOW_LARGE_CHANGE: 'true' }), quiet(s));
  await assert.rejects(run(env(dir, file({ rows: many.slice(0, 10) })), quiet(s)), /shrank/);
  const r = await run(env(dir, file({ rows: many.slice(0, 10) }), { ALLOW_LARGE_CHANGE: 'true' }), quiet(s));
  assert.equal(r.accounts, 10);
});

test('a broken row never costs a member their role', async () => {
  const s = server(members(1, 2)), dir = tmp();
  await run(env(dir, file(feed([row(1, 200000), row(2, 200000)]))), quiet(s));
  const r = await run(env(dir, file(feed([{ discord_id: id(1) }, row(2, 200000)]))), quiet(s));
  assert.equal(r.remove, 0);
  assert.ok(s.has(1, HOLDER));
});

test('too many changes in one run stops everything until a person approves it', async () => {
  const many = Array.from({ length: 30 }, (_, i) => i + 1);
  const s = server(members(...many)), dir = tmp(), f = file(feed(many.map((n) => row(n, 200000))));
  await assert.rejects(run(env(dir, f), quiet(s)), /more than the 10 allowed/);
  assert.equal(s.writes.length, 0);
  const r = await run(env(dir, f, { ALLOW_LARGE_CHANGE: 'true' }), quiet(s));
  assert.equal(r.done, 30);
  assert.equal(changeLimit(JSON.parse(fs.readFileSync(path.join(dir, 'holders-state.json'))).managed, 0.2), 10);
  const big = Object.fromEntries(Array.from({ length: 500 }, (_, i) => [id(i), [HOLDER]]));
  assert.equal(changeLimit(big, 0.2), 100);
});

test('it refuses a role with power, a managed role and everyone', async () => {
  assert.match(unsafeRole({ id: HOLDER, permissions: '8' }, G), /moderation/);
  assert.match(unsafeRole({ id: HOLDER, permissions: '0', managed: true }, G), /belongs/);
  assert.match(unsafeRole({ id: G, permissions: '0' }, G), /everyone/);
  assert.match(unsafeRole(undefined, G), /exist/);
  const s = server(members(1), { roles: [{ id: HOLDER, permissions: String(1n << 28n) }, { id: OTHER, permissions: '0' }] });
  await assert.rejects(run(env(tmp(), file(feed([row(1, 200000)]))), quiet(s)), /holder: that role has moderation/);
  assert.equal(s.writes.length, 0);
});

test('a refused role change is not recorded, and the run gives up after five in a row', async () => {
  const many = Array.from({ length: 8 }, (_, i) => i + 1);
  const s = server(members(...many), { fail: 403 }), dir = tmp();
  const r = await run(env(dir, file(feed(many.map((n) => row(n, 200000))))), quiet(s));
  assert.deepEqual([r.done, r.failed, r.left], [0, 5, 3]);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'holders-state.json'))).managed, {});
});

test('the signed request: https only, signature headers, a wrong reply signature is refused', async () => {
  const secret = 'not-a-real-secret', body = JSON.stringify(feed([row(1)]));
  const sign = (d) => crypto.createHmac('sha256', secret).update(d).digest('hex');
  let seen;
  const fetchFn = (signature) => async (url, init) => { seen = { url: String(url), h: init.headers }; return new Response(body, { headers: signature ? { 'x-response-signature': signature } : {} }); };
  const e = { FEED_URL: 'https://example.invalid/feed?x=1', FEED_SECRET: secret };
  assert.equal((await getFeed(e, { fetchFn: fetchFn(sign(body)), now: NOW })).list.count, 1);
  assert.equal(seen.h['x-signature'], sign(`${seen.h['x-timestamp']}.GET./feed?x=1`));
  await assert.rejects(getFeed(e, { fetchFn: fetchFn('00') }), /signature/);
  await assert.rejects(getFeed({ ...e, FEED_REQUIRE_SIGNATURE: '1' }, { fetchFn: fetchFn('') }), /not signed/);
  await assert.rejects(getFeed({ FEED_URL: 'http://example.invalid/feed' }, { fetchFn: fetchFn('') }), /https/);
});

test('the address feed uses the same columns as the file', () => {
  const r = validateFeed(feed([{ discord_id: id(1), app_username: 'a', standing: 'holder member' }, { discord_id: id(2), staked: '150000.5' }]), NOW, null, { min: 100000 });
  assert.deepEqual(r.rows.map((x) => x.holder), [true, true]);
  assert.equal(plan(r, [], [], {}).notInServer, 2);
});

let bash = true; try { execFileSync('bash', ['-c', 'true']); } catch { bash = false; }
test('its memory goes to its own branch, holders-data', { skip: !bash }, () => {
  const root = tmp(), script = fileURLToPath(new URL('../boosters/data-branch.sh', import.meta.url)).replace(/\\/g, '/');
  const git = (cwd, ...a) => execFileSync('git', a, { cwd, stdio: 'pipe' }).toString();
  const sh = (cwd, ...a) => execFileSync('bash', [script, ...a], { cwd, stdio: 'pipe', env: { ...process.env, DATA_BRANCH: 'holders-data' } }).toString();
  git(root, 'init', '-q', '--bare', 'hub.git');
  git(root, 'clone', '-q', 'hub.git', 'one');
  const one = path.join(root, 'one');
  git(one, 'config', 'user.email', 't@t'); git(one, 'config', 'user.name', 't');
  fs.writeFileSync(path.join(one, 'code.txt'), 'code'); git(one, 'add', '-A'); git(one, 'commit', '-qm', 'code'); git(one, 'push', '-q', 'origin', 'HEAD:main');
  sh(one, 'open');
  fs.writeFileSync(path.join(one, 'data', 'holders-state.json'), '{}');
  sh(one, 'save', 'first');
  assert.match(git(one, 'ls-remote', '--heads', 'origin'), /holders-data/);
  assert.doesNotMatch(git(one, 'ls-remote', '--heads', 'origin'), /boosters-data/);
});
