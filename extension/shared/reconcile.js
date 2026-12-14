/**
 * Reconciliation: after a run, compare what the Excel asked for with the request list the
 * site exports ("רשימת הבקשות", CSV/Excel), per ת.ז., and make a corrections file for what's
 * missing. Pure functions - the popup reads the files and renders the report.
 *
 * Matching is by ת.ז. (the export has no date or source to tie a site request to a run), so
 * the site list should cover the same run: requests from an earlier file for the same person
 * show up as excess, and requests for people not in the file are only counted (notInFile).
 */
import { normalizeText, normalizeIdNumber } from './utils.js';
import { COLUMN_MAP, HEADER_ROW, DATA_START_ROW } from './excel-parser.js';

/** Site export header -> field. Headers are matched trimmed (the site pads some with a space). */
const SITE_HEADERS = {
  idNumber: ['מ.זהוי', 'מ.זיהוי', 'מ. זהוי', 'ת.ז.', 'ת.ז', 'תעודת זהות'],
  name: ['שם בית אב'],
  amount: ['סכום', 'סכום סיוע', 'סכום סיוע בש"ח'],
  item: ['פריט'],
  status: ['סטאטוס', 'סטטוס'],
  serial: ['סידורי'],
  recordId: ['מזהה רשומה'],
};

/** A site request with one of these statuses doesn't count (cancelled / rejected). */
const CANCELLED_STATUS = /בוטל|נדח/;

/** Kinds of findings, in the order the report lists them. */
export const RECON_STATUS = {
  MISSING: 'missing', // the site has less than the Excel asked for -> corrections file
  EXCESS: 'excess', // the site has more (a double submit?) -> cancel on the site by hand
  SUBMITTED_MISMATCH: 'submittedMismatch', // the extension sent X, the site holds Y
  ITEM_MISMATCH: 'itemMismatch', // the total matches but the items don't
  RESERVE: 'reserve', // short only by the 1 NIS the budget source keeps - fine
  OK: 'ok',
};

export const RECON_STATUS_LABELS = {
  missing: 'חסר באתר',
  excess: 'עודף באתר',
  submittedMismatch: 'נשלח סכום שונה',
  itemMismatch: 'פריט שונה',
  reserve: 'תקין (₪1 נשאר במקור)',
  ok: 'תקין',
};

const nis = (x) => Math.round(Number(String(x ?? '').replace(/[^\d.-]/g, '')) || 0);
const itemKey = (s) => normalizeText(s);

/**
 * Site export rows (objects keyed by header, as XLSX.utils.sheet_to_json gives them) ->
 * [{ idNumber, name, amount, item, status, serial, recordId, cancelled }]. Rows with no ת.ז.
 * are skipped. Throws (Hebrew) when the ת.ז. or amount column is missing.
 */
export function parseSiteRequests(objects) {
  const list = objects || [];
  const headers = new Set(list.flatMap((o) => Object.keys(o).map(normalizeText)));
  const col = {};
  for (const [field, names] of Object.entries(SITE_HEADERS)) {
    col[field] = names.find((n) => headers.has(n)) || null;
  }
  if (!col.idNumber || !col.amount) {
    throw new Error('זה לא נראה כמו רשימת הבקשות מהאתר: חסרה עמודת מ.זהוי או סכום');
  }
  const get = (o, field) => {
    if (!col[field]) return '';
    const key = Object.keys(o).find((k) => normalizeText(k) === col[field]);
    return key === undefined ? '' : o[key];
  };
  const out = [];
  for (const o of list) {
    const idNumber = normalizeIdNumber(get(o, 'idNumber'));
    if (!idNumber) continue;
    const status = normalizeText(get(o, 'status'));
    out.push({
      idNumber,
      name: normalizeText(get(o, 'name')),
      amount: nis(get(o, 'amount')),
      item: normalizeText(get(o, 'item')),
      status,
      serial: normalizeText(get(o, 'serial')),
      recordId: normalizeText(get(o, 'recordId')),
      cancelled: CANCELLED_STATUS.test(status),
    });
  }
  return { rows: out, hasItems: Boolean(col.item) };
}

/** Name words, for a loose same-person check: order, ' ` " and the vowel letters י/ו don't
 * matter (גולדשטין ~ גולדשטיין, גבאי ~ ג'באי). */
