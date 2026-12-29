// The one message the bot keeps in the boosters channel (Discord "Components V2"): a banner, then the words of
// message.md with the lists filled in. It is posted once and then edited in place. This is the only booster file that
// writes to Discord, and it only writes to the channel it is given (plus a few emojis stored on the bot itself).
import crypto from 'node:crypto';
import fs from 'node:fs';
import { MIN_DAYS, PAYOUT_DAY } from './core.mjs';
import { get, USER_AGENT } from './discord.mjs';

export const ACCENT = 0x2b3bff;
export const COMPONENTS_V2 = 1 << 15;
export const TEXT_LIMIT = 4000; // all text in one message, together
const LIST_ROOM = 1500;         // the words in message.md must leave at least this much for the names
const BANNER = new URL('./banner.jpg', import.meta.url);
const TEMPLATE = new URL('./message.md', import.meta.url);
const EMOJI_DIR = new URL('./emoji/', import.meta.url);
const emojiFiles = () => Object.fromEntries(fs.readdirSync(EMOJI_DIR).map((f) => f.match(/^(\w{2,32})\.(png|gif|webp)$/)).filter(Boolean).map((m) => [m[1], { file: m[0], type: m[2] }]));

/** Members choose their own names: keep them short, on one line, and unable to form links or formatting. */
export const safeName = (s) => [...String(s ?? '').replace(/[\u0000-\u001f\u007f\u200b-\u200f\u2028-\u202e\u2066-\u2069]/g, ' ').trim()]
  .slice(0, 22).join('').replace(/[\\*_~`|>#[\]()<:-]/g, '\\$&') || 'Member';

const when = (iso) => `<t:${Math.floor(Date.parse(iso) / 1000)}:d>`; // shown as a date in each reader's own format
const onDay = (date) => when(`${date}T12:00:00Z`);                  // noon UTC, so it reads as that date almost everywhere
const nth = (d) => d === 'last' ? 'last day' : `${d}${d % 10 === 1 && d !== 11 ? 'st' : d % 10 === 2 && d !== 12 ? 'nd' : d % 10 === 3 && d !== 13 ? 'rd' : 'th'}`;
/** A Discord tag. Tags here never ping: the message is sent with every ping switched off. */
const person = (p) => (/^\d{17,20}$/.test(p.id || '') ? `<@${p.id}>` : safeName(p.name));

/** Numbered lines that fit in `room` characters. Names are cut, with a count of the rest, never anything else. */
function lines(list, room, more) {
  const out = [];
  let used = 0;
  for (let i = 0; i < list.length; i++) {
    const line = `${i + 1}. ${person(list[i])} · since ${when(list[i].since)}`;
    const keep = i < list.length - 1 ? more(list.length - i - 1).length + 1 : 0; // room for "and n more" after this line
    if (used + line.length + 1 + keep > room) { out.push(more(list.length - i)); break; }
    out.push(line);
    used += line.length + 1;
  }
  return out.join('\n');
}

export const readTemplate = () => {
  try { return fs.readFileSync(TEMPLATE, 'utf8'); }
  catch { throw new Error('boosters/message.md is missing'); }
};

/** The components of the message. Public text only: no app usernames or checks. `sample` marks made-up data.
 *  `template` is the text of message.md, `banner` the file name of the attached picture, `emoji` maps a name to the
 *  text that shows it. Throws, naming the problem, when message.md is broken or too long. */
export function message({ places, queue, maxSlots, batch }, { template = readTemplate(), sample = false, payoutDay = PAYOUT_DAY, banner = 'banner.jpg', emoji = {} } = {}) {
  const bad = (why) => { throw new Error(`boosters/message.md ${why}`); };
  const source = String(template).replace(/\r\n?/g, '\n').replace(/<!--[\s\S]*?-->/g, '');
  if (source.includes('<!--')) bad('has a note that is never closed with -->');
  const blocks = source.split(/^[ \t]*---[ \t]*$/m).map((b) => b.trim()).filter(Boolean);
  if (!blocks.length) bad('is empty');
  if (blocks.length > 19) bad('has too many --- dividers (Discord allows 40 parts)');

  const emojiNames = new Set([...Object.keys(emojiFiles()), ...Object.keys(emoji)]);
  const values = { spots: String(maxSlots), taken: String(places.length), min_days: String(MIN_DAYS), payout_day: nth(payoutDay), next_date: batch ? onDay(batch.payout) : 'to be announced' };
  const used = { leaderboard: 0, waiting_line: 0 };
  const PLACE = /\{([A-Za-z0-9_]+)\}( ?)/g;
  for (const block of blocks) {
    if (/[{}]/.test(block.replace(PLACE, ''))) bad('has a { or } that is not part of a placeholder');
    for (const [, name] of block.matchAll(PLACE)) {
      if (name in used) used[name]++;
      else if (!(name in values) && !emojiNames.has(name)) bad(`has {${name}}, which is not a placeholder or one of the bot's emojis`);
    }
  }
  for (const [name, n] of Object.entries(used)) if (n !== 1) bad(`needs {${name}} exactly once (found ${n})`);

  const fill = (block, lists) => block.replace(PLACE, (all, name, space) => name in lists ? lists[name] + space
    : name in values ? values[name] + space : emoji[name] ? emoji[name] + space : '');
  const fixed = blocks.map((b) => fill(b, { leaderboard: '', waiting_line: '' })).reduce((n, t) => n + t.length, 0);
  if (fixed > TEXT_LIMIT - LIST_ROOM) bad(`is too long: ${fixed} characters of text, ${TEXT_LIMIT - LIST_ROOM} at most (the names need the rest of ${TEXT_LIMIT})`);

  const note = sample ? '-# Sample data: these names are made up.\n' : '';
  let room = TEXT_LIMIT - fixed - note.length;
  const spots = places.length ? lines(places, room - 120, (n) => `and ${n} more`) : 'No boosts yet.'; // 120 kept for the line below
  room -= spots.length;
  const inLine = queue.length ? lines(queue, room, (n) => `and ${n} more in line`)
    : places.length < maxSlots ? 'Nobody is waiting. The next boost gets a spot.' : 'The line is empty.';

  const lists = { leaderboard: note + spots, waiting_line: inLine };
  return [{
    type: 17, accent_color: ACCENT,
    components: [
      { type: 12, items: [{ media: { url: `attachment://${banner}` }, description: `${maxSlots} spots, 5,000 tickets each` }] },
      ...blocks.flatMap((b, i) => [...(i ? [{ type: 14, divider: true, spacing: 1 }] : []), { type: 10, content: fill(b, lists) }]),
    ],
  }];
}

