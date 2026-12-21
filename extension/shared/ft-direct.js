/**
 * Background ("headless") fill: one aid request = a chain of the site's own API calls, with no
 * clicking and no page navigation.
 *
 * Verified live on 2026-12-21 by recording two full manual submissions in the browser and then
 * replaying the reads with plain fetch (see docs/API_PROTOCOL.md). Facts the earlier, guessed
 * version got wrong:
 *   - The `data.list` key of every get/push call is NOT a random id: it is the binding id of the
 *     rule being run. A random key returns `data: {}` (that is why the old dry run found
 *     nothing). Each call below uses the exact key the site uses (LIST_KEYS).
 *   - The session tokens are in the site's own localStorage (two 704-hex values), and the
 *     logged-in operator's values (account id, name, phone…) are in the page's
 *     <script id="__FT__STATIC__"> JSON (`svParams`). No login of our own is needed: if the site
 *     is logged in, any tab of it can send the requests.
 *   - Only the two pushes write: MUTAV "next" (e238, saves the beneficiary) and the final
 *     submit (e361, creates the request). Everything else is a read.
 *
 * `ftDirectSubmit` runs INSIDE a FormTitan tab (chrome.scripting.executeScript, world MAIN), so
 * it must stay fully self-contained: no imports, no references to anything outside its body.
 * Its single argument must be JSON-serializable (build it with `toDirectInput`).
 */

/**
 * Runs one request end to end in the page. Returns
 *   { ok, stage, error?, contactId?, recordId?, ids, warnings, log, mutavState?, finalState? }
 * `stage` is where it stopped: 'auth' | 'lookup' | 'catalog' | 'source' | 'supplier' |
 * 'check' | 'mutav' | 'final' | 'done' | 'dry-run'.
 * `submitted` is true only once the final push was SENT (even if its answer was lost) - the
 * caller must then never resend this request automatically.
 */
