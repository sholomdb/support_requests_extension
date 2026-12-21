import { ftDirectSubmit, ftReadBalances } from '../shared/ft-direct.js';
import { ftPageFetch, ftFetchSvParams, ftCurrentSvParams } from '../shared/site-page.js';
import { buildSmsRequest, buildVerifyRequest, parseVerifyResponse, HOME_URL } from '../shared/ft-login.js';
import { checkCityIdentity, getAllCityAuth, saveCityAuth, getCityAuth } from '../shared/city-auth.js';
import { AID_LIST_URL, SEARCH_BUTTON, SEARCH_BUTTON_TEXT, isListCall, buildListReplay, elemUIDOf } from '../shared/site-list.js';

const DASHBOARD_URL = chrome.runtime.getURL('dashboard/dashboard.html');

// The toolbar icon opens the dashboard (one tab, reused). The classic side panel is still
// reachable from the dashboard.
chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: false }).catch(() => {});
chrome.action.onClicked.addListener(async () => {
  const [tab] = await chrome.tabs.query({ url: DASHBOARD_URL + '*' });
  if (tab) {
    await chrome.tabs.update(tab.id, { active: true });
    await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
  } else {
    await chrome.tabs.create({ url: DASHBOARD_URL });
  }
});

// The API traffic recorder was removed - drop its stored log/flag from older installs.
chrome.runtime.onInstalled.addListener(() => {
  chrome.storage.local.remove(['apiTrafficLog', 'apiRecording']).catch(() => {});
});

const SITE_HOME = HOME_URL;
const API_GET = 'https://ifcjil.formtitan.com/webprojects/get/sfmapping';
const WORKER_TAB_KEY = 'directWorkerTabId';
const LIST_TEMPLATE_KEY = 'listCallTemplate';
const LEGACY = '__legacy__';

function waitForTabComplete(tabId, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      chrome.tabs.onUpdated.removeListener(onUpdated);
      reject(new Error('האתר לא נטען בזמן'));
    }, timeoutMs);
    function onUpdated(id, info) {
      if (id === tabId && info.status === 'complete') {
        clearTimeout(timer);
        chrome.tabs.onUpdated.removeListener(onUpdated);
        resolve();
      }
    }
    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.get(tabId).then((t) => {
      if (t.status === 'complete') onUpdated(tabId, { status: 'complete' });
    }, reject);
  });
}

/** The extension's own site tab: opened in the background (never focused) and shared by every
 * city. Calls are sent from inside it so they go out exactly like the site's own (same origin);
 * which account a call acts for is set by the tokens it carries, not by this tab. */
let workerTabPromise = null;
async function workerTab() {
  const { [WORKER_TAB_KEY]: saved } = await chrome.storage.session.get(WORKER_TAB_KEY);
  if (saved) {
    try {
      const t = await chrome.tabs.get(saved);
      if (t.url?.startsWith('https://ifcjil.formtitan.com/')) {
        if (t.status !== 'complete') await waitForTabComplete(t.id);
        return t.id;
      }
    } catch (e) {
      /* closed */
    }
  }
  // Several cities may ask at once: open only one tab.
  if (!workerTabPromise) {
    workerTabPromise = (async () => {
      const tab = await chrome.tabs.create({ url: SITE_HOME, active: false });
      await chrome.storage.session.set({ [WORKER_TAB_KEY]: tab.id });
      await waitForTabComplete(tab.id);
      return tab.id;
    })().finally(() => {
      workerTabPromise = null;
    });
  }
  return workerTabPromise;
}

async function closeWorkerTab() {
  const { [WORKER_TAB_KEY]: saved } = await chrome.storage.session.get(WORKER_TAB_KEY);
  await chrome.storage.session.remove(WORKER_TAB_KEY);
  if (saved) await chrome.tabs.remove(saved).catch(() => {});
}

async function inWorker(func, args) {
  const tabId = await workerTab();
  const [res] = await chrome.scripting.executeScript({ target: { tabId }, world: 'MAIN', func, args });
  return res?.result;
}

