// Get the developers' list: a CSV uploaded by hand to holders/upload, or later a signed HTTPS address (FEED_URL).
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const MAX_BYTES = 20 * 1024 * 1024;
const NAMED = /^holders-(\d{4}-\d{2}-\d{2})\.csv$/i;
const hmac = (secret, data) => crypto.createHmac('sha256', secret).update(data).digest('hex');
const same = (a, b) => { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && crypto.timingSafeEqual(x, y); };

/** Plain CSV: quoted cells, commas or semicolons (decided by the header line), Windows or Unix line ends. */
export function parseCsv(text) {
  const s = text.replace(/^\uFEFF/, '');
  const header = s.split('\n', 1)[0];
  const sep = header.includes(';') && !header.includes(',') ? ';' : ',';
  const lines = [];
  let line = [], value = '', quoted = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quoted) {
      if (c !== '"') value += c;
      else if (s[i + 1] === '"') { value += '"'; i++; }
      else quoted = false;
    } else if (c === '"' && value === '') quoted = true;
    else if (c === sep) { line.push(value); value = ''; }
    else if (c === '\n') { line.push(value.replace(/\r$/, '')); lines.push(line); line = []; value = ''; }
    else value += c;
  }
  if (quoted) throw new Error('the file ends inside a quoted cell: it is cut off');
  if (value !== '' || line.length) { line.push(value.replace(/\r$/, '')); lines.push(line); }
  const head = (lines.shift() || []).map((h) => h.trim().toLowerCase());
  if (!head.includes('discord_id') || !(head.includes('standing') || head.includes('staked'))) throw new Error('the first line must name the columns: discord_id, app_username, and standing or staked');
  // A line with the wrong number of cells becomes an empty row, which the checks count as broken.
  return lines.filter((l) => l.some((v) => v.trim() !== '')).map((l) => (l.length === head.length ? Object.fromEntries(head.map((h, i) => [h, l[i].trim()])) : {}));
}

/** The newest holders-YYYY-MM-DD.csv in the folder, or null when nothing is there yet. */
export function newestUpload(dir) {
  const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => /\.csv$/i.test(f)) : [];
  const named = files.filter((f) => NAMED.test(f)).sort((a, b) => a.match(NAMED)[1].localeCompare(b.match(NAMED)[1]));
  if (!named.length) {
    if (files.length) throw new Error(`name the file holders-YYYY-MM-DD.csv (found ${files.length} other CSV file(s))`);
    return null;
  }
  const file = path.join(dir, named.at(-1));
  if (fs.statSync(file).size > MAX_BYTES) throw new Error('the file is too large');
  return { file, date: named.at(-1).match(NAMED)[1] };
}

/** discord_id -> app_username from the newest upload. Never fails: a bad file only means no names. */
export function appNames(dir) {
  try {
    const upload = newestUpload(dir);
    if (!upload) return new Map();
    return new Map(parseCsv(fs.readFileSync(upload.file, 'utf8'))
      .filter((r) => /^\d{17,20}$/.test(r.discord_id || '') && r.app_username)
      .map((r) => [r.discord_id, r.app_username.replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 64)]));
  } catch { return new Map(); }
}

/** Returns { list, uploaded } where `uploaded` says it came from a file, or null when nothing has been uploaded. */
export async function getFeed(env, { fetchFn = fetch, now = new Date() } = {}) {
  if (!env.FEED_URL) {
    const upload = newestUpload(env.HOLDER_DIR || './holders/upload');
    if (!upload) return null;
    const rows = parseCsv(fs.readFileSync(upload.file, 'utf8'));
    return { uploaded: true, list: { version: 1, generated_at: `${upload.date}T00:00:00Z`, count: rows.length, rows } };
  }
  let url;
  try { url = new URL(env.FEED_URL); } catch { throw new Error('FEED_URL is not a URL'); }
  if (url.protocol !== 'https:') throw new Error('FEED_URL must be https');
  const headers = { accept: 'application/json', 'user-agent': 'holders-feed/1.0' };
  if (env.FEED_SECRET) {
    const ts = String(Math.floor(now.getTime() / 1000));
    Object.assign(headers, { 'x-key-id': env.FEED_KEY_ID || 'bot-1', 'x-timestamp': ts, 'x-signature': hmac(env.FEED_SECRET, `${ts}.GET.${url.pathname}${url.search}`) });
  }
  let r;
  // The address may itself be a secret, so errors never repeat it.
  try { r = await fetchFn(url, { headers, redirect: 'error', signal: AbortSignal.timeout(30_000) }); } catch { throw new Error('the feed server could not be reached'); }
  if (!r.ok) throw new Error(`the feed server answered ${r.status}`);
  const chunks = []; let size = 0;
  for await (const c of r.body) { size += c.length; if (size > MAX_BYTES) throw new Error('the feed is too large'); chunks.push(Buffer.from(c)); }
  const raw = Buffer.concat(chunks);
  const signature = r.headers.get('x-response-signature');
  if (signature) { if (!env.FEED_SECRET || !same(signature, hmac(env.FEED_SECRET, raw))) throw new Error('the feed signature does not match'); }
  else if (env.FEED_REQUIRE_SIGNATURE === '1') throw new Error('the feed was not signed');
  try { return { uploaded: false, list: JSON.parse(raw.toString('utf8')) }; } catch { throw new Error('the feed is not valid JSON (cut off?)'); }
}