export async function ftDirectSubmit(input, deps) {
  const env = deps || {
    fetch: (...a) => fetch(...a),
    localStorage: window.localStorage,
    document: window.document,
    FormData: window.FormData,
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  };
  const BASE = 'https://ifcjil.formtitan.com/webprojects';
  const HOME = 'https://ifcjil.formtitan.com/ftproject/ifcjaid/IFCJAIDHOME';
  const P = {
    // param binding ids (stable: they belong to the form definition, not to a record)
    contact: 'ce55f641-1565-448e-9272-5fb51968a0fc',
    account: 'ec14481b-095b-44b8-875c-69e87aa34b2f',
    date: '05a35fde-25e1-4823-9dc4-7e40a7523a1b',
    budgetLabel: 'fb183616-3946-40fb-a13b-326aa080fd42',
    household: 'cd46524a-afc9-4827-a5f5-e19840dddf42',
    householdSize: '928448a6-015d-47f4-9549-e4c6555e292d',
    familyClass: '74d4e034-096a-4f8d-8c0d-a4a6815e9f03',
    benefPhone: 'dc822fe5-2e05-427b-9dc9-e9a881a14088',
    benefId: 'aa65b7b0-3a28-434e-bdb3-9f81bd880d50',
    item: '5a2d246b-8143-4213-94e9-c266734d28f6',
    itemCategory: '601e2cb4-4736-4f72-9230-649778b592d7',
    supplierSearch: 'a028bb86-7b7c-49fe-b7e3-dd8c85fa4d7f',
    emptyParam: 'f28ba772-3c80-4770-b7ec-7ef248f0680a',
  };
  // Operator values copied from the page's svParams into the final push.
  const OPERATOR_PARAMS = [
    'fc2f8f77-68cc-4cd0-ab4c-28a66cb50b48', // operator name
    'c3e8ce61-c07e-4e4f-9603-efecb80ddb2f', // operator phone
    '533b4820-566d-4a44-bb9b-9d701711f9fd',
    'a5193b3f-c494-4335-b616-32359d842ab2', // operator id number
    '0276eee9-658e-4d3f-b552-019706a26680', // operator contact
    'd3aa4e94-d8d5-4ece-b91e-3ad5381bd27d', // operator email
  ];
  const LIST_KEYS = {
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
  const ELEM = {
    catalog: '5426e44a-2b95-4ea1-81af-b18886d16e6f',
    sourceInfo: '954afa2e-95e8-47ad-8c17-8be636940c4e',
  };
  const PUSH = {
    mutav: { elemUID: 'e238', actionRuleId: '4316add2-2a30-4503-bacc-c09eb7685744', nodeId: 'fd5ea8e4-d07f-4c42-8c7c-005076dacaf4' },
    final: { elemUID: 'e361', actionRuleId: 'a55b6b5e-529a-42d1-abf0-ac4a022ad2af', nodeId: '610bb09d-5cd9-4307-a717-b9ea1c6295f6' },
  };
  const CAT = 'view:p239#-#p239:s287:';
  const CAT_KEYS = {
    itemId: CAT + 'a10e5c5c-cb76-4d2f-923f-b7e6dc3c35a5',
    category: CAT + '78770ad3-d4e8-4a09-89d1-9b9b27ae48ed',
    name: CAT + 'e291:TYPO_TEXT',
    maxPrice: CAT + 'e296:TYPO_TEXT',
    priceRow: CAT + 'c87a2da3-fae2-4aa0-b014-5aef6b94246f',
  };

  const f = input.fields || {};
  const out = { ok: false, stage: 'auth', submitted: false, ids: {}, warnings: [], log: [] };
  const note = (m) => out.log.push(m);
  const fail = (stage, error) => Object.assign(out, { ok: false, stage, error });
  const norm = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
  const first = (v) => (Array.isArray(v) ? v[0] : v);

  // --- session ---------------------------------------------------------------------------
  let headers = input.authHeaders || null;
  if (!headers) {
    const ls = env.localStorage;
    const tokens = {};
    for (let i = 0; i < ls.length; i++) {
      const k = ls.key(i);
      const v = ls.getItem(k);
      if (/^[0-9a-f]{704}$/.test(v || '')) tokens[k.length] = v;
    }
    // The site keeps each token under an obfuscated key as long as its header name.
    if (tokens[21] && tokens[22]) {
      headers = { kbgr8jmwl3r1ffbw3nilg: tokens[21], tc4gftmj5twjryy3bxcbqs3n: tokens[22] };
    } else {
      // Logged in through the extension's own login button: the tokens are kept by the
      // extension, not in the site's localStorage.
      const fb = input.fallbackAuthHeaders || {};
      if (!fb.kbgr8jmwl3r1ffbw3nilg || !fb.tc4gftmj5twjryy3bxcbqs3n) {
        return fail('auth', 'האתר לא מחובר – התחבר לאתר ונסה שוב');
      }
      headers = { kbgr8jmwl3r1ffbw3nilg: fb.kbgr8jmwl3r1ffbw3nilg, tc4gftmj5twjryy3bxcbqs3n: fb.tc4gftmj5twjryy3bxcbqs3n };
      note('auth: tokens from the extension login');
    }
  }
  headers = { fturl: HOME, ...headers };

  let svParams = input.svParams || null;
  if (!svParams) {
    const tag = env.document && env.document.getElementById('__FT__STATIC__');
    try {
      svParams = tag ? JSON.parse(tag.textContent).svParams : null;
    } catch (e) {
      svParams = null;
    }
  }
  const accountId = svParams && svParams[P.account];
  if (!accountId) return fail('auth', 'לא נמצאו פרטי המשתמש המחובר באתר – רענן את לשונית האתר');

  // Pacing, so the site sees a person-like rhythm and never a burst: one call at a time (every
  // call is awaited) with a random 0.6-1.5 s gap before each one after the first.
  const gap = input.callGapMs || [600, 1500];
  let calls = 0;
  async function pace() {
    if (calls++ === 0 || !env.sleep) return;
    await env.sleep(gap[0] + Math.random() * (gap[1] - gap[0]));
  }
  // 429 (too many requests) / 403 / 503 can mean the site is throttling or blocking us: stop
  // the whole run rather than keep knocking.
  function checkBlocked(res) {
    if ([403, 429, 503].includes(res.status)) {
      out.blocked = true;
      throw new Error(`האתר החזיר ${res.status} – ייתכן שהוא מגביל בקשות. הריצה נעצרה; המתן לפני שתמשיך`);
    }
  }

  async function get(list, extra = {}) {
    await pace();
    const res = await env.fetch(`${BASE}/get/sfmapping`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify({ data: { list, ruleUID: null, guid: null, ...extra } }),
    });
    checkBlocked(res);
    const text = await res.text();
    let json;
    try {
      json = JSON.parse(text);
    } catch (e) {
      throw new Error(`תשובה לא תקינה מהאתר (${res.status})`);
    }
    if (json.status !== 'success') throw new Error(`האתר החזיר שגיאה: ${JSON.stringify(json.messages || json).slice(0, 200)}`);
    return json.data || {};
  }

  async function push(def, listKey, state) {
    await pace();
    const fd = new env.FormData();
    fd.append('elemUID', def.elemUID);
    fd.append('ruleUID', 'undefined');
    fd.append('actionRuleId', def.actionRuleId);
    fd.append('nodeId', def.nodeId);
    fd.append('state', JSON.stringify(state));
    fd.append('list', JSON.stringify({ [listKey]: {} }));
    const res = await env.fetch(`${BASE}/push/sfmapping`, { method: 'POST', headers, body: fd });
    checkBlocked(res);
    const text = await res.text();
    let json;
    try {
      json = JSON.parse(text);
    } catch (e) {
      throw new Error(`תשובה לא תקינה מהאתר (${res.status})`);
    }
    if (json.status !== true) throw new Error(`האתר דחה את השמירה: ${JSON.stringify(json.messages || json).slice(0, 300)}`);
    return json.data || {};
  }

  /** Adds `param##id` plus the empty `prot_id` twin the site always sends with it. */
  function withParam(state, id, value) {
    state[`param##${id}`] = value;
    state[`prot_${id}`] = '';
  }

  const amount = Number(f.amount);
  const householdSize = Number(f.householdSize) || 1;
  const budget = String(f.budgetSiteValue || '').replace(/"/g, ''); // של"מ is "שלמ" on the site
  const supplierName = norm(f.supplier || 'אש"ל חב"ד ירושלים');

  try {
    // --- 1. beneficiary lookup (read) ----------------------------------------------------
    out.stage = 'lookup';
    const person = await get({ [LIST_KEYS.idLookup]: { 'view:p43#-#p43:e199': String(f.idNumber) } }, { elemUID: 'e2847' });
    const site = (e) => person[`view:p43#-#p43:${e}`];
    let contactId = person[`param#-#${P.contact}`] || '';
    out.ids.existing = Boolean(contactId);
    note(contactId ? `מוטב קיים (${contactId})` : 'מוטב חדש');
    let priorAid = 0;
    if (contactId) {
      const prior = await get({ [LIST_KEYS.priorAid]: { [`param#-#${P.contact}`]: contactId } }, { elemUID: 'e2847' });
      priorAid = Number(prior['pageParam#-#p298:7dfa15c5-c9cd-48a9-9bea-000fd4e276ac']) || 0;
      out.ids.priorAid = priorAid;
    }

    // --- 2. catalog item (read) ----------------------------------------------------------
    out.stage = 'catalog';
    const household = householdSize > 1 ? 'true' : 'false';
    const cat = await get(
      {
        [LIST_KEYS.catalog]: {
          'view:p239#-#p239:e687:ftListValue': budget,
          childrens: { list: { [LIST_KEYS.catalogChild]: { [`param#-#${P.budgetLabel}`]: budget, [`param#-#${P.household}`]: household } } },
        },
      },
      { elemUID: ELEM.catalog },
    );
    const items = ((cat.complex || {})[LIST_KEYS.catalog] || []).map((r) => {
      const price = (((r.childrens || {})[LIST_KEYS.catalogChild] || [])[0] || {}).values || {};
      return {
        name: norm(first(r.values[CAT_KEYS.name])),
        itemId: first(r.values[CAT_KEYS.itemId]),
        category: first(r.values[CAT_KEYS.category]) || '',
        maxPrice: Number(first(price[CAT_KEYS.maxPrice])) || 0,
        priceRow: first(price[CAT_KEYS.priceRow]) || '',
      };
    });
    const item = items.find((it) => it.name === norm(f.itemSiteValue));
    if (!item) return fail('catalog', `הפריט "${f.itemSiteValue}" לא נמצא בקטלוג "${f.budgetSiteValue}" באתר`);
    if (!item.priceRow) return fail('catalog', `לפריט "${item.name}" אין מחיר מוגדר בתקציב הזה באתר`);
    Object.assign(out.ids, { itemId: item.itemId, priceRow: item.priceRow, itemMaxPrice: item.maxPrice });

    // --- 3. budget source (read) ---------------------------------------------------------
    out.stage = 'source';
    const src = await get(
      {
        [LIST_KEYS.source]: {
          [`param#-#${P.account}`]: accountId,
          [`param#-#${P.date}`]: input.dateISO,
          [`param#-#${P.budgetLabel}`]: budget,
          'static#-#true': '',
          'static#-#false': '',
        },
      },
      { processRule: 'action', elemUID: 'e424' },
    );
    const SK = 'view:e424#-#p298:e424:';
    const asList = (v) => (v == null ? [] : Array.isArray(v) ? v : [v]);
    const sources = asList(src[SK + 'value']).map((id, i) => ({
      id,
      text: asList(src[SK + 'text'])[i],
      balance: Number(asList(src[SK + 'e72fa07b-6b14-4d4d-959b-f5e091a1a605'])[i]),
    }));
    if (!sources.length) return fail('source', `אין באתר מקור תקציבי פתוח לתקציב "${f.budgetSiteValue}"`);
    const wanted = norm(f.budgetSourceSearch);
    const source = wanted
      ? sources.find((s) => norm(s.text) === wanted) || sources.find((s) => norm(s.text).includes(wanted))
      : sources.length === 1 ? sources[0] : null;
    if (!source) {
      return fail('source', `מקור התקציב "${f.budgetSourceSearch || ''}" לא נמצא. באתר: ${sources.map((s) => norm(s.text)).join(' / ')}`);
    }
    let info = await get(
      { [LIST_KEYS.sourceInfo]: { 'view:p298#-#p298:e424:ft_value': source.id, [`param#-#${P.householdSize}`]: householdSize } },
      { elemUID: ELEM.sourceInfo },
    );
    // The site answers nothing at all for a household of 1 (its cap table has no such row),
    // which would leave the request type/plan empty and the final save rejected. Ask again
    // without the household size: same source details, no per-household cap.
    if (!Object.keys(info).length) {
      info = await get({ [LIST_KEYS.sourceInfo]: { 'view:p298#-#p298:e424:ft_value': source.id } }, { elemUID: ELEM.sourceInfo });
      note('פרטי המקור נקראו בלי גודל משק בית');
    }
    const pp = (g) => info[`pageParam#-#p298:${g}`];
    // Without the request type and plan the site rejects the final save (with an empty
    // message) - stop here, before anything is written.
    if (!pp('c67e4da7-9442-48aa-8591-e635458675ae') || !pp('24397142-fd45-415f-9b80-15fbf75e2d4a')) {
      return fail('source', `האתר לא החזיר את פרטי מקור התקציב "${norm(source.text)}" – לא נשלח דבר`);
    }
    Object.assign(out.ids, { sourceId: source.id, sourceText: source.text, balance: source.balance });

    // --- 4. supplier (read) --------------------------------------------------------------
    out.stage = 'supplier';
    const sup = await get(
      {
        [LIST_KEYS.supplier]: {
          'view:p298#-#p298:e304:ft_search': supplierName.split(' ')[0],
          'static#-#true': '',
          [`param#-#${P.supplierSearch}`]: '',
          'static#-#false': '',
        },
      },
      { processRule: 'action', elemUID: 'e304' },
    );
    const supIds = asList(sup['view:e304#-#p298:e304:value']);
    const supIdx = asList(sup['view:e304#-#p298:e304:text']).findIndex((t) => norm(t) === supplierName);
    if (supIdx < 0) return fail('supplier', `הספק "${supplierName}" לא נמצא באתר`);
    out.ids.supplierId = supIds[supIdx];

    // --- 5. checks before writing --------------------------------------------------------
    out.stage = 'check';
    if (!(amount > 0)) return fail('check', 'סכום לא תקין');
    if (item.maxPrice && amount > item.maxPrice) return fail('check', `הסכום ${amount} גבוה מהמחיר המירבי לפריט (${item.maxPrice})`);
    if (Number.isFinite(source.balance) && amount > source.balance) {
      return fail('check', `אין מספיק יתרה במקור (${source.balance}) לסכום ${amount}`);
    }
    const perBeneficiaryCap = Number(info[`param#-#025fb516-9605-44ac-b8e2-ee8de4493467`]) || 0;
    if (perBeneficiaryCap && priorAid + amount > perBeneficiaryCap) {
      out.warnings.push(`סך הסיוע למוטב השנה (${priorAid + amount}) עובר את התקרה למוטב (${perBeneficiaryCap})`);
    }

    // --- 6. MUTAV state ------------------------------------------------------------------
    const isoBirth = (d) => {
      const m = String(d || '').match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
      return m ? `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}` : String(d || '');
    };
    const defaulted = f.defaulted || {};
    // For an existing beneficiary the site's value wins where our value is only a default
    // (and identity fields can't be changed on the site at all).
    const pick = (key, e, ours) => (contactId && (defaulted[key] || ours === '' || ours == null) && site(e) != null && site(e) !== '' ? site(e) : ours ?? '');
    const m = { 'smartv##id': '' };
    const v = (e, val) => (m[`view:p43##p43:${e}`] = val);
    withParam(m, P.contact, contactId);
    v('e199', String(f.idNumber));
    v('e200', contactId ? site('e200') : f.lastName);
    v('e201', contactId ? site('e201') : f.firstName);
    v('e217', contactId ? site('e217') : isoBirth(f.birthDate));
    v('e209:ftListValue', pick('gender', 'e209:ftListValue', f.gender));
    v('e210:ftListValue', pick('sector', 'e210:ftListValue', f.sector));
    v('e210:ftListLabel', '');
    v('e211:ftListValue', 'כן');
    v('e362:ftListValue', 'כן');
    v('e212:ftListValue', pick('maritalStatus', 'e212:ftListValue', f.maritalStatus));
    v('e213', Number(pick('householdSize', 'e213', householdSize)));
    v('e2848:ftListValue', pick('holocaustSurvivor', 'e2848:ftListValue', f.holocaustSurvivor || 'לא'));
    v('e216:ftListValue', pick('birthCountry', 'e216:ftListValue', f.birthCountry));
    v('e218:ftListValue', f.familyClassification);
    v('e223', pick('street', 'e223', f.street));
    v('e224', String(pick('building', 'e224', f.building)));
    v('e229:ft_text', f.citySearch);
    v('e233', f.settlement || '');
    v('e231', f.mobilePhone || (contactId ? site('e231') || '' : ''));
    v('e232', f.homePhone || (contactId ? site('e232') || '' : ''));
    for (const e of ['e225', 'e227', 'e228', 'e230']) v(e, contactId ? site(e) ?? '' : '');
    withParam(m, P.account, accountId);
    out.mutavState = m;

    // --- 7. final state ------------------------------------------------------------------
    const s = {};
    const w = (e, val) => (s[`view:p298##p298:${e}`] = val);
    const pg = (g, val) => (s[`pageParam##p298:${g}`] = val);
    pg('f63f5a73-b765-43d4-9421-15e1e530d5bf', item.priceRow);
    w('e305', amount);
    withParam(s, P.familyClass, f.familyClassification);
    w('e424:ft_text', source.text);
    w('e424:ft_value', source.id);
    withParam(s, P.contact, contactId); // replaced with the MUTAV push answer below
    pg('1c4eec1c-c4b3-4ff7-9a17-0e5a78855e93', '');
    pg('c67e4da7-9442-48aa-8591-e635458675ae', pp('c67e4da7-9442-48aa-8591-e635458675ae') ?? '');
    w('e1843:ftListValue', f.shalamProgram || '');
    withParam(s, P.item, item.itemId);
    withParam(s, P.benefPhone, m['view:p43##p43:e231'] || m['view:p43##p43:e232']);
    withParam(s, P.emptyParam, '');
    pg('0ad4e7f3-7e8b-459f-b14a-1f6f89935f85', pp('0ad4e7f3-7e8b-459f-b14a-1f6f89935f85') ?? budget);
    w('e727', 'false');
    s['view:p43##p43:e230'] = m['view:p43##p43:e230'];
    withParam(s, P.itemCategory, item.category);
    w('e426', Number.isFinite(source.balance) ? source.balance - amount : '');
    withParam(s, P.householdSize, householdSize);
    pg('3c5a4434-8874-4a2e-84b1-61ff70349185', pp('3c5a4434-8874-4a2e-84b1-61ff70349185') ?? false);
    w('e1485', '');
    w('e434', f.reason || '');
    pg('7dfa15c5-c9cd-48a9-9bea-000fd4e276ac', priorAid || '');
    withParam(s, P.benefId, String(f.idNumber));
    w('e304:ft_value', out.ids.supplierId);
    w('e726', item.maxPrice);
    for (const id of OPERATOR_PARAMS) withParam(s, id, svParams[id] ?? '');
    w('e620', '');
    w('e1850', '');
    w('e619', '');
    withParam(s, P.account, accountId);
    pg('f7141568-3531-433b-b3c9-a017433d7f06', pp('f7141568-3531-433b-b3c9-a017433d7f06') ?? '');
    pg('24397142-fd45-415f-9b80-15fbf75e2d4a', pp('24397142-fd45-415f-9b80-15fbf75e2d4a') ?? '');
    out.finalState = s;

    if (input.dryRun) {
      Object.assign(out, { ok: true, stage: 'dry-run' });
      return out;
    }

    // --- 8. writes -----------------------------------------------------------------------
    out.stage = 'mutav';
    const mutavRes = await push(PUSH.mutav, LIST_KEYS.mutavPush, m);
    contactId = mutavRes[LIST_KEYS.mutavPush] || contactId;
    if (!/^00[13]/.test(String(contactId))) return fail('mutav', 'פרטי המוטב נשמרו אבל האתר לא החזיר מזהה מוטב');
    out.contactId = contactId;
    withParam(s, P.contact, contactId);
    note('פרטי המוטב נשמרו');

    out.stage = 'final';
    out.submitted = true; // from here on, never resend automatically
    const finalRes = await push(PUSH.final, LIST_KEYS.finalPush, s);
    out.recordId = finalRes[LIST_KEYS.finalPush] || '';
    if (!out.recordId) return fail('final', 'האתר לא החזיר מספר רשומה לבקשה – בדוק ברשימת הבקשות לפני שליחה חוזרת');
    note(`הבקשה נשמרה (${out.recordId})`);
    Object.assign(out, { ok: true, stage: 'done' });
    return out;
  } catch (e) {
    return fail(out.stage, e.message || String(e));
  }
}

/** Maps a pipeline request to the JSON input ftDirectSubmit expects. */
export function toDirectInput(request, { dateISO, dryRun = false } = {}) {
  const f = request.fields || {};
  const keep = [
    'idNumber', 'lastName', 'firstName', 'gender', 'sector', 'maritalStatus', 'householdSize',
    'holocaustSurvivor', 'birthDate', 'street', 'building', 'citySearch', 'settlement',
    'birthCountry', 'familyClassification', 'mobilePhone', 'homePhone', 'budgetSiteValue',
    'itemSiteValue', 'budgetSourceSearch', 'amount', 'reason', 'supplier', 'shalamProgram',
  ];
  const fields = Object.fromEntries(keep.map((k) => [k, f[k] ?? '']));
  fields.defaulted = { ...(f.defaulted || {}) };
  return { fields, dateISO, dryRun };
}

/** Today's date (local) as YYYY-MM-DD - the request date the site expects. */
export function todayISO(now = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}`;
}

/** Which of the side panel's three steps a failed stage belongs to (for the ✗ mark). */
export function stepOfStage(stage) {
  if (stage === 'auth' || stage === 'lookup' || stage === 'mutav') return 1;
  if (stage === 'catalog') return 2;
  return 3;
}

/**
 * Why a request must NOT be sent in a background run (or '' if it may be sent).
 * `request.direct` is the background-send record kept on the request:
 *   { status: 'sending' | 'done' | 'failed' | 'unknown', recordId?, error?, at }
 * 'sending'/'unknown' mean a final push may have reached the site without our knowing the
 * result - never resend those automatically (that is how double submissions happen).
 */
export function directSkipReason(request, { isDone, fillable }) {
  const d = request.direct || {};
  if (d.status === 'done' || isDone) return 'כבר הוזנה';
  if (d.status === 'sending' || d.status === 'unknown') {
    return 'ייתכן שכבר נשלחה (הריצה הקודמת נקטעה) – בדוק ברשימת הבקשות באתר, ואם לא קיימת סמן "✗ סמן ככישלון" ונסה שוב';
  }
  if (!fillable) return 'דורשת תיקון';
  if (request.outOfBudget) return 'חורגת מתקציב';
  return '';
}

/** Random wait between two requests of a background run, in ms (8-15 s). A single operator
 * filling the forms takes about a minute per request; this keeps a run well below anything
 * that looks like a bot burst while still doing ~5 requests a minute. */
export function requestGapMs(rand = Math.random) {
  return Math.round(8000 + rand() * 7000);
}

/**
 * Reads the balance of every open budget source straight from the site (the same rule the
 * request form uses for its source dropdown), one budget at a time with a pause between
 * calls. Runs in the site tab (MAIN world), so - like ftDirectSubmit - it must be fully
 * self-contained. Returns { ok, remaining: { [source name]: balance }, error? }; names are
 * whitespace-normalized, matching the home page's balances table.
 */
export async function ftReadBalances(input, deps) {
  const env = deps || {
    fetch: (...a) => fetch(...a),
    localStorage: window.localStorage,
    document: window.document,
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  };
  const BASE = 'https://ifcjil.formtitan.com/webprojects';
  const HOME = 'https://ifcjil.formtitan.com/ftproject/ifcjaid/IFCJAIDHOME';
  const ACCOUNT = 'ec14481b-095b-44b8-875c-69e87aa34b2f';
  const DATE = '05a35fde-25e1-4823-9dc4-7e40a7523a1b';
  const BUDGET_LABEL = 'fb183616-3946-40fb-a13b-326aa080fd42';
  const SOURCE_LIST = 'f6ca8166-9ce6-4fe7-b08d-67e39d9a4434';
  const SK = 'view:e424#-#p298:e424:';
  const BALANCE = SK + 'e72fa07b-6b14-4d4d-959b-f5e091a1a605';
  const norm = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
  const asList = (v) => (v == null ? [] : Array.isArray(v) ? v : [v]);

  let headers = null;
  const ls = env.localStorage;
  const tokens = {};
  for (let i = 0; !input.authHeaders && i < ls.length; i++) {
    const v = ls.getItem(ls.key(i));
    if (/^[0-9a-f]{704}$/.test(v || '')) tokens[ls.key(i).length] = v;
  }
  // A city's own login (multi-city mode) always wins over whatever the site tab is logged in as.
  if (input.authHeaders) {
    headers = { kbgr8jmwl3r1ffbw3nilg: input.authHeaders.kbgr8jmwl3r1ffbw3nilg, tc4gftmj5twjryy3bxcbqs3n: input.authHeaders.tc4gftmj5twjryy3bxcbqs3n };
  } else if (tokens[21] && tokens[22]) {
    headers = { kbgr8jmwl3r1ffbw3nilg: tokens[21], tc4gftmj5twjryy3bxcbqs3n: tokens[22] };
  } else {
    const fb = input.fallbackAuthHeaders || {};
    if (!fb.kbgr8jmwl3r1ffbw3nilg || !fb.tc4gftmj5twjryy3bxcbqs3n) return { ok: false, remaining: {}, error: 'האתר לא מחובר' };
    headers = { kbgr8jmwl3r1ffbw3nilg: fb.kbgr8jmwl3r1ffbw3nilg, tc4gftmj5twjryy3bxcbqs3n: fb.tc4gftmj5twjryy3bxcbqs3n };
  }
  headers = { 'Content-Type': 'application/json', fturl: HOME, ...headers };
  let svParams = input.svParams || null;
  try {
    const tag = !svParams && env.document && env.document.getElementById('__FT__STATIC__');
    if (tag) svParams = JSON.parse(tag.textContent).svParams;
  } catch (e) {
    svParams = null;
  }
  const accountId = svParams && svParams[ACCOUNT];
  if (!accountId) return { ok: false, remaining: {}, error: 'לא נמצאו פרטי המשתמש המחובר באתר' };

  const gap = input.callGapMs || [600, 1500];
  const remaining = {};
  const byBudget = {}; // budget label -> its open source names (to spot new sources)
  let calls = 0;
  try {
    for (const label of input.budgetLabels || []) {
      if (calls++ && env.sleep) await env.sleep(gap[0] + Math.random() * (gap[1] - gap[0]));
      const budget = String(label).replace(/"/g, '');
      const res = await env.fetch(`${BASE}/get/sfmapping`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          data: {
            list: {
              [SOURCE_LIST]: {
                [`param#-#${ACCOUNT}`]: accountId,
                [`param#-#${DATE}`]: input.dateISO,
                [`param#-#${BUDGET_LABEL}`]: budget,
                'static#-#true': '',
                'static#-#false': '',
              },
            },
            ruleUID: null,
            guid: null,
            processRule: 'action',
            elemUID: 'e424',
          },
        }),
      });
      if ([403, 429, 503].includes(res.status)) return { ok: false, remaining, blocked: true, error: `האתר החזיר ${res.status}` };
      const json = JSON.parse(await res.text());
      if (json.status !== 'success') return { ok: false, remaining, error: 'האתר לא מחובר' };
      const d = json.data || {};
      const names = asList(d[SK + 'text']);
      const balances = asList(d[BALANCE]);
      byBudget[label] = names.map(norm).filter(Boolean);
      names.forEach((n, i) => {
        const b = Number(balances[i]);
        if (norm(n) && Number.isFinite(b)) remaining[norm(n)] = b;
      });
    }
  } catch (e) {
    return { ok: false, remaining, error: e.message || String(e) };
  }
  return { ok: Object.keys(remaining).length > 0, remaining, byBudget, error: Object.keys(remaining).length ? undefined : 'לא נמצאו מקורות' };
}
