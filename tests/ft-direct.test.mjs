import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

const { ftDirectSubmit, ftReadBalances, toDirectInput, todayISO, stepOfStage, directSkipReason, requestGapMs } = await import('../extension/shared/ft-direct.js');

// Shapes copied from the live site (2026-12-21 recordings), trimmed to what the flow reads.
const LK = {
  idLookup: '53147b83-b391-419a-95fc-fcba00ccf742',
  priorAid: '3b3363c3-60a5-4c5f-a126-83457820cce1',
  mutavPush: '6b52ea17-0c66-40bd-90c2-1af91c025df3',
  catalog: '0a9e856c-065f-414d-86c9-5061e5034be7',
  catalogChild: '81aa73d3-bf78-4fff-813b-91bf9463400f',
  source: 'f6ca8166-9ce6-4fe7-b08d-67e39d9a4434',
  sourceInfo: 'd9540694-e741-4147-b366-8b98fcf44fbf',
  supplier: 'dafc24fa-9331-4054-a201-30f7bef0dcac',
  finalPush: '5f404d3c-c3ff-4384-b3c9-fc40f96df3d3',
};
const CAT = 'view:p239#-#p239:s287:';
const ok = (data) => ({ status: 'success', data });

function catalogRow(name, id, priceRow, max = 5000) {
  return {
    values: {
      [CAT + 'a10e5c5c-cb76-4d2f-923f-b7e6dc3c35a5']: [id],
      [CAT + '78770ad3-d4e8-4a09-89d1-9b9b27ae48ed']: ['מזון ומצרכים בסיסיים (ח)'],
      [CAT + 'e291:TYPO_TEXT']: [name],
    },
    childrens: { [LK.catalogChild]: [{ values: { [CAT + 'e296:TYPO_TEXT']: [max], [CAT + 'c87a2da3-fae2-4aa0-b014-5aef6b94246f']: [priceRow] } }] },
  };
}

function fakeSite({ existing = true, sources = null, noSourceInfo = false } = {}) {
  const calls = [];
  const answer = (listKey, body) => {
    switch (listKey) {
      case LK.idLookup:
        return ok(existing ? {
          'param#-#ce55f641-1565-448e-9272-5fb51968a0fc': '001N0000OLD',
          'view:p43#-#p43:e200': 'אלפנביין', 'view:p43#-#p43:e201': 'יוסף שמחה', 'view:p43#-#p43:e217': '2004-08-18',
          'view:p43#-#p43:e231': '0527156068', 'view:p43#-#p43:e209:ftListValue': 'זכר',
        } : {});
      case LK.priorAid:
        return ok({ 'pageParam#-#p298:7dfa15c5-c9cd-48a9-9bea-000fd4e276ac': 2000 });
      case LK.catalog: {
        const flag = Object.values(body.data.list[LK.catalog].childrens.list[LK.catalogChild])[1];
        return ok({ complex: { [LK.catalog]: [catalogRow('ביגוד', 'a10CLOTH', 'a3kCLOTH', 500), catalogRow('מזון (סופר,מכולת,ספק מזון)', 'a10FOOD', flag === 'true' ? 'a3kHOUSE' : 'a3kSINGLE')] } });
      }
      case LK.source:
        return ok(sources || {
          'view:e424#-#p298:e424:value': 'a3VSRC',
          'view:e424#-#p298:e424:text': 'סיוע חירום למשפחות תכנית סיוע חומרי ביתר עילית  2026',
          'view:e424#-#p298:e424:e72fa07b-6b14-4d4d-959b-f5e091a1a605': 39400,
        });
      case LK.sourceInfo:
        // Like the real site: nothing at all for a household of 1.
        if (body.data.list[LK.sourceInfo]['param#-#928448a6-015d-47f4-9549-e4c6555e292d'] === 1) return ok({});
        if (noSourceInfo) return ok({});
        return ok({
          'pageParam#-#p298:24397142-fd45-415f-9b80-15fbf75e2d4a': 'a0RPLAN',
          'pageParam#-#p298:c67e4da7-9442-48aa-8591-e635458675ae': '0123TYPE',
          'pageParam#-#p298:f7141568-3531-433b-b3c9-a017433d7f06': '2027-03-31',
          'param#-#025fb516-9605-44ac-b8e2-ee8de4493467': 10000,
        });
      case LK.supplier:
        return ok({ 'view:e304#-#p298:e304:value': ['a11CHABAD', 'a11LOD'], 'view:e304#-#p298:e304:text': ['אש"ל חב"ד ירושלים', 'אש"ל לוד'] });
      default:
        return { status: 'success', data: {} };
    }
  };
  class FD {
    constructor() { this.m = {}; }
    append(k, v) { this.m[k] = v; }
  }
  const fetch = async (url, init) => {
    if (url.endsWith('/push/sfmapping')) {
      const m = init.body.m;
      const listKey = Object.keys(JSON.parse(m.list))[0];
      calls.push({ push: m.elemUID, listKey, state: JSON.parse(m.state), headers: init.headers });
      const data = listKey === LK.mutavPush ? { [listKey]: existing ? '001N0000OLD' : '001N0000NEW' } : { [listKey]: 'a1aRECORD' };
      return { status: 200, text: async () => JSON.stringify({ status: true, data }) };
    }
    const body = JSON.parse(init.body);
    const listKey = Object.keys(body.data.list)[0];
    calls.push({ get: listKey, body, headers: init.headers });
    return { status: 200, text: async () => JSON.stringify(answer(listKey, body)) };
  };
  const store = { ['k'.repeat(21)]: 'a'.repeat(704), ['q'.repeat(22)]: 'b'.repeat(704), other: 'x' };
  const localStorage = { get length() { return Object.keys(store).length; }, key: (i) => Object.keys(store)[i], getItem: (k) => store[k] };
  const svParams = {
    'ec14481b-095b-44b8-875c-69e87aa34b2f': 'a123ACCOUNT',
    'fc2f8f77-68cc-4cd0-ab4c-28a66cb50b48': 'בלוי לאה',
    'a5193b3f-c494-4335-b616-32359d842ab2': '023306442',
  };
  const document = { getElementById: (id) => (id === '__FT__STATIC__' ? { textContent: JSON.stringify({ svParams }) } : null) };
  return { calls, deps: { fetch, localStorage, document, FormData: FD } };
}

