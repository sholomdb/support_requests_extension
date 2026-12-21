import { parseExcelBuffer } from '../shared/excel-parser.js';
import { loadSettings, findCityLoginId, SITE, BUDGET_LABELS } from '../shared/config.js';
import {
  getSession,
  saveSession,
  setStepStatus,
  isRequestDone,
  getBudgetSourceRemaining,
  saveBudgetSourceRemaining,
} from '../shared/storage.js';
import { formatCurrency, normalizeText, normalizeIdNumber, sleep } from '../shared/utils.js';
import {
  collectMappingQueue,
  buildRow,
  mergeRowsOnReupload,
  planRequests,
  siteCappedAmount,
  splitRequestAtSiteCap,
  renumberRowSplits,
  fileIdOf,
  ROW_STATUS,
  STEP_STATUS,
  DEFAULTED_LABELS,
  accountCityFromSources,
  fillEmptyCity,
} from '../shared/pipeline.js';
import { saveMapping, MAP_TYPES, MAP_TYPE_LABELS, migrateBudgetSourceToLabelKeys, getAllMappings } from '../shared/mappings.js';
import { buildSmsRequest, buildVerifyRequest, parseVerifyResponse } from '../shared/ft-login.js';
import { getCityCredentials } from '../shared/storage.js';
import { loadCatalogOverrides, refreshCatalogsFromSite, describeRefreshResult } from '../shared/catalog-sync.js';
import {
  parseSiteRequests,
  reconcile,
  correctionRows,
  correctionsSheetRows,
  reportSheetRows,
  RECON_STATUS,
  RECON_STATUS_LABELS,
} from '../shared/reconcile.js';
import { canPickFileHandle, pickExcelFileHandle, saveFileHandle, loadFileHandle, ensureReadPermission } from '../shared/file-handle.js';
import { toDirectInput, todayISO, stepOfStage, directSkipReason, requestGapMs } from '../shared/ft-direct.js';
import { AID_LIST_URL, SEARCH_BUTTON, SEARCH_BUTTON_TEXT, listRewrite, isListCall, fromDateOf, elemUIDOf, parseListResponse } from '../shared/site-list.js';

let settings = null;
let session = null;
let currentStep = 1;
let automationRunning = false;
let stopRequested = false;
let rowFilter = 'all';
// Requests an on-the-fly site-cap split added during the running batch: filled in that same
// run even when the active filter (e.g. "רק שנכשלו") wouldn't match a fresh pending request.
const addedDuringRun = new Set();
// The last "📥 בדיקת התאמה מול האתר" result (not persisted - re-run the check to refresh it).
let reconResult = null;
// The temporary document_start script that "📥 בדיקת התאמה מול האתר" uses to read the list.
const LIST_REC_SCRIPT_ID = 'ftListRecorder';

/** A request can be filled if its data is complete. Out-of-budget rows ARE fillable on
 * demand ("מלא בקשה") - only unresolved/invalid rows (missing data) are blocked. */
function isFillable(request) {
  return request.status !== ROW_STATUS.NEEDS_MAPPING && request.status !== ROW_STATUS.INVALID;
}

/** של"מ requests carry a non-empty shalamProgram (see pipeline buildRow); they're exempt
 * from the site's under-18 age warning, which we auto-confirm ("תקון") for them. */
function isShalamRequest(request) {
  return Boolean(request?.fields?.shalamProgram);
}

/** Row-list filter (also gates which requests the "מלא בקשות מהנוכחית" batch runs on). */
function matchesFilter(request) {
  switch (rowFilter) {
    case 'undone':
      return !isRequestDone(request);
    case 'failed':
      return [1, 2, 3].some((s) => request.steps[s] === STEP_STATUS.FAILED);
    case 'needsfix':
      return request.status !== ROW_STATUS.READY;
    case 'outofbudget':
      return request.status === ROW_STATUS.OUT_OF_BUDGET;
    default:
      return true;
  }
}
let pendingMapping = null;
let mappingQueue = [];
let mappingResolveCallback = null;
// Ordered budget-source list being built in the mapping prompt (budgetSource type only).
let sourceListDraft = [];
let lastWorkingFrameId = null;

const STEP_PAGES = { 1: 'MUTAV', 2: 'CATALOG', 3: 'WhoHowM' };

/** The page a stage must reach for it to count as passed:
 *  MUTAV  --(#e238 next)-->  CATALOG
 *  CATALOG --(item click)-->  WhoHowM   (no next/submit button on the site)
 *  WhoHowM --(#e361 submit)-> home
 * A stage is only marked "filled" once its fields succeeded AND the page actually
 * changed to this expected page - so a failure at the last stage no longer shows a
 * false 3/3 / green line. */
const EXPECTED_NEXT_PAGE = { 1: 'catalog', 2: 'whohowm', 3: 'home' };
const NEXT_PAGE_LABEL = { catalog: 'CATALOG', whohowm: 'WhoHowM', home: 'דף הבית' };
// Informational results that don't, on their own, mean the stage's fields failed.
const SOFT_FIELDS = new Set(['idLookupWait']);

/** A stage's fields are OK only if every (non-informational) field result was
 * filled or intentionally skipped (readonly). result.ok alone just means the fill
 * ran, which is why it was marking failed stages as passed. */
function allFieldsOk(result) {
  if (!result?.ok) return false;
  const rs = (result.results || []).filter((r) => !SOFT_FIELDS.has(r.field));
  if (!rs.length) return false;
  return rs.every((r) => r.ok || r.skipped);
}

/** Polls the page type until it becomes `expected` (the site navigated) or times out. */
async function waitForPageChange(expected, timeoutMs = 8000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const info = await getPageInfoForTab();
    const page = info?.page && info.page !== 'unknown' ? info.page : pageFromTabUrl(info?.url);
    if (page === expected) return true;
    await new Promise((r) => setTimeout(r, 400));
  }
  return false;
}

/** Like waitForPageChange, but also bails the moment an error popup appears - the
 * stage failed regardless of navigation. Returns { navigated } | { error } | { timeout }. */
async function waitForStageOutcome(expected, timeoutMs = 8000, opts = {}) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const info = await getPageInfoForTab();
    if (info?.errorPopup) {
      // של"מ budgets: the under-18 age warning is expected - confirm it ("תקון") and keep
      // waiting for the page to navigate, instead of failing the stage.
      if (opts.shalam) {
        const res = await sendToContent({ type: 'CONFIRM_AGE_WARNING' });
        if (res?.confirmed) {
          await new Promise((r) => setTimeout(r, 400));
          continue;
        }
      }
      return { error: info.errorPopup };
    }
    const page = info?.page && info.page !== 'unknown' ? info.page : pageFromTabUrl(info?.url);
    if (page === expected) return { navigated: true };
    await new Promise((r) => setTimeout(r, 400));
  }
  return { timeout: true };
}

/** One-shot check for an error popup currently on the page. */
async function currentErrorPopup() {
  const info = await getPageInfoForTab();
  return info?.errorPopup || null;
}

const $ = (id) => document.getElementById(id);

async function init() {
  settings = await loadSettings();
  // Catalogs fetched from the site replace the built-in ones - apply them before any
  // pipeline/mapping code reads the catalog.
  await loadCatalogOverrides();
  await migrateBudgetSourceToLabelKeys();
  session = await getSession();

  // The network-recorder UI is gone, so make sure a previously-armed recording can't stay
  // on with no way to stop it (background.js only records while `apiRecording` is set), and
  // drop any capture it left behind - nothing can export or clear it any more.
  await chrome.storage.local.remove(['apiRecording', 'apiTrafficLog']);

  // Read straight from the manifest so it never drifts out of sync with the real version.
  $('appVersion').textContent = `v${chrome.runtime.getManifest().version}`;

  $('openOptions').addEventListener('click', (e) => {
    e.preventDefault();
    chrome.runtime.openOptionsPage();
  });

  $('fileInput').addEventListener('change', handleFileUpload);
  $('uploadLabel').addEventListener('click', (e) => {
    if (!canPickFileHandle()) return; // the hidden <input type=file> opens as before
    e.preventDefault();
    chooseExcelFile();
  });
  $('loadAnotherFileBtn').addEventListener('click', chooseExcelFile);
  $('refreshBtn').addEventListener('click', refreshAll);
  $('loginBtn').addEventListener('click', toggleLoginMenu);
  document.addEventListener('click', (e) => {
    if (!e.target.closest('.login-wrap')) hideLoginMenu();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') hideLoginMenu();
  });
  // A list read left over from a panel that was closed mid-way: take its hook out.
  unregisterListRecorder();
  $('fillFromCurrentBtn').addEventListener('click', () => runFillFromCurrent());
  $('directFromCurrentBtn').addEventListener('click', () => runDirectFromCurrent());
  $('directOneBtn').addEventListener('click', () => runDirectFromCurrent({ single: true }));
  $('markSuccessBtn').addEventListener('click', () => overrideRequestStatus(STEP_STATUS.FILLED));
  $('markFailureBtn').addEventListener('click', () => overrideRequestStatus(STEP_STATUS.FAILED));
  $('saveMappingBtn').addEventListener('click', saveMappingAndContinue);
  $('cancelMappingBtn').addEventListener('click', skipMappingAndContinue);
  $('mappingSiteValue').addEventListener('change', onMappingSiteValueChange);
  $('mappingAddSourceBtn').addEventListener('click', addSourceToList);
  $('downloadLogBtn').addEventListener('click', downloadLog);
  $('reconcileSiteBtn').addEventListener('click', reconcileFromSite);
  $('closeReconcileBtn').addEventListener('click', () => $('reconcileSection').classList.add('hidden'));
  $('correctionsBtn').addEventListener('click', downloadCorrectionsFile);
  $('reconcileExportBtn').addEventListener('click', exportReconcileReport);
  $('rowFilter').addEventListener('change', (e) => {
    rowFilter = e.target.value;
    renderRowList();
  });

  // Each step button fills that step directly (merged "מלא שלב נוכחי" into the tabs).
  document.querySelectorAll('.step-tab').forEach((tab) => {
    tab.addEventListener('click', () => {
      if (automationRunning) return;
      const step = Number(tab.dataset.step);
      currentStep = step;
      updateStepTabs();
      if (step === 1) fillStepOneInNewRecord();
      else fillCurrentStep(step);
    });
  });

  if (session?.parsedFile) restoreSession(session);
}

/** Batches the operator-facing mapping queue (from pipeline.collectMappingQueue) into
 * one prompt per unique value; resolves once the whole queue is drained or skipped. */
function resolveMappingQueueInteractive(queue) {
  return new Promise((resolve) => {
    mappingQueue = [...queue];
    mappingResolveCallback = resolve;
    showNextQueueItem();
  });
}

function showNextQueueItem() {
  if (!mappingQueue.length) {
    hideMappingPrompt();
    const cb = mappingResolveCallback;
    mappingResolveCallback = null;
    cb?.();
    return;
  }
  pendingMapping = mappingQueue.shift();
  showMappingPrompt(pendingMapping);
}

/** The logged-in account's city (whose budget we use), from the stored home-page budget
 * sources - see pipeline accountCityFromSources. '' when the balances weren't read yet. */
async function getAccountCity() {
  const snapshot = await getBudgetSourceRemaining();
  const bs = (await getAllMappings())[MAP_TYPES.budgetSource] || {};
  return accountCityFromSources(snapshot, bs, settings.cities);
}

