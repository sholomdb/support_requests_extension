/**
 * The cities dashboard: several Excel files, each assigned to a city; one list per city; one
 * login per city; every city's balances, entry, refresh and site check run in the background,
 * side by side across cities and one call at a time inside a city (background.js queues).
 */
import { parseExcelBuffer } from '../shared/excel-parser.js';
import { loadSettings, findCityLoginId, BUDGET_LABELS } from '../shared/config.js';
import { getCityCredentials, isRequestDone } from '../shared/storage.js';
import { formatCurrency, normalizeIdNumber, normalizeText, sleep } from '../shared/utils.js';
import { collectMappingQueue, buildRow, planRequests, fileIdOf, fillEmptyCity, STEP_STATUS, ROW_STATUS } from '../shared/pipeline.js';
import { saveMapping, MAP_TYPES, MAP_TYPE_LABELS, migrateBudgetSourceToLabelKeys, getBudgetSourceList } from '../shared/mappings.js';
import { loadCatalogOverrides, refreshCatalogsFromSite, describeRefreshResult } from '../shared/catalog-sync.js';
import { parseSiteRequests, reconcile, correctionRows, correctionsSheetRows, reportSheetRows, RECON_STATUS, RECON_STATUS_LABELS } from '../shared/reconcile.js';
import { canPickFileHandle, pickExcelFileHandles, saveFileHandleFor, loadFileHandleFor, ensureReadPermission } from '../shared/file-handle.js';
import { toDirectInput, todayISO, stepOfStage, directSkipReason, requestGapMs } from '../shared/ft-direct.js';
import { parseListResponse } from '../shared/site-list.js';
import { getAllCityAuth, clearCityAuth, operatorName } from '../shared/city-auth.js';
import {
  emptyWorkspace,
  listWorkspaces,
  saveWorkspace,
  deleteWorkspace,
  addFile,
  removeFile,
  guessFileCity,
  requestState,
  STATE_LABELS,
  summarize,
  balanceLines,
  foreignCityRows,
  pushLog,
  planKeepingUnsure,
  newSources,
  getIgnoredSources,
  addIgnoredSources,
} from '../shared/workspace.js';

const $ = (id) => document.getElementById(id);
const ils = (n) => `${formatCurrency(Number(n) || 0)} ₪`;
const timeOf = (ts) => (ts ? new Date(ts).toLocaleTimeString('he-IL', { hour: '2-digit', minute: '2-digit' }) : '');

let settings = null;
const wsMap = new Map(); // city -> workspace
let authMap = {}; // city -> { headers, svParams, ts }
const rt = new Map(); // city -> runtime state (not stored)
let intake = []; // files waiting for a city
let drawerCity = null;
let selectedReq = null;
let reqFilter = 'all';
let reqSearch = '';
const reconResults = new Map();
let catalogsAt = 0;
const CATALOG_TTL_MS = 30 * 60 * 1000;
const BALANCE_TTL_MS = 10 * 60 * 1000;

function runtime(city) {
  if (!rt.has(city)) rt.set(city, { running: false, stop: false, busy: '', sms: false, code: '', authError: '', runId: null });
  return rt.get(city);
}
const isConnected = (city) => Boolean(authMap[city]?.headers && authMap[city]?.svParams) && !runtime(city).authError;

// --- small DOM helper ------------------------------------------------------------------------
function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'text') el.textContent = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) if (c != null && c !== false) el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  return el;
}

function toast(msg, kind = '') {
  const t = h('div', { class: `toast ${kind}` }, msg);
  $('toasts').append(t);
  setTimeout(() => t.remove(), 6000);
}

// --- log / save ----------------------------------------------------------------------------
const saveTimers = new Map();
function scheduleSave(city) {
  clearTimeout(saveTimers.get(city));
  saveTimers.set(city, setTimeout(() => saveNow(city), 400));
}
async function saveNow(city) {
  clearTimeout(saveTimers.get(city));
  const ws = wsMap.get(city);
  if (ws) await saveWorkspace(ws);
}

function log(city, msg) {
  const ws = wsMap.get(city);
  if (!ws) return;
  pushLog(ws, msg);
  scheduleSave(city);
  const last = document.querySelector(`.city[data-city="${CSS.escape(city)}"] .last-log`);
  if (last) last.textContent = msg;
  if (drawerCity === city && !$('tab-log').classList.contains('hidden')) renderLog();
}

// --- init ----------------------------------------------------------------------------------
async function init() {
  settings = await loadSettings();
  await loadCatalogOverrides();
  await migrateBudgetSourceToLabelKeys();
  authMap = await getAllCityAuth();
  for (const ws of await listWorkspaces()) wsMap.set(ws.city, ws);
  $('appVersion').textContent = `v${chrome.runtime.getManifest().version}`;

  $('addFilesBtn').addEventListener('click', addFiles);
  $('emptyAddBtn').addEventListener('click', addFiles);
  $('fileInput').addEventListener('change', (e) => {
    const files = [...e.target.files];
    e.target.value = '';
    stageFiles(files.map((f) => ({ file: f, handle: null })));
  });
  $('intakeConfirmBtn').addEventListener('click', confirmIntake);
  $('intakeCancelBtn').addEventListener('click', () => {
    intake = [];
    renderIntake();
  });
  $('addCitySelect').addEventListener('change', async (e) => {
    const city = e.target.value;
    e.target.value = '';
    if (!city || wsMap.has(city)) return;
    const ws = emptyWorkspace(city);
    wsMap.set(city, ws);
    await saveWorkspace(ws);
    render();
  });
  $('loginAllBtn').addEventListener('click', loginAll);
  $('runAllBtn').addEventListener('click', runAll);
  $('stopAllBtn').addEventListener('click', () => stopAll('הופסק ע"י המפעיל'));
  $('settingsBtn').addEventListener('click', () => chrome.runtime.openOptionsPage());
  $('classicBtn').addEventListener('click', openClassic);

  $('drawerClose').addEventListener('click', closeDrawer);
  $('drawerBackdrop').addEventListener('click', closeDrawer);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && $('mapModal').classList.contains('hidden')) closeDrawer();
  });
  document.querySelectorAll('.tab').forEach((t) => t.addEventListener('click', () => showTab(t.dataset.tab)));
  $('reqFilter').addEventListener('change', (e) => {
    reqFilter = e.target.value;
    renderRequests();
  });
  $('reqSearch').addEventListener('input', (e) => {
    reqSearch = e.target.value.trim();
    renderRequests();
  });
  $('sendOneBtn').addEventListener('click', () => drawerCity && selectedReq && runCity(drawerCity, { only: selectedReq }));
  $('markOkBtn').addEventListener('click', () => markSelected(STEP_STATUS.FILLED));
  $('markFailBtn').addEventListener('click', () => markSelected(STEP_STATUS.FAILED));
  $('readBalancesBtn').addEventListener('click', async () => {
    if (!drawerCity) return;
    await readBalances(drawerCity, { replan: true });
  });
  $('reconBtn').addEventListener('click', () => drawerCity && reconcileCity(drawerCity));
  $('reconFixBtn').addEventListener('click', downloadCorrections);
  $('reconExportBtn').addEventListener('click', exportReport);
  $('downloadLogBtn').addEventListener('click', downloadLog);
  $('reconFrom').value = defaultFromDate();

  $('mapSave').addEventListener('click', saveMappingAnswer);
  $('mapSkip').addEventListener('click', skipMappingAnswer);
  $('mapSelect').addEventListener('change', onMapSelectChange);
  $('mapAddSource').addEventListener('click', addSourceToDraft);

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes.cityAuth) {
      authMap = changes.cityAuth.newValue || {};
      render();
    }
    if (area === 'sync' && changes.settings) loadSettings().then((s) => ((settings = s), render()));
  });
  window.addEventListener('beforeunload', (e) => {
    if ([...rt.values()].some((r) => r.running)) {
      e.preventDefault();
      e.returnValue = '';
    }
  });
  render();
}

