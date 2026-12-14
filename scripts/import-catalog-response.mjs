/**
 * Rewrites one budget's catalog file (extension/catalogs/קטלוג <budget>.txt) from a FormTitan
 * CATALOG response, then regenerates extension/shared/catalog-data.js.
 *
 * How to get the response: on the site, open a new request, reach the item-selection step
 * (CATALOG), open DevTools → Network (filter "sfmapping"), choose the budget, and save the
 * Response of the get/sfmapping call that lists the items (it starts with
 * {"status":"success","data":{"complex":{...}}}) to a file.
 *
 * Run from the repo root, once per budget:
 *   node scripts/import-catalog-response.mjs "<budget>" <response-file> [<budget> <file> ...]
 * <budget> is the file-name form used in extension/catalogs, e.g. "אזרחים ותיקים", "שלמ".
 */
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CAT_DIR = path.join(ROOT, 'extension/catalogs');

const normalizeText = (v) => String(v ?? '').trim().replace(/\s+/g, ' ');
const first = (values, frag) => {
  const key = Object.keys(values || {}).find((k) => k.includes(frag));
  return key ? values[key]?.[0] : undefined;
};

// Field fragments inside a CATALOG item record (view:p239#-#p239:s287:<fragment>).
const F_NAME = 'e291:TYPO_TEXT';
const F_BUDGETS = '2614ad92-1375-49d5-a6e4-f3b961f6a291'; // "budgetA;budgetB;…" allowed for the item
const F_PRICE = 'e296:TYPO_TEXT'; // in the record's child: מחיר מירבי

/** Parses a CATALOG response into [{ name, price, budgets }]. Exported for tests. */
export function parseCatalogResponse(text) {
  const json = typeof text === 'string' ? JSON.parse(text) : text;
  const lists = Object.values(json?.data?.complex || {}).filter(Array.isArray);
  const records = lists.find((l) => l.some((r) => first(r?.values, F_NAME) != null)) || [];
  return records.map((r) => {
    const child = Object.values(r.childrens || {}).flat()[0]?.values || {};
    const price = first(child, F_PRICE);
    return {
      name: normalizeText(first(r.values, F_NAME)),
      price: typeof price === 'number' ? price : (price == null || price === '' ? null : Number(price)),
      budgets: String(first(r.values, F_BUDGETS) || '').split(';').map(normalizeText).filter(Boolean),
    };
  }).filter((it) => it.name);
}

/** Renders items in the extension/catalogs .txt format (name, price line, blank line). */
export function renderCatalogTxt(items) {
  const sorted = [...items].sort((a, b) => a.name.localeCompare(b.name, 'he'));
  return sorted.map(({ name, price }) => (price == null
    ? `${name}\nמחיר מירבי ללא הגבלה\n`
    : `${name}\nמחיר מירבי ${price.toLocaleString('en-US')} בש"ח\n`)).join('\n');
}

function importOne(budget, file) {
  const items = parseCatalogResponse(readFileSync(file, 'utf8'));
  if (!items.length) throw new Error(`${file}: no catalog items found in the response`);
  const foreign = items.filter((it) => it.budgets.length && !it.budgets.includes(budget));
  if (foreign.length) {
    throw new Error(`${file}: ${foreign.length} items are not allowed for "${budget}" `
      + `(e.g. "${foreign[0].name}": ${foreign[0].budgets.join(', ')}) - wrong budget for this file?`);
  }
  const names = new Set();
  for (const it of items) {
    if (names.has(it.name)) throw new Error(`${file}: duplicate item "${it.name}"`);
    names.add(it.name);
  }
  const target = path.join(CAT_DIR, `קטלוג ${budget}.txt`);
  if (!existsSync(target)) throw new Error(`no catalog file for budget "${budget}": ${target}`);
  writeFileSync(target, renderCatalogTxt(items));
  console.log(`${budget}: ${items.length} items → ${path.relative(ROOT, target)}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (!args.length || args.length % 2) {
    console.error('usage: node scripts/import-catalog-response.mjs "<budget>" <response-file> [...]');
    process.exit(1);
  }
  for (let i = 0; i < args.length; i += 2) importOne(args[i], args[i + 1]);
  execFileSync(process.execPath, [path.join(ROOT, 'scripts/gen-catalog-data.mjs')], { stdio: 'inherit' });
}
