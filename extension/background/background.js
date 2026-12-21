import { ftDirectSubmit, ftReadBalances } from '../shared/ft-direct.js';

chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});

// The API traffic recorder was removed - drop its stored log/flag from older installs.
chrome.runtime.onInstalled.addListener(() => {
  chrome.storage.local.remove(['apiTrafficLog', 'apiRecording']).catch(() => {});
});

const SITE_HOME = 'https://ifcjil.formtitan.com/ftproject/ifcjaid/IFCJAIDHOME';
const WORKER_TAB_KEY = 'directWorkerTabId';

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

/** The background run's own site tab: opened once, in the background (never focused), and
 * reused for every request of the run. Requests are sent from inside it so they go out
 * exactly like the site's own calls (same origin, the site's own session). */
async function workerTab() {
  const { [WORKER_TAB_KEY]: saved } = await chrome.storage.session.get(WORKER_TAB_KEY);
  if (saved) {
    try {
      const t = await chrome.tabs.get(saved);
      if (t.url?.startsWith('https://ifcjil.formtitan.com/')) return t.id;
    } catch (e) {
      /* closed */
    }
  }
  const tab = await chrome.tabs.create({ url: SITE_HOME, active: false });
  await chrome.storage.session.set({ [WORKER_TAB_KEY]: tab.id });
  await waitForTabComplete(tab.id);
  return tab.id;
}

async function closeWorkerTab() {
  const { [WORKER_TAB_KEY]: saved } = await chrome.storage.session.get(WORKER_TAB_KEY);
  await chrome.storage.session.remove(WORKER_TAB_KEY);
  if (saved) await chrome.tabs.remove(saved).catch(() => {});
}

// One background run at a time, across every open side panel, and one request at a time
// inside it: submits are chained, so even two callers can never hit the site in parallel.
let submitChain = Promise.resolve();
let activeRun = null; // { id, lastSeen }
const RUN_STALE_MS = 3 * 60 * 1000;

function claimRun(id) {
  const now = Date.now();
  if (activeRun && activeRun.id !== id && now - activeRun.lastSeen < RUN_STALE_MS) return false;
  activeRun = { id, lastSeen: now };
  return true;
}

async function directSubmit(input) {
  const tabId = await workerTab();
  // Tokens from the extension's own login, used when the site tab has none of its own.
  const { ftAuth } = await chrome.storage.local.get('ftAuth');
  if (ftAuth?.headers) input = { ...input, fallbackAuthHeaders: ftAuth.headers };
  let res;
  try {
    [res] = await chrome.scripting.executeScript({
      target: { tabId },
      world: 'MAIN',
      func: ftDirectSubmit,
      args: [input],
    });
  } catch (e) {
    // Nothing ran in the page, so nothing was sent.
    return { ok: false, stage: 'auth', submitted: false, error: `לשונית האתר ברקע לא נטענה (${e.message}) – בדוק את החיבור לאינטרנט ושהאתר פתוח` };
  }
  return res?.result || { ok: false, stage: 'auth', submitted: false, error: 'לא התקבלה תשובה מלשונית האתר' };
}

/** Reads every source balance through the site's API, from the worker tab. Queued behind
 * any submit in progress, so the site never sees two calls at once. */
async function readBalances(input) {
  const tabId = await workerTab();
  const { ftAuth } = await chrome.storage.local.get('ftAuth');
  if (ftAuth?.headers) input = { ...input, fallbackAuthHeaders: ftAuth.headers };
  try {
    const [res] = await chrome.scripting.executeScript({ target: { tabId }, world: 'MAIN', func: ftReadBalances, args: [input] });
    return res?.result || { ok: false, remaining: {}, error: 'לא התקבלה תשובה מלשונית האתר' };
  } catch (e) {
    return { ok: false, remaining: {}, error: `לשונית האתר ברקע לא נטענה (${e.message})` };
  } finally {
    if (!activeRun) await closeWorkerTab();
  }
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message.type === 'READ_BALANCES') {
    const job = submitChain.then(() => readBalances(message.input));
    submitChain = job.catch(() => {});
    job.then(sendResponse, (e) => sendResponse({ ok: false, remaining: {}, error: e.message || String(e) }));
    return true;
  }
  if (message.type === 'GET_ACTIVE_TAB') {
    chrome.tabs.query({ active: true, currentWindow: true }).then(([tab]) => {
      sendResponse({ tabId: tab?.id, url: tab?.url });
    });
    return true;
  }
  if (message.type === 'DIRECT_RUN_START') {
    sendResponse({ ok: claimRun(message.runId) });
    return false;
  }
  if (message.type === 'DIRECT_SUBMIT') {
    if (!claimRun(message.runId)) {
      sendResponse({ ok: false, stage: 'auth', submitted: false, error: 'הזנה ברקע כבר רצה בחלון אחר' });
      return false;
    }
    const job = submitChain.then(() => directSubmit(message.input));
    submitChain = job.catch(() => {});
    job.then(sendResponse, (e) =>
      sendResponse({ ok: false, stage: 'auth', submitted: false, error: e.message || String(e) }),
    ).finally(() => {
      if (activeRun?.id === message.runId) activeRun.lastSeen = Date.now();
    });
    return true;
  }
  if (message.type === 'DIRECT_DONE') {
    if (activeRun?.id === message.runId) activeRun = null;
    closeWorkerTab().then(() => sendResponse({ ok: true }));
    return true;
  }
  return false;
});
