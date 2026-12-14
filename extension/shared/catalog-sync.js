/**
 * Refreshes the per-budget catalogs straight from the site (side panel "📚 עדכן קטלוגים").
 *
 * For each budget it sends the same get/sfmapping item-list read the site sends when a budget
 * is chosen on the item-selection page (the e421 item lookup with an empty search text, so the
 * whole list comes back), parses it (catalog-response.js) and keeps it in
 * chrome.storage.local.siteCatalogs. Those fetched catalogs then override the built-in
 * catalog-data.js lists per budget (setCatalogOverrides) until cleared.
 *
 * `fetchApi(request)` is injected (the side panel proxies through the content script's
 * same-origin API_FETCH), so this module stays unit-testable.
 */
import { BUDGET_LABELS } from './config.js';
import { getFtAuth } from './ft-auth.js';
import { buildItemSearchRequest, isAuthFailure } from './api.js';
import { activeCatalog, setCatalogOverrides } from './catalog-data.js';
import { parseCatalogResponse, catalogFromItems, budgetRequestValues, diffCatalog } from './catalog-response.js';

export const SITE_CATALOGS_KEY = 'siteCatalogs';

/** Reads the stored site catalogs: { budget label: { items, fetchedAt } }. */
export async function getSiteCatalogs() {
  const got = await chrome.storage.local.get(SITE_CATALOGS_KEY);
  return got[SITE_CATALOGS_KEY] || {};
}

/** Applies the stored site catalogs to catalog-data.js. Call once at start-up, before
 * anything reads the catalog. Returns the stored map. */
export async function loadCatalogOverrides() {
  const stored = await getSiteCatalogs();
  setCatalogOverrides(Object.fromEntries(Object.entries(stored).map(([b, v]) => [b, v?.items])));
  return stored;
}

/** Drops the fetched catalogs, back to the built-in lists. */
export async function clearSiteCatalogs() {
  await chrome.storage.local.remove(SITE_CATALOGS_KEY);
  setCatalogOverrides({});
}

const snippet = (text) => String(text || '').replace(/\s+/g, ' ').slice(0, 160);

/**
 * Fetches every budget's catalog from the site. Budgets that come back valid are stored and
 * applied; the others keep their current list. Returns
 * [{ budget, ok, count, diff:{added,removed,priced}, error }].
 * Throws (code 'AUTH') when there is no session or the site rejects it.
 */
export async function refreshCatalogsFromSite({ fetchApi, auth = null, budgets = Object.values(BUDGET_LABELS), now = () => new Date().toISOString() }) {
  auth = auth || (await getFtAuth());
  if (!auth?.headers || !Object.keys(auth.headers).length) {
    const e = new Error('אין חיבור לאתר – לחץ קודם על "🔑 התחבר"');
    e.code = 'AUTH';
    throw e;
  }

  const results = [];
  const fetched = {};
  for (const budget of budgets) {
    const before = activeCatalog()[budget] || {};
    let error = '';
    let catalog = null;
    for (const value of budgetRequestValues(budget)) {
      const res = await fetchApi(await buildItemSearchRequest('', value, { auth }));
      if (!res?.ok) {
        error = res?.error || `status ${res?.status}`;
        continue;
      }
      if (isAuthFailure(res.status, res.text)) {
        const e = new Error('הסשן באתר פג – לחץ על "🔑 התחבר" ונסה שוב');
        e.code = 'AUTH';
        throw e;
      }
      const check = catalogFromItems(parseCatalogResponse(res.text), budget);
      if (check.ok) {
        catalog = check.items;
        break;
      }
      error = `${check.error} (תשובה: ${snippet(res.text)})`;
    }
    if (catalog) {
      fetched[budget] = { items: catalog, fetchedAt: now() };
      results.push({ budget, ok: true, count: Object.keys(catalog).length, diff: diffCatalog(before, catalog) });
    } else {
      results.push({ budget, ok: false, error });
    }
  }

  if (Object.keys(fetched).length) {
    const stored = { ...(await getSiteCatalogs()), ...fetched };
    await chrome.storage.local.set({ [SITE_CATALOGS_KEY]: stored });
    await loadCatalogOverrides();
  }
  return results;
}

/** One log line per budget, for the side panel log. */
export function describeRefreshResult(r) {
  if (!r.ok) return `✗ ${r.budget}: לא עודכן – ${r.error}`;
  const { added, removed, priced } = r.diff;
  if (!added.length && !removed.length && !priced.length) return `✓ ${r.budget}: ${r.count} פריטים – ללא שינוי`;
  const parts = [];
  if (added.length) parts.push(`נוספו: ${added.join(', ')}`);
  if (removed.length) parts.push(`הוסרו: ${removed.join(', ')}`);
  if (priced.length) parts.push(`מחיר: ${priced.map((p) => `${p.name} ${p.from ?? 'ללא'}→${p.to ?? 'ללא'}`).join(', ')}`);
  return `✓ ${r.budget}: ${r.count} פריטים – ${parts.join(' | ')}`;
}
