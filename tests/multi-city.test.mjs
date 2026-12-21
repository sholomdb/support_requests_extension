import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { installChromeStub } from './helpers/chrome-stub.mjs';

installChromeStub();
const { checkCityIdentity, ACCOUNT_PARAM, OPERATOR_ID_PARAM, saveCityAuth, getAllCityAuth, clearCityAuth } = await import('../extension/shared/city-auth.js');
const { buildListReplay, LIST_CALL } = await import('../extension/shared/site-list.js');
const { ftReadBalances } = await import('../extension/shared/ft-direct.js');
const W = await import('../extension/shared/workspace.js');
const { STEP_STATUS, ROW_STATUS } = await import('../extension/shared/pipeline.js');

const sv = (account, opId) => ({ [ACCOUNT_PARAM]: account, [OPERATOR_ID_PARAM]: opId });

describe('city identity', () => {
  test('accepts the page of the city that just logged in (leading zeros ignored)', () => {
    assert.deepEqual(checkCityIdentity({ city: 'אלעד', svParams: sv('A1', '063203442'), loginId: '63203442' }), { ok: true });
  });
  test('refuses a page of another operator', () => {
    const r = checkCityIdentity({ city: 'אלעד', svParams: sv('A1', '111111111'), loginId: '222222222' });
    assert.equal(r.ok, false);
  });
  test('refuses an account another city already has', () => {
    const r = checkCityIdentity({ city: 'אלעד', svParams: sv('A1', '1'), loginId: '1', others: { 'ביתר עילית': { svParams: sv('A1', '2') } } });
    assert.equal(r.ok, false);
    assert.match(r.error, /ביתר עילית/);
  });
  test('refuses a page without an account', () => {
    assert.equal(checkCityIdentity({ city: 'x', svParams: {}, loginId: '1' }).ok, false);
  });
  test('stores one login per city', async () => {
    await saveCityAuth('a', { headers: { h: 1 } });
    await saveCityAuth('b', { headers: { h: 2 } });
    await clearCityAuth('a');
    assert.deepEqual(Object.keys(await getAllCityAuth()), ['b']);
  });
});

describe('list call replay', () => {
  const template = {
    body: JSON.stringify({ data: { list: { k1: { [`param#-#${ACCOUNT_PARAM}`]: 'ACC-PAGE', [LIST_CALL.fromDateField]: '2026-01-01', other: 'x' }, k2: { op: 'OP-PAGE' } }, elemUID: 'e2261', ruleUID: null } }),
    svParams: { [ACCOUNT_PARAM]: 'ACC-PAGE', op: 'OP-PAGE', same: 'x' },
  };
  test('swaps the page values for the city values and sets the date', () => {
    const out = JSON.parse(buildListReplay(template, { fromDate: '2026-12-19', citySv: { [ACCOUNT_PARAM]: 'ACC-CITY', op: 'OP-CITY', same: 'x' } }));
    assert.equal(out.data.list.k1[`param#-#${ACCOUNT_PARAM}`], 'ACC-CITY');
    assert.equal(out.data.list.k1[LIST_CALL.fromDateField], '2026-12-19');
    assert.equal(out.data.list.k1.other, 'x');
    assert.equal(out.data.list.k2.op, 'OP-CITY');
  });
});

describe('ftReadBalances with a city login', () => {
  test('uses the given tokens and account, not the tab', async () => {
    const seen = [];
    const fetch = async (url, init) => {
      seen.push({ headers: init.headers, body: JSON.parse(init.body) });
      return { status: 200, text: async () => JSON.stringify({ status: 'success', data: { 'view:e424#-#p298:e424:text': 'מקור א', 'view:e424#-#p298:e424:e72fa07b-6b14-4d4d-959b-f5e091a1a605': '500' } }) };
    };
    const ls = { length: 0, key: () => null, getItem: () => null };
    const res = await ftReadBalances(
      { budgetLabels: ['x'], dateISO: '2026-12-21', authHeaders: { kbgr8jmwl3r1ffbw3nilg: 'T1', tc4gftmj5twjryy3bxcbqs3n: 'T2' }, svParams: { [ACCOUNT_PARAM]: 'CITYACC' } },
      { fetch, localStorage: ls, document: null, sleep: null },
    );
    assert.equal(res.ok, true);
    assert.deepEqual(res.remaining, { 'מקור א': 500 });
    assert.equal(seen[0].headers.kbgr8jmwl3r1ffbw3nilg, 'T1');
    const list = seen[0].body.data.list['f6ca8166-9ce6-4fe7-b08d-67e39d9a4434'];
    assert.equal(list[`param#-#${ACCOUNT_PARAM}`], 'CITYACC');
  });
});

const req = (id, { amount = 100, source = 'S1', steps = 'pending', direct, status = ROW_STATUS.READY, oob = false, rowKey } = {}) => ({
  requestId: id,
  rowKey: rowKey || `f::${id}::7`,
  fields: { amount: String(amount), budgetSourceSearch: source },
  status,
  outOfBudget: oob,
  steps: { 1: steps, 2: steps, 3: steps },
  ...(direct ? { direct } : {}),
});