// --- files ---------------------------------------------------------------------------------
async function addFiles() {
  if (!canPickFileHandle()) return $('fileInput').click();
  let handles = [];
  try {
    handles = await pickExcelFileHandles();
  } catch (e) {
    return $('fileInput').click();
  }
  const items = [];
  for (const handle of handles) items.push({ file: await handle.getFile(), handle });
  stageFiles(items);
}

async function stageFiles(items) {
  for (const { file, handle } of items) {
    try {
      const parsed = parseExcelBuffer(await file.arrayBuffer(), file.name);
      const fileId = fileIdOf(file.name);
      intake = intake.filter((x) => x.fileId !== fileId);
      intake.push({ fileId, fileName: file.name, handle, parsed, city: guessFileCity(parsed, file.name, settings.cities) });
    } catch (e) {
      toast(`${file.name}: ${e.message}`, 'bad');
    }
  }
  renderIntake();
}

function cityOptions(selected) {
  const names = [...new Set([...Object.keys(settings.cities), ...wsMap.keys()])];
  return [h('option', { value: '' }, '— בחר עיר —'), ...names.map((c) => h('option', { value: c, selected: c === selected }, c))];
}

function renderIntake() {
  $('intake').classList.toggle('hidden', !intake.length);
  $('emptyState').classList.toggle('hidden', wsMap.size > 0 || intake.length > 0);
  const body = $('intakeBody');
  body.replaceChildren();
  for (const item of intake) {
    const sel = h('select', { onchange: (e) => (item.city = e.target.value) }, cityOptions(item.city));
    body.append(
      h(
        'tr',
        {},
        h('td', {}, h('strong', {}, item.fileName)),
        h('td', {}, String(item.parsed.rows.length)),
        h('td', {}, ils(item.parsed.totalAmount)),
        h('td', { class: 'muted' }, item.parsed.cities.join(', ') || 'ריק'),
        h('td', {}, sel),
        h('td', {}, h('button', { class: 'btn btn-ghost btn-sm', type: 'button', onclick: () => ((intake = intake.filter((x) => x !== item)), renderIntake()) }, '✕')),
      ),
    );
  }
}

async function confirmIntake() {
  const missing = intake.filter((x) => !x.city);
  if (missing.length) return toast(`בחר עיר עבור: ${missing.map((x) => x.fileName).join(', ')}`, 'bad');
  const busy = intake.filter((x) => runtime(x.city).running);
  if (busy.length) return toast(`הזנה רצה ב${busy[0].city} – עצור אותה לפני הוספת קבצים`, 'bad');
  const touched = new Set();
  for (const item of intake) {
    for (const [other, ws] of wsMap) {
      if (other !== item.city && ws.files.some((f) => f.fileId === item.fileId)) {
        toast(`⚠ הקובץ ${item.fileName} כבר משויך גם ל${other}`, 'bad');
      }
    }
    let ws = wsMap.get(item.city) || emptyWorkspace(item.city);
    ws = { ...ws, ...addFile(ws, item) };
    wsMap.set(item.city, ws);
    await saveFileHandleFor(`${item.city}::${item.fileId}`, item.handle).catch(() => {});
    pushLog(ws, `נוסף קובץ ${item.fileName} (${item.parsed.rows.length} שורות, ${ils(item.parsed.totalAmount)})`);
    if (item.parsed.droppedNoIdRows?.length) pushLog(ws, `⚠ ${item.fileName}: שורות עם שם וללא ת.ז. דולגו (${item.parsed.droppedNoIdRows.join(', ')})`);
    touched.add(item.city);
  }
  intake = [];
  renderIntake();
  render();
  for (const city of touched) await rebuildCity(city);
}

/** Reads every file of the city again from disk (asks for access first - call from a click). */
async function rereadFiles(city) {
  const ws = wsMap.get(city);
  let n = 0;
  for (const f of ws.files) {
    const handle = await loadFileHandleFor(`${city}::${f.fileId}`);
    if (!handle || !(await ensureReadPermission(handle))) {
      log(city, `⚠ ${f.fileName}: לא נקרא מחדש מהדיסק (הוסף אותו שוב כדי לרענן אותו) – משתמש בעותק הקודם`);
      continue;
    }
    try {
      f.parsed = parseExcelBuffer(await (await handle.getFile()).arrayBuffer(), f.fileName);
      n++;
    } catch (e) {
      log(city, `⚠ ${f.fileName}: ${e.message} – משתמש בעותק הקודם`);
    }
  }
  if (n) log(city, `נקראו מחדש ${n} קבצים מהדיסק`);
}

/**
 * Builds the city's list from its files: balances (when connected), catalogs, mapping
 * questions, then the plan - keeping every request's progress.
 */
async function rebuildCity(city, { reread = false } = {}) {
  const r = runtime(city);
  const ws = wsMap.get(city);
  if (!ws || r.running || r.busy) return;
  r.busy = 'טוען…';
  renderCity(city);
  try {
    if (reread) await rereadFiles(city);
    if (isConnected(city)) {
      await readBalances(city, { replan: false });
      await refreshCatalogs(city);
    } else if (!ws.balances) {
      log(city, 'לא מחובר – היתרות ייקראו אחרי ההתחברות');
    }
    // One question per unknown value, even when several files of the city have it.
    const merged = new Map();
    for (const f of ws.files) {
      const raw = fillEmptyCity(f.parsed.rows, city);
      const { queue } = await collectMappingQueue(raw, f.fileId, settings);
      for (const q of queue) {
        const k = `${q.type}::${q.key}`;
        if (merged.has(k)) merged.get(k).affectedRowKeys.push(...q.affectedRowKeys);
        else merged.set(k, { ...q, affectedRowKeys: [...q.affectedRowKeys] });
      }
    }
    if (merged.size) await askMappings(city, [...merged.values()]);
    await replan(city);
    const foreign = foreignCityRows(ws.rows, city, settings.cities);
    if (foreign.length) {
      log(city, `⚠ ${foreign.length} שורות עם עיר אחרת (${[...new Set(foreign.map((x) => x.fields?.citySearch || x.city))].join(', ')}) – בדוק שהקובץ שויך לעיר הנכונה`);
    }
    const s = summarize(ws);
    log(city, `הרשימה מוכנה: ${s.total} בקשות (${ils(s.amount)}), ${s.done} כבר הוזנו`);
  } catch (e) {
    log(city, `שגיאה בטעינה: ${e.message}`);
  } finally {
    r.busy = '';
    await saveNow(city);
    renderCity(city);
    if (drawerCity === city) renderDrawer();
  }
}

/** Plans the city's requests against its current balances (sync part of the rebuild). */
async function replanAsync(city) {
  const ws = wsMap.get(city);
  const built = [];
  for (const f of ws.files) {
    const raw = fillEmptyCity(f.parsed.rows, city);
    const { resolved } = await collectMappingQueue(raw, f.fileId, settings);
    built.push(...raw.map((row) => buildRow(row, resolved, f.fileId)));
  }
  ws.rows = built;
  ws.requests = planKeepingUnsure(planRequests, built, ws.requests || [], ws.balances?.remaining || {});
}
const replanJobs = new Map();
function replan(city) {
  const job = (replanJobs.get(city) || Promise.resolve()).then(() => replanAsync(city));
  replanJobs.set(city, job.catch(() => {}));
  return job;
}

// --- site reads ----------------------------------------------------------------------------
function noteAuthFailure(city, error) {
  runtime(city).authError = error || 'הסשן פג';
  log(city, `🔑 ${runtime(city).authError} – התחבר מחדש`);
  renderCity(city);
}

