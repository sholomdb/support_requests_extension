/**
 * "📥 בדיקת התאמה מול האתר": reads the request list straight from the site.
 *
 * The list is the site's "Aid_list" page: its search button (e2261) sends one get/sfmapping
 * call (elemUID e2261) whose response is the PowerTable e2268, one array per column - the page
 * sends nothing until the button is clicked. The side panel opens that page in the site tab
 * with the recorder hook (content/list-recorder.js) armed, clicks search, lets the page send
 * its own call - with its own login - and takes the response. The hook also
 * sets the call's "from date" filter (e2273) to the run's first day, so only the run's
 * requests come back. Ids below are from the recorded call (stable form-design GUIDs, like
 * api.js BIND); if the site's form changes, parseListResponse says so.
 */

export const AID_LIST_URL = 'https://ifcjil.formtitan.com/ftproject/ifcjaid/Aid_list';

const TABLE = 'PowerTableWidget:e2268#-#p2253:e2268';

/** The list page's "הצגת הבקשות" button (the element the list call is named after), and its
 * text - found by text if the id doesn't match. */
export const SEARCH_BUTTON = '#e2261';
export const SEARCH_BUTTON_TEXT = 'הצגת הבקשות';

export const LIST_CALL = {
  elemUID: 'e2261',
  fromDateField: 'view:p2253#-#p2253:e2273',
  totalRowsKey: 'formWidget:e2268#-#p2253:e2268-totalRows',
};

/** Column GUIDs -> the site export's header names (so reconcile.parseSiteRequests reads both). */
const COLUMNS = {
  'faa826c6-015d-4d67-a36d-c3d498b36662': 'מ.זהוי',
  'e44412f6-2b51-4aae-aae7-1b029fd5650f': 'שם בית אב',
  'de39dd00-dafa-4c5c-b284-6b6fd72dec3c': 'פריט',
  '9d460afa-b0d4-4329-a4a1-fd5922a00cc6': 'סכום',
  '71966f8b-1dcf-4a41-950b-3c370bcad7ad': 'סטאטוס',
  'e794117d-0d23-4470-a529-8f05cdf57eb5': 'סידורי',
  '46869e5d-a304-4f04-95e7-95366aa89929': 'מזהה רשומה',
};
const REQUIRED = ['מ.זהוי', 'סכום'];

/** The hook's instruction for the list call: put `fromDate` (YYYY-MM-DD) in its date filter. */
export function listRewrite(fromDate) {
  return { elemUID: LIST_CALL.elemUID, set: { [LIST_CALL.fromDateField]: fromDate } };
}

/**
 * Applies a listRewrite() to a get/sfmapping request body: the field is set in every row of
 * data.list that has it, only when data.elemUID matches. Anything else comes back unchanged.
 * (content/list-recorder.js carries a copy - it runs in the page and can't import.)
 */
export function rewriteBody(body, rewrite) {
  if (!rewrite || typeof body !== 'string' || !body.includes(`"${rewrite.elemUID}"`)) return body;
  let json;
  try {
    json = JSON.parse(body);
  } catch (e) {
    return body;
  }
  const data = json?.data;
  if (!data || data.elemUID !== rewrite.elemUID || !data.list) return body;
  for (const row of Object.values(data.list)) {
    if (!row || typeof row !== 'object') continue;
    for (const [k, v] of Object.entries(rewrite.set)) if (k in row) row[k] = v;
  }
  return JSON.stringify(json);
}

/** True for the recorded call that loads the list. */
export function isListCall(entry) {
  return Boolean(entry) && /"elemUID"\s*:\s*"e2261"/.test(entry.requestBody || '') && entry.status === 200;
}

/** The elemUID a recorded site call was sent for ('' if none) - for the failure log. */
export function elemUIDOf(requestBody) {
  const m = /"elemUID"\s*:\s*"([^"]+)"/.exec(String(requestBody || '')) || /(?:^|\n)elemUID=([^\n]+)/.exec(String(requestBody || ''));
  return m ? m[1] : '';
}

/** The "from date" a list call was sent with ('' if none). */
export function fromDateOf(requestBody) {
  try {
    const rows = Object.values(JSON.parse(requestBody)?.data?.list || {});
    return rows.map((r) => r?.[LIST_CALL.fromDateField]).find((v) => typeof v === 'string') || '';
  } catch (e) {
    return '';
  }
}

/**
 * The list call's response -> { rows, total }: rows keyed by the site export's header names
 * (feed them to reconcile.parseSiteRequests), total = the table's own row count (more than
 * rows.length means the site sent only part of the list).
 */
export function parseListResponse(text) {
  let json;
  try {
    json = JSON.parse(text);
  } catch (e) {
    throw new Error('תשובת האתר לרשימת הבקשות אינה תקינה');
  }
  const data = json?.data || {};
  const cols = {};
  for (const [guid, header] of Object.entries(COLUMNS)) {
    const v = data[`${TABLE}:${guid}`];
    if (Array.isArray(v)) cols[header] = v;
  }
  const missing = REQUIRED.filter((h) => !cols[h]);
  if (missing.length) {
    throw new Error(`מבנה רשימת הבקשות באתר השתנה (חסר: ${missing.join(', ')}) – יש לעדכן את התוסף`);
  }
  const n = Math.max(...Object.values(cols).map((v) => v.length));
  const rows = [];
  for (let i = 0; i < n; i++) {
    const row = {};
    for (const [header, values] of Object.entries(cols)) row[header] = values[i] ?? '';
    rows.push(row);
  }
  const total = Number(data[LIST_CALL.totalRowsKey]);
  return { rows, total: Number.isFinite(total) ? total : rows.length };
}

/**
 * The list call, sent again for another city: `template` is a list call the site page itself
 * sent once ({ body, svParams } - the body and the page's own values at that time). Every
 * value in the body that was one of the page's values (the account id, the operator…) is
 * swapped for the same value of `citySv`, and the from-date is set. So the call reads the
 * list of the city whose values (and tokens) it carries. Returns the new body text.
 */
export function buildListReplay(template, { fromDate, citySv = {} }) {
  const json = JSON.parse(template.body);
  const data = json?.data;
  if (!data?.list) throw new Error('תבנית קריאת הרשימה אינה תקינה');
  const swap = new Map();
  for (const [k, v] of Object.entries(template.svParams || {})) {
    if (typeof v === 'string' && v && citySv[k] != null && citySv[k] !== v) swap.set(v, String(citySv[k]));
  }
  for (const row of Object.values(data.list)) {
    if (!row || typeof row !== 'object') continue;
    for (const [k, v] of Object.entries(row)) {
      if (k === LIST_CALL.fromDateField) row[k] = fromDate;
      else if (typeof v === 'string' && swap.has(v)) row[k] = swap.get(v);
    }
  }
  data.elemUID = LIST_CALL.elemUID;
  return JSON.stringify(json);
}