/** Fills empty city cells with the account's city; logs when some stay empty. */
async function withAccountCity(rows, { quiet = false } = {}) {
  if (!rows.some((r) => !normalizeText(r.city))) return rows;
  const city = await getAccountCity();
  const filled = fillEmptyCity(rows, city);
  const stillEmpty = filled.filter((r) => !normalizeText(r.city)).length;
  if (stillEmpty && !quiet) {
    log(`⚠ ${stillEmpty} שורות ללא עיר ועיר החשבון לא זוהתה – התחבר ולחץ "🔄 רענן" (או מלא עיר באקסל)`);
  }
  return filled;
}

/** The file's city as the operator mapped it (fields.citySearch), so login/display use the
 * site's city even when the Excel spelling differs - there's no built-in alias table. */
function resolvedFileCity(builtRows, parsed) {
  const resolved = [...new Set(builtRows.map((r) => r.fields?.citySearch).filter(Boolean))];
  if (!resolved.length) return { city: parsed.city, cities: parsed.cities };
  return { city: resolved.length === 1 ? resolved[0] : null, cities: resolved };
}

/** Runs the fix+validate pipeline for every row using already-resolved mappings,
 * and merges with the previous session's progress when it's the same file. */
async function finalizeUpload(parsed, fileId, previousSession) {
  parsed = { ...parsed, rows: await withAccountCity(parsed.rows, { quiet: true }) };
  const { resolved } = await collectMappingQueue(parsed.rows, fileId, settings);
  const builtRows = parsed.rows.map((r) => buildRow(r, resolved, fileId));

  const sameFile = previousSession?.parsedFile?.fileId === fileId;
  const prevRequests = (sameFile && previousSession?.requests) || [];
  // Current per-source remaining (as read from the home page). planRequests keeps already
  // submitted rows verbatim (incl. on-the-fly site-cap splits) and re-plans only the rest.
  const remainingSnapshot = await getBudgetSourceRemaining();
  const requests = planRequests(builtRows, prevRequests, remainingSnapshot);

  let droppedCount = 0;
  if (previousSession?.parsedFile?.rows) {
    droppedCount = mergeRowsOnReupload(previousSession.parsedFile.rows, builtRows).droppedCount;
  }

  const newSession = {
    parsedFile: { ...parsed, ...resolvedFileCity(builtRows, parsed), fileId, rows: builtRows, remainingSnapshot },
    requests,
    currentIndex: sameFile ? Math.min(previousSession.currentIndex ?? 0, requests.length - 1) : 0,
    log: previousSession?.log || [],
    startedAt: previousSession?.startedAt || new Date().toISOString(),
  };
  await saveSession(newSession);
  if (droppedCount) {
    log(`${droppedCount} שורות מהקובץ הקודם לא נמצאו בקובץ החדש והוסרו`);
    await persistLog();
  }
  return newSession;
}

/** Downloads every budget's item list + prices from the site and makes it the catalog in use
 * (runs on every file load and "🔄 רענן", before the rows are validated). Needs the
 * 🔑 login session and an open site tab; without them - or if the site doesn't answer - the
 * last catalogs are kept. Returns how many budgets were updated. */
async function refreshCatalogsOnLoad() {
  try {
    log('מעדכן קטלוגים מהאתר…');
    const fetchApi = (request) => sendToContent({ type: 'API_FETCH', request });
    const results = await refreshCatalogsFromSite({ fetchApi });
    const notable = results.filter((r) => !r.ok || r.diff.added.length || r.diff.removed.length || r.diff.priced.length);
    for (const r of notable) log(describeRefreshResult(r));
    const updated = results.filter((r) => r.ok).length;
    if (updated === results.length) {
      log(notable.length ? '✓ הקטלוגים עודכנו מהאתר' : '✓ הקטלוגים עודכנו מהאתר – ללא שינוי');
    } else {
      log(`⚠ עודכנו ${updated} מתוך ${results.length} קטלוגים – השאר לפי העדכון הקודם`);
    }
    return updated;
  } catch (e) {
    log(`⚠ הקטלוגים לא עודכנו מהאתר (${e.message}) – משתמש בקטלוגים מהעדכון הקודם`);
    return 0;
  }
}

async function handleFileUpload(e) {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  // Loaded without a handle (no file picker here): 🔄 רענן will ask for the file again.
  await loadExcelFile(file, null);
}

/** "📂 טען קובץ": picks the file with a handle that 🔄 רענן can read again later. */
async function chooseExcelFile() {
  if (automationRunning) return;
  let handle = null;
  try {
    if (canPickFileHandle()) handle = await pickExcelFileHandle();
    else return $('fileInput').click();
  } catch (e) {
    // The picker isn't available here - fall back to the plain file input.
    return $('fileInput').click();
  }
  if (!handle) return; // cancelled
  try {
    await loadExcelFile(await handle.getFile(), handle);
  } catch (err) {
    alert(`שגיאה בקריאת הקובץ: ${err.message}`);
  }
}

/**
 * "🔄 רענן": everything a file load does, again, keeping the progress - reads the same Excel
 * again from its place on disk (so edits to it count), takes the site tab to the home page,
 * reads the source balances, refreshes the catalogs and asks about any missing mapping.
 */
async function refreshAll() {
  if (automationRunning || !session?.parsedFile) return;
  const btn = $('refreshBtn');
  btn.disabled = true;
  try {
    // Get to the file first: asking for read access only works right after the click.
    let handle = await loadFileHandle();
    let file = null;
    if (handle && handle.name === session.parsedFile.fileName && (await ensureReadPermission(handle))) {
      try {
        file = await handle.getFile();
      } catch (e) {
        file = null; // moved/deleted - pick it again below
      }
    }
    if (!file) {
      log(`🔄 בחר את הקובץ ${session.parsedFile.fileName} – מעכשיו הרענון יקרא אותו שוב מאותו מקום`);
      try {
        handle = canPickFileHandle() ? await pickExcelFileHandle() : null;
      } catch (e) {
        handle = null;
      }
      if (!handle) {
        if (!canPickFileHandle()) $('fileInput').click();
        return;
      }
      file = await handle.getFile();
    }

    log('🔄 מרענן…');
    const tab = await getFormTitanTab();
    if (tab?.id && /\/ftproject\/ifcjaid\//i.test(tab.url || '') && pageFromTabUrl(tab.url) !== 'home') {
      log('עובר לדף הבית…');
      await goHome();
    }
    if (await loadExcelFile(file, handle)) log('🔄 הרענון הושלם');
    await persistLog();
  } catch (err) {
    log(`שגיאה ברענון: ${err.message}`);
    await persistLog();
  } finally {
    btn.disabled = false;
  }
}

/** Loads (or re-loads) an Excel file: balances, catalogs, mappings, then the request table.
 * The same file again keeps its progress. Returns true once loaded. */
async function loadExcelFile(file, handle) {
  try {
    const buffer = await file.arrayBuffer();
    const fileId = fileIdOf(file.name);
    const parsed = parseExcelBuffer(buffer, file.name);

    if (session?.parsedFile && session.parsedFile.fileId !== fileId) {
      const total = session.requests?.length ?? 0;
      const done = session.requests?.filter(isRequestDone).length ?? 0;
      const inProgress = done > 0 || (session.currentIndex ?? 0) > 0;
      if (inProgress) {
        const ok = confirm(
          `קובץ פעיל: ${session.parsedFile.fileName}\n` +
            `הושלמו ${done} מתוך ${total} שורות.\n\n` +
            `לטעון "${file.name}" במקום? ההתקדמות בקובץ הנוכחי תימחק.`
        );
        if (!ok) return false;
      }
      resetForNewFile();
      session = null;
    }

    // The sources' current balances: the budgets are planned with them, and they tell the
    // account's city (for rows without a city).
    await readBalancesOnLoad();
    parsed.rows = await withAccountCity(parsed.rows);
    // Validate against the site's current catalogs: refresh them before any row is checked.
    await refreshCatalogsOnLoad();
    const { queue } = await collectMappingQueue(parsed.rows, fileId, settings);
    if (queue.length) await resolveMappingQueueInteractive(queue);

    session = await finalizeUpload(parsed, fileId, session);
    showFileUI(session);
    showCurrentRow();
    log(`נטען קובץ: ${session.requests.length} שורות, סה"כ ${formatCurrency(session.parsedFile.totalAmount)} ₪`);
    const droppedNoId = parsed.droppedNoIdRows || [];
    if (droppedNoId.length) {
      log(
        `⚠ ${droppedNoId.length} שורות עם שם אך ללא ת.ז. דולגו (שורות באקסל: ${droppedNoId.join(', ')})`
      );
    }
    await saveFileHandle(handle).catch(() => {});
    await persistLog();
    return true;
  } catch (err) {
    alert(`שגיאה בטעינת הקובץ: ${err.message}`);
    return false;
  }
}

function resetForNewFile() {
  hideMappingPrompt();
  reconResult = null;
  $('reconcileSection').classList.add('hidden');
  currentStep = 1;
  updateStepTabs();
  $('fillLog').textContent = '';
}

function restoreSession(sess) {
  session = sess;
  showFileUI(session);
  showCurrentRow();
  $('fillLog').textContent = (session.log || [])
    .map((l) => `[${new Date(l.ts).toLocaleTimeString('he-IL')}] ${l.message}`)
    .join('\n');
}

function showFileUI(sess) {
  $('uploadSection').classList.add('hidden');
  $('fileInfo').classList.remove('hidden');
  $('currentRowSection').classList.remove('hidden');
  $('rowListSection').classList.remove('hidden');
  $('logSection').classList.remove('hidden');

  const parsed = sess.parsedFile;
  $('fileName').textContent = parsed.fileName;
  $('cityName').textContent = parsed.city || parsed.cities.join(', ');
  $('rowCount').textContent = sess.requests.length;
  $('totalAmount').textContent = `${formatCurrency(parsed.totalAmount)} ₪`;

  const needsMapping = sess.requests.filter((r) => r.status === ROW_STATUS.NEEDS_MAPPING).length;
  const invalid = sess.requests.filter((r) => r.status === ROW_STATUS.INVALID).length;
  const outOfBudget = sess.requests.filter((r) => r.status === ROW_STATUS.OUT_OF_BUDGET).length;
  const issues = [
    invalid ? `${invalid} לא תקינות` : '',
    needsMapping ? `${needsMapping} דורשות מיפוי` : '',
    outOfBudget ? `${outOfBudget} חורגות מתקציב` : '',
  ].filter(Boolean);
  $('pipelineStatus').textContent =
    issues.length ? `⚠ ${issues.join(', ')}` : '✓ כל השורות מוכנות למילוי';

  if (!$('reconcileFromDate').value) $('reconcileFromDate').value = defaultReconcileFromDate();

  const city = parsed.city;
  $('loginId').textContent = findCityLoginId(settings.cities, city) || '(לא הוגדר – פתח את ההגדרות)';
  renderRowList();
  updateProgress();
}

