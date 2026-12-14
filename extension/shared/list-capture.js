/**
 * "🎙 למד את רשימת הבקשות": picks, out of the site calls the recorder kept
 * (content/list-recorder.js), the ones that returned the request list, and packs them into
 * the file the operator sends once - so the list can later be read straight from the site.
 *
 * A call is the list when its response holds ת.ז. numbers of the loaded file, or the list's
 * status texts ("ממתינה לאישור" etc.). Only URL, request body and response body are kept,
 * never headers; long hex strings (the shape of the session tokens) are blanked anyway.
 */
import { normalizeIdNumber } from './utils.js';

/** Status texts that appear only in the request list. */
const LIST_STATUS = /ממתינה לאישור|בקשה בוטלה|בקשה אושרה|אושרה|נדחתה/g;

/** At least this many of the file's ת.ז. in a response make it the list. */
const MIN_ID_MATCHES = 3;

/** Each ת.ז. as the site may write it: 9 digits, or without the leading zeros. */
export function idForms(idNumbers) {
  const forms = new Set();
  for (const raw of idNumbers || []) {
    const id = normalizeIdNumber(raw);
    if (!id) continue;
    forms.add(id);
    forms.add(id.replace(/^0+/, ''));
  }
  forms.delete('');
  return forms;
}

/** How strongly a recorded call looks like the request list. */
export function scoreCapture(entry, idSet) {
  const text = String(entry?.responseBody || '');
  const numbers = new Set(text.match(/(?<![\d.])\d{5,9}(?![\d.])/g) || []);
  let idMatches = 0;
  for (const n of numbers) if (idSet.has(n)) idMatches += 1;
  const statusHits = (text.match(LIST_STATUS) || []).length;
  return { idMatches, statusHits, isList: idMatches >= MIN_ID_MATCHES || statusHits >= 2 };
}

/** Same call twice (the page re-polls, or two frames see it) - keep one. */
function captureKey(e) {
  return `${e.method} ${e.url}\n${e.requestBody}\n${e.responseBody.length}:${e.responseBody.slice(0, 200)}`;
}

/** Keeps the list calls out of a batch of recorded calls, adding a score; skips ones already seen. */
export function pickListCalls(entries, idSet, seen = new Set()) {
  const out = [];
  for (const e of entries || []) {
    if (!e || typeof e.responseBody !== 'string') continue;
    const score = scoreCapture(e, idSet);
    if (!score.isList) continue;
    const key = captureKey(e);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ ...e, ...score });
  }
  return out;
}

/** Blanks long hex strings (session tokens are ~700 hex chars) in a body. */
export function redactTokens(text) {
  return String(text ?? '').replace(/[0-9a-f]{200,}/gi, '[token]');
}

/**
 * The file the operator sends: the list calls in the order they happened, plus the pages
 * they came from. No headers anywhere.
 */
export function buildCaptureFile(calls, { extensionVersion = '', fileName = '' } = {}) {
  return {
    kind: 'ft-request-list-capture',
    version: 1,
    capturedAt: new Date().toISOString(),
    extensionVersion,
    loadedFile: fileName,
    pages: [...new Set(calls.map((c) => c.page))],
    calls: calls.map((c) => ({
      ts: c.ts,
      page: c.page,
      via: c.via,
      method: c.method,
      url: c.url,
      status: c.status,
      contentType: c.contentType,
      idMatches: c.idMatches,
      statusHits: c.statusHits,
      requestBody: redactTokens(c.requestBody),
      responseBody: redactTokens(c.responseBody),
    })),
  };
}