describe('workspace', () => {
  const cities = { 'מודיעין': { siteSearch: 'מודיעין עילית' }, 'מודיעין עילית': { siteSearch: 'מודיעין עילית' }, 'אלעד': { siteSearch: 'אלעד' } };
  test('guesses the city from the cells, else the file name', () => {
    assert.equal(W.guessFileCity({ cities: ['אלעד'] }, 'x.xlsx', cities), 'אלעד');
    assert.equal(W.guessFileCity({ cities: [] }, 'מודיעין עילית 2.xlsx', cities), 'מודיעין עילית');
    assert.equal(W.guessFileCity({ cities: [] }, 'קובץ.xlsx', cities), '');
  });
  test('request states and counters', () => {
    const ws = {
      requests: [
        req('a', { steps: STEP_STATUS.FILLED }),
        req('b', { direct: { status: 'unknown' } }),
        req('c', { steps: STEP_STATUS.FAILED }),
        req('d', { status: ROW_STATUS.INVALID }),
        req('e', { oob: true }),
        req('f'),
      ],
    };
    assert.deepEqual(ws.requests.map(W.requestState), ['done', 'unknown', 'failed', 'needsfix', 'oob', 'pending']);
    const s = W.summarize(ws);
    assert.equal(s.total, 6);
    assert.equal(s.done, 1);
    assert.equal(s.doneAmount, 100);
  });
  test('balance lines show what the list still needs per source', () => {
    const ws = { balances: { remaining: { S1: 150, S2: 1000 } }, requests: [req('a', { amount: 100 }), req('b', { amount: 100 }), req('c', { amount: 50, source: 'S2', steps: STEP_STATUS.FILLED })] };
    const lines = W.balanceLines(ws);
    const s1 = lines.find((l) => l.source === 'S1');
    assert.deepEqual(s1, { source: 'S1', start: null, balance: 150, needed: 200, short: true });
    assert.equal(lines.find((l) => l.source === 'S2').needed, 0);
  });
  test('removing a file keeps its sent requests', () => {
    const ws = { files: [{ fileId: 'f' }, { fileId: 'g' }], rows: [{ rowKey: 'f::1::7' }, { rowKey: 'g::1::7' }], requests: [req('a', { rowKey: 'f::1::7', steps: STEP_STATUS.FILLED }), req('b', { rowKey: 'f::2::8' }), req('c', { rowKey: 'g::1::7' })] };
    const out = W.removeFile(ws, 'f');
    assert.deepEqual(out.files.map((f) => f.fileId), ['g']);
    assert.deepEqual(out.requests.map((r) => r.requestId), ['a', 'c']);
  });
  test('rows of another city are reported', () => {
    const rows = [{ fields: { citySearch: 'אלעד' } }, { fields: { citySearch: 'ביתר עילית' } }];
    assert.equal(W.foreignCityRows(rows, 'אלעד', cities).length, 1);
  });
  test('a maybe-sent request freezes its row through a re-plan', () => {
    let seenPrev = null;
    const fakePlan = (built, prev) => {
      seenPrev = prev;
      return prev;
    };
    const prev = [req('a', { direct: { status: 'unknown' } }), req('b')];
    const out = W.planKeepingUnsure(fakePlan, [], prev, {});
    assert.equal(seenPrev[0].steps[1], STEP_STATUS.FILLED);
    assert.equal(out[0].steps[1], 'pending');
    assert.equal(out[0].direct.status, 'unknown');
  });
});

describe('address without commas', async () => {
  const { addressText } = await import('../extension/shared/pipeline.js');
  test('drops a trailing city and replaces other commas', () => {
    assert.equal(addressText('מבוא הדס, בית אל', { city: 'בית אל' }), 'מבוא הדס');
    assert.equal(addressText('הרצל 5, דירה 3', { city: 'בית אל' }), 'הרצל 5 דירה 3');
    assert.equal(addressText('ארץ חמדה 26', { city: 'בית אל' }), 'ארץ חמדה 26');
    assert.equal(addressText('', {}), '');
  });
});

describe('balances at login vs now', () => {
  test('each line carries the login balance next to the current one', () => {
    const ws = { startBalances: { remaining: { S1: 5000 } }, balances: { remaining: { S1: 3000 } }, requests: [] };
    const [l] = W.balanceLines(ws);
    assert.equal(l.start, 5000);
    assert.equal(l.balance, 3000);
  });
});

describe('new budget sources', () => {
  test('lists only sources in no list and not set aside', () => {
    const out = W.newSources(
      { 'אזרחים ותיקים': ['מקור 2026', 'מקור 2027', ' מקור  2027 '], 'של"מ': ['שלמ א'] },
      { 'אזרחים ותיקים': ['מקור 2026'], 'של"מ': ['שלמ א'] },
      { 'אזרחים ותיקים': [] },
    );
    assert.deepEqual(out, { 'אזרחים ותיקים': ['מקור 2027'] });
  });
  test('set-aside sources are not asked again', async () => {
    await W.addIgnoredSources('בית אל', 'x', ['ישן']);
    assert.deepEqual(W.newSources({ x: ['ישן'] }, {}, await W.getIgnoredSources('בית אל')), {});
  });
});
