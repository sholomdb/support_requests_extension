import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { installChromeStub } from './helpers/chrome-stub.mjs';

installChromeStub();
const { refreshCatalogsFromSite, loadCatalogOverrides, clearSiteCatalogs, describeRefreshResult, SITE_CATALOGS_KEY } =
  await import('../extension/shared/catalog-sync.js');
const { CATALOG, budgetHasItem, catalogMaxPrice, catalogItemNames, setCatalogOverrides } =
  await import('../extension/shared/catalog-data.js');
const { HARDCODED_SUGGESTIONS, MAP_TYPES } = await import('../extension/shared/mappings.js');
const { parseCatalogResponse, catalogFromItems, budgetRequestValues, diffCatalog, compareSiteCards } =
  await import('../extension/shared/catalog-response.js');

const AUTH = { headers: { kbgr8jmwl3r1ffbw3nilg: 'a'.repeat(60) } };
const P = 'view:p239#-#p239:s287:';
const record = (name, budgets, price) => ({
  values: {
    [`${P}a10e5c5c-cb76-4d2f-923f-b7e6dc3c35a5`]: ['a10N2000003sMY5IAM'],
    [`${P}2614ad92-1375-49d5-a6e4-f3b961f6a291`]: [budgets],
    [`${P}e291:TYPO_TEXT`]: [name],
  },
  childrens: { x: [{ values: { [`${P}e296:TYPO_TEXT`]: [price] } }] },
});
const listResponse = (records) => JSON.stringify({ status: 'success', data: { complex: { g: records } } });

/** A fake site: answers the item-list read with `lists[budget value sent]`. */
function fakeSite(lists) {
  const sent = [];
  const fetchApi = async (req) => {
    const body = JSON.parse(req.body);
    const row = Object.values(body.data.list)[0];
    const budget = row['view:p239#-#p239:e687:ftListValue'];
    sent.push({ budget, elemUID: body.data.elemUID, rowKey: Object.keys(body.data.list)[0], child: Object.values(row.childrens.list)[0] });
    const recs = lists[budget];
    return { ok: true, status: 200, text: recs ? listResponse(recs) : JSON.stringify({ status: 'success', data: {} }) };
  };
  return { fetchApi, sent };
}

describe('catalog-response', () => {
  test('parses name, price and allowed budgets', () => {
    const items = parseCatalogResponse(listResponse([record(' מצעים  ומגבות ', 'שלמ;אזרחים ותיקים', 1500), record('x', 'שלמ', null)]));
    assert.deepEqual(items, [
      { name: 'מצעים ומגבות', price: 1500, budgets: ['שלמ', 'אזרחים ותיקים'] },
      { name: 'x', price: null, budgets: ['שלמ'] },
    ]);
    assert.deepEqual(parseCatalogResponse('not json'), []);
  });

  test('של"מ is matched against the site spelling שלמ, and tried both ways', () => {
    assert.deepEqual(budgetRequestValues('של"מ'), ['שלמ', 'של"מ']);
    assert.deepEqual(budgetRequestValues('ניצולי שואה'), ['ניצולי שואה']);
    assert.ok(catalogFromItems([{ name: 'a', price: 1, budgets: ['שלמ'] }], 'של"מ').ok);
  });

  test('rejects a list that belongs to another budget, or is empty', () => {
    assert.equal(catalogFromItems([{ name: 'a', price: 1, budgets: ['שלמ'] }], 'ניצולי שואה').ok, false);
    assert.equal(catalogFromItems([], 'ניצולי שואה').ok, false);
  });

  test('diffCatalog lists added, removed and re-priced items', () => {
    assert.deepEqual(diffCatalog({ a: 1, b: 2, c: 3 }, { a: 1, b: 5, d: 4 }), {
      added: ['d'], removed: ['c'], priced: [{ name: 'b', from: 2, to: 5 }],
    });
  });
});

