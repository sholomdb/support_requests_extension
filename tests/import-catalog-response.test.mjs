import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseCatalogResponse, renderCatalogTxt } from '../scripts/import-catalog-response.mjs';

const P = 'view:p239#-#p239:s287:';
const record = (name, budgets, price) => ({
  values: {
    [`${P}a10e5c5c-cb76-4d2f-923f-b7e6dc3c35a5`]: ['a10N2000003sMY5IAM'],
    [`${P}2614ad92-1375-49d5-a6e4-f3b961f6a291`]: [budgets],
    [`${P}e291:TYPO_TEXT`]: [name],
  },
  childrens: { x: [{ values: { [`${P}e296:TYPO_TEXT`]: [price], [`${P}e1484`]: ['a3kN20000005ThJIAU'] } }] },
});
const response = JSON.stringify({
  status: 'success',
  data: { complex: { list: [
    record('  מוצרי טקסטיל -  מצעים, מגבות ', 'שלמ;נפגעי אלימות במשפחה', 1500),
    record('אבחון פסיכולוגי', 'שלמ', 5000),
    record('לינת חירום', 'שלמ', null),
  ] } },
});

test('parseCatalogResponse reads name, price and allowed budgets', () => {
  assert.deepEqual(parseCatalogResponse(response), [
    { name: 'מוצרי טקסטיל - מצעים, מגבות', price: 1500, budgets: ['שלמ', 'נפגעי אלימות במשפחה'] },
    { name: 'אבחון פסיכולוגי', price: 5000, budgets: ['שלמ'] },
    { name: 'לינת חירום', price: null, budgets: ['שלמ'] },
  ]);
});

test('renderCatalogTxt sorts and formats prices like the catalog files', () => {
  assert.equal(renderCatalogTxt(parseCatalogResponse(response)),
    'אבחון פסיכולוגי\nמחיר מירבי 5,000 בש"ח\n\n'
    + 'לינת חירום\nמחיר מירבי ללא הגבלה\n\n'
    + 'מוצרי טקסטיל - מצעים, מגבות\nמחיר מירבי 1,500 בש"ח\n');
});