function showCurrentRow() {
  if (!session?.requests?.length) return;
  const request = session.requests[session.currentIndex];
  if (!request) return;
  const f = request.fields;
  const errorsHtml = request.errors?.length ?
      `<div style="color:#c0392b">⚠ ${request.errors.map((e) => e.reason).join('; ')}</div>`
    : '';
  const defaultedKeys = Object.keys(f.defaulted || {});
  const defaultsHtml = defaultedKeys.length ?
      `<div style="color:#7f8c8d">ℹ תא ריק באקסל – ערך ברירת מחדל/מוסק (ערך קיים באתר נשמר): ${defaultedKeys
        .map((k) => DEFAULTED_LABELS[k] || k)
        .join(', ')}</div>`
    : '';

  $('rowDetails').innerHTML = `
    <strong>${f.firstName || ''} ${f.lastName || ''}</strong> | ת.ז. ${f.idNumber || ''}<br>
    📞 ${f.mobilePhone || f.homePhone || ''} | 🎂 ${f.birthDate || ''} | ${f.maritalStatus || ''}<br>
    📍 ${f.street || ''} ${f.building || ''}, ${f.settlement || f.citySearch || ''}<br>
    <strong>סוג בקשה:</strong> ${f.budgetSiteValue || ''} → ${f.itemSiteValue || ''}<br>
    <strong>מקור תקציב:</strong> ${
      request.outOfBudget ?
        `⚠ חורג מתקציב${request.sourceLabel ? ` (ימולא ל: ${request.sourceLabel})` : ''}`
      : request.sourceLabel || '—'
    }<br>
    <strong>סכום:</strong> ${formatCurrency(Number(f.amount) || 0)} ₪ | <em>${f.reason || ''}</em>
    ${errorsHtml}
    ${defaultsHtml}
  `;
  renderRowList();
  updateProgress();
}

function renderRowList() {
  const list = $('rowList');
  list.innerHTML = '';
  let shown = 0;
  session.requests.forEach((request, i) => {
    if (!matchesFilter(request)) return;
    shown += 1;
    const f = request.fields;
    const li = document.createElement('li');
    // Per-step glyph: ● filled, ✗ failed, ○ pending.
    const stepGlyphs = [1, 2, 3]
      .map((s) => (request.steps[s] === STEP_STATUS.FILLED ? '●' : request.steps[s] === STEP_STATUS.FAILED ? '✗' : '○'))
      .join('');
    const stepFailed = [1, 2, 3].some((s) => request.steps[s] === STEP_STATUS.FAILED);
    // Show "חלק k/n" when a row was split (over the item price limit or across budget sources).
    const splitTag = request.splitCount > 1 ? ` (חלק ${request.splitIndex + 1}/${request.splitCount})` : '';
    // The budget source funding this request (or an out-of-budget marker).
    const sourceTag =
      request.outOfBudget ? ' <span class="src-tag oob">חורג מתקציב</span>'
      : request.sourceLabel ? ` <span class="src-tag">${request.sourceLabel}</span>`
      : '';
    // Went in short only because its source must keep 1 ₪ (allocateSources).
    const reserveTag = request.reserveShortfall
      ? ` <span class="src-tag">-${request.reserveShortfall} ₪ נשאר במקור</span>`
      : '';
    li.innerHTML =
      `${i + 1}. ${f.firstName || ''} ${f.lastName || ''} – ${formatCurrency(Number(f.amount) || 0)} ₪${splitTag}${sourceTag}${reserveTag} [${stepGlyphs}]` +
      (request.errors?.length ? `<span class="row-error">${request.errors[0].reason}</span>` : '');
    if (isRequestDone(request)) li.classList.add('done');
    else if (request.status === ROW_STATUS.OUT_OF_BUDGET) li.classList.add('out-of-budget');
    else if (request.status === ROW_STATUS.INVALID) li.classList.add('invalid');
    else if (request.status === ROW_STATUS.NEEDS_MAPPING) li.classList.add('needs-mapping');
    else if (stepFailed) li.classList.add('step-failed');
    if (i === session.currentIndex) li.classList.add('active');
    li.addEventListener('click', () => {
      session.currentIndex = i;
      saveSession(session);
      showCurrentRow();
    });
    list.appendChild(li);
  });
  if (shown === 0) {
    const li = document.createElement('li');
    li.textContent = 'אין שורות בסינון זה';
    li.style.cursor = 'default';
    list.appendChild(li);
  }
}

function updateProgress() {
  const total = session.requests.length;
  const done = session.requests.filter(isRequestDone).length;
  $('progressFill').style.width = `${total ? (done / total) * 100 : 0}%`;
  $('progressText').textContent = `הושלמו ${done} מתוך ${total} | שורה ${session.currentIndex + 1}`;
}

function updateStepTabs() {
  document.querySelectorAll('.step-tab').forEach((tab) => {
    tab.classList.toggle('active', Number(tab.dataset.step) === currentStep);
  });
}

async function findAllFormFrames(tabId) {
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      func: () => {
        function collectDocs(doc, out, seen) {
          if (!doc || seen.has(doc)) return;
          seen.add(doc);
          out.push(doc);
          for (const iframe of doc.querySelectorAll('iframe')) {
            try {
              if (iframe.contentDocument) collectDocs(iframe.contentDocument, out, seen);
            } catch (e) {}
          }
        }
        const docs = [];
        collectDocs(document, docs, new Set());
        const ids = { e199: 'mutav', e687: 'catalog', e305: 'whohowm', e25: 'home' };
        for (const doc of docs) {
          for (const [id, page] of Object.entries(ids)) {
            try {
              if (doc.getElementById(id)) return { page, id };
            } catch (e) {}
          }
        }
        return null;
      },
    });
    return results
      .filter((r) => r.result?.page)
      .map((r) => ({ frameId: r.frameId, page: r.result.page, id: r.result.id }));
  } catch {
    return [];
  }
}

async function getAllTabFrameIds(tabId) {
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      func: () => true,
    });
    const ids = [...new Set(results.map((r) => r.frameId))];
    return ids.length ? ids : [0];
  } catch {
    return [0];
  }
}

async function findFormFrame(tabId) {
  const frames = await findAllFormFrames(tabId);
  if (frames.length) return frames[0];

  const tab = await chrome.tabs.get(tabId);
  return { frameId: 0, page: pageFromTabUrl(tab?.url), url: tab?.url };
}

function pageFromTabUrl(url) {
  const u = (url || '').toUpperCase();
  if (u.includes('/MUTAV')) return 'mutav';
  if (u.includes('/CATALOG')) return 'catalog';
  if (u.includes('/WHOHOWM')) return 'whohowm';
  if (u.includes('IFCJAIDHOME')) return 'home';
  return 'unknown';
}

function resolvePageType({ tabUrl, msgUrl, msgPage }) {
  if (msgPage && msgPage !== 'unknown') return msgPage;
  const fromTab = pageFromTabUrl(tabUrl);
  if (fromTab !== 'unknown') return fromTab;
  return pageFromTabUrl(msgUrl);
}

async function ensureContentScript(tabId, frameId = 0) {
  try {
    await chrome.tabs.sendMessage(tabId, { type: 'PING' }, { frameId });
    return;
  } catch (e) {}

  await chrome.scripting.executeScript({
    target: { tabId, allFrames: true },
    files: ['content/content.js'],
  });
  await new Promise((r) => setTimeout(r, 300));
}

async function getFormTitanTab() {
  const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (active?.url?.includes('ifcjil.formtitan.com')) return active;

  const tabs = await chrome.tabs.query({ url: 'https://ifcjil.formtitan.com/*' });
  if (!tabs.length) return null;
  return tabs.find((t) => t.active) || tabs[tabs.length - 1];
}

function scoreFillResponse(response, phase) {
  if (!response?.ok) return -1;
  const results = response.results || [];
  const idOk = results.some((r) => r.ok && (r.field === 'idNumber' || r.label === 'ת.ז.'));
  const lookupOk = results.some((r) => r.field === 'idLookup' && r.ok);
  const okCount = results.filter((r) => r.ok).length;
  if (phase === 'id') return (idOk ? 100 : 0) + (lookupOk ? 50 : 0) + okCount;
  return okCount + (response.filled ?? 0);
}

async function sendToContent(message) {
  const tab = await getFormTitanTab();
  if (!tab?.id) {
    throw new Error('לא נמצאה לשונית של האתר – פתח את ifcjil.formtitan.com ולחץ על הדף');
  }

  await ensureContentScript(tab.id);

  const formFrames = await findAllFormFrames(tab.id);
  const detectedFrameIds = formFrames.length ? [...new Set(formFrames.map((f) => f.frameId))] : [];
  const allFrameIds = await getAllTabFrameIds(tab.id);
  const frameIds = detectedFrameIds.length ? detectedFrameIds : allFrameIds;

  async function sendOnce(frameId) {
    const response = await chrome.tabs.sendMessage(tab.id, message, { frameId });
    if (response === undefined) throw new Error('NO_RESPONSE');
    return response;
  }

  async function sendWithRetry(frameId) {
    try {
      return await sendOnce(frameId);
    } catch (err) {
      const msg = err?.message || '';
      if (
        !msg.includes('Receiving end does not exist') &&
        !msg.includes('Could not establish connection') &&
        msg !== 'NO_RESPONSE'
      ) {
        throw err;
      }
      await chrome.scripting.executeScript({
        target: { tabId: tab.id, allFrames: true },
        files: ['content/content.js'],
      });
      await new Promise((r) => setTimeout(r, 400));
      return await sendOnce(frameId);
    }
  }

  if (message.type === 'VERIFY_ID') {
    const tryOrder = [
      ...new Set([
        ...(lastWorkingFrameId != null ? [lastWorkingFrameId] : []),
        ...detectedFrameIds,
        ...allFrameIds,
      ]),
    ];
    for (const frameId of tryOrder) {
      try {
        const response = await sendWithRetry(frameId);
        if (response?.ok) {
          lastWorkingFrameId = frameId;
          return { ...response, frameId };
        }
      } catch (e) {}
    }
    return { ok: false };
  }

  if (message.type === 'CAPTURE_SOURCE_REMAINING') {
    // The budget-sources table lives in one of the form frames - probe them for the one
    // that actually finds it, rather than guessing a single frame.
    const tryOrder = [
      ...new Set([
        ...(lastWorkingFrameId != null ? [lastWorkingFrameId] : []),
        ...detectedFrameIds,
        ...allFrameIds,
      ]),
    ];
    for (const frameId of tryOrder) {
      try {
        const response = await sendWithRetry(frameId);
        if (response?.ok) {
          lastWorkingFrameId = frameId;
          return { ...response, frameId };
        }
      } catch (e) {}
    }
    return { ok: false, reason: 'table-not-found', remaining: {} };
  }

  if (message.type === 'FILL_STEP') {
    const tryOrder = [
      ...new Set([
        ...(lastWorkingFrameId != null ? [lastWorkingFrameId] : []),
        ...detectedFrameIds,
        ...allFrameIds,
      ]),
    ];
    let best = null;
    let bestScore = -1;
    let bestFrameId = null;

    for (const frameId of tryOrder) {
      try {
        const response = await sendWithRetry(frameId);
        const score = scoreFillResponse(response, message.phase);
        if (score > bestScore) {
          bestScore = score;
          best = response;
          bestFrameId = frameId;
        }
        const idFilled = response?.results?.some(
          (r) => r.ok && (r.field === 'idNumber' || r.label === 'ת.ז.')
        );
        const lookupOk = response?.results?.some((r) => r.field === 'idLookup' && r.ok);
        if (message.phase === 'id' && response?.ok && idFilled && lookupOk) {
          lastWorkingFrameId = frameId;
          return { ...response, frameId };
        }
        if (message.phase === 'details' && response?.ok && (response.filled > 0 || score > 0)) {
          lastWorkingFrameId = frameId;
          return { ...response, frameId };
        }
      } catch (e) {
        if (!best) best = { ok: false, error: e.message };
      }
    }

    if (bestFrameId != null && bestScore > 0) lastWorkingFrameId = bestFrameId;
    if (best) return { ...best, frameId: bestFrameId };
    throw new Error('המילוי נכשל – הטופס לא נמצא באף פריים');
  }

  if (lastWorkingFrameId != null) {
    try {
      return { ...(await sendWithRetry(lastWorkingFrameId)), frameId: lastWorkingFrameId };
    } catch (e) {}
  }

  return sendWithRetry(frameIds[0]);
}