const REQUEST = {
  fields: {
    idNumber: '214867806', lastName: 'אלפנביין', firstName: 'יוסף שמחה', gender: 'זכר', sector: 'יהודי',
    maritalStatus: 'רווק/ה', householdSize: '1', holocaustSurvivor: 'לא', birthDate: '18/08/2004',
    street: 'הרבי מזוועהיל', building: '11', citySearch: 'ביתר עילית', settlement: '', birthCountry: 'ישראל',
    familyClassification: 'בודד', mobilePhone: '0548428760', homePhone: '', budgetSiteValue: 'סיוע חירום למשפחות',
    itemSiteValue: 'מזון (סופר,מכולת,ספק מזון)', budgetSourceSearch: 'סיוע חירום למשפחות תכנית סיוע חומרי ביתר עילית 2026',
    amount: '750', reason: 'משפחה נצרכת', supplier: 'אש"ל חב"ד ירושלים', shalamProgram: '', defaulted: {}, itemMaxPrice: 5000,
  },
};

describe('ftDirectSubmit', () => {
  test('existing beneficiary: reads, then the MUTAV push and the final push, with the site keys', async () => {
    const site = fakeSite();
    const r = await ftDirectSubmit(toDirectInput(REQUEST, { dateISO: '2026-12-21' }), site.deps);
    assert.equal(r.ok, true, r.error);
    assert.equal(r.recordId, 'a1aRECORD');
    assert.equal(r.submitted, true);
    const pushes = site.calls.filter((c) => c.push);
    assert.deepEqual(pushes.map((p) => p.push), ['e238', 'e361']);
    // Tokens come from the site's storage, by key length; fturl is the home page.
    assert.equal(site.calls[0].headers.kbgr8jmwl3r1ffbw3nilg, 'a'.repeat(704));
    assert.equal(site.calls[0].headers.tc4gftmj5twjryy3bxcbqs3n, 'b'.repeat(704));
    assert.match(site.calls[0].headers.fturl, /IFCJAIDHOME$/);

    const mutav = pushes[0].state;
    // Identity fields of an existing beneficiary come from the site, not the file.
    assert.equal(mutav['view:p43##p43:e217'], '2004-08-18');
    assert.equal(mutav['view:p43##p43:e231'], '0548428760');
    assert.equal(mutav['view:p43##p43:e218:ftListValue'], 'בודד');
    assert.equal(mutav['param##ce55f641-1565-448e-9272-5fb51968a0fc'], '001N0000OLD');
    assert.equal(mutav['prot_ce55f641-1565-448e-9272-5fb51968a0fc'], '');

    const fin = pushes[1].state;
    assert.equal(fin['view:p298##p298:e305'], 750);
    assert.equal(fin['pageParam##p298:f63f5a73-b765-43d4-9421-15e1e530d5bf'], 'a3kSINGLE'); // 1 person -> single price row
    assert.equal(fin['view:p298##p298:e424:ft_value'], 'a3VSRC');
    assert.equal(fin['view:p298##p298:e304:ft_value'], 'a11CHABAD');
    assert.equal(fin['view:p298##p298:e426'], 39400 - 750);
    assert.equal(fin['pageParam##p298:24397142-fd45-415f-9b80-15fbf75e2d4a'], 'a0RPLAN');
    assert.equal(fin['pageParam##p298:7dfa15c5-c9cd-48a9-9bea-000fd4e276ac'], 2000);
    assert.equal(fin['param##fc2f8f77-68cc-4cd0-ab4c-28a66cb50b48'], 'בלוי לאה');
    assert.equal(fin['param##5a2d246b-8143-4213-94e9-c266734d28f6'], 'a10FOOD');
  });

  test('a household uses the household price row', async () => {
    const site = fakeSite();
    const req = { fields: { ...REQUEST.fields, householdSize: '9', familyClassification: 'משפחה עם זוג הורים' } };
    const r = await ftDirectSubmit(toDirectInput(req, { dateISO: '2026-12-21', dryRun: true }), site.deps);
    assert.equal(r.finalState['pageParam##p298:f63f5a73-b765-43d4-9421-15e1e530d5bf'], 'a3kHOUSE');
  });

  test('new beneficiary: file values are sent and the contact id comes from the MUTAV push', async () => {
    const site = fakeSite({ existing: false });
    const r = await ftDirectSubmit(toDirectInput(REQUEST, { dateISO: '2026-12-21' }), site.deps);
    assert.equal(r.ok, true, r.error);
    assert.equal(r.contactId, '001N0000NEW');
    const [mutav, fin] = site.calls.filter((c) => c.push).map((c) => c.state);
    assert.equal(mutav['view:p43##p43:e217'], '2004-08-18');
    assert.equal(mutav['view:p43##p43:e200'], 'אלפנביין');
    assert.equal(mutav['param##ce55f641-1565-448e-9272-5fb51968a0fc'], '');
    assert.equal(fin['param##ce55f641-1565-448e-9272-5fb51968a0fc'], '001N0000NEW');
    assert.equal(site.calls.some((c) => c.get === LK.priorAid), false);
  });

  test('dry run never writes', async () => {
    const site = fakeSite();
    const r = await ftDirectSubmit(toDirectInput(REQUEST, { dateISO: '2026-12-21', dryRun: true }), site.deps);
    assert.equal(r.stage, 'dry-run');
    assert.equal(site.calls.some((c) => c.push), false);
    assert.ok(r.mutavState && r.finalState);
  });

  test('stops before writing when the item is missing, over its max price or over the balance', async () => {
    for (const [fields, stage] of [
      [{ itemSiteValue: 'פריט שלא קיים' }, 'catalog'],
      [{ itemSiteValue: 'ביגוד', amount: '600' }, 'check'],
      [{ amount: '4999', budgetSourceSearch: '' }, 'check'],
    ]) {
      const site = fakeSite({
        sources: fields.amount === '4999' ? {
          'view:e424#-#p298:e424:value': 'a3VSRC', 'view:e424#-#p298:e424:text': 'x',
          'view:e424#-#p298:e424:e72fa07b-6b14-4d4d-959b-f5e091a1a605': 100,
        } : null,
      });
      const r = await ftDirectSubmit(toDirectInput({ fields: { ...REQUEST.fields, ...fields } }, { dateISO: '2026-12-21' }), site.deps);
      assert.equal(r.ok, false);
      assert.equal(r.stage, stage, r.error);
      assert.equal(r.submitted, false);
      assert.equal(site.calls.some((c) => c.push), false);
    }
  });

  test('several open sources: picks the one the request names', async () => {
    const site = fakeSite({
      sources: {
        'view:e424#-#p298:e424:value': ['a3VA', 'a3VB'],
        'view:e424#-#p298:e424:text': ['מקור א', 'מקור ב'],
        'view:e424#-#p298:e424:e72fa07b-6b14-4d4d-959b-f5e091a1a605': [1000, 2000],
      },
    });
    const r = await ftDirectSubmit(toDirectInput({ fields: { ...REQUEST.fields, budgetSourceSearch: 'מקור ב' } }, { dateISO: '2026-12-21', dryRun: true }), site.deps);
    assert.equal(r.ids.sourceId, 'a3VB');
  });

  test('not logged in: fails at auth without calling the site', async () => {
    const site = fakeSite();
    site.deps.localStorage = { length: 0, key: () => null, getItem: () => null };
    const r = await ftDirectSubmit(toDirectInput(REQUEST, { dateISO: '2026-12-21' }), site.deps);
    assert.equal(r.stage, 'auth');
    assert.equal(site.calls.length, 0);
  });

  test('household of 1: source details are read again without the household size', async () => {
    const site = fakeSite();
    const r = await ftDirectSubmit(toDirectInput(REQUEST, { dateISO: '2026-12-21', dryRun: true }), site.deps);
    assert.equal(r.ok, true, r.error);
    const infos = site.calls.filter((c) => c.get === LK.sourceInfo);
    assert.equal(infos.length, 2);
    assert.equal(r.finalState['pageParam##p298:c67e4da7-9442-48aa-8591-e635458675ae'], '0123TYPE');
    assert.equal(r.finalState['pageParam##p298:24397142-fd45-415f-9b80-15fbf75e2d4a'], 'a0RPLAN');
  });

  test('no source details at all: stops before writing anything', async () => {
    const site = fakeSite({ noSourceInfo: true });
    const r = await ftDirectSubmit(toDirectInput(REQUEST, { dateISO: '2026-12-21' }), site.deps);
    assert.equal(r.ok, false);
    assert.equal(r.stage, 'source');
    assert.equal(r.submitted, false);
    assert.equal(site.calls.filter((c) => c.push).length, 0);
  });

  test('logged in via the extension: uses its saved tokens when the site tab has none', async () => {
    const site = fakeSite();
    site.deps.localStorage = { length: 0, key: () => null, getItem: () => null };
    const input = {
      ...toDirectInput(REQUEST, { dateISO: '2026-12-21', dryRun: true }),
      fallbackAuthHeaders: { kbgr8jmwl3r1ffbw3nilg: 'A'.repeat(8), tc4gftmj5twjryy3bxcbqs3n: 'B'.repeat(8), fturl: 'x' },
    };
    const r = await ftDirectSubmit(input, site.deps);
    assert.equal(r.ok, true, r.error);
    assert.ok(site.calls.length > 0);
  });

  test('waits between calls, one call at a time', async () => {
    const site = fakeSite();
    const waits = [];
    let inFlight = 0;
    let maxInFlight = 0;
    const realFetch = site.deps.fetch;
    site.deps.fetch = async (...a) => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        return await realFetch(...a);
      } finally {
        inFlight--;
      }
    };
    site.deps.sleep = async (ms) => waits.push(ms);
    const r = await ftDirectSubmit(toDirectInput(REQUEST, { dateISO: '2026-12-21' }), site.deps);
    assert.equal(r.ok, true, r.error);
    assert.equal(maxInFlight, 1);
    assert.equal(waits.length, site.calls.length - 1); // before every call but the first
    assert.ok(waits.every((ms) => ms >= 600 && ms <= 1500));
  });

  test('a throttling answer (429) stops the run and is flagged as blocked', async () => {
    const site = fakeSite();
    site.deps.fetch = async () => ({ status: 429, text: async () => 'Too Many Requests' });
    const r = await ftDirectSubmit(toDirectInput(REQUEST, { dateISO: '2026-12-21' }), site.deps);
    assert.equal(r.ok, false);
    assert.equal(r.blocked, true);
    assert.equal(r.submitted, false);
  });

  test('is self-contained (it is injected into the site tab by its source text)', () => {
    const fn = new Function(`return (${ftDirectSubmit.toString()})`)();
    assert.equal(typeof fn, 'function');
  });
});

