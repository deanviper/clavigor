// The bot's memory: one JSON file, one CSV per batch and the list of spots, in the folder given
// (on GitHub: the boosters-data branch).
import fs from 'node:fs';
import path from 'node:path';
import { emptyState, batchLists, placesList } from './core.mjs';

export function load(dir, guildId) {
  const file = path.join(dir, 'state.json');
  if (!fs.existsSync(file)) {
    // Lists without the state file means the memory was lost. Starting from zero would list a batch twice.
    if (fs.existsSync(path.join(dir, 'lists'))) throw new Error('state.json is missing but lists exist: restore it from the data branch history');
    return emptyState(guildId);
  }
  const s = JSON.parse(fs.readFileSync(file, 'utf8')); // a damaged file stops the job
  if (s.version !== 4 || !s.streaks || !s.slots || !Array.isArray(s.batches)) throw new Error('state.json is not in the expected shape');
  if (guildId && s.guildId !== guildId) throw new Error('this data belongs to another server: use an empty data folder for a new server');
  return s;
}

export function save(dir, state, board = null) {
  fs.mkdirSync(path.join(dir, 'lists'), { recursive: true });
  const write = (file, text) => { fs.writeFileSync(file + '.tmp', text); fs.renameSync(file + '.tmp', file); };
  write(path.join(dir, 'state.json'), JSON.stringify(state, null, 1) + '\n');
  for (const [payout, csv] of Object.entries(batchLists(state))) write(path.join(dir, 'lists', `${payout}.csv`), csv);
  if (board) write(path.join(dir, 'spots.csv'), placesList(state, board.places, board.queue));
}