async function readBalances(city, { replan: doReplan = true } = {}) {
  const ws = wsMap.get(city);
  if (!isConnected(city)) return toast(`${city}: התחבר קודם`, 'bad');
  log(city, 'קורא יתרות מהאתר…');
  const res = await chrome.runtime
    .sendMessage({ type: 'CITY_BALANCES', city, input: { budgetLabels: Object.values(BUDGET_LABELS), dateISO: todayISO() } })
    .catch((e) => ({ ok: false, error: e.message }));
  if (res?.ok) {
    ws.balances = { at: new Date().toISOString(), remaining: res.remaining };
    // The balances at login stay as they were until the next login, so the start of the work
    // can always be compared with now.
    if (runtime(city).freshLogin || !ws.startBalances) {
      ws.startBalances = { at: ws.balances.at, remaining: { ...res.remaining } };
      runtime(city).freshLogin = false;
    }
    log(city, `✓ נקראו ${Object.keys(res.remaining).length} יתרות מקורות`);
    await reviewNewSources(city, res.byBudget);
    if (doReplan) await replan(city);
  } else if (res?.auth || /לא מחובר/.test(res?.error || '')) {
    noteAuthFailure(city, res.error);
  } else {
    log(city, `⚠ היתרות לא נקראו (${res?.error || 'אין תשובה'})${ws.balances ? ' – מוצגות היתרות הקודמות' : ''}`);
    if (res?.blocked) stopAll(`האתר החזיר ${res.error} – ייתכן שהוא מגביל בקשות`);
  }
  await saveNow(city);
  renderCity(city);
  if (drawerCity === city) renderDrawer();
}

/** The catalogs are the same for every city: refreshed at most every 30 minutes, with any
 * connected city's login. */
async function refreshCatalogs(city) {
  if (Date.now() - catalogsAt < CATALOG_TTL_MS) return;
  catalogsAt = Date.now();
  try {
    const fetchApi = (request) => chrome.runtime.sendMessage({ type: 'CITY_FETCH', city, request });
    const results = await refreshCatalogsFromSite({ fetchApi, auth: authMap[city] });
    for (const r of results.filter((x) => !x.ok || x.diff.added.length || x.diff.removed.length || x.diff.priced.length)) log(city, describeRefreshResult(r));
    const ok = results.filter((x) => x.ok).length;
    log(city, ok === results.length ? '✓ הקטלוגים עודכנו מהאתר' : `⚠ עודכנו ${ok} מתוך ${results.length} קטלוגים`);
  } catch (e) {
    catalogsAt = 0;
    log(city, `⚠ הקטלוגים לא עודכנו (${e.message})`);
  }
}

// --- login ---------------------------------------------------------------------------------
async function credentialsFor(city) {
  settings = await loadSettings();
  const creds = await getCityCredentials();
  const loginId = findCityLoginId(settings.cities, city) || settings.cities?.[city]?.loginId || '';
  if (!loginId || !creds[city]) return { error: `חסרים ת.ז. או סיסמה ל${city} בהגדרות` };
  return { loginId, password: creds[city] };
}

async function sendSms(city) {
  const r = runtime(city);
  const cred = await credentialsFor(city);
  if (cred.error) {
    toast(cred.error, 'bad');
    return false;
  }
  r.busy = 'שולח SMS…';
  renderCity(city);
  const res = await chrome.runtime.sendMessage({ type: 'CITY_SMS', city, ...cred }).catch((e) => ({ ok: false, error: e.message }));
  r.busy = '';
  if (res?.ok) {
    r.sms = true;
    log(city, `נשלח קוד SMS (ת.ז. ${cred.loginId})`);
  } else {
    log(city, `בקשת SMS נכשלה: ${res?.error || ''}`);
    toast(`${city}: בקשת SMS נכשלה`, 'bad');
  }
  renderCity(city);
  if (res?.ok) document.querySelector(`.city[data-city="${CSS.escape(city)}"] input.code`)?.focus();
  return Boolean(res?.ok);
}

async function verifyCode(city, code) {
  const r = runtime(city);
  const cred = await credentialsFor(city);
  if (cred.error || !code) return;
  r.busy = 'מאמת…';
  renderCity(city);
  const res = await chrome.runtime.sendMessage({ type: 'CITY_VERIFY', city, code, ...cred }).catch((e) => ({ ok: false, error: e.message }));
  r.busy = '';
  if (res?.ok) {
    r.sms = false;
    r.authError = '';
    r.freshLogin = true;
    authMap = await getAllCityAuth();
    log(city, `✓ מחובר (${operatorName(authMap[city]) || cred.loginId})`);
    renderCity(city);
    // Balances first - the operator wants them before any work starts.
    await rebuildCity(city);
  } else {
    log(city, `✗ ההתחברות נכשלה: ${res?.error || ''}`);
    toast(`${city}: ${res?.error || 'ההתחברות נכשלה'}`, 'bad');
    renderCity(city);
  }
}

async function logout(city) {
  if (runtime(city).running) return;
  await clearCityAuth(city);
  authMap = await getAllCityAuth();
  log(city, 'נותק');
  render();
}

async function loginAll() {
  const cities = [...wsMap.keys()].filter((c) => !isConnected(c) && !runtime(c).sms);
  if (!cities.length) return toast('כל הערים כבר מחוברות או ממתינות לקוד');
  for (const city of cities) {
    await sendSms(city);
    await sleep(1500);
  }
}

// --- background entry ----------------------------------------------------------------------
function matches(req, filter) {
  return filter === 'all' || requestState(req) === filter;
}

async function setDirect(city, req, direct) {
  req.direct = { ...direct, at: new Date().toISOString() };
  await saveNow(city);
}

function who(ws, req) {
  const f = req.fields || {};
  return `בקשה ${ws.requests.indexOf(req) + 1} (${f.firstName || ''} ${f.lastName || ''}, ${f.idNumber || ''})`;
}

