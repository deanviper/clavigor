// The Holder role job. It gives the role and takes it back. The bot needs Manage Roles only for this job. Settings come from the environment only:
//   HOLDERS_ENABLED ("true" to change anything; off by default)   DRY_RUN ("true": show what would happen, change nothing)
//   GUILD_ID  DISCORD_BOT_TOKEN  DATA_DIR
//   The list: the newest holders-YYYY-MM-DD.csv in HOLDER_DIR (./holders/upload), or FEED_URL (+ FEED_SECRET) later.
//   HOLDER_ROLE_ID (+ HOLDER_MIN_AMOUNT when the list gives amounts)
//   MAX_CHANGE_SHARE (default 0.2)    ALLOW_LARGE_CHANGE ("true" for one approved big run)
// Prints Discord IDs and the role name only. Never amounts, app usernames, the token or the feed address.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { get, readMembers } from '../boosters/discord.mjs';
import { validateFeed, plan, changeLimit, unsafeRole, Refused } from './core.mjs';
import { getFeed } from './feed.mjs';

const loadState = (dir, guildId) => {
  const file = path.join(dir, 'holders-state.json');
  if (!fs.existsSync(file)) return { version: 1, guildId, managed: {}, feed: null };
  const s = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (s.version !== 1 || !s.managed) throw new Error('holders-state.json is not in the expected shape');
  if (s.guildId !== guildId) throw new Error('this data belongs to another server: use an empty data folder for a new server');
  return s;
};
const saveState = (dir, s) => {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'holders-state.json');
  fs.writeFileSync(file + '.tmp', JSON.stringify(s, null, 1) + '\n');
  fs.renameSync(file + '.tmp', file);
};