function nameWords(s) {
  return new Set(
    normalizeText(s)
      .replace(/['`"׳״]/g, '')
      .replace(/-/g, ' ')
      .split(' ')
      .filter(Boolean)
      .map((w) => w.replace(/[יו]/g, '') || w)
  );
}

/** True when neither name's words contain the other's (so "נועה בן חיים כהן" ~ "נועה בן חיים"). */
function namesDiffer(a, b) {
  const A = nameWords(a);
  const B = nameWords(b);
  if (!A.size || !B.size) return false;
  const within = (x, y) => [...x].every((w) => y.has(w));
  return !within(A, B) && !within(B, A);
}

/**
 * Compares, per ת.ז., the Excel's amounts with the site's (cancelled site requests left out).
 *
 * @param {Object}   p
 * @param {Array}    p.expected   Excel rows: { idNumber, firstName, lastName, item, amount, excelRow, row }
 *                                `item` is the site's item name where resolved; `row` is the
 *                                parsed row the corrections file copies.
 * @param {Array}    p.site       parseSiteRequests(...).rows
 * @param {boolean}  [p.siteHasItems]  the export has a פריט column (per-item checks)
 * @param {Map}      [p.submitted]     ת.ז. -> amount the extension marked as sent (this file's
 *                                session); omitted = no "sent X, site holds Y" check
 * @returns {{ people: Array, notInFile: Array, summary: Object }}
 *
 * A person is short by the reserve, not missing, when the gap is no more than 1 NIS per site
 * request (each one can have left 1 NIS in its budget source - pipeline allocateSources).
 */
export function reconcile({ expected, site, siteHasItems = true, submitted = null }) {
  const byId = new Map();
  for (const e of expected) {
    const id = normalizeIdNumber(e.idNumber);
    if (!byId.has(id)) byId.set(id, { idNumber: id, excel: [], site: [] });
    byId.get(id).excel.push(e);
  }
  const notInFile = [];
  for (const s of site) {
    if (s.cancelled) continue;
    if (byId.has(s.idNumber)) byId.get(s.idNumber).site.push(s);
    else notInFile.push(s);
  }

  const people = [];
  for (const p of byId.values()) {
    const first = p.excel[0];
    const expectedSum = p.excel.reduce((t, e) => t + nis(e.amount), 0);
    const siteSum = p.site.reduce((t, s) => t + s.amount, 0);
    const diff = siteSum - expectedSum;
    const tolerance = p.site.length; // at most 1 NIS kept back per request
    const excelName = normalizeText(`${first.firstName || ''} ${first.lastName || ''}`);
    const siteName = p.site[0]?.name || '';

    // Per item (when the export has items): what each item is short or over.
    const items = new Map();
    const itemOf = (k) => {
      if (!items.has(k)) items.set(k, { item: k, expected: 0, site: 0, requests: 0, rows: [] });
      return items.get(k);
    };
    for (const e of p.excel) {
      const it = itemOf(siteHasItems ? itemKey(e.item) : '');
      it.expected += nis(e.amount);
      it.rows.push(e);
    }
    for (const s of p.site) {
      const it = itemOf(siteHasItems ? itemKey(s.item) : '');
      it.site += s.amount;
      it.requests += 1;
    }
    const itemGaps = [...items.values()].filter((it) => {
      const gap = it.expected - it.site;
      return gap > it.requests || gap < 0;
    });

    let status = RECON_STATUS.OK;
    let missing = 0;
    if (diff > 0) status = RECON_STATUS.EXCESS;
    else if (-diff > tolerance) {
      status = RECON_STATUS.MISSING;
      missing = -diff;
    } else if (diff < 0) status = RECON_STATUS.RESERVE;
    if ((status === RECON_STATUS.OK || status === RECON_STATUS.RESERVE) && siteHasItems && itemGaps.length) {
      status = RECON_STATUS.ITEM_MISMATCH;
    }

    const sent = submitted?.get(p.idNumber);
    const submittedMismatch = sent != null && sent > 0 && sent !== siteSum;
    if (submittedMismatch && (status === RECON_STATUS.OK || status === RECON_STATUS.RESERVE)) {
      status = RECON_STATUS.SUBMITTED_MISMATCH;
    }

    people.push({
      idNumber: p.idNumber,
      name: excelName,
      siteName,
      nameDiffers: Boolean(siteName) && namesDiffer(excelName, siteName),
      excelRows: p.excel.map((e) => e.excelRow),
      expected: expectedSum,
      site: siteSum,
      diff,
      status,
      missing,
      submitted: sent ?? null,
      submittedMismatch,
      // The site requests most likely doubled: one whose amount is the excess, else all of them.
      suspects:
        status === RECON_STATUS.EXCESS
          ? pickSuspects(p.site, diff)
          : [],
      siteRequests: p.site,
      corrections: missing ? correctionsFor(missing, [...items.values()], first) : [],
      items: [...items.values()].map(({ rows, ...it }) => it),
    });
  }

  const order = Object.values(RECON_STATUS);
  people.sort((a, b) => order.indexOf(a.status) - order.indexOf(b.status) || a.excelRows[0] - b.excelRows[0]);

  const count = (st) => people.filter((p) => p.status === st).length;
  const summary = {
    people: people.length,
    expected: people.reduce((t, p) => t + p.expected, 0),
    site: people.reduce((t, p) => t + p.site, 0),
    missingPeople: count(RECON_STATUS.MISSING),
    missingAmount: people.reduce((t, p) => t + p.missing, 0),
    excessPeople: count(RECON_STATUS.EXCESS),
    excessAmount: people.filter((p) => p.diff > 0).reduce((t, p) => t + p.diff, 0),
    submittedMismatch: people.filter((p) => p.submittedMismatch).length,
    itemMismatch: count(RECON_STATUS.ITEM_MISMATCH),
    reserve: count(RECON_STATUS.RESERVE),
    ok: count(RECON_STATUS.OK),
    namesDiffer: people.filter((p) => p.nameDiffers).length,
    notInFile: notInFile.length,
    notInFileAmount: notInFile.reduce((t, s) => t + s.amount, 0),
    cancelled: site.filter((s) => s.cancelled).length,
  };
  return { people, notInFile, summary };
}

function pickSuspects(siteRequests, excess) {
  const byLatest = [...siteRequests].sort((a, b) => b.serial.localeCompare(a.serial));
  const exact = byLatest.find((s) => s.amount === excess);
  return exact ? [exact] : byLatest;
}

/**
 * How a person's missing amount goes into the corrections file: per item when the items'
 * own gaps add up to it (each on that item's first Excel row), else all of it on the
 * person's first Excel row.
 */
function correctionsFor(missing, items, firstRow) {
  const short = items
    .filter((it) => it.rows.length && it.expected - it.site > 0)
    .map((it) => ({ row: it.rows[0].row || it.rows[0], amount: it.expected - it.site }));
  const total = short.reduce((t, c) => t + c.amount, 0);
  if (short.length && total === missing) return short;
  return [{ row: firstRow.row || firstRow, amount: missing }];
}

/** Every correction of a reconcile() result, in Excel row order. */
export function correctionRows(result) {
  return result.people
    .flatMap((p) => p.corrections)
    .sort((a, b) => (a.row.excelRow || 0) - (b.row.excelRow || 0));
}

/** Header text per Excel column, as in the original files (row 6). */
const COLUMN_HEADERS = {
  A: 'סוג תקציב',
  B: 'שם הרשות',
  C: 'תעודת זהות',
  D: 'בדיקת תז',
  E: 'שם משפחה',
  F: 'שם פרטי',
  G: 'מגדר',
  H: 'מגזר',
  I: 'מצב משפחתי',
  J: 'נפשות',
  K: 'ארץ לידה',
  L: 'תאריך לידה',
  M: 'ניצול שואה',
  N: 'טלפון נייד',
  O: 'רחוב',
  P: 'בנין',
  Q: 'ישוב',
  R: 'פריט',
  S: 'סעיף פריט',
  T: 'סכום סיוע בש"ח',
  U: 'נימוקים לאישור',
  V: 'מספר כרטיס 1',
};

const colIndex = (letter) => letter.charCodeAt(0) - 'A'.charCodeAt(0);

/**
 * The corrections file as rows of cells (XLSX.utils.aoa_to_sheet), in the extension's own
 * Excel layout: headers on row 6, data from row 7, each correction a copy of its Excel row
 * with the missing amount. Loads like any other file.
 *
 * @param {Array<{row: Object, amount: number}>} corrections  correctionRows(...)
 * @param {string} [title]  put in A1
 */
export function correctionsSheetRows(corrections, title = '') {
  const width = Math.max(...Object.keys(COLUMN_HEADERS).map(colIndex)) + 1;
  const blank = () => new Array(width).fill('');
  const aoa = [];
  for (let r = 1; r < HEADER_ROW; r++) aoa.push(blank());
  if (title) aoa[0][0] = title;
  const header = blank();
  for (const [col, text] of Object.entries(COLUMN_HEADERS)) header[colIndex(col)] = text;
  aoa.push(header);
  while (aoa.length < DATA_START_ROW - 1) aoa.push(blank());
  for (const { row, amount } of corrections) {
    const line = blank();
    for (const [col, field] of Object.entries(COLUMN_MAP)) {
      const v = field === 'amount' ? amount : row[field];
      line[colIndex(col)] = v === undefined || v === null ? '' : v;
    }
    aoa.push(line);
  }
  return aoa;
}

/** The report as plain rows (one per person) for an export sheet. */
export function reportSheetRows(result) {
  return result.people.map((p) => ({
    'מצב': RECON_STATUS_LABELS[p.status],
    'ת.ז.': p.idNumber,
    'שם באקסל': p.name,
    'שם באתר': p.siteName,
    'שם שונה': p.nameDiffers ? 'כן' : '',
    'שורות באקסל': p.excelRows.join(', '),
    'סכום באקסל': p.expected,
    'סכום באתר': p.site,
    'הפרש': p.diff,
    'לתיקון': p.missing || '',
    'נשלח ע"י התוסף': p.submitted ?? '',
    'בקשות באתר': p.siteRequests.map((s) => `${s.serial || '?'}: ${s.item ? s.item + ' ' : ''}${s.amount}`).join(' | '),
    'חשודות ככפולות': p.suspects.map((s) => s.serial || s.amount).join(', '),
  }));
}