// --- queues ------------------------------------------------------------------------------
// One queue per city (and one for the classic side panel): inside a city the site never sees
// two calls at once. Different cities run side by side - the operator allowed that.
const chains = new Map();
let pending = 0;
function enqueue(key, fn) {
  pending++;
  const job = (chains.get(key) || Promise.resolve()).then(fn);
  chains.set(key, job.catch(() => {}));
  return job.finally(() => {
    pending--;
    closeWorkerTabWhenIdle();
  });
}

// Runs: at most one per city. The classic side panel's run uses the browser's own login, which
// may be any city's, so it never runs together with a city run.
const runs = new Map(); // key -> { id, lastSeen }
const RUN_STALE_MS = 3 * 60 * 1000;
function liveRuns() {
  const now = Date.now();
  for (const [k, r] of runs) if (now - r.lastSeen > RUN_STALE_MS) runs.delete(k);
  return runs;
}
function claimRun(key, id) {
  const live = liveRuns();
  const mine = live.get(key);
  if (mine && mine.id !== id) return false;
  if (key === LEGACY && [...live.keys()].some((k) => k !== LEGACY)) return false;
  if (key !== LEGACY && live.has(LEGACY)) return false;
  live.set(key, { id, lastSeen: Date.now() });
  return true;
}
function endRun(key, id) {
  if (runs.get(key)?.id === id) runs.delete(key);
  closeWorkerTabWhenIdle();
}

let idleTimer = null;
function closeWorkerTabWhenIdle() {
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => {
    if (!pending && !liveRuns().size) closeWorkerTab();
  }, 20000);
}

// --- legacy (classic side panel, the browser's own login) --------------------------------
async function legacySubmit(input) {
  const { ftAuth } = await chrome.storage.local.get('ftAuth');
  if (ftAuth?.headers) input = { ...input, fallbackAuthHeaders: ftAuth.headers };
  try {
    return (await inWorker(ftDirectSubmit, [input])) || { ok: false, stage: 'auth', submitted: false, error: 'לא התקבלה תשובה מלשונית האתר' };
  } catch (e) {
    return { ok: false, stage: 'auth', submitted: false, error: `לשונית האתר ברקע לא נטענה (${e.message}) – בדוק את החיבור לאינטרנט ושהאתר פתוח` };
  }
}

async function legacyBalances(input) {
  const { ftAuth } = await chrome.storage.local.get('ftAuth');
  if (ftAuth?.headers) input = { ...input, fallbackAuthHeaders: ftAuth.headers };
  try {
    return (await inWorker(ftReadBalances, [input])) || { ok: false, remaining: {}, error: 'לא התקבלה תשובה מלשונית האתר' };
  } catch (e) {
    return { ok: false, remaining: {}, error: `לשונית האתר ברקע לא נטענה (${e.message})` };
  }
}

// --- per city ----------------------------------------------------------------------------
async function cityAuthOrError(city) {
  const auth = await getCityAuth(city);
  if (!auth?.headers || !auth?.svParams) return { error: `${city} לא מחוברת – התחבר (SMS) קודם` };
  return { auth };
}

async function citySubmit(city, input) {
  const { auth, error } = await cityAuthOrError(city);
  if (error) return { ok: false, stage: 'auth', submitted: false, error };
  try {
    const res = await inWorker(ftDirectSubmit, [{ ...input, authHeaders: auth.headers, svParams: auth.svParams }]);
    return res || { ok: false, stage: 'auth', submitted: false, error: 'לא התקבלה תשובה מלשונית האתר' };
  } catch (e) {
    // Nothing ran in the page, so nothing was sent.
    return { ok: false, stage: 'auth', submitted: false, error: `לשונית האתר ברקע לא נטענה (${e.message}) – בדוק את החיבור לאינטרנט` };
  }
}

async function cityBalances(city, input) {
  const { auth, error } = await cityAuthOrError(city);
  if (error) return { ok: false, remaining: {}, error, auth: true };
  try {
    const res = await inWorker(ftReadBalances, [{ ...input, authHeaders: auth.headers, svParams: auth.svParams }]);
    return res || { ok: false, remaining: {}, error: 'לא התקבלה תשובה מלשונית האתר' };
  } catch (e) {
    return { ok: false, remaining: {}, error: `לשונית האתר ברקע לא נטענה (${e.message})` };
  }
}