describe('background-run helpers', () => {
  test('todayISO', () => {
    assert.equal(todayISO(new Date(2026, 11, 1)), '2026-12-01');
  });
  test('requestGapMs is 8-15 seconds', () => {
    assert.equal(requestGapMs(() => 0), 8000);
    assert.equal(requestGapMs(() => 1), 15000);
  });
  test('stepOfStage', () => {
    assert.equal(stepOfStage('mutav'), 1);
    assert.equal(stepOfStage('catalog'), 2);
    assert.equal(stepOfStage('final'), 3);
  });
  test('directSkipReason never resends a request whose send may have reached the site', () => {
    const base = { isDone: false, fillable: true };
    assert.equal(directSkipReason({}, base), '');
    assert.match(directSkipReason({ direct: { status: 'sending' } }, base), /ייתכן/);
    assert.match(directSkipReason({ direct: { status: 'unknown' } }, base), /ייתכן/);
    assert.equal(directSkipReason({ direct: { status: 'failed' } }, base), '');
    assert.match(directSkipReason({ direct: { status: 'done' } }, base), /כבר/);
    assert.match(directSkipReason({}, { isDone: false, fillable: false }), /תיקון/);
    assert.match(directSkipReason({ outOfBudget: true }, base), /תקציב/);
  });
});

