// Everything the bot reads from Discord. Only GET requests: nothing in this file can post or change anything.
const API = 'https://discord.com/api/v10';
export const USER_AGENT = 'DiscordBot (boosters, 1.0)';

export async function get(path, token, { fetchFn, sleep, tries = 4 }) {
  let last = 'no answer', limited = 0;
  for (let t = 0; t < tries; t++) {
    let r;
    try {
      r = await fetchFn(API + path, { method: 'GET', redirect: 'error', signal: AbortSignal.timeout(30_000), headers: { authorization: `Bot ${token}`, 'user-agent': USER_AGENT } });
    } catch { last = 'Discord could not be reached'; await sleep(2000 * (t + 1)); continue; }
    if (r.status === 429) {
      const j = await r.json().catch(() => ({}));
      last = 'Discord rate limit';
      await sleep(Math.min(60_000, (Number(j.retry_after) || 1) * 1000 + 250));
      if (++limited < 20) t--; // waiting our turn is not a failed try
      continue;
    }
    if (r.status >= 500) { last = `Discord answered ${r.status}`; await sleep(2000 * (t + 1)); continue; }
    // Wait out an empty allowance before the next request, so big servers are not refused half way.
    if (r.headers.get('x-ratelimit-remaining') === '0') await sleep(Math.min(60_000, (Number(r.headers.get('x-ratelimit-reset-after')) || 1) * 1000));
    return r;
  }
  throw new Error(last);
}

const HELP = {
  401: 'the bot token is wrong or was reset',
  403: 'turn on "Server Members Intent" for the bot in the Developer Portal',
  404: 'wrong server ID, or the bot is not in that server',
};

const person = (m) => {
  const id = String(m?.user?.id || '');
  if (!/^\d{17,20}$/.test(id)) throw new Error('a member without an ID');
  return { id, username: String(m.user.username || ''), name: String(m.nick || m.user.global_name || m.user.username || '').slice(0, 100), premium_since: m.premium_since ? String(m.premium_since) : null, roles: Array.isArray(m.roles) ? m.roles.map(String) : [], bot: !!m.user.bot };
};

/** Every member of the server. Throws on ANY problem: a half-read list must never end a count or take a role away. */
export async function readMembers(guildId, token, io) {
  const members = [];
  let after = '0';
  for (let page = 0; page < 3000; page++) {
    const r = await get(`/guilds/${guildId}/members?limit=1000&after=${after}`, token, io);
    if (!r.ok) throw new Error(`Discord answered ${r.status} for the member list${HELP[r.status] ? ': ' + HELP[r.status] : ''}`);
    const list = await r.json().catch(() => null);
    if (!Array.isArray(list)) throw new Error('the member list was not a list');
    for (const m of list) members.push(person(m));
    if (list.length < 1000) return members;
    after = String(list.at(-1).user.id);
  }
  throw new Error('the server is larger than this job can read');
}

/** One member, or null when they have left the server. */
async function readMember(guildId, id, token, io) {
  const r = await get(`/guilds/${guildId}/members/${id}`, token, io);
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`Discord answered ${r.status} for a member`);
  return person(await r.json());
}

const EPOCH = 1420070400000;
const timeOf = (id) => Number(BigInt(id) >> 22n) + EPOCH;
const BOOST_TYPES = [8, 9, 10, 11];

/** One boost message = one boost. When several are applied at once, Discord puts the number in the text. */
function toBoost(m) {
  if (!BOOST_TYPES.includes(m.type) || !m.author?.id) return null;
  const text = String(m.content || '').trim();
  return { id: String(m.id), user: String(m.author.id), count: /^\d{1,2}$/.test(text) ? Math.min(30, Math.max(1, Number(text))) : 1, at: new Date(timeOf(m.id)).toISOString() };
}

/** Discord's boost messages in the System Messages Channel.
 *  `since` (ms): the oldest boost start we need. `cursor`/`from`: how far we have read before.
 *  A channel the bot cannot read is reported (readable: false), not an error. Discord being down IS an error. */