async function cityFetch(city, request) {
  const { auth, error } = await cityAuthOrError(city);
  if (error) return { ok: false, error };
  // The caller built the request with this city's headers already; set them again so a
  // request can never go out with another city's tokens.
  const headers = { ...(request.headers || {}), ...auth.headers };
  try {
    return (await inWorker(ftPageFetch, [{ ...request, headers }])) || { ok: false, error: 'אין תשובה' };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

/** Asks the site to send the city's SMS code. */
async function citySms({ loginId, password }) {
  try {
    const r = await inWorker(ftPageFetch, [buildSmsRequest(loginId, password)]);
    if (!r?.ok) return { ok: false, error: r?.error || 'בקשת SMS נכשלה' };
    if (r.status < 200 || r.status >= 300) return { ok: false, error: `האתר החזיר ${r.status}` };
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

/** Verifies the code, then reads the home page once - while the browser's login is this
 * city's - and keeps the city's tokens + page values, after checking they are its own. Runs
 * on one queue for all cities, so two logins never interleave. */
async function cityVerify({ city, loginId, password, code }) {
  try {
    const r = await inWorker(ftPageFetch, [buildVerifyRequest(loginId, password, String(code).trim())]);
    if (!r?.ok) return { ok: false, error: r?.error || 'האימות נכשל' };
    const parsed = parseVerifyResponse(r.text);
    if (!parsed.ok) return { ok: false, error: parsed.error };
    const sv = await inWorker(ftFetchSvParams, [SITE_HOME]);
    if (!sv?.ok) return { ok: false, error: `ההתחברות הצליחה אבל פרטי החשבון לא נקראו: ${sv?.error || ''}` };
    const check = checkCityIdentity({ city, svParams: sv.svParams, loginId, others: await getAllCityAuth() });
    if (!check.ok) return { ok: false, error: check.error };
    const auth = { headers: parsed.auth.headers, svParams: sv.svParams, ts: new Date().toISOString(), loginId };
    await saveCityAuth(city, auth);
    // The classic side panel keeps using the latest login.
    await chrome.storage.local.set({ ftAuth: parsed.auth });
    return { ok: true, ts: auth.ts };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

// --- request list (reconcile) ------------------------------------------------------------
const LIST_REC_ID = 'ftListRecorderBg';
const LIST_TIMEOUT_MS = 45000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function clickInTab(tabId, selector, text) {
  try {
    const res = await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      func: (sel, label) => {
        const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();
        const el =
          document.querySelector(sel) ||
          [...document.querySelectorAll('button, [role="button"], a, input[type="button"], input[type="submit"]')].find(
            (b) => norm(b.innerText || b.value) === label,
          );
        if (!el) return false;
        const target = el.matches('button, a, input[type="button"], input[type="submit"]')
          ? el
          : el.querySelector('button, a, [role="button"], input[type="button"]') || el;
        target.click();
        return true;
      },
      args: [selector, text],
    });
    return res.some((r) => r.result === true);
  } catch (e) {
    return false;
  }
}

/** Learns the shape of the site's list call once: opens the request-list page in a background
 * tab with the recorder armed, clicks its search button and keeps the call the page sends
 * (with the page's own values, to swap for each city's). Needs the browser to be logged in to
 * the site (any city). */
async function captureListTemplate(auth) {
  let tabId = null;
  let lastUrl = '';
  let buttonFound = false;
  const seen = new Set();
  try {
    // The tab starts on the home page, so the city's login can be handed to the list page
    // (sessionStorage is per tab + site) before it loads: the recorder gives it to the page's
    // own calls when the page has no login of its own (the extension's login).
    const tab = await chrome.tabs.create({ url: SITE_HOME, active: false });
    tabId = tab.id;
    await waitForTabComplete(tabId);
    if (auth?.headers) {
      await chrome.scripting.executeScript({
        target: { tabId },
        world: 'MAIN',
        func: (h) => sessionStorage.setItem('__ftListRecAuth', JSON.stringify(h)),
        args: [{ kbgr8jmwl3r1ffbw3nilg: auth.headers.kbgr8jmwl3r1ffbw3nilg, tc4gftmj5twjryy3bxcbqs3n: auth.headers.tc4gftmj5twjryy3bxcbqs3n }],
      });
    }
    await chrome.scripting.unregisterContentScripts({ ids: [LIST_REC_ID] }).catch(() => {});
    await chrome.scripting.registerContentScripts([
      { id: LIST_REC_ID, matches: ['https://ifcjil.formtitan.com/*'], js: ['content/list-recorder.js'], runAt: 'document_start', allFrames: true, world: 'MAIN', persistAcrossSessions: false },
    ]);
    await chrome.tabs.update(tabId, { url: AID_LIST_URL });
    const until = Date.now() + LIST_TIMEOUT_MS;
    let clicks = 0;
    let lastClick = 0;
    while (Date.now() < until) {
      await sleep(900);
      let entries = [];
      try {
        const res = await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, world: 'MAIN', func: () => (window.__ftListRec ? window.__ftListRec.drain() : []) });
        entries = res.flatMap((r) => r.result || []);
      } catch (e) {
        /* navigating */
      }
      for (const e of entries) seen.add(elemUIDOf(e.requestBody) || String(e.url || '').split('/').slice(-2).join('/'));
      const call = entries.find(isListCall);
      if (call) {
        const svRes = await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, world: 'MAIN', func: ftCurrentSvParams });
        const svParams = svRes.map((r) => r.result).find(Boolean) || {};
        const template = { body: call.requestBody, svParams, at: new Date().toISOString() };
        await chrome.storage.local.set({ [LIST_TEMPLATE_KEY]: template });
        return { ok: true, template };
      }
      const t = await chrome.tabs.get(tabId).catch(() => null);
      lastUrl = t?.url || lastUrl;
      const ready = t?.status === 'complete' && /Aid_list/i.test(t.url || '');
      if (ready && (clicks === 0 || (clicks === 1 && Date.now() - lastClick > 15000)) && (await clickInTab(tabId, SEARCH_BUTTON, SEARCH_BUTTON_TEXT))) {
        clicks++;
        lastClick = Date.now();
        buttonFound = true;
      }
    }
    const page = lastUrl.replace('https://ifcjil.formtitan.com', '') || '?';
    return {
      ok: false,
      error: `רשימת הבקשות לא נטענה מהאתר (דף: ${page}, כפתור "${SEARCH_BUTTON_TEXT}": ${buttonFound ? 'נלחץ' : 'לא נמצא'}, קריאות שנראו: ${[...seen].join(', ') || 'אין'})`,
    };
  } catch (e) {
    return { ok: false, error: e.message };
  } finally {
    await chrome.scripting.unregisterContentScripts({ ids: [LIST_REC_ID] }).catch(() => {});
    if (tabId) await chrome.tabs.remove(tabId).catch(() => {});
  }
}

