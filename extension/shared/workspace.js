/**
 * City workspaces (the dashboard): every city has its own list of requests, built from any
 * number of Excel files assigned to it, its own login (city-auth.js), balances and log.
 *
 * Stored per city under chrome.storage.local `ws:<city>`:
 *   { city, files: [{ fileId, fileName, addedAt, parsed }], rows, requests, balances, log, updatedAt }
 *   - parsed:   parseExcelBuffer() output of the file (raw rows) - rebuilt into `rows` on every load
 *   - rows:     pipeline buildRow() output of all files, in file order
 *   - requests: pipeline planRequests() output (progress lives here)
 *   - balances: { at, remaining: { [source name]: balance } } read for this city's account (latest)
 *   - startBalances: the same, as read right after the city's last login - kept until the next login
 * The pure helpers below are unit-tested; the storage ones need chrome.storage.
 */
import { normalizeText, normalizeCity } from './utils.js';
import { isRequestDone } from './storage.js';
import { ROW_STATUS, STEP_STATUS } from './pipeline.js';

const PREFIX = 'ws:';
const LOG_CAP = 2000;

export function emptyWorkspace(city) {
  return { city, files: [], rows: [], requests: [], balances: null, log: [], updatedAt: new Date().toISOString() };
}

export async function listWorkspaces() {
  const all = await chrome.storage.local.get(null);
  return Object.entries(all)
    .filter(([k]) => k.startsWith(PREFIX))
    .map(([, v]) => v)
    .filter((ws) => ws?.city);
}

export async function getWorkspace(city) {
  const key = PREFIX + city;
  const got = await chrome.storage.local.get(key);
  return got[key] || null;
}

export async function saveWorkspace(ws) {
  ws.updatedAt = new Date().toISOString();
  if (ws.log?.length > LOG_CAP) ws.log.length = LOG_CAP;
  await chrome.storage.local.set({ [PREFIX + ws.city]: ws });
  return ws;
}

export async function deleteWorkspace(city) {
  await chrome.storage.local.remove(PREFIX + city);
}

/** Adds a parsed file to the workspace; the same file again replaces its earlier copy. */
export function addFile(ws, { fileId, fileName, parsed }) {
  const files = ws.files.filter((f) => f.fileId !== fileId);
  files.push({ fileId, fileName, addedAt: new Date().toISOString(), parsed });
  return { ...ws, files };
}

/** Drops a file and every request of it that was not sent yet (sent ones stay, so the
 * progress record isn't lost). */
export function removeFile(ws, fileId) {
  const prefix = `${fileId}::`;
  return {
    ...ws,
    files: ws.files.filter((f) => f.fileId !== fileId),
    rows: ws.rows.filter((r) => !String(r.rowKey).startsWith(prefix)),
    requests: ws.requests.filter((r) => !String(r.rowKey).startsWith(prefix) || isRequestDone(r) || r.direct),
  };
}

/**
 * Which configured city a file belongs to, as a first guess for the operator: the city
 * cells (if they name one city), else the file name. '' when unsure.
 */
export function guessFileCity(parsed, fileName, cities = {}) {
  const keys = Object.keys(cities);
  const match = (text) => {
    const t = normalizeCity(text);
    if (!t) return [];
    return keys.filter((k) => {
      const variants = [k, cities[k]?.siteSearch].map(normalizeCity).filter(Boolean);
      return variants.some((v) => t === v || t.includes(v));
    });
  };
  const fromCells = [...new Set((parsed?.cities || []).flatMap(match))];
  if (fromCells.length === 1) return fromCells[0];
  // Longest name first, so "מודיעין עילית" wins over "מודיעין".
  const fromName = match(fileName).sort((a, b) => b.length - a.length);
  if (fromName.length) return fromName[0];
  return '';
}

/** The status of one request, for the table and the counters. */
export function requestState(req) {
  const d = req.direct || {};
  if (d.status === 'done' || isRequestDone(req)) return 'done';
  if (d.status === 'sending' || d.status === 'unknown') return 'unknown';
  if ([1, 2, 3].some((s) => req.steps?.[s] === STEP_STATUS.FAILED) || d.status === 'failed') return 'failed';
  if (req.status === ROW_STATUS.NEEDS_MAPPING || req.status === ROW_STATUS.INVALID) return 'needsfix';
  if (req.outOfBudget) return 'oob';
  return 'pending';
}

export const STATE_LABELS = {
  done: 'הוזנה',
  unknown: 'לבדוק באתר',
  failed: 'נכשלה',
  needsfix: 'דורשת תיקון',
  oob: 'חורגת מתקציב',
  pending: 'ממתינה',
};