export async function run(env, { now = new Date(), fetchFn = fetch, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), log = console.log, budgetMs = 10 * 60_000 } = {}) {
  const enabled = env.HOLDERS_ENABLED === 'true', dry = env.DRY_RUN === 'true';
  if (!enabled && !dry) return { off: true };
  const guildId = env.GUILD_ID, token = env.DISCORD_BOT_TOKEN;
  if (!/^\d{17,20}$/.test(guildId || '')) throw new Error('GUILD_ID is missing or not a server ID');
  if (!token) throw new Error('DISCORD_BOT_TOKEN is not set');

  const min = env.HOLDER_MIN_AMOUNT ? Number(env.HOLDER_MIN_AMOUNT) : 0;
  if (env.HOLDER_MIN_AMOUNT && !(min > 0)) throw new Error('HOLDER_MIN_AMOUNT must be a number above 0');
  if (!env.HOLDER_ROLE_ID) throw new Error('set HOLDER_ROLE_ID');
  const rules = [{ key: 'holder', roleId: env.HOLDER_ROLE_ID, qualifies: (r) => r.holder }];
  const share = env.MAX_CHANGE_SHARE ? Number(env.MAX_CHANGE_SHARE) : 0.2;
  if (!(share >= 0 && share <= 1)) throw new Error('MAX_CHANGE_SHARE must be between 0 and 1');

  const io = { fetchFn, sleep };
  const dir = env.DATA_DIR || './data';
  const state = loadState(dir, guildId);
  const got = await getFeed(env, { fetchFn, now });
  if (!got) return { waiting: 'no holder file has been uploaded yet' };
  const feed = validateFeed(got.list, now, state.feed, {
    min, needMin: true, override: env.ALLOW_LARGE_CHANGE === 'true',
    // A file uploaded by hand carries a date, not a time, and stays good for a month.
    ...(got.uploaded ? { maxAgeHours: 31 * 24, aheadHours: 36 } : {}),
  });

  const rolesAnswer = await get(`/guilds/${guildId}/roles`, token, io);
  if (!rolesAnswer.ok) throw new Error(`Discord answered ${rolesAnswer.status} for the server roles`);
  const roles = await rolesAnswer.json();
  for (const rule of rules) {
    const why = unsafeRole(roles.find((r) => r.id === rule.roleId), guildId);
    if (why) throw new Error(`${rule.key}: ${why}`);
  }

  const members = await readMembers(guildId, token, io);
  const p = plan(feed, members, rules, state.managed);
  const changes = p.changes;
  const summary = {
    mode: dry ? 'DRY RUN' : 'live', list: got.uploaded ? 'uploaded file' : 'feed', accounts: feed.stats.rows, badRows: feed.bad, inServer: p.matched, notInServer: p.notInServer,
    add: changes.filter((c) => c.op === 'ADD').length, remove: changes.filter((c) => c.op === 'REMOVE').length, done: 0, failed: 0, left: 0,
  };
  for (const c of changes) log(`${dry ? 'would ' : ''}${c.op} ${c.role} ${c.id}`);

  const limit = changeLimit(state.managed, share);
  const tooMany = changes.length > limit && env.ALLOW_LARGE_CHANGE !== 'true';
  if (tooMany) summary.stopped = `${changes.length} changes is more than the ${limit} allowed in one run: check the list, then run once with ALLOW_LARGE_CHANGE`;
  if (dry) return summary;
  if (tooMany) throw new Refused(summary.stopped);

  const managed = structuredClone(state.managed);
  const hold = (id, roleId) => { if (!(managed[id] ||= []).includes(roleId)) managed[id].push(roleId); };
  const drop = (id, roleId) => { managed[id] = (managed[id] || []).filter((r) => r !== roleId); if (!managed[id].length) delete managed[id]; };
  for (const a of p.adopt) hold(a.id, a.roleId);
  for (const f of p.forget) drop(f.id, f.roleId);

  const started = Date.now();
  let inARow = 0;
  try {
    for (const c of changes) {
      if (Date.now() - started > budgetMs || inARow >= 5) { summary.left = changes.length - summary.done - summary.failed; break; }
      let status = 0;
      for (let t = 0; t < 4 && status !== 204; t++) {
        const r = await fetchFn(`https://discord.com/api/v10/guilds/${guildId}/members/${c.id}/roles/${c.roleId}`, {
          method: c.op === 'ADD' ? 'PUT' : 'DELETE', redirect: 'error', signal: AbortSignal.timeout(30_000),
          headers: { authorization: `Bot ${token}`, 'user-agent': 'DiscordBot (holders, 1.0)', 'x-audit-log-reason': 'Holder list' },
        }).catch(() => null);
        status = r?.status ?? 0;
        if (status === 429) await sleep(Math.min(60_000, (Number((await r.json().catch(() => ({}))).retry_after) || 1) * 1000 + 250));
        else if (status !== 204) break;
      }
      if (status === 204) { c.op === 'ADD' ? hold(c.id, c.roleId) : drop(c.id, c.roleId); summary.done++; inARow = 0; }
      else if (status === 404) { drop(c.id, c.roleId); summary.done++; inARow = 0; } // left the server meanwhile
      else {
        summary.failed++; inARow++;
        log(`FAILED ${c.op} ${c.role} ${c.id}: Discord answered ${status}${status === 403 ? ' (the bot needs Manage Roles and its role must sit above this one)' : ''}`);
      }
    }
  } finally {
    // Whatever was really done is remembered, even if the run is cut short.
    saveState(dir, { version: 1, guildId, managed, feed: feed.stats });
  }
  return summary;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const r = await run(process.env);
    if (r.off) console.log('The Holder role job is switched off (HOLDERS_ENABLED is not "true"). Nothing was read or changed.');
    else if (r.waiting) console.log('Holder roles: nothing to do,', r.waiting);
    else { console.log('Holder roles', JSON.stringify(r)); if (r.failed) process.exitCode = 1; }
  } catch (e) { console.error('Holder roles FAILED, nothing changed:', e.message); process.exitCode = 1; }
}