let captureJob = null;
async function listTemplate(fresh = false, auth = null) {
  if (!fresh) {
    const { [LIST_TEMPLATE_KEY]: t } = await chrome.storage.local.get(LIST_TEMPLATE_KEY);
    if (t?.body) return { ok: true, template: t };
  }
  if (!captureJob) captureJob = captureListTemplate(auth).finally(() => (captureJob = null));
  return captureJob;
}

/** The city's request list from `fromDate`, read with its own login. Returns { ok, text } -
 * the raw response for site-list.parseListResponse. */
async function cityList(city, fromDate) {
  const { auth, error } = await cityAuthOrError(city);
  if (error) return { ok: false, error };
  for (const fresh of [false, true]) {
    const t = await listTemplate(fresh, auth);
    if (!t.ok) return t;
    let body;
    try {
      body = buildListReplay(t.template, { fromDate, citySv: auth.svParams });
    } catch (e) {
      continue;
    }
    const r = await inWorker(ftPageFetch, [{ url: API_GET, method: 'POST', headers: { 'Content-Type': 'application/json', fturl: SITE_HOME, ...auth.headers }, body }]);
    if (!r?.ok) return { ok: false, error: r?.error || 'אין תשובה' };
    if ([403, 429, 503].includes(r.status)) return { ok: false, blocked: true, error: `האתר החזיר ${r.status}` };
    let status = '';
    try {
      status = JSON.parse(r.text).status;
    } catch (e) {
      status = '';
    }
    if (status === 'success') return { ok: true, text: r.text };
  }
  return { ok: false, error: 'האתר לא החזיר את רשימת הבקשות (ייתכן שהסשן של העיר פג – התחבר שוב)' };
}

