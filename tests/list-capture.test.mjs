import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { idForms, scoreCapture, pickListCalls, redactTokens, buildCaptureFile } from '../extension/shared/list-capture.js';

const call = (responseBody, extra = {}) => ({
  ts: '2026-12-14T10:00:00Z',
  page: 'https://ifcjil.formtitan.com/ftproject/ifcjaid/IFCJAIDHOME',
  via: 'fetch',
  method: 'POST',
  url: 'https://ifcjil.formtitan.com/webprojects/get/sfmapping',
  status: 200,
  contentType: 'application/json',
  requestBody: '{"data":{"elemUID":"e900"}}',
  responseBody,
  ...extra,
});

// Made-up ת.ז. numbers.
const IDS = ['000123456', '200000007', '500000000', '600000008'];

describe('list-capture', () => {
  test('idForms holds each ת.ז. with and without its leading zeros', () => {
    const f = idForms(['123456', '200000007', '']);
    assert.ok(f.has('000123456') && f.has('123456') && f.has('200000007'));
    assert.ok(!f.has(''));
  });

  test('a response with the file\'s ת.ז. numbers is the list', () => {
    const body = JSON.stringify({ data: { rows: [{ a: '000123456' }, { a: '200000007' }, { a: 500000000 }] } });
    const s = scoreCapture(call(body), idForms(IDS));
    assert.equal(s.idMatches, 3);
    assert.equal(s.isList, true);
  });

  test('without a loaded file, the list status texts are enough', () => {
    const body = JSON.stringify({ r: ['ממתינה לאישור', 'ממתינה לאישור', 'בקשה בוטלה'] });
    assert.equal(scoreCapture(call(body), new Set()).isList, true);
  });

  test('other site calls are not the list (record ids and long numbers do not count)', () => {
    const body = JSON.stringify({ id: 'a1aX00000000001AAA', n: '1234567890123', one: '000123456' });
    assert.equal(scoreCapture(call(body), idForms(IDS)).isList, false);
  });

  test('pickListCalls keeps the list calls once, with their score', () => {
    const list = call(JSON.stringify(['000123456', '200000007', '600000008']));
    const other = call('{"status":"success","data":{}}');
    const seen = new Set();
    const first = pickListCalls([other, list, { ...list }], idForms(IDS), seen);
    assert.equal(first.length, 1);
    assert.equal(first[0].idMatches, 3);
    assert.equal(pickListCalls([list], idForms(IDS), seen).length, 0); // seen in an earlier poll
  });

  test('the file keeps url and bodies, no headers, and blanks token-like strings', () => {
    const token = 'ab'.repeat(352);
    const c = { ...call(`["000123456","200000007","600000008","${token}"]`), requestHeaders: { secret: token }, idMatches: 3, statusHits: 0 };
    const file = buildCaptureFile([c], { extensionVersion: '1.26.0', fileName: 'x.xlsx' });
    assert.equal(file.kind, 'ft-request-list-capture');
    assert.deepEqual(file.pages, [c.page]);
    const [out] = file.calls;
    assert.equal(out.url, c.url);
    assert.equal(out.requestHeaders, undefined);
    assert.ok(!JSON.stringify(file).includes(token));
    assert.ok(out.responseBody.includes('[token]'));
    assert.equal(redactTokens('short abc123'), 'short abc123');
  });
});