async function getPageInfoForTab() {
  const tab = await getFormTitanTab();
  if (!tab?.id) return { ok: false, error: 'אין לשונית של האתר' };

  await ensureContentScript(tab.id);

  const allFrameIds = await getAllTabFrameIds(tab.id);
  let best = null;
  let errorPopup = null; // an error popup can be in any frame - surface it regardless

  for (const frameId of allFrameIds) {
    try {
      const msg = await chrome.tabs.sendMessage(
        tab.id,
        { type: 'GET_PAGE_INFO' },
        { frameId }
      );
      if (!msg?.ok) continue;
      if (msg.errorPopup && !errorPopup) errorPopup = msg.errorPopup;
      const page = resolvePageType({ tabUrl: tab.url, msgUrl: msg.url, msgPage: msg.page });
      const info = {
        ...msg,
        page,
        url: tab.url || msg.url,
        frameId,
        detectedVia: 'content-script',
      };
      if (page === 'mutav' || msg.hasMutavForm) return { ...info, errorPopup: errorPopup || info.errorPopup };
      if (!best || (page !== 'unknown' && best.page === 'unknown')) best = info;
    } catch (e) {}
  }

  if (best) return { ...best, errorPopup: errorPopup || best.errorPopup };

  let frame;
  try {
    frame = await findFormFrame(tab.id);
  } catch (e) {
    frame = { frameId: 0, page: pageFromTabUrl(tab.url), url: tab.url };
  }

  return {
    ok: true,
    page: resolvePageType({ tabUrl: tab.url, msgUrl: frame.url, msgPage: frame.page }),
    url: tab.url || frame.url,
    frameId: frame.frameId ?? 0,
    marker: frame.id,
    detectedVia: 'frame-probe',
  };
}

const ADD_CATEGORY_OPTION = '__add_new_category__';

function showMappingPrompt(item) {
  $('mappingSection').classList.remove('hidden');
  $('mappingType').textContent = MAP_TYPE_LABELS[item.type] || item.type;
  $('mappingExcelValue').textContent = item.excelValue;
  $('mappingAffectedCount').textContent = String(item.affectedRowKeys?.length ?? 0);

  const isSourceList = item.type === MAP_TYPES.budgetSource;
  const select = $('mappingSiteValue');
  const textInput = $('mappingSiteValueText');
  select.innerHTML = '';
  textInput.value = '';
  const suggestions = item.suggestions || [];

  // budgetSource always shows the picker (so the operator can build/extend the list even
  // when there are no suggestions yet); other types keep the plain select-or-text behavior.
  if (suggestions.length || isSourceList) {
    select.classList.remove('hidden');
    textInput.classList.add('hidden');
    suggestions.forEach((s) => {
      const opt = document.createElement('option');
      opt.value = s;
      opt.textContent = s;
      select.appendChild(opt);
    });
    // Let the operator add a brand-new category inline instead of only in Settings.
    const addOpt = document.createElement('option');
    addOpt.value = ADD_CATEGORY_OPTION;
    addOpt.textContent = '➕ הוסף קטגוריה חדשה…';
    select.appendChild(addOpt);
    if (!suggestions.length) {
      // Only the add-new option exists -> drop straight into free-text entry.
      select.value = ADD_CATEGORY_OPTION;
      textInput.classList.remove('hidden');
    }
  } else {
    select.classList.add('hidden');
    textInput.classList.remove('hidden');
  }

  // Ordered priority-list editor: budgetSource only.
  const wrap = $('mappingSourceListWrap');
  sourceListDraft = [];
  if (isSourceList) {
    wrap.classList.remove('hidden');
    renderSourceListDraft();
  } else {
    wrap.classList.add('hidden');
  }
}

/** Reads whatever the picker currently offers as a value (dropdown selection, or the
 * free-text input when "add new category" is active). Returns '' if nothing usable. */
function currentPickerValue() {
  const textInput = $('mappingSiteValueText');
  const usingText = !textInput.classList.contains('hidden');
  const value = usingText ? textInput.value.trim() : $('mappingSiteValue').value;
  return value === ADD_CATEGORY_OPTION ? '' : value;
}

/** When "add new category" is picked in the dropdown, reveal the free-text input so
 * the operator can type a value not yet in the list; it's saved as a category on save. */
function onMappingSiteValueChange() {
  const textInput = $('mappingSiteValueText');
  if ($('mappingSiteValue').value === ADD_CATEGORY_OPTION) {
    textInput.classList.remove('hidden');
    textInput.value = '';
    textInput.focus();
  } else {
    textInput.classList.add('hidden');
  }
}

function mkSourceBtn(text, onClick, disabled) {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'btn btn-sm source-btn';
  b.textContent = text;
  if (disabled) b.disabled = true;
  else b.addEventListener('click', onClick);
  return b;
}

function renderSourceListDraft() {
  const ol = $('mappingSourceList');
  ol.innerHTML = '';
  sourceListDraft.forEach((src, i) => {
    const li = document.createElement('li');
    li.className = 'source-list-item';
    const name = document.createElement('span');
    name.className = 'source-name';
    name.textContent = `${i + 1}. ${src}`;
    const up = mkSourceBtn('↑', () => moveSource(i, -1), i === 0);
    const down = mkSourceBtn('↓', () => moveSource(i, 1), i === sourceListDraft.length - 1);
    const rm = mkSourceBtn('✕', () => {
      sourceListDraft.splice(i, 1);
      renderSourceListDraft();
    });
    li.append(name, up, down, rm);
    ol.appendChild(li);
  });
}

function moveSource(i, dir) {
  const j = i + dir;
  if (j < 0 || j >= sourceListDraft.length) return;
  [sourceListDraft[i], sourceListDraft[j]] = [sourceListDraft[j], sourceListDraft[i]];
  renderSourceListDraft();
}

/** Appends the picker's current value to the ordered list (deduped, case-insensitive). */
function addSourceToList() {
  const value = currentPickerValue();
  if (!value) {
    alert('בחר או הקלד מקור תקציב');
    return;
  }
  if (!sourceListDraft.some((s) => s.toLowerCase() === value.toLowerCase())) {
    sourceListDraft.push(value);
  }
  renderSourceListDraft();
  $('mappingSiteValueText').value = '';
}

function hideMappingPrompt() {
  pendingMapping = null;
  $('mappingSection').classList.add('hidden');
}

async function saveMappingAndContinue() {
  if (!pendingMapping) return;

  // budgetSource resolves to an ordered priority list. Anything left unadded in the picker
  // is folded in so the operator doesn't lose a value they typed but forgot to "+ הוסף".
  if (pendingMapping.type === MAP_TYPES.budgetSource) {
    const pending = currentPickerValue();
    if (pending && !sourceListDraft.some((s) => s.toLowerCase() === pending.toLowerCase())) {
      sourceListDraft.push(pending);
    }
    if (!sourceListDraft.length) {
      alert('הוסף לפחות מקור תקציב אחד');
      return;
    }
    await saveMapping(
      pendingMapping.type,
      pendingMapping.excelValue,
      sourceListDraft[0],
      pendingMapping.context || {},
      { siteValues: [...sourceListDraft] }
    );
    log(`נשמר מיפוי מקורות: ${pendingMapping.excelValue} → ${sourceListDraft.join(' › ')}`);
    showNextQueueItem();
    return;
  }

  // Use the free-text input whenever it's showing: either there were no suggestions,
  // or the operator picked "add new category" from the dropdown.
  const siteValue = currentPickerValue();

  if (!siteValue) {
    alert('הזן ערך לאתר');
    return;
  }

  const extra = {};
  if (pendingMapping.type === 'budgetType') {
    const idx = ['', 'סיוע חירום למשפחות', 'אזרחים ותיקים', 'ניצולי שואה', 'בתי משפט קהילתיים', 'של"מ', 'נפגעי אלימות במשפחה'].indexOf(siteValue);
    if (idx > 0) extra.labelIndex = idx;
  }
  if (pendingMapping.type === 'item') {
    extra.selector = siteValue;
  }

  await saveMapping(
    pendingMapping.type,
    pendingMapping.excelValue,
    siteValue,
    pendingMapping.context || {},
    extra
  );

  log(`נשמר מיפוי: ${pendingMapping.excelValue} → ${siteValue}`);
  showNextQueueItem();
}

function skipMappingAndContinue() {
  if (pendingMapping) log(`מיפוי דולג: ${pendingMapping.excelValue}`);
  showNextQueueItem();
}

async function fillCurrentStep(stepOverride) {
  const step = stepOverride || currentStep;
  const request = session.requests[session.currentIndex];

  try {
    const pageInfo = await getPageInfoForTab();
    const expectedPage = { 1: 'mutav', 2: 'catalog', 3: 'whohowm' }[step];

    if (!pageInfo?.ok) {
      log(`Connection error: ${pageInfo?.error || 'unknown'}. Reload FormTitan (F5).`);
      await persistLog();
      return;
    }

    const page =
      pageInfo.page && pageInfo.page !== 'unknown' ?
        pageInfo.page
      : pageFromTabUrl(pageInfo.url) || 'unknown';
    if (page !== expectedPage && page !== 'unknown') {
      log(`אזהרה: נמצאים בדף ${page} במקום ${expectedPage} – נווט לדף הנכון תחילה.`);
    } else if (page === 'unknown') {
      log(`הדף לא זוהה (${pageInfo.url}) – ממלא את שלב ${step} בכל זאת…`);
    } else {
      log(`דף: ${page}${pageInfo.frameId != null ? ` (פריים ${pageInfo.frameId})` : ''}`);
    }

    if (!isFillable(request)) {
      log(`שורה זו דורשת תיקון (${request.status}): ${request.errors?.[0]?.reason || 'מיפוי חסר – לחץ "🔄 רענן"'}`);
      await persistLog();
      return;
    }

    if (step === 1) log('שלב 1: מילוי ת.ז., חיפוש, ואז שאר השדות');

    const prepared = { ok: true, fields: request.fields, ...request.fields };
    const fillPayload = {
      type: 'FILL_STEP',
      step,
      prepared,
      selectors: settings.selectors,
      delayMs: settings.fillDelayMs,
      idLookupWaitMs: settings.idLookupWaitMs,
      searchWaitMs: settings.searchWaitMs || 1500,
    };

    let fieldsOk = false;
    // WhoHowM: the amount to submit - the request's, unless the site capped it (then lower).
    let submitAmount = null;
    if (step === 1) {
      log('ממלא ת.ז. ולוחץ על חיפוש…');
      const idResult = await sendToContent({ ...fillPayload, phase: 'id' });
      logFillResult(idResult, step);

      const idOk = idResult?.results?.some(
        (r) => r.ok && (r.field === 'idNumber' || r.label === 'ת.ז.')
      );
      const lookupOk = idResult?.results?.some((r) => r.field === 'idLookup' && r.ok);

      let canContinue = idOk && lookupOk;
      if (!canContinue) {
        const verify = await sendToContent({
          type: 'VERIFY_ID',
          idNumber: request.fields.idNumber,
          selectors: settings.selectors,
        });
        if (verify?.ok) {
          log(`ת.ז. אומתה בדף (${verify.actual}) – ממשיך`);
          canContinue = true;
        }
      }

      if (!canContinue) {
        await setStepStatus(session, request.requestId, step, STEP_STATUS.FAILED);
        log('שלב 1 נכשל – ת.ז. או חיפוש נכשלו');
        return;
      }

      log('ממלא את שאר הפרטים…');
      const detailsResult = await sendToContent({ ...fillPayload, phase: 'details' });
      logFillResult(detailsResult, step);
      fieldsOk = allFieldsOk(detailsResult);
    } else {
      const result = await sendToContent(fillPayload);
      logFillResult(result, step);
      if (step === 3) submitAmount = acceptSiteCap(result, request);
      fieldsOk = allFieldsOk(result);
    }

    // An error popup during the field fill (e.g. a failed ID lookup) fails the stage
    // outright, with the popup's message. Exception: for של"מ budgets the under-18 age
    // warning is expected - confirm it ("תקון") and continue.
    const err = await currentErrorPopup();
    if (err) {
      const confirmed =
        isShalamRequest(request) && (await sendToContent({ type: 'CONFIRM_AGE_WARNING' }))?.confirmed;
      if (confirmed) {
        log('אושרה אזהרת גיל (שלמ) – ממשיך');
      } else {
        await setStepStatus(session, request.requestId, step, STEP_STATUS.FAILED);
        log(`שלב ${step} נכשל – הופיעה הודעת שגיאה: "${err}"`);
        return;
      }
    }

    await advanceStep(step, fieldsOk, request, { submitAmount });
  } catch (err) {
    log(`שגיאה: ${err.message}. ודא שלשונית האתר היא הלשונית הפעילה.`);
  } finally {
    await persistLog();
    renderRowList();
    updateProgress();
  }
}