const bannerIn = (c) => (c?.components || []).map((x) => x.type === 12 && String(x.items?.[0]?.media?.url || '').match(/boosters-[0-9a-f]{8}\.jpg/)?.[0]).find(Boolean);
/** What a reader sees, so a message read back from Discord can be compared with the one we would send. */
const seen = (components) => JSON.stringify((components || []).map((c) => [c.accent_color, bannerIn(c), (c.components || []).map((x) => (x.type === 10 ? x.content : x.type))]));
const isOurs = (m, me) => m.author?.id === me && (m.flags & COMPONENTS_V2) && !!bannerIn(m.components?.[0]);

/** Put the message in the channel. What is already there is compared with what should be there, so lost memory never
 *  causes a second post. `view` is the result of the last read; `settings` are passed on to message(). */
export async function publish({ token, channelId, view, settings = {} }, { fetchFn = fetch, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  if (!/^\d{17,20}$/.test(channelId || '')) throw new Error('LEADERBOARD_CHANNEL_ID is not a channel ID');
  const io = { fetchFn, sleep };
  const send = async (method, path, body) => {
    const form = body instanceof FormData;
    for (let t = 0; ; t++) {
      const r = await fetchFn(`https://discord.com/api/v10${path}`, {
        method, redirect: 'error', signal: AbortSignal.timeout(60_000),
        headers: { authorization: `Bot ${token}`, 'user-agent': USER_AGENT, ...(form ? {} : { 'content-type': 'application/json' }) },
        body: form ? body : JSON.stringify(body),
      });
      if (r.status !== 429 || t >= 3) return r;
      await sleep(Math.min(60_000, (Number((await r.json().catch(() => ({}))).retry_after) || 1) * 1000 + 250));
    }
  };
  const fail = (r) => new Error(`Discord answered ${r.status} for the leaderboard (the bot needs View Channel, Send Messages, Embed Links, Attach Files and Read Message History there)`);

  const meAnswer = await get('/users/@me', token, io);
  if (!meAnswer.ok) throw fail(meAnswer);
  const me = (await meAnswer.json()).id;

  // The emojis belong to the bot itself, so no server permission is needed. Without them the text simply has none.
  const emoji = {};
  const show = (e) => `<${e.animated ? 'a' : ''}:${e.name}:${e.id}>`;
  try {
    const have = (await (await get(`/applications/${me}/emojis`, token, io)).json()).items || [];
    for (const e of have) emoji[e.name] = show(e);
    for (const [name, { file, type }] of Object.entries(emojiFiles())) {
      if (emoji[name]) continue;
      const picture = fs.readFileSync(new URL(file, EMOJI_DIR)).toString('base64');
      const made = await send('POST', `/applications/${me}/emojis`, { name, image: `data:image/${type};base64,${picture}` });
      if (made.ok) emoji[name] = show(await made.json());
    }
  } catch { /* text without emojis */ }

  const picture = fs.readFileSync(BANNER);
  const banner = `boosters-${crypto.createHash('sha256').update(picture).digest('hex').slice(0, 8)}.jpg`;
  const components = message(view, { ...settings, banner, emoji }); // a broken message.md stops here: the old message stays

  const history = await get(`/channels/${channelId}/messages?limit=50`, token, io);
  if (!history.ok) throw fail(history);
  const old = (await history.json()).find((m) => isOurs(m, me));
  if (old && seen(old.components) === seen(components)) return { channelId, did: 'unchanged' };

  const body = new FormData();
  body.set('payload_json', JSON.stringify({ flags: COMPONENTS_V2, components, allowed_mentions: { parse: [] }, attachments: [{ id: 0, filename: banner }] }));
  body.set('files[0]', new Blob([picture], { type: 'image/jpeg' }), banner);
  const r = old ? await send('PATCH', `/channels/${channelId}/messages/${old.id}`, body) : await send('POST', `/channels/${channelId}/messages`, body);
  if (!r.ok) throw fail(r);
  return { channelId, did: old ? 'edited' : 'posted' };
}