/** Sends the city's requests one by one (or only `only`), with the usual gaps. */
async function runCity(city, { only = null } = {}) {
  const ws = wsMap.get(city);
  const r = runtime(city);
  if (!ws || r.running || r.busy) return;
  if (!isConnected(city)) return toast(`${city}: התחבר קודם`, 'bad');
  const runId = `${Date.now()}-${Math.random()}`;
  const claim = await chrome.runtime.sendMessage({ type: 'CITY_RUN_START', city, runId }).catch(() => null);
  if (!claim?.ok) return toast(`${city}: הזנה כבר רצה לעיר הזו (או בפאנל הצד)`, 'bad');
  Object.assign(r, { running: true, stop: false, runId });
  render();
  let sent = 0;
  let failed = 0;
  let called = false;
  try {
    // Fresh balances before a full run, so the plan matches the site.
    if (!only && (!ws.balances || Date.now() - new Date(ws.balances.at).getTime() > BALANCE_TTL_MS)) {
      await readBalances(city, { replan: true });
      if (!isConnected(city)) return;
    }
    const list = only ? ws.requests.filter((q) => q.requestId === only) : ws.requests.slice();
    log(city, only ? `— שליחת ${who(ws, list[0])} —` : `— הזנה ברקע: ${list.filter((q) => requestState(q) === 'pending' || requestState(q) === 'failed').length} בקשות לשליחה —`);
    const dateISO = todayISO();
    for (const req of list) {
      if (r.stop) break;
      if (!only && requestState(req) !== 'pending' && requestState(req) !== 'failed') continue;
      const skip = directSkipReason(req, { isDone: isRequestDone(req), fillable: req.status !== ROW_STATUS.NEEDS_MAPPING && req.status !== ROW_STATUS.INVALID });
      if (skip) {
        if (only) log(city, `${who(ws, req)}: מדלג – ${skip}`);
        continue;
      }
      if (called) {
        const until = Date.now() + requestGapMs();
        while (Date.now() < until && !r.stop) await sleep(400);
        if (r.stop) break;
      }
      called = true;
      r.current = req.requestId;
      await setDirect(city, req, { status: 'sending' });
      renderCity(city);
      if (drawerCity === city) renderRequests();
      let res;
      try {
        res = await chrome.runtime.sendMessage({ type: 'CITY_SUBMIT', city, runId, input: toDirectInput(req, { dateISO }) });
      } catch (e) {
        res = { ok: false, stage: 'auth', submitted: false, error: e.message };
      }
      res = res || { ok: false, stage: 'auth', submitted: false, error: 'אין תשובה' };
      for (const w of res.warnings || []) log(city, `${who(ws, req)}: ⚠ ${w}`);
      const f = req.fields;
      if (res.ok) {
        sent++;
        await setDirect(city, req, { status: 'done', recordId: res.recordId, contactId: res.contactId });
        req.steps = { 1: STEP_STATUS.FILLED, 2: STEP_STATUS.FILLED, 3: STEP_STATUS.FILLED };
        // Keep the shown balance in step with what was just spent.
        const src = res.ids?.sourceText ? normalizeText(res.ids.sourceText) : '';
        if (src && ws.balances?.remaining && Number.isFinite(res.ids?.balance)) ws.balances.remaining[src] = res.ids.balance - Number(f.amount);
        log(city, `${who(ws, req)}: ✓ ${f.amount} ₪ – ${f.itemSiteValue} (רשומה ${res.recordId})`);
      } else {
        failed++;
        const stage = STAGE_LABELS[res.stage] || res.stage;
        const person = res.ids?.existing == null ? '' : res.ids.existing ? 'מוטב קיים' : 'מוטב חדש';
        // What was sent when the site refused the beneficiary's details - shown in the details
        // pane, so the refused field can be found.
        const sentState = res.stage === 'mutav' && res.mutavState ? mutavSummary(res.mutavState) : undefined;
        await setDirect(city, req, { status: res.submitted ? 'unknown' : 'failed', error: res.error, stage: res.stage, person, sentState });
        req.steps = { ...req.steps, [stepOfStage(res.stage)]: STEP_STATUS.FAILED };
        log(city, `${who(ws, req)}: ✗ [${stage}${person ? `, ${person}` : ''}] ${res.error}${res.submitted ? ' – ייתכן שנשמרה, בדוק באתר' : ''}`);
        if (res.blocked) {
          stopAll(`האתר החזיר תשובה שנראית כמו הגבלת בקשות (${city})`);
          break;
        }
        if (res.stage === 'auth') {
          noteAuthFailure(city, res.error);
          break;
        }
      }
      await saveNow(city);
      renderCity(city);
      if (drawerCity === city) renderRequests();
    }
    log(city, r.stop ? 'ההזנה נעצרה' : `— הסתיים: ${sent} הוזנו, ${failed} נכשלו —`);
  } catch (e) {
    log(city, `שגיאה: ${e.message}`);
  } finally {
    await chrome.runtime.sendMessage({ type: 'CITY_RUN_DONE', city, runId }).catch(() => {});
    Object.assign(r, { running: false, stop: false, current: null, runId: null });
    await saveNow(city);
    render();
    if (drawerCity === city) renderDrawer();
  }
}

const STAGE_LABELS = {
  auth: 'התחברות',
  lookup: 'חיפוש ת.ז.',
  catalog: 'קטלוג',
  source: 'מקור תקציב',
  supplier: 'ספק',
  check: 'בדיקות',
  mutav: 'שמירת פרטי המוטב',
  final: 'שליחת הבקשה',
};

// The beneficiary form fields, by the site's element id, for the details pane.
const MUTAV_FIELDS = {
  e199: 'ת.ז.', e200: 'משפחה', e201: 'פרטי', e217: 'לידה', e209: 'מגדר', e210: 'מגזר', e212: 'מצב משפחתי', e213: 'נפשות',
  e2848: 'ניצול שואה', e216: 'ארץ לידה', e218: 'סיווג', e223: 'רחוב', e224: 'בניין', e229: 'עיר', e233: 'ישוב', e231: 'נייד', e232: 'טלפון',
  e225: 'e225', e227: 'e227', e228: 'e228', e230: 'e230',
};
function mutavSummary(state) {
  const out = [];
  for (const [k, v] of Object.entries(state || {})) {
    const m = /^view:p43##p43:(e\d+)(?::(?:ftListValue|ft_text))?$/.exec(k);
    if (m && MUTAV_FIELDS[m[1]]) out.push(`${MUTAV_FIELDS[m[1]]}=${v === '' || v == null ? '(ריק)' : v}`);
  }
  return out.join(' · ');
}

function stopCity(city) {
  const r = runtime(city);
  if (r.running) {
    r.stop = true;
    log(city, 'עוצר אחרי הבקשה הנוכחית…');
    renderCity(city);
  }
}

function stopAll(reason) {
  let any = false;
  for (const [city, r] of rt) {
    if (!r.running) continue;
    any = true;
    r.stop = true;
    log(city, `⛔ ${reason}`);
  }
  if (any) toast(`⛔ ${reason} – כל ההזנות נעצרות`, 'bad');
  render();
}

async function runAll() {
  const cities = [...wsMap.keys()].filter((c) => isConnected(c) && !runtime(c).running && summarize(wsMap.get(c)).pending + summarize(wsMap.get(c)).failed > 0);
  if (!cities.length) return toast('אין עיר מחוברת עם בקשות ממתינות');
  // Start them a little apart, so the site never sees the cities begin together.
  for (const city of cities) {
    runCity(city);
    await sleep(4000);
  }
}

async function markSelected(status) {
  const city = drawerCity;
  const ws = wsMap.get(city);
  const req = ws?.requests.find((q) => q.requestId === selectedReq);
  if (!req || runtime(city).running) return;
  req.steps = { 1: status, 2: status, 3: status };
  // Releasing a "maybe sent" request is the operator's call, after checking the site's list.
  if (status === STEP_STATUS.FAILED && req.direct) delete req.direct;
  if (status === STEP_STATUS.FILLED) req.direct = { ...(req.direct || {}), status: 'done', manual: true, at: new Date().toISOString() };
  log(city, `${who(ws, req)} סומנה ידנית ${status === STEP_STATUS.FILLED ? 'כהצלחה' : 'ככישלון'}`);
  await saveNow(city);
  renderCity(city);
  renderRequests();
}

// --- reconcile -----------------------------------------------------------------------------
function localDateISO(d) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}
function defaultFromDate() {
  const d = new Date();
  d.setDate(d.getDate() - 2);
  return localDateISO(d);
}

async function reconcileCity(city) {
  const ws = wsMap.get(city);
  if (!ws?.rows?.length) return toast('אין קבצים לעיר הזו', 'bad');
  if (!isConnected(city)) return toast(`${city}: התחבר קודם`, 'bad');
  const fromDate = $('reconFrom').value || defaultFromDate();
  const btn = $('reconBtn');
  btn.disabled = true;
  btn.textContent = '⏳ קורא מהאתר…';
  log(city, `📥 קורא את רשימת הבקשות מהאתר (מתאריך ${fromDate})…`);
  try {
    const res = await chrome.runtime.sendMessage({ type: 'CITY_LIST', city, fromDate }).catch((e) => ({ ok: false, error: e.message }));
    if (!res?.ok) {
      log(city, `⚠ הרשימה לא נקראה: ${res?.error || ''}`);
      toast(`${city}: ${res?.error || 'הרשימה לא נקראה'}`, 'bad');
      if (res?.blocked) stopAll(`האתר החזיר ${res.error}`);
      return;
    }
    const { rows, total } = parseListResponse(res.text);
    if (total > rows.length) log(city, `⚠ האתר החזיר ${rows.length} מתוך ${total} בקשות – הבדיקה חלקית`);
    const site = parseSiteRequests(rows);
    const expected = ws.rows.map((r) => ({ idNumber: r.idNumber, firstName: r.firstName, lastName: r.lastName, item: r.fields?.itemSiteValue || r.item, amount: r.amount, excelRow: r.excelRow, row: r }));
    const idByRow = new Map(ws.rows.map((r) => [r.rowKey, normalizeIdNumber(r.idNumber)]));
    const submitted = new Map();
    for (const q of ws.requests) {
      const id = idByRow.get(q.rowKey);
      if (id && isRequestDone(q)) submitted.set(id, (submitted.get(id) || 0) + (Number(q.fields.amount) || 0));
    }
    const result = { ...reconcile({ expected, site: site.rows, siteHasItems: site.hasItems, submitted }), siteFileName: `האתר (מתאריך ${fromDate}, ${rows.length} בקשות)` };
    reconResults.set(city, result);
    const sm = result.summary;
    log(city, `בדיקת התאמה: ${sm.people} אנשים – חסר ${sm.missingPeople} (${ils(sm.missingAmount)}), עודף ${sm.excessPeople} (${ils(sm.excessAmount)}), סכום שונה ${sm.submittedMismatch}, פריט שונה ${sm.itemMismatch}`);
    if (!sm.site && rows.length) log(city, '⚠ אף בקשה באתר לא שייכת לת.ז. מהקבצים – בדוק את התאריך');
  } catch (e) {
    log(city, `⚠ ${e.message}`);
  } finally {
    btn.disabled = false;
    btn.textContent = '📥 בדוק מול האתר';
    renderRecon();
  }
}

