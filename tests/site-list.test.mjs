import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { listRewrite, rewriteBody, isListCall, fromDateOf, elemUIDOf, parseListResponse, LIST_CALL, SEARCH_BUTTON } from '../extension/shared/site-list.js';
import { parseSiteRequests } from '../extension/shared/reconcile.js';

const T = 'PowerTableWidget:e2268#-#p2253:e2268:';
const col = (guid, values) => [T + guid, values];

/** A list response shaped like the site's (one array per column), with made-up people. */
function response({ total = 2, drop = [] } = {}) {
  const data = Object.fromEntries(
    [
      col('faa826c6-015d-4d67-a36d-c3d498b36662', ['200000007', '000123456']),
      col('e44412f6-2b51-4aae-aae7-1b029fd5650f', ['ראובן לוי', 'שמעון מזרחי']),
      col('de39dd00-dafa-4c5c-b284-6b6fd72dec3c', ['מיטה', 'מזון (סופר,מכולת,ספק מזון)']),
      col('9d460afa-b0d4-4329-a4a1-fd5922a00cc6', ['1000', '499']),
      col('71966f8b-1dcf-4a41-950b-3c370bcad7ad', ['ממתינה לאישור', 'בקשה בוטלה']),
      col('71966f8b-1dcf-4a41-950b-3c370bcad7ad-tooltip', ['ממתינה לאישור', 'בקשה בוטלה']),
      col('e794117d-0d23-4470-a529-8f05cdf57eb5', ['Z2', 'Z1']),
      col('46869e5d-a304-4f04-95e7-95366aa89929', ['a1aX1', 'a1aX2']),
      ['value', ['a1aX1', 'a1aX2']],
      [LIST_CALL.totalRowsKey, String(total)],
    ].filter(([k]) => !drop.some((d) => k.includes(d)))
  );
  return JSON.stringify({ status: 'success', data, messages: {} });
}

const requestBody = (date) =>
  JSON.stringify({
    data: {
      list: {
        a: { 'param#-#ec14481b-095b-44b8-875c-69e87aa34b2f': 'acct', [LIST_CALL.fromDateField]: date, 'view:p2253#-#p2253:e2260': '' },
        b: { [LIST_CALL.fromDateField]: date, 'param#-#1d178cbe-8344-4c93-8eeb-35d2c45809fc': 'city' },
      },
      ruleUID: null,
      elemUID: 'e2261',
      guid: null,
    },
  });

describe('site-list', () => {
  test('the list response becomes rows the site-export parser reads', () => {
    const { rows, total } = parseListResponse(response());
    assert.equal(total, 2);
    const site = parseSiteRequests(rows);
    assert.equal(site.hasItems, true);
    assert.deepEqual(
      site.rows.map((r) => [r.idNumber, r.name, r.item, r.amount, r.serial, r.cancelled]),
      [
        ['200000007', 'ראובן לוי', 'מיטה', 1000, 'Z2', false],
        ['000123456', 'שמעון מזרחי', 'מזון (סופר,מכולת,ספק מזון)', 499, 'Z1', true],
      ]
    );
  });

  test('a partial list reports the site\'s own total', () => {
    assert.equal(parseListResponse(response({ total: 900 })).total, 900);
  });

  test('a changed form (no ת.ז. column) is reported, not read wrong', () => {
    assert.throws(() => parseListResponse(response({ drop: ['faa826c6'] })), /השתנה/);
    assert.throws(() => parseListResponse('<html>'), /אינה תקינה/);
  });

  test('the from-date rewrite touches only the list call, in every row that has the field', () => {
    const body = requestBody('2026-12-11');
    const out = rewriteBody(body, listRewrite('2026-12-13'));
    const rows = Object.values(JSON.parse(out).data.list);
    assert.deepEqual(rows.map((r) => r[LIST_CALL.fromDateField]), ['2026-12-13', '2026-12-13']);
    assert.equal(rows[0]['param#-#ec14481b-095b-44b8-875c-69e87aa34b2f'], 'acct'); // the rest unchanged
    assert.equal(fromDateOf(out), '2026-12-13');
    const other = JSON.stringify({ data: { list: { a: { [LIST_CALL.fromDateField]: 'x' } }, elemUID: 'e424' } });
    assert.equal(rewriteBody(other, listRewrite('2026-12-13')), other);
    assert.equal(rewriteBody('FormData:\nelemUID=e2261', listRewrite('2026-12-13')), 'FormData:\nelemUID=e2261');
  });

  test('isListCall picks the e2261 call that succeeded', () => {
    assert.equal(isListCall({ requestBody: requestBody('2026-12-11'), status: 200 }), true);
    assert.equal(isListCall({ requestBody: requestBody('2026-12-11'), status: 500 }), false);
    assert.equal(isListCall({ requestBody: '{"data":{"elemUID":"e424"}}', status: 200 }), false);
  });

  test('elemUIDOf names a call for the failure log (JSON or multipart body)', () => {
    assert.equal(elemUIDOf(requestBody('2026-12-11')), 'e2261');
    assert.equal(elemUIDOf('FormData:\nelemUID=e238\nstate={}'), 'e238');
    assert.equal(elemUIDOf(''), '');
    assert.equal(SEARCH_BUTTON, `#${LIST_CALL.elemUID}`); // the list call is named after its button
  });

  test('the page copy of rewriteBody in list-recorder.js matches this one', async () => {
    const { readFileSync } = await import('node:fs');
    const src = readFileSync(new URL('../extension/content/list-recorder.js', import.meta.url), 'utf8');
    assert.match(src, /for \(const \[k, v\] of Object\.entries\(rewrite\.set \|\| \{\}\)\) if \(k in row\) row\[k\] = v;/);
    assert.match(src, /data\.elemUID !== rewrite\.elemUID/);
  });
});