describe('refreshCatalogsFromSite', () => {
  beforeEach(async () => {
    installChromeStub();
    setCatalogOverrides({});
  });

  test('stores each fetched budget and makes it the catalog in use', async () => {
    const { fetchApi, sent } = fakeSite({
      'ניצולי שואה': [record('פריט חדש', 'ניצולי שואה', 700), record('מקרר', 'ניצולי שואה;אזרחים ותיקים', 4000)],
      'שלמ': [record('פריט של שלמ', 'שלמ', 900)],
    });
    const results = await refreshCatalogsFromSite({ fetchApi, auth: AUTH, budgets: ['ניצולי שואה', 'של"מ', 'אזרחים ותיקים'], now: () => 'T' });

    // the exact request the site sends when a budget is chosen
    assert.deepEqual(sent[0], {
      budget: 'ניצולי שואה',
      elemUID: '5426e44a-2b95-4ea1-81af-b18886d16e6f',
      rowKey: '0a9e856c-065f-414d-86c9-5061e5034be7',
      child: { 'param#-#fb183616-3946-40fb-a13b-326aa080fd42': 'ניצולי שואה', 'param#-#cd46524a-afc9-4827-a5f5-e19840dddf42': 'true' },
    });
    assert.equal(sent[1].budget, 'שלמ', 'של"מ is sent in the site spelling first');
    assert.deepEqual(results.map((r) => [r.budget, r.ok]), [['ניצולי שואה', true], ['של"מ', true], ['אזרחים ותיקים', false]]);
    assert.ok(results[0].diff.added.includes('פריט חדש'));

    assert.equal(catalogMaxPrice('ניצולי שואה', 'פריט חדש'), 700);
    assert.equal(budgetHasItem('ניצולי שואה', 'הדברה'), false, 'the fetched list replaces the built-in one');
    assert.equal(catalogMaxPrice('של"מ', 'פריט של שלמ'), 900);
    assert.equal(budgetHasItem('אזרחים ותיקים', 'הדברה'), true, 'a failed budget keeps its built-in list');
    assert.ok(catalogItemNames().includes('פריט חדש'));
    assert.ok(HARDCODED_SUGGESTIONS[MAP_TYPES.item].includes('פריט חדש'), 'item picklist follows the fetched catalog');

    const stored = (await chrome.storage.local.get(SITE_CATALOGS_KEY))[SITE_CATALOGS_KEY];
    assert.deepEqual(stored['ניצולי שואה'], { items: { 'פריט חדש': 700, 'מקרר': 4000 }, fetchedAt: 'T' });

    // a fresh start-up applies what was stored
    setCatalogOverrides({});
    assert.equal(budgetHasItem('ניצולי שואה', 'פריט חדש'), false);
    await loadCatalogOverrides();
    assert.equal(budgetHasItem('ניצולי שואה', 'פריט חדש'), true);

    await clearSiteCatalogs();
    assert.equal(budgetHasItem('ניצולי שואה', 'פריט חדש'), false);
    assert.equal(budgetHasItem('ניצולי שואה', 'הדברה'), Boolean(CATALOG['ניצולי שואה']['הדברה']));
  });

  test('needs a login session', async () => {
    await assert.rejects(refreshCatalogsFromSite({ fetchApi: async () => ({}), auth: { headers: {} } }), { code: 'AUTH' });
  });

  test('stops with AUTH when the site rejects the session', async () => {
    const fetchApi = async () => ({ ok: true, status: 401, text: '' });
    await assert.rejects(refreshCatalogsFromSite({ fetchApi, auth: AUTH }), { code: 'AUTH' });
  });

  test('describeRefreshResult summarises changes', () => {
    assert.match(describeRefreshResult({ budget: 'b', ok: true, count: 2, diff: { added: ['x'], removed: [], priced: [{ name: 'y', from: 1, to: 2 }] } }), /נוספו: x \| מחיר: y 1→2/);
    assert.match(describeRefreshResult({ budget: 'b', ok: false, error: 'e' }), /לא עודכן – e/);
  });
});

describe('compareSiteCards', () => {
  const local = { a: 100, b: 200, c: 300, d: null };

  test('reports items on the site that the catalog lacks, and price differences', () => {
    const r = compareSiteCards([{ name: 'a', price: 100 }, { name: 'b', price: 250 }, { name: 'c', price: 300 }, { name: 'חדש', price: 50 }, { name: 'd', price: 10 }], local);
    assert.equal(r.reliable, true);
    assert.equal(r.stale, true);
    assert.deepEqual(r.missing, ['חדש']);
    assert.deepEqual(r.priced, [{ name: 'b', site: 250, local: 200 }]);
  });

  test('up to date when every shown card matches', () => {
    const r = compareSiteCards([{ name: 'a', price: 100 }, { name: 'b', price: 200 }, { name: 'c', price: null }], local);
    assert.equal(r.stale, false);
  });

  test('stays quiet when the page was not read properly', () => {
    const r = compareSiteCards([{ name: 'צרכים רפואיים', price: 1 }, { name: 'x', price: 2 }, { name: 'a', price: 100 }], local);
    assert.equal(r.reliable, false);
    assert.equal(r.stale, false);
  });
});

describe('buildCatalogListRequest', () => {
  test('matches the request the site sends when a budget is chosen', async () => {
    const { buildCatalogListRequest } = await import('../extension/shared/api.js');
    const req = await buildCatalogListRequest('שלמ', { auth: AUTH });
    assert.equal(req.url, 'https://ifcjil.formtitan.com/webprojects/get/sfmapping');
    assert.equal(req.headers.kbgr8jmwl3r1ffbw3nilg, AUTH.headers.kbgr8jmwl3r1ffbw3nilg);
    assert.deepEqual(JSON.parse(req.body), {
      data: {
        list: {
          '0a9e856c-065f-414d-86c9-5061e5034be7': {
            'view:p239#-#p239:e687:ftListValue': 'שלמ',
            childrens: { list: { '81aa73d3-bf78-4fff-813b-91bf9463400f': {
              'param#-#fb183616-3946-40fb-a13b-326aa080fd42': 'שלמ',
              'param#-#cd46524a-afc9-4827-a5f5-e19840dddf42': 'true',
            } } },
          },
        },
        ruleUID: null,
        elemUID: '5426e44a-2b95-4ea1-81af-b18886d16e6f',
        guid: null,
      },
    });
  });
});