function reconDetail(p) {
  const base = `באקסל ${ils(p.expected)}, באתר ${ils(p.site)}`;
  switch (p.status) {
    case RECON_STATUS.MISSING:
      return `${base} – חסר ${ils(p.missing)}, ייכלל בקובץ התיקונים`;
    case RECON_STATUS.EXCESS:
      return `${base} – עודף ${ils(p.diff)}. לבדוק ולבטל באתר: ${p.suspects.map((s) => `${s.serial || 'בקשה'} (${ils(s.amount)})`).join(', ')}`;
    case RECON_STATUS.SUBMITTED_MISMATCH:
      return `התוסף סימן ששלח ${ils(p.submitted)}, באתר ${ils(p.site)} – לבדוק באתר`;
    case RECON_STATUS.ITEM_MISMATCH:
      return p.items.map((it) => `${it.item || '?'}: באקסל ${ils(it.expected)}, באתר ${ils(it.site)}`).join(' · ');
    case RECON_STATUS.RESERVE:
      return `${base} – ${ils(-p.diff)} נשאר במקור התקציב, לא לתיקון`;
    default:
      return base;
  }
}

function renderRecon() {
  const r = reconResults.get(drawerCity);
  const list = $('reconList');
  list.replaceChildren();
  $('reconFixBtn').disabled = true;
  $('reconExportBtn').disabled = !r;
  if (!r) {
    $('reconSummary').textContent = 'הבדיקה קוראת את רשימת הבקשות של העיר מהאתר ברקע, עם ההתחברות של העיר, ומשווה לקבצים שלה.';
    return;
  }
  const sm = r.summary;
  $('reconSummary').textContent = `${r.siteFileName}: נבדקו ${sm.people} אנשים – באקסל ${ils(sm.expected)}, באתר ${ils(sm.site)}. תקינים ${sm.ok + sm.reserve}.`;
  const item = (cls, title, d) => h('li', { class: cls }, title, d ? h('span', { class: 'd' }, d) : null);
  for (const p of r.people) {
    if (p.status === RECON_STATUS.OK) continue;
    list.append(item(p.status, `${RECON_STATUS_LABELS[p.status]} – ${p.name} (${p.idNumber})`, reconDetail(p)));
  }
  if (sm.notInFile) list.append(item('info', `${sm.notInFile} בקשות באתר לת.ז. שאינן בקבצים (${ils(sm.notInFileAmount)}) – לא נבדקו`));
  if (sm.cancelled) list.append(item('info', `${sm.cancelled} בקשות מבוטלות באתר – לא נספרו`));
  if (!list.children.length) list.append(item('ok', '✓ הכל תואם'));
  const fixes = correctionRows(r);
  $('reconFixBtn').disabled = !fixes.length;
  $('reconFixBtn').textContent = fixes.length ? `⬇ קובץ תיקונים (${fixes.length})` : '⬇ אין מה לתקן';
}

