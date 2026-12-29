// The hourly job: read who is boosting, count, write the lists, update the leaderboard. Settings from the environment:
//   GUILD_ID, DISCORD_BOT_TOKEN, optional LEADERBOARD_CHANNEL_ID, MAX_SLOTS (20), COUNT_FROM (YYYY-MM-DD),
//   PAYOUT_DAY ("last" or 1-31, default 25),
//   DATA_DIR (./data), HOLDER_DIR (./holders/upload)
// Prints counts only, never names, IDs or the token. A failed read changes nothing, the leaderboard included.
import { fileURLToPath } from 'node:url';
import { applyReading, daySetting, MAX_SLOTS, PAYOUT_DAY } from './core.mjs';
import { readServer } from './discord.mjs';
import { publish } from './leaderboard.mjs';
import { load, save } from './store.mjs';
import { appNames } from '../holders/feed.mjs';

export async function run(env, { now = new Date(), io } = {}) {
  const dir = env.DATA_DIR || './data';
  const countFrom = env.COUNT_FROM || null;
  if (countFrom && !/^\d{4}-\d{2}-\d{2}$/.test(countFrom)) throw new Error('COUNT_FROM must look like 2027-01-01');
  const maxSlots = env.MAX_SLOTS ? Number(env.MAX_SLOTS) : MAX_SLOTS;
  if (!Number.isInteger(maxSlots) || maxSlots < 1 || maxSlots > 100) throw new Error('MAX_SLOTS must be a number from 1 to 100');
  const payoutDay = daySetting(env.PAYOUT_DAY, PAYOUT_DAY, 'PAYOUT_DAY');
  const state = load(dir, env.GUILD_ID);
  const known = { cursor: state.messageCursor, from: state.messagesFrom, total: state.serverBoosts, lastFullRead: state.lastFullRead, boosters: Object.entries(state.streaks).map(([id, s]) => ({ id, start: s.start })) };
  const read = await readServer({ guildId: env.GUILD_ID, token: env.DISCORD_BOT_TOKEN, known, now }, io);
  const result = applyReading(state, read, now, { countFrom, maxSlots, payoutDay });
  const next = result.state;
  // Only move the bookmark after a readable pass, so nothing is skipped.
  if (read.readable) { next.messageCursor = read.cursor; next.messagesFrom = read.from; }
  if (read.full) next.lastFullRead = now.toISOString();
  // The holder file also says who is who in the app, for the boosters that appear in it.
  const names = appNames(env.HOLDER_DIR || './holders/upload');
  for (const id of new Set([...Object.keys(next.streaks), ...next.batches.flatMap((b) => b.lines.map((l) => l.id))])) if (names.has(id)) next.appUsers[id] = names.get(id);
  save(dir, next, result);

  const out = { ...result.summary, read: read.full ? 'every member' : 'known boosters', newBoostMessages: read.messages.length, channel: read.readable ? 'read' : 'NOT READ', ...(read.note ? { note: read.note } : {}) };
  if (env.LEADERBOARD_CHANNEL_ID) {
    const { did, channelId } = await publish({ token: env.DISCORD_BOT_TOKEN, channelId: env.LEADERBOARD_CHANNEL_ID, view: result, settings: { payoutDay } }, io);
    next.board = { channelId };
    save(dir, next, result);
    out.leaderboard = did;
  }
  return out;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try { console.log('Booster read OK', JSON.stringify(await run(process.env))); }
  catch (e) { console.error('Booster job FAILED:', e.message); process.exit(1); }
}
