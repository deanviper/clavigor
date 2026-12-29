// The Holder role from the developers' list. Pure rules: no network, no files.
//
// - One row per member: discord_id, app_username, and standing and/or staked. The Discord user ID is the key.
// - Holder: standing says "holder", or staked is at or above the minimum. Member is given by hand, not by this job.
// - A role is only ever removed if this job gave it (or has been managing it for a qualifying member).
// - A stale, older, half or suspiciously smaller list changes nothing. So does a run that would change too much.

export const LIMITS = { maxRows: 500_000, maxStake: 1e11, badRows: 0.01, shrink: 0.3, stakeShrink: 0.4, minChangesAllowed: 10 };

const ID = /^\d{17,20}$/;
const WORDS = ['holder', 'member', 'none']; // other roles are accepted in a list and ignored

export class Refused extends Error {}

/** `maxAgeHours` and `aheadHours` depend on where the list came from. `override` is a person approving a big drop. */
export function validateFeed(json, now, last = null, { min = 0, needMin = false, maxAgeHours = 48, aheadHours = 0.2, override = false } = {}) {
  const refuse = (why) => { throw new Refused(why); };
  if (!json || typeof json !== 'object' || json.version !== 1 || !Array.isArray(json.rows)) refuse('not a version 1 list');
  const made = Date.parse(String(json.generated_at ?? ''));
  if (!Number.isFinite(made)) refuse('the date it was made is missing or not a date');
  if (made > now.getTime() + aheadHours * 3600_000) refuse('the list is dated in the future');
  if (now.getTime() - made > maxAgeHours * 3600_000) refuse(`the list is older than ${maxAgeHours >= 72 ? maxAgeHours / 24 + ' days' : maxAgeHours + ' hours'}`);
  if (json.count !== json.rows.length) refuse(`count says ${json.count} but there are ${json.rows.length} rows: half a list`);
  if (!json.rows.length) refuse('the list is empty');
  if (json.rows.length > LIMITS.maxRows) refuse('too many rows');

  const rows = [], seen = new Set(), protectedIds = new Set();
  let bad = 0;
  for (const r of json.rows) {
    const id = typeof r?.discord_id === 'string' && ID.test(r.discord_id.trim()) ? r.discord_id.trim() : null;
    const words = String(r?.standing ?? '').toLowerCase().split(/[\s,;+|/]+/).filter(Boolean);
    const raw = String(r?.staked ?? '').trim();
    const staked = raw === '' ? null : /^\d+(\.\d+)?$/.test(raw) ? Number(raw) : NaN;
    if (!id || seen.has(id) || !words.every((w) => WORDS.includes(w)) || Number.isNaN(staked) || staked > LIMITS.maxStake || (!words.length && staked === null)) {
      bad++;
      if (id) protectedIds.add(id); // a broken row must never cost a member a role
      continue;
    }
    seen.add(id);
    if (needMin && !words.length && !(min > 0)) refuse('the list gives staked amounts, so HOLDER_MIN_AMOUNT must be set');
    rows.push({
      id,
      holder: words.includes('holder') || (min > 0 && staked !== null && staked >= min),
      staked: staked ?? 0,
    });
  }
  if (bad > Math.max(5, json.rows.length * LIMITS.badRows)) refuse(`${bad} invalid rows`);

  const stats = { generatedAt: new Date(made).toISOString(), rows: rows.length, total: rows.reduce((s, r) => s + r.staked, 0), holders: rows.filter((r) => r.holder).length };
  if (last && made < Date.parse(last.generatedAt)) refuse('the list is older than the last one accepted');
  // Shrink checks need a list big enough for a share to mean something. Small ones are covered by the change limit.
  if (!override && last && last.rows >= 20) {
    if (stats.rows < last.rows * (1 - LIMITS.shrink)) refuse(`the list shrank from ${last.rows} to ${stats.rows} accounts`);
    if (last.total > 0 && stats.total > 0 && stats.total < last.total * (1 - LIMITS.stakeShrink)) refuse('the total staked fell too much');
    if (last.holders >= 20 && stats.holders < last.holders * (1 - LIMITS.shrink)) refuse(`holders fell from ${last.holders} to ${stats.holders}`);
  }
  return { rows, protectedIds, bad, stats };
}

/** Compare the list with the server. `rules` is a list of { key, roleId, qualifies(row) }. */
export function plan({ rows, protectedIds }, members, rules, managed = {}) {
  const byId = new Map(members.filter((m) => !m.bot).map((m) => [m.id, m]));
  const match = new Map(rows.filter((r) => byId.has(r.id)).map((r) => [r.id, r]));
  const changes = [], adopt = [], forget = [];
  for (const rule of rules) {
    for (const m of byId.values()) {
      const row = match.get(m.id);
      const wants = !!row && rule.qualifies(row);
      const has = m.roles.includes(rule.roleId);
      const ours = !!managed[m.id]?.includes(rule.roleId);
      const base = { id: m.id, role: rule.key, roleId: rule.roleId };
      if (wants && !has) changes.push({ ...base, op: 'ADD' });
      else if (wants && has && !ours) adopt.push(base);
      else if (!wants && ours && has && !protectedIds.has(m.id)) changes.push({ ...base, op: 'REMOVE' });
      else if (!wants && ours && !has) forget.push(base);
    }
  }
  for (const [id, roles] of Object.entries(managed)) if (!byId.has(id)) for (const roleId of roles) forget.push({ id, roleId });
  return { changes, adopt, forget, matched: match.size, notInServer: rows.length - match.size };
}

/** How many changes one run may make: a share of the roles currently held through this job, never less than 10. */
export function changeLimit(managed, share) {
  const held = Object.values(managed).reduce((s, r) => s + r.length, 0);
  return Math.max(LIMITS.minChangesAllowed, Math.floor(held * share));
}

// Permission bits that mean "can moderate, manage or run the server". The job refuses to hand out such a role.
const DANGEROUS = [1, 2, 3, 4, 5, 7, 13, 17, 22, 23, 24, 27, 28, 29, 30, 33, 34, 40].reduce((m, b) => m | (1n << BigInt(b)), 0n);
export function unsafeRole(role, guildId) {
  if (!role) return 'that role does not exist in this server';
  if (role.id === guildId) return 'the everyone role cannot be managed';
  if (role.managed) return 'that role belongs to Discord or another bot';
  if (BigInt(role.permissions || '0') & DANGEROUS) return 'that role has moderation or admin permissions';
  return null;
}