function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getDate())}.${p(d.getMonth() + 1)}.${d.getFullYear()}`;
}

function downloadCorrections() {
  const r = reconResults.get(drawerCity);
  const fixes = r ? correctionRows(r) : [];
  if (!fixes.length) return;
  const ws = XLSX.utils.aoa_to_sheet(correctionsSheetRows(fixes, `קובץ תיקונים – ${drawerCity} (בדיקה מול ${r.siteFileName}, ${stamp()})`));
  const wb = XLSX.utils.book_new();
  wb.Workbook = { Views: [{ RTL: true }] };
  XLSX.utils.book_append_sheet(wb, ws, 'גיליון1');
  XLSX.writeFile(wb, `${drawerCity}_תיקונים_${stamp()}.xlsx`);
  log(drawerCity, `נוצר קובץ תיקונים: ${fixes.length} שורות`);
}

function exportReport() {
  const r = reconResults.get(drawerCity);
  if (!r) return;
  const wb = XLSX.utils.book_new();
  wb.Workbook = { Views: [{ RTL: true }] };
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(reportSheetRows(r)), 'השוואה');
  if (r.notInFile.length) {
    const rows = r.notInFile.map((s) => ({ 'סידורי': s.serial, 'ת.ז.': s.idNumber, 'שם': s.name, 'פריט': s.item, 'סכום': s.amount, 'סטאטוס': s.status }));
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(rows), 'באתר ולא בקבצים');
  }
  XLSX.writeFile(wb, `${drawerCity}_בדיקת_התאמה_${stamp()}.xlsx`);
}

function downloadLog() {
  const ws = wsMap.get(drawerCity);
  if (!ws) return;
  const text = [...(ws.log || [])].reverse().map((l) => `[${new Date(l.ts).toLocaleString('he-IL')}] ${l.message}`).join('\n');
  const a = h('a', { href: URL.createObjectURL(new Blob(['\ufeff' + text], { type: 'text/plain;charset=utf-8' })), download: `יומן_${drawerCity}_${stamp()}.txt` });
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}

// --- mapping questions (one at a time, across cities) ---------------------------------------
let mappingChain = Promise.resolve();
let mapQueue = [];
let mapCurrent = null;
let mapDone = null;
let sourceDraft = [];
const ADD_NEW = '__add_new__';

function askMappings(city, queue) {
  const job = mappingChain.then(
    () =>
      new Promise((resolve) => {
        mapQueue = queue.map((q) => ({ ...q, city }));
        mapDone = resolve;
        nextMapping();
      }),
  );
  mappingChain = job;
  return job;
}

function nextMapping() {
  if (!mapQueue.length) {
    $('mapModal').classList.add('hidden');
    mapCurrent = null;
    const done = mapDone;
    mapDone = null;
    done?.();
    return;
  }
  mapCurrent = mapQueue.shift();
  const item = mapCurrent;
  $('mapModal').classList.remove('hidden');
  $('mapCity').textContent = `${item.city} · נותרו ${mapQueue.length} שאלות`;
  $('mapType').textContent = MAP_TYPE_LABELS[item.type] || item.type;
  $('mapExcel').textContent = item.excelValue || '(ריק)';
  $('mapCount').textContent = String(item.affectedRowKeys?.length ?? 0);
  const isSource = item.type === MAP_TYPES.budgetSource;
  const sel = $('mapSelect');
  const txt = $('mapText');
  const sugg = item.suggestions || [];
  sel.replaceChildren(...sugg.map((s) => h('option', { value: s }, s)), h('option', { value: ADD_NEW }, '➕ ערך חדש…'));
  txt.value = '';
  sel.classList.remove('hidden');
  txt.classList.toggle('hidden', Boolean(sugg.length));
  if (!sugg.length) sel.value = ADD_NEW;
  sourceDraft = [];
  $('mapSourceWrap').classList.toggle('hidden', !isSource);
  renderSourceDraft();
}

function pickerValue() {
  const txt = $('mapText');
  const v = txt.classList.contains('hidden') ? $('mapSelect').value : txt.value.trim();
  return v === ADD_NEW ? '' : v;
}

function onMapSelectChange() {
  const adding = $('mapSelect').value === ADD_NEW;
  $('mapText').classList.toggle('hidden', !adding);
  if (adding) $('mapText').focus();
}

function renderSourceDraft() {
  const ol = $('mapSourceList');
  ol.replaceChildren(
    ...sourceDraft.map((s, i) =>
      h(
        'li',
        {},
        h('span', {}, s),
        h('button', { class: 'btn btn-sm', type: 'button', disabled: i === 0, onclick: () => ([sourceDraft[i - 1], sourceDraft[i]] = [sourceDraft[i], sourceDraft[i - 1]], renderSourceDraft()) }, '↑'),
        h('button', { class: 'btn btn-sm', type: 'button', onclick: () => (sourceDraft.splice(i, 1), renderSourceDraft()) }, '✕'),
      ),
    ),
  );
}

function addSourceToDraft() {
  const v = pickerValue();
  if (!v) return toast('בחר או הקלד מקור תקציב', 'bad');
  if (!sourceDraft.some((s) => s.toLowerCase() === v.toLowerCase())) sourceDraft.push(v);
  $('mapText').value = '';
  renderSourceDraft();
}

async function saveMappingAnswer() {
  const item = mapCurrent;
  if (!item) return;
  if (item.type === MAP_TYPES.budgetSource) {
    const v = pickerValue();
    if (v && !sourceDraft.some((s) => s.toLowerCase() === v.toLowerCase())) sourceDraft.push(v);
    if (!sourceDraft.length) return toast('הוסף לפחות מקור תקציב אחד', 'bad');
    await saveMapping(item.type, item.excelValue, sourceDraft[0], item.context || {}, { siteValues: [...sourceDraft] });
    log(item.city, `נשמר מיפוי מקורות: ${item.excelValue} → ${sourceDraft.join(' › ')}`);
    return nextMapping();
  }
  const value = pickerValue();
  if (!value) return toast('הזן ערך לאתר', 'bad');
  const extra = {};
  if (item.type === 'budgetType') {
    const idx = Object.values(BUDGET_LABELS).indexOf(value);
    if (idx >= 0) extra.labelIndex = idx + 1;
  }
  if (item.type === 'item') extra.selector = value;
  await saveMapping(item.type, item.excelValue, value, item.context || {}, extra);
  log(item.city, `נשמר מיפוי: ${item.excelValue} → ${value}`);
  nextMapping();
}

function skipMappingAnswer() {
  if (mapCurrent) log(mapCurrent.city, `מיפוי דולג: ${mapCurrent.excelValue}`);
  nextMapping();
}

// --- new budget sources --------------------------------------------------------------------
/**
 * After a balance read: any source the site has open for the city that is in none of its
 * priority lists (e.g. the new year's sources) is shown in a window, placed in its budget's
 * list where the operator wants it - or set aside so it isn't asked about again.
 */
async function reviewNewSources(city, byBudget) {
  if (!byBudget) return;
  const configured = {};
  for (const label of Object.keys(byBudget)) configured[label] = await getBudgetSourceList(label, city);
  const fresh = newSources(byBudget, configured, await getIgnoredSources(city));
  if (!Object.keys(fresh).length) return;
  const count = Object.values(fresh).flat().length;
  log(city, `🆕 ${count} מקורות תקציב חדשים באתר: ${Object.values(fresh).flat().join(', ')}`);
  // One window at a time, also with the mapping questions.
  const job = mappingChain.then(() => askSourceOrder(city, fresh, configured));
  mappingChain = job.catch(() => {});
  await job;
}

function askSourceOrder(city, fresh, configured) {
  return new Promise((resolve) => {
    const ws = wsMap.get(city);
    const remaining = ws?.balances?.remaining || {};
    // Per budget: the current list followed by the new sources, each new one with "skip".
    const drafts = Object.entries(fresh).map(([label, names]) => ({
      label,
      items: [...(configured[label] || []).map((n) => ({ name: n, isNew: false })), ...names.map((n) => ({ name: n, isNew: true, skip: false }))],
    }));
    $('srcSub').textContent = `${city}: האתר פתח מקורות שעדיין לא בשום רשימת עדיפויות. קבע לכל אחד את המקום שלו (הראשון מנוצל קודם), או סמן "לא להשתמש".`;
    const body = $('srcBody');
    const render = () => {
      body.replaceChildren(
        ...drafts.map((d) => {
          const ul = h('ul', { class: 'src-list' });
          d.items.forEach((it, i) => {
            const move = (dir) => {
              const j = i + dir;
              if (j < 0 || j >= d.items.length) return;
              [d.items[i], d.items[j]] = [d.items[j], d.items[i]];
              render();
            };
            const bal = remaining[normalizeText(it.name)];
            const rank = d.items.filter((x) => !x.skip).indexOf(it) + 1;
            ul.append(
              h(
                'li',
                { class: `${it.isNew ? 'new' : ''}${it.skip ? ' skipped' : ''}` },
                h('span', { class: 'rank' }, it.skip ? '–' : String(rank)),
                h('span', { class: 'name' }, it.name, ' ', it.isNew ? h('span', { class: 'tag' }, 'חדש') : null, Number.isFinite(bal) ? h('span', { class: 'muted small' }, ` · ${ils(bal)}`) : null),
                h('button', { class: 'btn btn-sm', type: 'button', disabled: i === 0, title: 'למעלה', onclick: () => move(-1) }, '↑'),
                h('button', { class: 'btn btn-sm', type: 'button', disabled: i === d.items.length - 1, title: 'למטה', onclick: () => move(1) }, '↓'),
                it.isNew
                  ? h('label', {}, h('input', { type: 'checkbox', checked: it.skip, onchange: (e) => ((it.skip = e.target.checked), render()) }), 'לא להשתמש')
                  : h('span'),
              ),
            );
          });
          return h('div', { class: 'src-budget' }, h('h3', {}, d.label), ul);
        }),
      );
    };
    render();
    $('srcModal').classList.remove('hidden');
    const close = () => {
      $('srcModal').classList.add('hidden');
      $('srcSave').onclick = null;
      $('srcLater').onclick = null;
      resolve();
    };
    $('srcSave').onclick = async () => {
      for (const d of drafts) {
        const list = d.items.filter((it) => !it.skip).map((it) => it.name);
        if (list.length) {
          await saveMapping(MAP_TYPES.budgetSource, `${d.label}::${city}`, list[0], { budgetLabel: d.label, city }, { siteValues: list });
        }
        await addIgnoredSources(city, d.label, d.items.filter((it) => it.skip).map((it) => it.name));
        log(city, `נשמר סדר מקורות ל${d.label}: ${list.join(' › ') || '(ריק)'}`);
      }
      close();
    };
    // Not now: asked again on the next balance read.
    $('srcLater').onclick = () => {
      log(city, 'מקורות חדשים – נדחה, אשאל שוב בקריאת היתרות הבאה');
      close();
    };
  });
}

// --- classic panel -------------------------------------------------------------------------
async function openClassic() {
  try {
    const win = await chrome.windows.getCurrent();
    await chrome.sidePanel.setOptions({ path: 'popup/popup.html', enabled: true });
    await chrome.sidePanel.open({ windowId: win.id });
  } catch (e) {
    toast(`הפאנל לא נפתח: ${e.message}`, 'bad');
  }
}

// --- render --------------------------------------------------------------------------------
function render() {
  const cities = [...wsMap.keys()].sort((a, b) => a.localeCompare(b, 'he'));
  $('emptyState').classList.toggle('hidden', cities.length > 0 || intake.length > 0);
  const anyRunning = [...rt.values()].some((r) => r.running);
  $('stopAllBtn').classList.toggle('hidden', !anyRunning);
  const sel = $('addCitySelect');
  sel.replaceChildren(h('option', { value: '' }, '＋ עיר'), ...Object.keys(settings.cities).filter((c) => !wsMap.has(c)).map((c) => h('option', { value: c }, c)));

  const host = $('cities');
  const existing = new Map([...host.children].map((el) => [el.dataset.city, el]));
  for (const [c, el] of existing) if (!wsMap.has(c)) el.remove();
  for (const city of cities) {
    const card = buildCard(city);
    const old = existing.get(city);
    if (old) old.replaceWith(card);
    else host.append(card);
  }
  // keep alphabetical order
  for (const city of cities) host.append(host.querySelector(`.city[data-city="${CSS.escape(city)}"]`));
}

function renderCity(city) {
  const old = document.querySelector(`.city[data-city="${CSS.escape(city)}"]`);
  if (!old || !wsMap.has(city)) return render();
  // Don't wipe a code the operator is typing.
  const typing = old.querySelector('input.code');
  if (typing) runtime(city).code = typing.value;
  const focused = document.activeElement === typing;
  const card = buildCard(city);
  old.replaceWith(card);
  if (focused) card.querySelector('input.code')?.focus();
  $('stopAllBtn').classList.toggle('hidden', ![...rt.values()].some((r) => r.running));
}

function statusPill(city) {
  const r = runtime(city);
  if (r.running) return h('span', { class: 'pill run' }, r.stop ? 'עוצר…' : 'מזין');
  if (r.busy) return h('span', { class: 'pill wait' }, r.busy);
  if (r.authError) return h('span', { class: 'pill bad' }, 'נדרשת התחברות');
  if (isConnected(city)) return h('span', { class: 'pill on' }, `מחובר · ${timeOf(authMap[city].ts)}`);
  if (r.sms) return h('span', { class: 'pill wait' }, 'ממתין לקוד');
  return h('span', { class: 'pill off' }, 'לא מחובר');
}

function loginRow(city) {
  const r = runtime(city);
  if (isConnected(city)) return null;
  if (r.sms) {
    const input = h('input', { class: 'code', type: 'tel', inputmode: 'numeric', autocomplete: 'one-time-code', placeholder: 'קוד SMS', value: r.code || '' });
    input.addEventListener('input', () => (r.code = input.value));
    const go = () => {
      const code = input.value.trim();
      r.code = '';
      if (code) verifyCode(city, code);
    };
    input.addEventListener('keydown', (e) => e.key === 'Enter' && go());
    return h(
      'div',
      { class: 'login-row' },
      input,
      h('button', { class: 'btn btn-primary btn-sm', type: 'button', disabled: Boolean(r.busy), onclick: go }, 'התחבר'),
      h('button', { class: 'btn btn-ghost btn-sm', type: 'button', disabled: Boolean(r.busy), onclick: () => sendSms(city) }, 'שלח שוב'),
    );
  }
  return h(
    'div',
    { class: 'login-row' },
    h('span', { class: 'muted small' }, r.authError ? 'הסשן פג. ' : '', 'ההתחברות של העיר נשמרת בנפרד משאר הערים.'),
    h('span', { class: 'spacer' }),
    h('button', { class: 'btn btn-primary btn-sm', type: 'button', disabled: Boolean(r.busy), onclick: () => sendSms(city) }, '🔑 שלח קוד SMS'),
  );
}

function balancesBox(ws) {
  const lines = balanceLines(ws);
  const box = h('div', { class: 'balances' });
  const at = ws.balances?.at;
  const startAt = ws.startBalances?.at;
  box.append(
    h(
      'div',
      { class: 'balances-head' },
      h('span', {}, 'יתרות מקורות'),
      h('span', { class: 'muted' }, at ? `בהתחברות ${timeOf(startAt)} · עכשיו ${timeOf(at)}` : 'טרם נקרא'),
    ),
  );
  if (!lines.length) {
    box.append(h('div', { class: 'bal-empty' }, ws.balances ? 'לא נמצאו מקורות פתוחים' : 'היתרות ייקראו מיד אחרי ההתחברות'));
    return box;
  }
  for (const l of lines.slice(0, 6)) {
    box.append(
      h(
        'div',
        { class: `bal-line${l.short ? ' short' : ''}`, title: l.source },
        h('span', { class: 'name' }, l.source),
        h('span', { class: 'num muted', title: 'בהתחברות' }, l.start == null || l.start === l.balance ? '' : `${ils(l.start)} ←`),
        h('span', { class: 'num' }, l.balance == null ? '—' : ils(l.balance)),
        h('span', { class: 'num need muted' }, l.needed ? `נדרש ${ils(l.needed)}` : ''),
      ),
    );
  }
  if (lines.length > 6) box.append(h('div', { class: 'bal-empty' }, `ועוד ${lines.length - 6} מקורות – בפרטים`));
  return box;
}

function buildCard(city) {
  const ws = wsMap.get(city);
  const r = runtime(city);
  const s = summarize(ws);
  const pct = (n) => (s.total ? (100 * n) / s.total : 0);
  const toSend = s.pending + s.failed;
  const card = h('article', { class: `city${r.running ? ' running' : ''}`, 'data-city': city });
  card.append(
    h(
      'div',
      { class: 'city-head' },
      h('span', { class: 'city-name' }, city),
      statusPill(city),
      h('span', { class: 'spacer' }),
      isConnected(city) && !r.running ? h('button', { class: 'btn btn-ghost btn-sm', type: 'button', title: 'ניתוק העיר', onclick: () => logout(city) }, 'נתק') : null,
      !r.running ? h('button', { class: 'btn btn-ghost btn-sm', type: 'button', title: 'הסר את העיר מהמסך', onclick: () => removeCity(city) }, '✕') : null,
    ),
  );
  const body = h('div', { class: 'city-body' });
  body.append(loginRow(city) || '');
  body.append(
    h(
      'div',
      { class: 'files' },
      ws.files.length
        ? ws.files.map((f) =>
            h('span', { class: 'chip', title: f.fileName }, h('span', {}, `${f.fileName} · ${f.parsed.rows.length}`), r.running ? null : h('button', { type: 'button', title: 'הסר קובץ', onclick: () => dropFile(city, f.fileId) }, '✕')),
          )
        : h('span', { class: 'muted small' }, 'אין קבצים – הוסף קובץ ושייך אותו לעיר'),
    ),
  );
  body.append(
    h(
      'div',
      { class: 'stats' },
      h('div', { class: 'stat' }, h('b', {}, String(s.total)), h('span', {}, `בקשות · ${ils(s.amount)}`)),
      h('div', { class: 'stat good' }, h('b', {}, String(s.done)), h('span', {}, `הוזנו · ${ils(s.doneAmount)}`)),
      h('div', { class: `stat${s.failed + s.unknown ? ' bad' : ''}` }, h('b', {}, String(s.failed + s.unknown)), h('span', {}, s.unknown ? `נכשלו / לבדוק (${s.unknown})` : 'נכשלו')),
      h('div', { class: `stat${s.needsfix + s.oob ? ' warn' : ''}` }, h('b', {}, String(s.pending)), h('span', {}, s.needsfix + s.oob ? `ממתינות · ${s.needsfix + s.oob} לא לשליחה` : 'ממתינות')),
    ),
  );
  body.append(
    h(
      'div',
      {},
      h('div', { class: 'progress' }, h('i', { class: 'p-done', style: `width:${pct(s.done)}%` }), h('i', { class: 'p-unk', style: `width:${pct(s.unknown)}%` }), h('i', { class: 'p-fail', style: `width:${pct(s.failed)}%` })),
      h('div', { class: 'progress-label' }, h('span', {}, `${s.done} / ${s.total}`), h('span', {}, s.total ? `${Math.round(pct(s.done))}%` : '')),
    ),
  );
  body.append(balancesBox(ws));
  card.append(body);
  card.append(h('div', { class: 'last-log', title: ws.log?.[0]?.message || '' }, ws.log?.[0]?.message || ''));
  const foot = h('div', { class: 'city-foot' });
  if (r.running) {
    foot.append(h('button', { class: 'btn btn-stop', type: 'button', disabled: r.stop, onclick: () => stopCity(city) }, r.stop ? '⏳ עוצר…' : '■ עצור'));
  } else {
    foot.append(
      h('button', { class: 'btn btn-go', type: 'button', disabled: !isConnected(city) || !toSend || Boolean(r.busy), title: isConnected(city) ? '' : 'התחבר קודם', onclick: () => runCity(city) }, `▶ הזן ברקע${toSend ? ` (${toSend})` : ''}`),
      h('button', { class: 'btn', type: 'button', disabled: Boolean(r.busy), title: 'קורא שוב את הקבצים מהדיסק, את היתרות והקטלוגים, ושואל על מיפויים חסרים', onclick: () => rebuildCity(city, { reread: true }) }, '🔄 רענון'),
    );
  }
  foot.append(h('span', { class: 'spacer' }), h('button', { class: 'btn btn-ghost', type: 'button', onclick: () => openDrawer(city) }, 'פרטים ›'));
  card.append(foot);
  return card;
}

async function dropFile(city, fileId) {
  const ws = wsMap.get(city);
  const f = ws.files.find((x) => x.fileId === fileId);
  if (!f || !confirm(`להסיר את ${f.fileName} מ${city}? בקשות שכבר נשלחו נשארות ברשימה.`)) return;
  const next = removeFile(ws, fileId);
  Object.assign(ws, next);
  pushLog(ws, `הוסר קובץ ${f.fileName}`);
  await saveNow(city);
  renderCity(city);
  await rebuildCity(city);
}

async function removeCity(city) {
  const ws = wsMap.get(city);
  const s = summarize(ws);
  if (!confirm(`להסיר את ${city} מהמסך? ${s.total ? `הרשימה (${s.total} בקשות, ${s.done} הוזנו) והיומן יימחקו.` : ''}`)) return;
  wsMap.delete(city);
  await deleteWorkspace(city);
  if (drawerCity === city) closeDrawer();
  render();
}

// --- drawer --------------------------------------------------------------------------------
function openDrawer(city) {
  drawerCity = city;
  selectedReq = null;
  $('drawer').classList.remove('hidden');
  $('drawerBackdrop').classList.remove('hidden');
  renderDrawer();
}

function closeDrawer() {
  drawerCity = null;
  $('drawer').classList.add('hidden');
  $('drawerBackdrop').classList.add('hidden');
}

function showTab(name) {
  document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === name));
  document.querySelectorAll('.tab-panel').forEach((p) => p.classList.toggle('hidden', p.id !== `tab-${name}`));
  renderDrawer();
}

function renderDrawer() {
  if (!drawerCity) return;
  const ws = wsMap.get(drawerCity);
  if (!ws) return closeDrawer();
  const s = summarize(ws);
  $('drawerTitle').textContent = drawerCity;
  $('drawerSub').textContent = `${ws.files.length} קבצים · ${s.total} בקשות · ${ils(s.amount)}${isConnected(drawerCity) ? ` · מחובר כ${operatorName(authMap[drawerCity]) || 'מפעיל'}` : ' · לא מחובר'}`;
  renderRequests();
  renderBalances();
  renderRecon();
  renderLog();
}

function renderRequests() {
  const ws = wsMap.get(drawerCity);
  if (!ws) return;
  const r = runtime(drawerCity);
  const body = $('reqBody');
  const q = reqSearch;
  const rows = [];
  ws.requests.forEach((req, i) => {
    const st = requestState(req);
    if (!matches(req, reqFilter)) return;
    const f = req.fields || {};
    if (q && !`${f.firstName} ${f.lastName} ${f.idNumber}`.includes(q)) return;
    const sending = r.current === req.requestId;
    rows.push(
      h(
        'tr',
        { class: req.requestId === selectedReq ? 'sel' : '', onclick: () => ((selectedReq = req.requestId), renderRequests()) },
        h('td', { class: 'num' }, String(i + 1)),
        h('td', {}, `${f.firstName || ''} ${f.lastName || ''}`),
        h('td', { class: 'num' }, f.idNumber || ''),
        h('td', {}, f.itemSiteValue || ''),
        h('td', { class: 'num' }, ils(f.amount)),
        h('td', { class: 'small muted', title: req.sourceLabel || '' }, (req.sourceLabel || '—').slice(0, 28)),
        h('td', {}, h('span', { class: `state ${sending ? 'sending' : st}` }, sending ? 'נשלחת…' : STATE_LABELS[st])),
      ),
    );
  });
  body.replaceChildren(...rows);
  const sel = ws.requests.find((x) => x.requestId === selectedReq);
  const can = Boolean(sel) && !r.running;
  $('sendOneBtn').disabled = !can || !isConnected(drawerCity);
  $('markOkBtn').disabled = !can;
  $('markFailBtn').disabled = !can;
  const d = $('reqDetail');
  if (!sel) {
    d.textContent = rows.length ? 'לחץ על שורה לפרטים ולפעולות' : 'אין בקשות בסינון הזה';
    return;
  }
  const f = sel.fields;
  const parts = [
    `${f.firstName || ''} ${f.lastName || ''} · ת.ז. ${f.idNumber || ''} · ${f.mobilePhone || f.homePhone || ''} · ${f.street || ''} ${f.building || ''}, ${f.settlement || f.citySearch || ''}`,
    `${f.budgetSiteValue || ''} → ${f.itemSiteValue || ''} · ${ils(f.amount)} · מקור: ${sel.sourceLabel || '—'}`,
  ];
  if (sel.errors?.length) parts.push(`⚠ ${sel.errors.map((e) => e.reason).join('; ')}`);
  if (sel.direct?.recordId) parts.push(`רשומה באתר: ${sel.direct.recordId}`);
  if (sel.direct?.error) parts.push(`שגיאה אחרונה${sel.direct.stage ? ` (${STAGE_LABELS[sel.direct.stage] || sel.direct.stage}${sel.direct.person ? `, ${sel.direct.person}` : ''})` : ''}: ${sel.direct.error}`);
  if (sel.direct?.sentState) parts.push(`נשלח לאתר: ${sel.direct.sentState}`);
  d.textContent = parts.join('\n');
}

function renderBalances() {
  const ws = wsMap.get(drawerCity);
  if (!ws) return;
  const fmt = (t) => new Date(t).toLocaleString('he-IL');
  $('balancesAt').textContent = ws.balances?.at
    ? `בהתחברות: ${ws.startBalances?.at ? fmt(ws.startBalances.at) : '—'} · עכשיו: ${fmt(ws.balances.at)}`
    : 'היתרות טרם נקראו';
  $('readBalancesBtn').disabled = !isConnected(drawerCity) || runtime(drawerCity).running;
  const lines = balanceLines(ws);
  $('balBody').replaceChildren(
    ...lines.map((l) =>
      h(
        'tr',
        { class: l.short ? 'short' : '' },
        h('td', {}, l.source),
        h('td', { class: 'num' }, l.start == null ? '—' : ils(l.start)),
        h('td', { class: 'num' }, l.balance == null ? '—' : ils(l.balance)),
        h('td', { class: 'num' }, l.start == null || l.balance == null ? '—' : ils(l.start - l.balance)),
        h('td', { class: 'num' }, l.needed ? ils(l.needed) : '—'),
        h('td', { class: 'num' }, l.balance == null ? '—' : ils(l.balance - l.needed)),
      ),
    ),
  );
}

function renderLog() {
  const ws = wsMap.get(drawerCity);
  if (!ws) return;
  $('logBox').textContent = (ws.log || []).map((l) => `[${new Date(l.ts).toLocaleTimeString('he-IL')}] ${l.message}`).join('\n');
}

init();