/** Completes a stage: verifies the fields succeeded, performs the site's advance
 * action (next/submit button, or nothing for CATALOG where the item click already
 * navigated), confirms the page actually moved to the expected next page, and only
 * then marks the stage FILLED. Anything short of that marks it FAILED. */
async function advanceStep(step, fieldsOk, request, { submitAmount = null } = {}) {
  request = request || session.requests[session.currentIndex];
  const expected = EXPECTED_NEXT_PAGE[step];

  if (!fieldsOk) {
    await setStepStatus(session, request.requestId, step, STEP_STATUS.FAILED);
    log(`שלב ${step} נכשל – שדות לא מולאו כראוי, לא ממשיך`);
    return false;
  }

  // A page transition can take a while to land (the final submit especially), so we give
  // every stage the same generous budget. waitForStageOutcome polls and returns the moment
  // the page changes (or an error popup shows), so a fast transition never waits this long.
  const waitMs = settings.pageWaitMs || 20000;

  const stageOpts = { shalam: isShalamRequest(request) };

  // CATALOG has no next/submit button - selecting the item is what navigates.
  if (step === 2) {
    const outcome = await waitForStageOutcome(expected, waitMs, stageOpts);
    return finishStage(step, request, outcome, expected, 'לא עברנו ל-WhoHowM לאחר בחירת הפריט');
  }

  // MUTAV / WhoHowM: click next/submit, then require the page to change.
  // WhoHowM: the content script re-checks the amount on the page against this right before
  // clicking "שלח", types it again if the site changed it, and refuses to submit a different one.
  let amount = step === 3 ? String(submitAmount ?? request.fields?.amount ?? '') : undefined;
  const clickNext = () =>
    sendToContent({ type: 'CLICK_NEXT', step, selectors: settings.selectors, expectedAmount: amount });
  let clickRes = await clickNext();
  if (clickRes?.amountMismatch) {
    // The site lowered the amount only now (after the fill): same as a fill-time cap -
    // submit at it, and make up the rest with new requests once this one is in.
    const cap = siteCappedAmount(clickRes.actual, amount);
    if (cap) {
      log(`  ✂ האתר מגביל את הסכום ל-${cap} ₪ (במקום ${amount}) – שולח ${cap} ומפצל את היתרה`);
      amount = String(cap);
      clickRes = await clickNext();
    }
  }
  if (clickRes?.amountMismatch) {
    await setStepStatus(session, request.requestId, step, STEP_STATUS.FAILED);
    log(
      `שלב ${step} נכשל – הסכום באתר (${clickRes.actual || 'ריק'}) שונה מהסכום לבקשה ` +
        `(${clickRes.expected}) – הבקשה לא נשלחה`
    );
    return false;
  }
  if (clickRes?.amountRefilled) log(`  ↻ הסכום השתנה באתר לפני השליחה – הוקלד שוב (${amount})`);
  if (!clickRes?.ok) {
    await setStepStatus(session, request.requestId, step, STEP_STATUS.FAILED);
    log(`שלב ${step} נכשל – כפתור ${step === 1 ? 'הבא' : 'שליחה'} לא נמצא`);
    return false;
  }

  const outcome = await waitForStageOutcome(expected, waitMs, stageOpts);
  // Submitted at a site-capped amount: the rest of the request becomes new requests. Marking
  // it done and adding those requests is ONE save - saved apart, a closed panel in between
  // could leave it "done" at the full amount with the remainder lost (or the reverse: the
  // remainder added but the capped part not done, and re-run).
  if (outcome.navigated && step === 3 && Number(amount) < Number(request.fields?.amount)) {
    request.steps[3] = STEP_STATUS.FILLED;
    await splitAfterSiteCap(request, Number(amount));
  }
  return finishStage(step, request, outcome, expected, `הדף לא עבר ל-${NEXT_PAGE_LABEL[expected]} אחרי הלחיצה`);
}

/** Step 3: if the amount field held a lower amount than ours after every retry (the site
 * capped it), accept that field and return the cap to submit at; otherwise null and the
 * amount failure stands (nothing is submitted). Mutates the amount result to ok. */
function acceptSiteCap(result, request) {
  const amt = result?.results?.find((r) => r.field === 'amount');
  if (!amt || amt.ok) return null;
  const cap = siteCappedAmount(amt.actual, request.fields?.amount);
  if (!cap) return null;
  amt.ok = true;
  log(`  ✂ האתר מגביל את הסכום ל-${cap} ₪ (במקום ${request.fields.amount}) – שולח ${cap} ומפצל את היתרה`);
  return cap;
}

/** On-the-fly split: the request at `request.requestId` went in at `cap`; replace it with its
 * submitted part and insert the remainder requests right after it, so the batch (which walks
 * session.requests by index) fills them next. */
async function splitAfterSiteCap(request, cap) {
  const idx = session.requests.findIndex((r) => r.requestId === request.requestId);
  if (idx < 0) return;
  const { submitted, remainders } = splitRequestAtSiteCap(session.requests[idx], cap);
  session.requests.splice(idx, 1, submitted, ...remainders);
  remainders.forEach((r) => addedDuringRun.add(r.requestId));
  renumberRowSplits(session.requests, request.rowKey);
  await saveSession(session);
  const rest = remainders.reduce((sum, r) => sum + Number(r.fields.amount), 0);
  log(
    `✂ פוצל: נשלחו ${cap} ₪, נוספו ${remainders.length} בקשות ליתרה של ${rest} ₪ ` +
      `(${remainders.map((r) => r.fields.amount).join(' + ')}) – מיד אחרי הבקשה הנוכחית`
  );
  renderRowList();
  updateProgress();
}

/** Marks a stage FILLED/FAILED from a waitForStageOutcome result - an error popup or a
 * missing navigation both count as failure (a popped-up error means the site rejected
 * the stage). Advances currentStep on success. */
async function finishStage(step, request, outcome, expected, timeoutReason) {
  if (outcome.navigated) {
    await setStepStatus(session, request.requestId, step, STEP_STATUS.FILLED);
    log(`שלב ${step} עבר – עברנו ל-${NEXT_PAGE_LABEL[expected]}`);
    if (step < 3) {
      currentStep = step + 1;
      updateStepTabs();
    }
    return true;
  }

  await setStepStatus(session, request.requestId, step, STEP_STATUS.FAILED);
  if (outcome.error) {
    log(`שלב ${step} נכשל – הופיעה הודעת שגיאה: "${outcome.error}"`);
  } else {
    log(`שלב ${step} נכשל – ${timeoutReason}`);
  }
  return false;
}

/** Reads the balances table on the site's home page and stores it. Retries for a few
 * seconds (right after the home page loads the table may not be there yet). */
async function captureBalances(attempts = 1) {
  let res = null;
  for (let i = 0; i < attempts; i++) {
    if (i) await new Promise((r) => setTimeout(r, 1500));
    res = await sendToContent({ type: 'CAPTURE_SOURCE_REMAINING', selectors: settings.selectors });
    if (res?.ok) break;
  }
  if (!res?.ok) {
    log(`לא נקראו יתרות מקורות (${res?.reason || 'ודא שאתה בדף הבית עם טבלת הסעיפים'})`);
    return false;
  }
  await saveBudgetSourceRemaining(res.remaining);
  log(`נקראו ${Object.keys(res.remaining).length} יתרות מקורות תקציב מדף הבית`);
  return true;
}

/** On every file load, before the budgets are planned: reads the balances from the site's
 * home page (taking the open site tab there first if it's on another page of the site).
 * Without an open, logged-in site tab the last balances read are used. */
async function readBalancesOnLoad() {
  // First choice: the site's API, from a background site tab - works whatever page the
  // site tab is on, and with the extension's own login.
  const api = await chrome.runtime
    .sendMessage({ type: 'READ_BALANCES', input: { budgetLabels: Object.values(BUDGET_LABELS), dateISO: todayISO() } })
    .catch((e) => ({ ok: false, error: e.message }));
  if (api?.ok) {
    await saveBudgetSourceRemaining(api.remaining);
    log(`נקראו ${Object.keys(api.remaining).length} יתרות מקורות תקציב מהאתר`);
    return;
  }
  if (api?.blocked) {
    log(`⚠ יתרות המקורות לא נקראו (${api.error}) – משתמש ביתרות הקודמות`);
    return;
  }
  try {
    const tab = await getFormTitanTab();
    if (!tab?.id) {
      log('⚠ יתרות המקורות לא נקראו (אין לשונית של האתר) – משתמש ביתרות הקודמות. אחרי ההתחברות לחץ "🔄 רענן"');
      return;
    }
    if (pageFromTabUrl(tab.url) !== 'home') {
      if (!/\/ftproject\/ifcjaid\//i.test(tab.url || '')) {
        log('⚠ יתרות המקורות לא נקראו (האתר לא מחובר) – משתמש ביתרות הקודמות. אחרי ההתחברות לחץ "🔄 רענן"');
        return;
      }
      log('עובר לדף הבית לקריאת יתרות המקורות…');
      if (!(await goHome())) {
        log('⚠ יתרות המקורות לא נקראו – משתמש ביתרות הקודמות');
        return;
      }
    }
    if (!(await captureBalances(4))) log('⚠ משתמש ביתרות הקודמות');
  } catch (e) {
    log(`⚠ יתרות המקורות לא נקראו (${e.message}) – משתמש ביתרות הקודמות`);
  }
}

function hideLoginMenu() {
  $('loginMenu').classList.add('hidden');
  $('loginBtn').setAttribute('aria-expanded', 'false');
}

/** "🔑 התחבר": a drop-down of the cities that have a password in Settings - one click logs
 * in to the chosen city (the loaded file doesn't decide). */
