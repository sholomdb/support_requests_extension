/**
 * Parses the site's CATALOG item list - the get/sfmapping response the site loads when a
 * budget is chosen on the item-selection page (data.complex.<guid> = one record per item).
 * Pure (no chrome APIs): used by the side panel's "update catalogs" button and by
 * scripts/import-catalog-response.mjs.
 */

const normalizeText = (v) => String(v ?? '').trim().replace(/\s+/g, ' ');

const first = (values, frag) => {
  const key = Object.keys(values || {}).find((k) => k.includes(frag));
  if (!key) return undefined;
  const v = values[key];
  return Array.isArray(v) ? v[0] : v;
};

// Field fragments inside a CATALOG item record (view:p239#-#p239:s287:<fragment>).
const F_NAME = 'e291:TYPO_TEXT';
const F_BUDGETS = '2614ad92-1375-49d5-a6e4-f3b961f6a291'; // "budgetA;budgetB;…" allowed for the item
const F_PRICE = 'e296:TYPO_TEXT'; // in the record's child: מחיר מירבי

/** Parses a CATALOG response (text or object) into [{ name, price, budgets }]; [] if the
 * response holds no item list. */
export function parseCatalogResponse(text) {
  let json = text;
  if (typeof text === 'string') {
    try {
      json = JSON.parse(text);
    } catch {
      return [];
    }
  }
  const lists = Object.values(json?.data?.complex || {}).filter(Array.isArray);
  const records = lists.find((l) => l.some((r) => first(r?.values, F_NAME) != null)) || [];
  return records.map((r) => {
    const child = Object.values(r?.childrens || {}).flat()[0]?.values || {};
    const raw = first(child, F_PRICE);
    const price = typeof raw === 'number' ? raw : (raw == null || raw === '' ? null : Number(raw));
    return {
      name: normalizeText(first(r?.values, F_NAME)),
      price: Number.isFinite(price) ? price : null,
      budgets: String(first(r?.values, F_BUDGETS) || '').split(';').map(normalizeText).filter(Boolean),
    };
  }).filter((it) => it.name);
}

/** Budget labels are compared without quotes/spaces: the site's item records write של"מ as
 * "שלמ". */
export const budgetKey = (label) => normalizeText(label).replace(/["״'\s]/g, '');

/** The values to try for a budget in the request: the label as the extension shows it, and
 * the site's picklist spelling (של"מ → שלמ) when it differs. */
export function budgetRequestValues(label) {
  const shown = normalizeText(label);
  const plain = shown.replace(/["״]/g, '');
  return plain === shown ? [shown] : [plain, shown];
}

/**
 * Checks a parsed list really is `budgetLabel`'s full catalog and turns it into
 * { name: price }. Returns { ok, items, error }.
 */
export function catalogFromItems(items, budgetLabel) {
  if (!items.length) return { ok: false, error: 'לא התקבלו פריטים' };
  const key = budgetKey(budgetLabel);
  const foreign = items.filter((it) => it.budgets.length && !it.budgets.some((b) => budgetKey(b) === key));
  if (foreign.length) {
    return { ok: false, error: `${foreign.length} פריטים לא שייכים לתקציב (למשל "${foreign[0].name}")` };
  }
  const out = {};
  for (const it of items) {
    if (Object.prototype.hasOwnProperty.call(out, it.name)) {
      return { ok: false, error: `פריט כפול "${it.name}"` };
    }
    out[it.name] = it.price;
  }
  return { ok: true, items: out };
}

/** What changed between two { name: price } catalogs. */
export function diffCatalog(before = {}, after = {}) {
  const added = Object.keys(after).filter((n) => !(n in before));
  const removed = Object.keys(before).filter((n) => !(n in after));
  const priced = Object.keys(after)
    .filter((n) => n in before && before[n] !== after[n])
    .map((n) => ({ name: n, from: before[n], to: after[n] }));
  return { added, removed, priced };
}
