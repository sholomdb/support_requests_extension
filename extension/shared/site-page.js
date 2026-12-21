/**
 * Small functions that run INSIDE a FormTitan tab (chrome.scripting.executeScript, world MAIN),
 * used by the multi-city mode. Like ftDirectSubmit they must be fully self-contained: no
 * imports and no references to anything outside their own body, and their arguments must be
 * JSON-serializable.
 *
 * Why a site tab at all: the calls must go out same-origin, exactly like the site's own, and
 * the login's Set-Cookie must land in the browser. Which account the calls act for is decided
 * by the token headers each call carries (one set per city), not by the tab.
 */

/**
 * One HTTP call from the page. `req` = { url, method, headers, body?, form? } - a multipart
 * body is described by `form` ({field: value}) and rebuilt here. Returns { ok, status, text }.
 */
export async function ftPageFetch(req) {
  try {
    if (new URL(req.url).hostname !== 'ifcjil.formtitan.com') return { ok: false, error: 'refusing non-FormTitan URL' };
    const headers = { ...(req.headers || {}) };
    let body = req.body;
    if (req.form && typeof req.form === 'object') {
      const fd = new FormData();
      for (const [k, v] of Object.entries(req.form)) fd.append(k, v == null ? '' : String(v));
      body = fd;
      delete headers['Content-Type'];
      delete headers['content-type'];
    }
    const res = await fetch(req.url, { method: req.method || 'GET', headers, body, credentials: 'include' });
    return { ok: true, status: res.status, text: await res.text() };
  } catch (e) {
    return { ok: false, error: e.message || String(e) };
  }
}

/**
 * The logged-in operator's page values (`svParams` of <script id="__FT__STATIC__">), read from
 * a fresh copy of the home page - so right after a login it is the account that just logged
 * in, whatever this tab itself shows. Returns { ok, svParams } | { ok:false, error }.
 */
export async function ftFetchSvParams(homeUrl) {
  try {
    const res = await fetch(homeUrl, { credentials: 'include', cache: 'no-store' });
    const html = await res.text();
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const tag = doc.getElementById('__FT__STATIC__');
    if (!tag) return { ok: false, error: 'דף הבית של האתר לא כולל את פרטי המשתמש (ייתכן שלא מחובר)' };
    const sv = JSON.parse(tag.textContent || '{}').svParams;
    if (!sv || typeof sv !== 'object') return { ok: false, error: 'לא נמצאו פרטי המשתמש בדף הבית' };
    return { ok: true, svParams: sv };
  } catch (e) {
    return { ok: false, error: e.message || String(e) };
  }
}

/** The svParams of the page this tab shows now (no fetch). */
export function ftCurrentSvParams() {
  try {
    const tag = document.getElementById('__FT__STATIC__');
    return tag ? JSON.parse(tag.textContent || '{}').svParams || null : null;
  } catch (e) {
    return null;
  }
}