export async function readBoostMessages(guild, token, { since, cursor, from }, io, maxPages = 500) {
  const messages = [];
  const out = (extra) => ({ messages, cursor, from, readable: true, ...extra });
  const channel = guild.system_channel_id;
  if (!channel) return out({ readable: false, hidden: true, note: 'the server has no System Messages Channel' });
  const off = Number(guild.system_channel_flags || 0) & 2;
  const offNote = off ? 'boost messages are switched off in the server settings: new boosts post none' : undefined;
  const page = async (query) => {
    const r = await get(`/channels/${channel}/messages?limit=100${query}`, token, io);
    if (r.status === 403 || r.status === 404) return null;
    if (!r.ok) throw new Error(`Discord answered ${r.status} for the system channel`);
    const list = await r.json().catch(() => null);
    if (!Array.isArray(list)) throw new Error('the message list was not a list');
    return list;
  };
  const hidden = { readable: false, hidden: true, note: 'the bot cannot read the System Messages Channel (give it View Channel and Read Message History there)' };
  const keep = (list) => { for (const m of list) { const b = toBoost(m); if (b) messages.push(b); } };
  const newest = (list, was) => list.reduce((a, m) => (BigInt(m.id) > BigInt(a) ? String(m.id) : a), was);

  const haveHistory = cursor && from != null && (since == null || from <= since);
  if (haveHistory) {
    for (let i = 0; i < maxPages; i++) {
      const list = await page(`&after=${cursor}`);
      if (list === null) return out(hidden);
      keep(list); cursor = newest(list, cursor);
      if (list.length < 100) return out({ note: offNote });
    }
    return out({ note: 'more new messages than one run reads: the rest are read next time' });
  }
  // First run, or an older boost start appeared: walk back from the newest message until we are past `since`.
  let before = '', top = '0';
  const target = since ?? Date.now();
  for (let i = 0; i < maxPages; i++) {
    const list = await page(before ? `&before=${before}` : '');
    if (list === null) return out(hidden);
    keep(list); top = newest(list, top);
    const oldest = list.length ? list.reduce((a, m) => (BigInt(m.id) < BigInt(a) ? String(m.id) : a), String(list[0].id)) : null;
    if (list.length < 100) { from = 0; cursor = top === '0' ? undefined : top; return out({ note: offNote }); }
    if (timeOf(oldest) < target) { from = target; cursor = top; return out({ note: offNote }); }
    before = oldest;
  }
  return { messages, cursor, from, readable: false, note: 'the channel history is longer than one run reads, so boosts may be missed' };
}

/** Read who is boosting. A full read lists every member. In between, only the boosters already known and anyone with a
 *  new boost message are looked up, which takes seconds on a large server. A full read happens on the first run, once a
 *  day, and whenever the server's boost total has changed.
 *  `known`: { cursor, from, boosters: [{ id, start }], total, lastFullRead } */
export async function readServer({ guildId, token, known = {}, now }, { fetchFn = fetch, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  const io = { fetchFn, sleep };
  if (!/^\d{17,20}$/.test(guildId || '')) throw new Error('GUILD_ID is missing or not a server ID');
  if (!token) throw new Error('DISCORD_BOT_TOKEN is not set');
  const g = await get(`/guilds/${guildId}?with_counts=true`, token, io);
  if (!g.ok) throw new Error(`Discord answered ${g.status} for the server${HELP[g.status] && g.status !== 403 ? ': ' + HELP[g.status] : ''}`);
  const guild = await g.json();
  const total = Number.isInteger(guild.premium_subscription_count) ? guild.premium_subscription_count : null;
  const full = !known.lastFullRead || total == null || total !== known.total || now.getTime() - Date.parse(known.lastFullRead) >= 23 * 3_600_000;

  const startsOf = (list) => list.map((b) => Date.parse(b.premium_since ?? b.start)).filter(Number.isFinite);
  const readMessages = async (starts) => {
    const read = await readBoostMessages(guild, token, { since: starts.length ? Math.min(...starts) - 3_600_000 : null, cursor: known.cursor, from: known.from }, io);
    // It could be read before and cannot now: stop, rather than count with boosts missing.
    if (read.hidden && known.from != null) throw new Error(read.note);
    return read;
  };

  let boosters, scanned, read;
  if (full) {
    const members = await readMembers(guildId, token, io);
    boosters = members.filter((m) => m.premium_since);
    scanned = members.length;
    read = await readMessages([...startsOf(boosters), ...startsOf(known.boosters || [])]);
  } else {
    read = await readMessages(startsOf(known.boosters || []));
    const ids = new Set([...(known.boosters || []).map((b) => b.id), ...read.messages.map((m) => m.user)]);
    boosters = [];
    for (const id of ids) {
      const m = await readMember(guildId, id, token, io);
      if (m?.premium_since) boosters.push(m);
    }
    scanned = Number(guild.approximate_member_count) || 0;
  }
  return { full, boosters: boosters.map((m) => ({ id: m.id, name: m.name, premium_since: m.premium_since })), scanned, total, messages: read.messages, cursor: read.cursor ?? null, from: read.from ?? null, readable: read.readable, note: read.note };
}