async function toggleLoginMenu() {
  const menu = $('loginMenu');
  if (!menu.classList.contains('hidden')) {
    hideLoginMenu();
    return;
  }
  const creds = await getCityCredentials();
  const cities = Object.keys(creds).filter((c) => creds[c]);
  menu.replaceChildren();
  const item = (text, onClick, cls = '') => {
    const li = document.createElement('li');
    const b = document.createElement('button');
    b.type = 'button';
    b.setAttribute('role', 'menuitem');
    b.textContent = text;
    if (cls) b.className = cls;
    b.addEventListener('click', () => {
      hideLoginMenu();
      onClick();
    });
    li.append(b);
    menu.append(li);
  };
  if (!cities.length) {
    item('לא הוגדרו סיסמאות – פתח את ההגדרות', () => chrome.runtime.openOptionsPage(), 'muted');
  } else {
    for (const city of cities) item(city, () => loginToSite(city));
  }
  menu.classList.remove('hidden');
  $('loginBtn').setAttribute('aria-expanded', 'true');
}

/** The login id + password saved for `city`, or null (after telling the operator what's missing). */
async function loginCredentialsFor(city) {
  const creds = await getCityCredentials();
  if (!creds[city]) {
    alert(`אין סיסמה לעיר ${city} – הגדר בהגדרות.`);
    return null;
  }
  // Reload settings from storage - the side panel keeps its `settings` from when it opened,
  // so a login id saved afterward wouldn't be visible in the cached copy.
  settings = await loadSettings();
  const loginId = findCityLoginId(settings.cities, city) || settings.cities?.[city]?.loginId || '';
  if (!loginId) {
    alert(`אין ת.ז. התחברות לעיר ${city} – הגדר בהגדרות (ולחץ "שמור הגדרות").`);
    return null;
  }
  return { city, loginId, password: creds[city] };
}

/** Logs in to FormTitan via the 2-step SMS flow using stored credentials, and stores the
 * resulting session tokens (ftAuth) for direct API calls. */
async function loginToSite(city) {
  const cred = await loginCredentialsFor(city);
  if (!cred) return;
  try {
    log(`מבקש קוד SMS עבור ${cred.city}…`);
    const r1 = await sendToContent({ type: 'API_FETCH', request: buildSmsRequest(cred.loginId, cred.password) });
    if (!r1?.ok) {
      log(`בקשת SMS נכשלה: ${r1?.error || 'status ' + r1?.status}`);
      await persistLog();
      return;
    }
    const code = prompt('הזן את קוד ה-SMS שקיבלת:');
    if (!code) return;
    const r2 = await sendToContent({ type: 'API_FETCH', request: buildVerifyRequest(cred.loginId, cred.password, code.trim()) });
    if (!r2?.ok) {
      log(`אימות נכשל: ${r2?.error || 'status ' + r2?.status}`);
      await persistLog();
      return;
    }
    const parsed = parseVerifyResponse(r2.text);
    if (!parsed.ok) {
      log(`התחברות נכשלה: ${parsed.error}`);
      await persistLog();
      return;
    }
    await chrome.storage.local.set({ ftAuth: parsed.auth });
    log(`✓ התחברות הצליחה (${cred.city}) – טוקן הסשן נשמר`);
    // The verify call ran same-origin with credentials, so the session cookie is now set in
    // the browser. Reload the FormTitan tab so the GUI picks up the logged-in session.
    const tab = await getFormTitanTab();
    if (tab?.id) {
      await chrome.tabs.reload(tab.id);
      log('רועננתי את דף האתר כדי שיתחבר אוטומטית');
    } else {
      log('אין טאב של FormTitan פתוח – פתח את האתר כדי לראות את ההתחברות');
    }
  } catch (e) {
    log(`שגיאה בהתחברות: ${e.message}`);
  }
  await persistLog();
}

/** Navigates the FormTitan tab to the home page and waits for it to load. */
async function goHome() {
  const tab = await getFormTitanTab();
  if (!tab?.id) {
    log('אין טאב של FormTitan פתוח');
    return false;
  }
  await chrome.tabs.update(tab.id, { url: SITE.homeUrl });
  const atHome = await waitForPageChange('home', 12000);
  if (!atHome) log('לא הצלחנו להגיע לדף הבית');
  return atHome;
}

/** Clicks "רשומה חדשה" and waits for the MUTAV form. Retries the click, because
 * right after force-navigating to home the page's handlers may not be attached yet,
 * so the first click can land too early and do nothing (the standalone button works
 * because the operator clicks a page that has already settled). */
async function newRecordAndWaitMutav() {
  for (let attempt = 1; attempt <= 3; attempt++) {
    await new Promise((r) => setTimeout(r, 1000)); // let the home page hydrate
    const nr = await sendToContent({ type: 'START_NEW_RECORD', selectors: settings.selectors });
    if (!nr?.ok) {
      log(`ניסיון ${attempt}: כפתור "רשומה חדשה" לא נמצא${nr?.error ? ` (${nr.error})` : ''}`);
      continue;
    }
    if (await waitForPageChange('mutav', 6000)) return true;
    const info = await getPageInfoForTab();
    // Still on home means the click didn't register (too early) - loop and retry.
    if (info?.page !== 'home' && (await waitForPageChange('mutav', 4000))) return true;
    log(`ניסיון ${attempt}: עדיין לא ב-MUTAV (הדף: ${info?.page || '?'}) – מנסה שוב`);
  }
  const info = await getPageInfoForTab();
  log(`הטופס (MUTAV) לא נטען אחרי "רשומה חדשה" (הדף כרגע: ${info?.page || '?'} ${info?.url || ''})`);
  return false;
}

/** The "1 מלא מוטב" button: opens a new request on the site (home → "רשומה חדשה") and
 * then fills step 1 there, so the מוטב never lands on a half-filled or old form. */
async function fillStepOneInNewRecord() {
  const request = session?.requests?.[session.currentIndex];
  if (!request) return;
  if (!isFillable(request)) {
    log(`שורה זו דורשת תיקון (${request.status}): ${request.errors?.[0]?.reason || 'מיפוי חסר – לחץ "🔄 רענן"'}`);
    await persistLog();
    return;
  }
  setAutomationRunning(true);
  try {
    log('פותח בקשה חדשה באתר…');
    if (!(await goHome()) || !(await newRecordAndWaitMutav())) {
      log('לא נפתחה בקשה חדשה – המילוי לא בוצע');
      await persistLog();
      return;
    }
    await fillCurrentStep(1);
  } catch (e) {
    log(`שגיאה: ${e.message}`);
    await persistLog();
  } finally {
    setAutomationRunning(false);
  }
}

/** Fills the request at session.currentIndex end to end: home → new record → fill
 * stages 1,2,3 in order. Stops at the first stage that doesn't pass (leaving the
 * operator on it). Returns { ok, stoppedAt (0 = success), needsFix }. */
async function fillOneRequest() {
  const request = session.requests[session.currentIndex];
  if (!request) return { ok: false, stoppedAt: 1 };
  if (!isFillable(request)) {
    log(`בקשה ${session.currentIndex + 1} דורשת תיקון (${request.status}) – מדלג`);
    return { ok: false, stoppedAt: 1, needsFix: true };
  }

  const f = request.fields;
  log(`— בקשה ${session.currentIndex + 1}: ${f.firstName || ''} ${f.lastName || ''} —`);
  if (stopRequested) return { ok: false, stoppedAt: 1, stopped: true };
  if (!(await goHome())) return { ok: false, stoppedAt: 1 };
  if (stopRequested) return { ok: false, stoppedAt: 1, stopped: true };
  if (!(await newRecordAndWaitMutav())) return { ok: false, stoppedAt: 1 };

  for (const step of [1, 2, 3]) {
    if (stopRequested) return { ok: false, stoppedAt: step, stopped: true };
    currentStep = step;
    updateStepTabs();
    await fillCurrentStep(step);
    const req = session.requests[session.currentIndex];
    if (req.steps[step] !== STEP_STATUS.FILLED) {
      log(`בקשה ${session.currentIndex + 1} נעצרה בשלב ${step} – יש להשלים ידנית`);
      return { ok: false, stoppedAt: step };
    }
  }
  log(`בקשה ${session.currentIndex + 1} הושלמה בהצלחה`);
  return { ok: true, stoppedAt: 0 };
}

/** Disables the manual controls during automation; the batch button doubles as a
 * "stop" toggle while a batch is running. */
function setAutomationRunning(on, batch = false) {
  automationRunning = on;
  ['markSuccessBtn', 'markFailureBtn'].forEach((id) => {
    const b = $(id);
    if (b) b.disabled = on;
  });
  document.querySelectorAll('.step-tab').forEach((tab) => {
    tab.disabled = on;
  });
  ['directFromCurrentBtn', 'directOneBtn'].forEach((id) => {
    const b = $(id);
    if (b) b.disabled = on;
  });
  const batchBtn = $('fillFromCurrentBtn');
  if (batchBtn) {
    if (batch) {
      batchBtn.disabled = false;
      batchBtn.textContent = on ? '■ עצור' : '⏩ מלא בטפסים מהנוכחית';
    } else {
      batchBtn.disabled = on;
    }
  }
}

/** Button 2 — "מלא בקשות מהנוכחית": fill every request from the current one onward.
 * Unlike button 1, an errored request is left marked failed and the run continues to
 * the next request (going home to abandon the partial one). Click again to stop. */
async function runFillFromCurrent() {
  if (automationRunning) {
    stopRequested = true;
    const btn = $('fillFromCurrentBtn');
    if (btn) {
      btn.textContent = '⏳ עוצר…';
      btn.disabled = true;
    }
    log('בקשת עצירה…');
    return;
  }
  stopRequested = false;
  addedDuringRun.clear();
  setAutomationRunning(true, true);
  try {
    const filterLabels = {
      undone: 'רק שלא הושלמו',
      failed: 'רק שנכשלו',
      needsfix: 'רק שדורשות תיקון',
      outofbudget: 'רק חורגות מתקציב',
    };
    if (filterLabels[rowFilter]) log(`מסנן פעיל: ${filterLabels[rowFilter]}`);
    const start = session.currentIndex;
    for (let i = start; i < session.requests.length; i++) {
      if (stopRequested) break;
      // Respect the row-list filter - the batch only runs on requests it matches.
      const req = session.requests[i];
      if (!matchesFilter(req) && !addedDuringRun.has(req.requestId)) continue;
      // Out-of-budget requests are only filled on demand via "מלא בקשה", never in the batch.
      if (session.requests[i].status === ROW_STATUS.OUT_OF_BUDGET) {
        log(`בקשה ${i + 1} חורגת מתקציב – מדלג בריצת אצווה`);
        continue;
      }
      session.currentIndex = i;
      currentStep = 1;
      await saveSession(session);
      showCurrentRow();

      if (isRequestDone(session.requests[i])) {
        log(`בקשה ${i + 1} כבר הושלמה – מדלג`);
        continue;
      }

      const result = await fillOneRequest();
      if (result.stopped) break; // stop was requested mid-request
      if (!result.ok) {
        // The failing stage is already marked FAILED; abandon the partial request
        // on the site and move on (unless it was an unfillable/invalid row).
        log(`בקשה ${i + 1} לא הושלמה – ממשיך לבקשה הבאה`);
        if (!result.needsFix) await goHome();
      }
    }
    log(stopRequested ? 'הופסק ע"י המפעיל' : '— סיום מילוי הבקשות —');
  } catch (err) {
    log(`שגיאה: ${err.message}`);
  } finally {
    stopRequested = false;
    setAutomationRunning(false, true);
    await persistLog();
    showCurrentRow();
    renderRowList();
    updateProgress();
  }
}

