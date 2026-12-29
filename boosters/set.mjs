// A correction by hand. Settings from the environment (never typed into a shell line):
//   MEMBER_ID, and any of APP_USERNAME, BOOSTS (with optional MONTH, YYYY-MM), REMOVE_ONE ("true"); DATA_DIR
import { fileURLToPath } from 'node:url';
import { setBoosts } from './core.mjs';
import { load, save } from './store.mjs';

export function set(env, now = new Date()) {
  const dir = env.DATA_DIR || './data';
  const state = load(dir);
  if (!state.guildId) throw new Error('no data yet: the hourly read has not run');
  const r = setBoosts(state, { id: String(env.MEMBER_ID || '').trim(), boosts: String(env.BOOSTS || '').trim(), month: String(env.MONTH || '').trim(), appUsername: env.APP_USERNAME || '', removeOne: env.REMOVE_ONE === 'true', by: env.GITHUB_ACTOR || 'manual' }, now);
  save(dir, r.state);
  return r.where;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try { console.log('Saved:', set(process.env)); }
  catch (e) { console.error('Not saved:', e.message); process.exit(1); }
}