describe('ftReadBalances', () => {
  const lsWith = (store) => ({ get length() { return Object.keys(store).length; }, key: (i) => Object.keys(store)[i], getItem: (k) => store[k] });
  const doc = { getElementById: () => ({ textContent: JSON.stringify({ svParams: { 'ec14481b-095b-44b8-875c-69e87aa34b2f': 'a123ACCOUNT' } }) }) };
  const SK = 'view:e424#-#p298:e424:';

  test('reads each budget one call at a time and keys balances by the normalized source name', async () => {
    const budgets = [];
    let inFlight = 0;
    let maxInFlight = 0;
    const fetch = async (url, init) => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 1));
      inFlight--;
      const list = JSON.parse(init.body).data.list['f6ca8166-9ce6-4fe7-b08d-67e39d9a4434'];
      const budget = list['param#-#fb183616-3946-40fb-a13b-326aa080fd42'];
      budgets.push(budget);
      const data = budget === 'שלמ'
        ? { [SK + 'text']: ['שלמ יתד  2026', 'שלמ קהילה 2026'], [SK + 'e72fa07b-6b14-4d4d-959b-f5e091a1a605']: [53, 1] }
        : budget === 'ניצולי שואה' ? { [SK + 'text']: 'ניצולי שואה 2026', [SK + 'e72fa07b-6b14-4d4d-959b-f5e091a1a605']: 7 } : {};
      return { status: 200, text: async () => JSON.stringify({ status: 'success', data }) };
    };
    const waits = [];
    const r = await ftReadBalances(
      { budgetLabels: ['ניצולי שואה', 'של"מ', 'בתי משפט קהילתיים'], dateISO: '2026-12-21' },
      { fetch, localStorage: lsWith({ ['k'.repeat(21)]: 'a'.repeat(704), ['q'.repeat(22)]: 'b'.repeat(704) }), document: doc, sleep: async (ms) => waits.push(ms) },
    );
    assert.equal(r.ok, true);
    assert.deepEqual(r.remaining, { 'ניצולי שואה 2026': 7, 'שלמ יתד 2026': 53, 'שלמ קהילה 2026': 1 });
    assert.deepEqual(budgets, ['ניצולי שואה', 'שלמ', 'בתי משפט קהילתיים']);
    assert.equal(maxInFlight, 1);
    assert.equal(waits.length, 2);
  });

  test('uses the extension login tokens when the site has none, and fails cleanly without any', async () => {
    const fetch = async () => ({ status: 200, text: async () => JSON.stringify({ status: 'success', data: { [SK + 'text']: 'x', [SK + 'e72fa07b-6b14-4d4d-959b-f5e091a1a605']: 5 } }) });
    const deps = { fetch, localStorage: lsWith({}), document: doc };
    const none = await ftReadBalances({ budgetLabels: ['a'] }, deps);
    assert.equal(none.ok, false);
    const fb = await ftReadBalances({ budgetLabels: ['a'], fallbackAuthHeaders: { kbgr8jmwl3r1ffbw3nilg: 'A', tc4gftmj5twjryy3bxcbqs3n: 'B' } }, deps);
    assert.deepEqual(fb.remaining, { x: 5 });
  });

  test('is self-contained (runs in the page via executeScript)', () => {
    const src = ftReadBalances.toString();
    assert.doesNotMatch(src, /\b(toDirectInput|todayISO|requestGapMs|ftDirectSubmit)\b/);
  });
});