/** Saves the background-send record on a request (see ft-direct.js directSkipReason). */
async function setDirectState(requestId, direct) {
  const req = session.requests.find((r) => r.requestId === requestId);
  if (!req) return;
  req.direct = { ...direct, at: new Date().toISOString() };
  await saveSession(session);
}

/** "⚡ הזנה ברקע מהנוכחית": sends every request from the current one onward straight to the
 * site's API from a background tab (ft-direct.js) - no form filling, no clicks. Respects the
 * row-list filter. A request is marked 'sending' BEFORE anything is written, so if the run is
 * cut off mid-request it is never resent automatically. Click again to stop after the
 * request in flight. */
/** Background entry from the current row onward, or (single) of the current row only.
 * The single mode ignores the row filter, so any one row can be tried on its own. */
async function runDirectFromCurrent({ single = false } = {}) {
  const btn = $(single ? 'directOneBtn' : 'directFromCurrentBtn');
  const idleLabel = single ? '⚡ ברקע – רק הנוכחית' : '⚡ הזנה ברקע מהנוכחית';
  if (automationRunning) {
    stopRequested = true;
    btn.textContent = '⏳ עוצר…';
    btn.disabled = true;
    log('בקשת עצירה…');
    return;
  }
  const runId = `${Date.now()}-${Math.random()}`;
  const claim = await chrome.runtime.sendMessage({ type: 'DIRECT_RUN_START', runId }).catch(() => null);
  if (!claim?.ok) {
    log('הזנה ברקע כבר רצה (בחלון אחר) – לא מתחיל ריצה נוספת במקביל');
    await persistLog();
    return;
  }
  stopRequested = false;
  setAutomationRunning(true);
  btn.disabled = false;
  btn.textContent = '■ עצור';
  const dateISO = todayISO();
  let sent = 0;
  let failed = 0;
  let calledSite = false;
  try {
    log(single
      ? `— הזנה ברקע: בקשה ${session.currentIndex + 1} בלבד —`
      : '— הזנה ברקע: מתחיל (בקשה אחת בכל פעם, עם המתנה ביניהן) —');
    const end = single ? session.currentIndex + 1 : session.requests.length;
    for (let i = session.currentIndex; i < end; i++) {
      if (stopRequested) break;
      const req = session.requests[i];
      if (!single && !matchesFilter(req)) continue;
      const f = req.fields || {};
      const who = `בקשה ${i + 1} (${f.firstName || ''} ${f.lastName || ''}, ${f.idNumber || ''})`;
      const skip = directSkipReason(req, { isDone: isRequestDone(req), fillable: isFillable(req) });
      if (skip) {
        log(`${who}: מדלג – ${skip}`);
        continue;
      }
      // Pause between requests (never before the first), in short slices so ■ עצור still
      // answers quickly.
      if (calledSite) {
        const until = Date.now() + requestGapMs();
        while (Date.now() < until && !stopRequested) await sleep(500);
        if (stopRequested) break;
      }
      calledSite = true;
      session.currentIndex = i;
      await setDirectState(req.requestId, { status: 'sending' });
      showCurrentRow();

      let res;
      try {
        res = await chrome.runtime.sendMessage({ type: 'DIRECT_SUBMIT', runId, input: toDirectInput(req, { dateISO }) });
      } catch (e) {
        res = { ok: false, stage: 'auth', submitted: false, error: e.message };
      }
      res = res || { ok: false, stage: 'auth', submitted: false, error: 'אין תשובה' };
      for (const w of res.warnings || []) log(`${who}: ⚠ ${w}`);

      if (res.ok) {
        sent++;
        await setDirectState(req.requestId, { status: 'done', recordId: res.recordId, contactId: res.contactId });
        for (const step of [1, 2, 3]) await setStepStatus(session, req.requestId, step, STEP_STATUS.FILLED);
        log(`${who}: ✓ הוזנה ${f.amount} ₪ – ${f.itemSiteValue} (רשומה ${res.recordId})`);
      } else {
        failed++;
        const unknown = res.submitted;
        await setDirectState(req.requestId, { status: unknown ? 'unknown' : 'failed', error: res.error });
        await setStepStatus(session, req.requestId, stepOfStage(res.stage), STEP_STATUS.FAILED);
        log(`${who}: ✗ ${res.error}${unknown ? ' – ייתכן שהבקשה כן נשמרה, בדוק ברשימת הבקשות' : ''}`);
        // The site isn't logged in, or it may be throttling us: stop rather than keep going.
        if (res.blocked) {
          log('⛔ האתר החזיר תשובה שנראית כמו הגבלת בקשות – הריצה נעצרה. המתן כמה דקות לפני שתמשיך');
          break;
        }
        if (res.stage === 'auth') break;
      }
      renderRowList();
      updateProgress();
    }
    log(stopRequested ? 'הופסק ע"י המפעיל' : `— הזנה ברקע הסתיימה: ${sent} הוזנו, ${failed} נכשלו —`);
  } catch (err) {
    log(`שגיאה: ${err.message}`);
  } finally {
    await chrome.runtime.sendMessage({ type: 'DIRECT_DONE', runId }).catch(() => {});
    stopRequested = false;
    setAutomationRunning(false);
    btn.disabled = false;
    btn.textContent = idleLabel;
    await persistLog();
    showCurrentRow();
    renderRowList();
    updateProgress();
  }
}

/** Manual override: force all three stages of the current request to one status
 * (FILLED = mark the whole row as success, FAILED = mark it as failure), for when
 * the automatic detection got it wrong. */
async function overrideRequestStatus(status) {
  if (automationRunning) return;
  const request = session.requests[session.currentIndex];
  if (!request) return;
  for (const step of [1, 2, 3]) {
    await setStepStatus(session, request.requestId, step, status);
  }
  // A background send whose outcome was unknown is blocked from resending; marking the
  // request as failed (after checking the site's list) is the operator's way to release it.
  if (request.direct && status === STEP_STATUS.FAILED) {
    delete request.direct;
    await saveSession(session);
  }
  log(
    status === STEP_STATUS.FILLED
      ? `בקשה ${session.currentIndex + 1} סומנה ידנית כהצלחה`
      : `בקשה ${session.currentIndex + 1} סומנה ידנית ככישלון`
  );
  await persistLog();
  showCurrentRow();
  renderRowList();
  updateProgress();
}

/** The log's ⬇ button: the whole log as a text file, oldest line first. */
function downloadLog() {
  const entries = session?.log || [];
  const lines = entries.length
    ? entries
        .slice()
        .reverse()
        .map((l) => `[${new Date(l.ts).toLocaleString('he-IL')}] ${l.message}`)
    : ($('fillLog').textContent || '').split('\n').filter((l) => l.trim()).reverse();
  if (!lines.length) {
    alert('היומן ריק');
    return;
  }
  const blob = new Blob(['\ufeff' + lines.join('\r\n') + '\r\n'], { type: 'text/plain;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `${baseFileName()}_יומן_${todayStamp()}.txt`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
}

async function unregisterListRecorder() {
  try {
    await chrome.scripting.unregisterContentScripts({ ids: [LIST_REC_SCRIPT_ID] });
  } catch (e) {
    // not registered - nothing to remove
  }
}

async function siteTabIds() {
  const tabs = await chrome.tabs.query({ url: 'https://ifcjil.formtitan.com/*' });
  return tabs.map((t) => t.id);
}

/** Runs `func` in the site page's own JS world, in every frame of every site tab. */
async function inSitePages(func) {
  const out = [];
  for (const tabId of await siteTabIds()) {
    try {
      const res = await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, world: 'MAIN', func });
      out.push(...res.map((r) => r.result));
    } catch (e) {
      // tab closed / navigating - try again next poll
    }
  }
  return out;
}

/** Runs the check of the loaded file against site request rows (header-keyed objects). */
async function reconcileWith(siteObjects, sourceLabel) {
  const site = parseSiteRequests(siteObjects);
  const rows = session.parsedFile.rows;
  const expected = rows.map((r) => ({
    idNumber: r.idNumber,
    firstName: r.firstName,
    lastName: r.lastName,
    item: r.fields?.itemSiteValue || r.item,
    amount: r.amount,
    excelRow: r.excelRow,
    row: r,
  }));
  // What the extension marked as sent, per ת.ז. - to catch "sent 1000, the site holds 500".
  const idByRowKey = new Map(rows.map((r) => [r.rowKey, normalizeIdNumber(r.idNumber)]));
  const submitted = new Map();
  for (const req of session.requests) {
    const id = idByRowKey.get(req.rowKey);
    if (!id || !isRequestDone(req)) continue;
    submitted.set(id, (submitted.get(id) || 0) + (Number(req.fields.amount) || 0));
  }
  reconResult = {
    ...reconcile({ expected, site: site.rows, siteHasItems: site.hasItems, submitted }),
    siteFileName: sourceLabel,
  };
  renderReconcile();
  const sm = reconResult.summary;
  log(
    `בדיקת התאמה מול ${sourceLabel}: ${sm.people} אנשים – ` +
      `חסר ${sm.missingPeople} (${formatCurrency(sm.missingAmount)} ₪), עודף ${sm.excessPeople} ` +
      `(${formatCurrency(sm.excessAmount)} ₪), נשלח סכום שונה ${sm.submittedMismatch}, פריט שונה ${sm.itemMismatch}`
  );
  await persistLog();
  return reconResult;
}

/** Clicks an element of the site page (any frame) the way the fill clicks its buttons - by
 * selector, else the button whose text is `text`; true if it was found. */
async function clickSiteButton(tabId, selector, text = '') {
  try {
    const res = await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      func: (sel, label) => {
        const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();
        const el =
          document.querySelector(sel) ||
          (label
            ? [...document.querySelectorAll('button, [role="button"], a, input[type="button"], input[type="submit"]')]
                .find((b) => norm(b.innerText || b.value) === label)
            : null);
        if (!el) return false;
        const target = el.matches('button, a, input[type="button"], input[type="submit"]')
          ? el
          : el.querySelector('button, a, [role="button"], input[type="button"]') || el;
        target.click();
        return true;
      },
      args: [selector, text],
    });
    return res.some((r) => r.result === true);
  } catch (e) {
    return false;
  }
}