// --- messages ----------------------------------------------------------------------------
function reply(promise, sendResponse, fallback) {
  promise.then(sendResponse, (e) => sendResponse({ ...fallback, error: e.message || String(e) }));
  return true;
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  const city = message.city;
  switch (message.type) {
    // classic side panel
    case 'READ_BALANCES':
      return reply(enqueue(LEGACY, () => legacyBalances(message.input)), sendResponse, { ok: false, remaining: {} });
    case 'GET_ACTIVE_TAB':
      chrome.tabs.query({ active: true, currentWindow: true }).then(([tab]) => sendResponse({ tabId: tab?.id, url: tab?.url }));
      return true;
    case 'DIRECT_RUN_START':
      sendResponse({ ok: claimRun(LEGACY, message.runId) });
      return false;
    case 'DIRECT_SUBMIT':
      if (!claimRun(LEGACY, message.runId)) {
        sendResponse({ ok: false, stage: 'auth', submitted: false, error: 'הזנה ברקע כבר רצה (בחלון אחר או במסך הערים)' });
        return false;
      }
      return reply(
        enqueue(LEGACY, () => legacySubmit(message.input)).finally(() => {
          if (runs.get(LEGACY)?.id === message.runId) runs.get(LEGACY).lastSeen = Date.now();
        }),
        sendResponse,
        { ok: false, stage: 'auth', submitted: false },
      );
    case 'DIRECT_DONE':
      endRun(LEGACY, message.runId);
      sendResponse({ ok: true });
      return false;

    // dashboard (one login per city)
    case 'CITY_SMS':
      return reply(enqueue('login', () => citySms(message)), sendResponse, { ok: false });
    case 'CITY_VERIFY':
      return reply(enqueue('login', () => cityVerify(message)), sendResponse, { ok: false });
    case 'CITY_RUN_START':
      sendResponse({ ok: claimRun(city, message.runId) });
      return false;
    case 'CITY_RUN_DONE':
      endRun(city, message.runId);
      sendResponse({ ok: true });
      return false;
    case 'CITY_SUBMIT':
      if (!claimRun(city, message.runId)) {
        sendResponse({ ok: false, stage: 'auth', submitted: false, error: 'הזנה כבר רצה לעיר הזו (בחלון אחר או בפאנל הצד)' });
        return false;
      }
      return reply(
        enqueue(city, () => citySubmit(city, message.input)).finally(() => {
          if (runs.get(city)?.id === message.runId) runs.get(city).lastSeen = Date.now();
        }),
        sendResponse,
        { ok: false, stage: 'auth', submitted: false },
      );
    case 'CITY_BALANCES':
      return reply(enqueue(city, () => cityBalances(city, message.input)), sendResponse, { ok: false, remaining: {} });
    case 'CITY_FETCH':
      return reply(enqueue(city, () => cityFetch(city, message.request)), sendResponse, { ok: false });
    case 'CITY_LIST':
      return reply(enqueue(city, () => cityList(city, message.fromDate)), sendResponse, { ok: false });
    case 'OPEN_SIDE_PANEL':
      chrome.sidePanel
        .open({ windowId: message.windowId })
        .then(() => sendResponse({ ok: true }), (e) => sendResponse({ ok: false, error: e.message }));
      return true;
    default:
      return false;
  }
});