/** Counters + amounts for a city card. */
export function summarize(ws) {
  const out = { total: 0, done: 0, failed: 0, unknown: 0, needsfix: 0, oob: 0, pending: 0, amount: 0, doneAmount: 0 };
  for (const r of ws?.requests || []) {
    const st = requestState(r);
    const amount = Number(r.fields?.amount) || 0;
    out.total++;
    out[st]++;
    out.amount += amount;
    if (st === 'done') out.doneAmount += amount;
  }
  return out;
}

/**
 * The city's balances next to what its list still needs: one line per source the site
 * returned or the list draws on - { source, balance (null if unknown), needed, short }.
 * `needed` counts requests not sent yet and not out of budget.
 */
export function balanceLines(ws) {
  const remaining = ws?.balances?.remaining || {};
  const start = ws?.startBalances?.remaining || {};
  const needed = {};
  for (const r of ws?.requests || []) {
    const st = requestState(r);
    if (st === 'done' || st === 'oob' || st === 'needsfix' || st === 'unknown') continue;
    const src = normalizeText(r.fields?.budgetSourceSearch || '');
    if (!src) continue;
    needed[src] = (needed[src] || 0) + (Number(r.fields?.amount) || 0);
  }
  const names = new Map();
  for (const n of [...Object.keys(start), ...Object.keys(remaining)]) names.set(normalizeText(n), n);
  for (const n of Object.keys(needed)) if (!names.has(n)) names.set(n, n);
  return [...names.entries()]
    .map(([key, source]) => {
      const balance = remaining[source] ?? remaining[key];
      const atLogin = start[source] ?? start[key];
      const need = needed[key] || 0;
      return {
        source,
        start: Number.isFinite(atLogin) ? atLogin : null,
        balance: Number.isFinite(balance) ? balance : null,
        needed: need,
        short: Number.isFinite(balance) ? need > balance : need > 0,
      };
    })
    .sort((a, b) => b.needed - a.needed || a.source.localeCompare(b.source, 'he'));
}

/** Rows whose resolved city is not the workspace's city (a file assigned to the wrong city,
 * or a mixed file) - reported to the operator, never silently sent. */
export function foreignCityRows(rows, city, cities = {}) {
  const own = new Set([city, cities[city]?.siteSearch].map(normalizeCity).filter(Boolean));
  return rows.filter((r) => {
    const c = normalizeCity(r.fields?.citySearch || r.city || '');
    return c && !own.has(c);
  });
}

/** Appends a log line to the workspace (newest first). */
export function pushLog(ws, message) {
  ws.log = ws.log || [];
  ws.log.unshift({ ts: new Date().toISOString(), message });
  if (ws.log.length > LOG_CAP) ws.log.length = LOG_CAP;
}

/**
 * planRequests, but a request whose send may have reached the site ('sending'/'unknown') also
 * freezes its row, like a sent one - so a re-plan (new balances, a file read again) can never
 * give it a new id and send it again.
 */
export function planKeepingUnsure(planRequests, builtRows, prevRequests = [], snapshot = {}) {
  const unsure = new Map();
  const prev = prevRequests.map((r) => {
    const s = r.direct?.status;
    if (s !== 'sending' && s !== 'unknown') return r;
    unsure.set(r.requestId, r.steps);
    return { ...r, steps: { 1: STEP_STATUS.FILLED, 2: STEP_STATUS.FILLED, 3: STEP_STATUS.FILLED } };
  });
  return planRequests(builtRows, prev, snapshot).map((r) => (unsure.has(r.requestId) ? { ...r, steps: unsure.get(r.requestId) } : r));
}

/**
 * Sources the site has open for the city that are in no priority list yet (and weren't set
 * aside by the operator): { [budget label]: [source names] }, only budgets that have some.
 * `byBudget` is ftReadBalances' answer; `configured` / `ignored` are { [budget label]: [names] }.
 */
export function newSources(byBudget = {}, configured = {}, ignored = {}) {
  const out = {};
  for (const [label, names] of Object.entries(byBudget || {})) {
    const known = new Set([...(configured[label] || []), ...(ignored[label] || [])].map(normalizeText));
    const fresh = [...new Set((names || []).map(normalizeText))].filter((n) => n && !known.has(n));
    if (fresh.length) out[label] = fresh;
  }
  return out;
}

const IGNORED_KEY = 'ignoredBudgetSources';

/** Sources the operator chose not to use, per city: { [budget label]: [names] }. */
export async function getIgnoredSources(city) {
  const got = await chrome.storage.local.get(IGNORED_KEY);
  return got[IGNORED_KEY]?.[city] || {};
}

export async function addIgnoredSources(city, label, names) {
  if (!names.length) return;
  const got = await chrome.storage.local.get(IGNORED_KEY);
  const all = got[IGNORED_KEY] || {};
  const forCity = all[city] || {};
  forCity[label] = [...new Set([...(forCity[label] || []), ...names])];
  all[city] = forCity;
  await chrome.storage.local.set({ [IGNORED_KEY]: all });
}