/** YYYY-MM-DD of a timestamp in local time (today when missing). */
function localDateISO(ts) {
  const d = ts ? new Date(ts) : new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** The check's default "from" date: two days before today (the operator can change it). */
function defaultReconcileFromDate() {
  const d = new Date();
  d.setDate(d.getDate() - 2);
  return localDateISO(d);
}

const SITE_LIST_TIMEOUT_MS = 45000;

/**
 * 📥 בדיקת התאמה מול האתר: opens the site's request-list page in the site tab with the
 * recorder hook armed and told to set the list call's "from date"; the page loads the list
 * with its own login, and the response is checked against the loaded file.
 */
async function reconcileFromSite() {
  if (!session?.parsedFile?.rows?.length) {
    alert('טען קודם את קובץ האקסל של הריצה');
    return;
  }
  if (automationRunning) {
    alert('יש פעולה אחרת שרצה כרגע (מילוי או הקלטה) – נסה שוב בסיומה');
    return;
  }
  const tab = await getFormTitanTab();
  if (!tab) {
    alert('פתח את האתר בלשונית (ולהתחבר) ונסה שוב');
    return;
  }
  const fromDate = $('reconcileFromDate').value || defaultReconcileFromDate();
  const btn = $('reconcileSiteBtn');
  btn.disabled = true;
  btn.textContent = '⏳ קורא את הרשימה מהאתר…';
  log(`📥 קורא את רשימת הבקשות מהאתר (מתאריך ${fromDate})…`);
  let call = null;
  let lastUrl = '';
  let buttonFound = false;
  const seenCalls = [];
  try {
    const rewrite = listRewrite(fromDate);
    await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      world: 'MAIN',
      func: (r) => sessionStorage.setItem('__ftListRecRewrite', JSON.stringify(r)),
      args: [rewrite],
    });
    await unregisterListRecorder();
    await chrome.scripting.registerContentScripts([
      {
        id: LIST_REC_SCRIPT_ID,
        matches: ['https://ifcjil.formtitan.com/*'],
        js: ['content/list-recorder.js'],
        runAt: 'document_start',
        allFrames: true,
        world: 'MAIN',
        persistAcrossSessions: false,
      },
    ]);
    await chrome.tabs.update(tab.id, { url: AID_LIST_URL });
    // The page sends nothing until its search button is clicked: wait for the button, click
    // it, and click once more if no list has come back after a while.
    const until = Date.now() + SITE_LIST_TIMEOUT_MS;
    let clicks = 0;
    let lastClickAt = 0;
    while (!call && Date.now() < until) {
      await sleep(800);
      const batches = await inSitePages(() => (window.__ftListRec ? window.__ftListRec.drain() : []));
      const entries = batches.flat().filter(Boolean);
      for (const e of entries) seenCalls.push(elemUIDOf(e.requestBody) || e.url.split('/').slice(-2).join('/'));
      call = entries.find(isListCall) || null;
      if (call) break;
      const loaded = await chrome.tabs.get(tab.id).catch(() => null);
      lastUrl = loaded?.url || lastUrl;
      const ready = loaded?.status === 'complete' && /Aid_list/i.test(loaded.url || '');
      const dueAgain = clicks === 1 && Date.now() - lastClickAt > 15000;
      if (ready && (clicks === 0 || dueAgain) && (await clickSiteButton(tab.id, SEARCH_BUTTON, SEARCH_BUTTON_TEXT))) {
        clicks += 1;
        lastClickAt = Date.now();
        buttonFound = true;
      }
    }
  } catch (err) {
    log(`⚠ קריאת הרשימה מהאתר נכשלה: ${err.message}`);
  } finally {
    await unregisterListRecorder();
    await inSitePages(() => {
      window.__ftListRec?.uninstall();
      try {
        sessionStorage.removeItem('__ftListRecRewrite');
      } catch (e) {}
    });
    btn.disabled = false;
    btn.textContent = '📥 בדיקת התאמה מול האתר';
  }

  if (!call) {
    log(
      `⚠ רשימת הבקשות לא נטענה מהאתר (דף: ${lastUrl || '?'}, כפתור "${SEARCH_BUTTON_TEXT}": ` +
        `${buttonFound ? 'נלחץ' : 'לא נמצא'}, קריאות שנראו: ${[...new Set(seenCalls)].join(', ') || 'אין'})`
    );
    await persistLog();
    alert('רשימת הבקשות לא נטענה מהאתר. ודא שאתה מחובר לאתר בלשונית הפתוחה ונסה שוב.');
    return;
  }
  try {
    const { rows, total } = parseListResponse(call.responseBody);
    const usedDate = fromDateOf(call.requestBody);
    if (usedDate && usedDate !== fromDate) {
      log(`⚠ האתר קרא את הרשימה מתאריך ${usedDate} ולא מ-${fromDate} – ייתכנו בקשות מקובץ קודם`);
    }
    if (total > rows.length) {
      log(`⚠ האתר החזיר ${rows.length} מתוך ${total} בקשות – הבדיקה חלקית`);
    }
    log(`📥 נקראו ${rows.length} בקשות מהאתר`);
    const result = await reconcileWith(rows, `האתר (מתאריך ${usedDate || fromDate}, ${rows.length} בקשות)`);
    if (result && !result.summary.site && rows.length) {
      log('⚠ אף בקשה באתר לא שייכת לת.ז. מהקובץ – ייתכן שהחשבון המחובר הוא של עיר אחרת, או שהתאריך מאוחר מדי');
      await persistLog();
    }
  } catch (err) {
    log(`⚠ ${err.message}`);
    await persistLog();
    alert(`שגיאה בבדיקת ההתאמה: ${err.message}`);
  }
}

function reconItem(cls, title, detail) {
  const li = document.createElement('li');
  li.className = cls;
  li.textContent = title;
  if (detail) {
    const d = document.createElement('span');
    d.className = 'recon-detail';
    d.textContent = detail;
    li.appendChild(d);
  }
  return li;
}

function reconDetail(p) {
  const ils = (n) => `${formatCurrency(n)} ₪`;
  const base = `באקסל ${ils(p.expected)}, באתר ${ils(p.site)}`;
  switch (p.status) {
    case RECON_STATUS.MISSING:
      return `${base} – חסר ${ils(p.missing)}, ייכלל בקובץ התיקונים`;
    case RECON_STATUS.EXCESS: {
      const which = p.suspects.map((s) => `${s.serial || 'בקשה'} (${ils(s.amount)})`).join(', ');
      return `${base} – עודף ${ils(p.diff)}. לבדוק ולבטל באתר: ${which}`;
    }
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

function renderReconcile() {
  const r = reconResult;
  const sm = r.summary;
  const ils = (n) => `${formatCurrency(n)} ₪`;
  $('reconcileSection').classList.remove('hidden');
  $('reconcileSource').textContent = `קובץ: ${session.parsedFile.fileName} · רשימה מהאתר: ${r.siteFileName}`;
  $('reconcileSummary').textContent =
    `נבדקו ${sm.people} אנשים: באקסל ${ils(sm.expected)}, באתר ${ils(sm.site)}. ` +
    `תקינים ${sm.ok + sm.reserve}` +
    (sm.reserve ? ` (מהם ${sm.reserve} עם ₪1 שנשאר במקור)` : '') +
    '.';

  const list = $('reconcileList');
  list.innerHTML = '';
  for (const p of r.people) {
    if (p.status === RECON_STATUS.OK) continue;
    let detail = reconDetail(p);
    if (p.submittedMismatch && p.status !== RECON_STATUS.SUBMITTED_MISMATCH) {
      detail += ` · התוסף סימן ששלח ${ils(p.submitted)}`;
    }
    list.appendChild(reconItem(p.status, `${RECON_STATUS_LABELS[p.status]} – ${p.name} (${p.idNumber})`, detail));
  }
  if (sm.notInFile) {
    list.appendChild(
      reconItem('info', `${sm.notInFile} בקשות באתר לת.ז. שאינן בקובץ (${ils(sm.notInFileAmount)}) – לא נבדקו`)
    );
  }
  if (sm.cancelled) list.appendChild(reconItem('info', `${sm.cancelled} בקשות מבוטלות באתר – לא נספרו`));
  if (!list.children.length) list.appendChild(reconItem('ok', '✓ הכל תואם'));

  const fixes = correctionRows(r);
  const fixTotal = fixes.reduce((t, c) => t + c.amount, 0);
  $('correctionsBtn').disabled = !fixes.length;
  $('correctionsBtn').textContent = fixes.length
    ? `⬇ צור קובץ תיקונים (${fixes.length} שורות, ${ils(fixTotal)})`
    : '⬇ אין מה לתקן';
}

function todayStamp() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(d.getDate())}.${pad(d.getMonth() + 1)}.${d.getFullYear()}`;
}

function baseFileName() {
  return (session?.parsedFile?.fileName || 'קובץ').replace(/\.xlsx?$/i, '');
}

/** A file in the usual Excel layout with one row per missing amount - load it like any file. */
function downloadCorrectionsFile() {
  if (!reconResult) return;
  const fixes = correctionRows(reconResult);
  if (!fixes.length) return;
  const title = `קובץ תיקונים ל-${session.parsedFile.fileName} (בדיקה מול ${reconResult.siteFileName}, ${todayStamp()})`;
  const ws = XLSX.utils.aoa_to_sheet(correctionsSheetRows(fixes, title));
  const wb = XLSX.utils.book_new();
  wb.Workbook = { Views: [{ RTL: true }] };
  XLSX.utils.book_append_sheet(wb, ws, 'גיליון1');
  XLSX.writeFile(wb, `${baseFileName()}_תיקונים_${todayStamp()}.xlsx`);
  log(`נוצר קובץ תיקונים: ${fixes.length} שורות`);
  persistLog();
}

function exportReconcileReport() {
  if (!reconResult) return;
  const wb = XLSX.utils.book_new();
  wb.Workbook = { Views: [{ RTL: true }] };
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(reportSheetRows(reconResult)), 'השוואה');
  if (reconResult.notInFile.length) {
    const rows = reconResult.notInFile.map((s) => ({
      'סידורי': s.serial,
      'ת.ז.': s.idNumber,
      'שם': s.name,
      'פריט': s.item,
      'סכום': s.amount,
      'סטאטוס': s.status,
    }));
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(rows), 'באתר ולא בקובץ');
  }
  XLSX.writeFile(wb, `${baseFileName()}_בדיקת_התאמה_${todayStamp()}.xlsx`);
}

function logFillResult(result, step) {
  if (!result?.ok && result?.error) {
    log(`שגיאת מילוי: ${result.error}`);
  }
  if (result?.insufficientBalance) {
    log(`⚠ היתרה לניצול במקור התקציבי (${result.balance} ₪) קטנה מסכום הבקשה – הבקשה לא נשלחה`);
  }
  if (result?.results?.length) {
    log(`שלב ${step} (${result.stepName || STEP_PAGES[step]}): ${result.filled}/${result.total} שדות`);
    result.results.forEach((r) => {
      if (r.skipped) log(`  ⊘ ${r.label || r.field} – locked: "${r.value}"`);
      else log(`  ${r.ok ? '✓' : '✗'} ${r.label || r.field} = ${r.value ?? ''}${r.reason ? ` (${r.reason})` : ''}`);
    });
  } else if (result?.ok) {
    log(`שלב ${step} הסתיים אך לא הוחזרו פרטי שדות`);
  }
}

/** Updates the on-screen log and the in-memory session.log; call persistLog() to save. */
function log(msg) {
  const el = $('fillLog');
  const ts = new Date().toISOString();
  // Newest line on top. If the operator scrolled down to read, keep what they're reading in
  // place (shift the scroll by the new line's height) instead of letting it jump down; at the
  // top, stay there and show the new line. Adding a text node (not rewriting the whole text)
  // also keeps a text selection intact.
  const atTop = el.scrollTop <= 2;
  const before = el.scrollHeight;
  el.insertBefore(document.createTextNode(`[${new Date(ts).toLocaleTimeString('he-IL')}] ${msg}\n`), el.firstChild);
  if (!atTop) el.scrollTop += el.scrollHeight - before;
  if (session) {
    session.log = session.log || [];
    session.log.unshift({ ts, message: msg });
    // Cap the log so a long batch can't grow it past the storage quota (which would
    // make saveSession fail and drop the log on the next popup open).
    if (session.log.length > 3000) session.log.length = 3000;
  }
}

async function persistLog() {
  if (session) await saveSession(session);
}

init();
