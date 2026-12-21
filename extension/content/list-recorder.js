/**
 * "📥 בדיקת התאמה מול האתר" - a short-lived hook in the site page's own JS world (MAIN).
 *
 * The side panel injects this only while it reads the request list (as a temporary
 * document_start script for the list page it opens), and removes it when done. It watches
 * the page's own fetch/XHR calls to the site and keeps each call's URL, request body and
 * response body - never its headers, which carry the login. The panel drains the kept calls
 * every second or so and picks out the one that returned the request list
 * (see shared/site-list.js).
 *
 * The panel also leaves an instruction in this tab's sessionStorage
 * (REWRITE_KEY, set before it opens the list page): set a field in one call's request body -
 * the list call's "from date" - before the page sends it. rewriteBody is a copy of
 * shared/site-list.js rewriteBody (a page script can't import it).
 */
(() => {
  if (window.__ftListRec) return;

  const MAX_BODY = 5 * 1024 * 1024;
  const MAX_ENTRIES = 40;
  const entries = [];
  const REWRITE_KEY = '__ftListRecRewrite';
  let rewrite = null;
  try {
    rewrite = JSON.parse(sessionStorage.getItem(REWRITE_KEY) || 'null');
  } catch (e) {
    rewrite = null;
  }

  // Multi-city mode: the city's login (token headers) for a page that has none of its own -
  // the extension's login keeps its tokens in the extension, not in the site's localStorage,
  // so the page's own calls would go out without them. Only ever set in the extension's own
  // background tab.
  const AUTH_KEY = '__ftListRecAuth';
  let auth = null;
  try {
    auth = JSON.parse(sessionStorage.getItem(AUTH_KEY) || 'null');
  } catch (e) {
    auth = null;
  }
  const TOKEN_A = 'kbgr8jmwl3r1ffbw3nilg';
  const TOKEN_B = 'tc4gftmj5twjryy3bxcbqs3n';
  if (auth && auth[TOKEN_A] && auth[TOKEN_B]) {
    // The site keeps each token under an obfuscated key as long as its header name.
    const origGetItem = Storage.prototype.getItem;
    Storage.prototype.getItem = function (key) {
      const v = origGetItem.call(this, key);
      if (v == null && this === window.localStorage && typeof key === 'string') {
        if (key.length === TOKEN_A.length) return auth[TOKEN_A];
        if (key.length === TOKEN_B.length) return auth[TOKEN_B];
      }
      return v;
    };
  }
  const withAuthHeaders = (headers) => {
    if (!auth) return headers;
    const h = new Headers(headers || {});
    for (const k of [TOKEN_A, TOKEN_B]) if (!h.get(k) && auth[k]) h.set(k, auth[k]);
    return h;
  };

  const rewriteBody = (body) => {
    if (!rewrite || typeof body !== 'string' || !body.includes(`"${rewrite.elemUID}"`)) return body;
    let json;
    try {
      json = JSON.parse(body);
    } catch (e) {
      return body;
    }
    const data = json && json.data;
    if (!data || data.elemUID !== rewrite.elemUID || !data.list) return body;
    for (const row of Object.values(data.list)) {
      if (!row || typeof row !== 'object') continue;
      for (const [k, v] of Object.entries(rewrite.set || {})) if (k in row) row[k] = v;
    }
    return JSON.stringify(json);
  };

  const isSiteCall = (url) => {
    try {
      return new URL(url, location.href).hostname.endsWith('formtitan.com');
    } catch (e) {
      return false;
    }
  };
  const cap = (s) => {
    const str = String(s ?? '');
    return str.length > MAX_BODY ? str.slice(0, MAX_BODY) + `…[truncated ${str.length}]` : str;
  };
  const keep = (entry) => {
    entries.push(entry);
    if (entries.length > MAX_ENTRIES) entries.splice(0, entries.length - MAX_ENTRIES);
  };
  const bodyToText = async (body) => {
    if (body == null) return '';
    if (typeof body === 'string') return body;
    if (body instanceof FormData) {
      const parts = [];
      for (const [k, v] of body.entries()) parts.push(`${k}=${typeof v === 'string' ? v : '[file]'}`);
      return 'FormData:\n' + parts.join('\n');
    }
    if (body instanceof URLSearchParams) return body.toString();
    if (body instanceof Blob) {
      try {
        return await body.text();
      } catch (e) {
        return '[blob]';
      }
    }
    try {
      return JSON.stringify(body);
    } catch (e) {
      return String(body);
    }
  };

  const origFetch = window.fetch;
  const wrappedFetch = async function (input, init) {
    const url = typeof input === 'string' ? input : input?.url || String(input);
    if (!isSiteCall(url)) return origFetch.apply(this, arguments);
    const method = (init?.method || (typeof input === 'object' && input?.method) || 'GET').toUpperCase();
    let args = arguments;
    if (init && typeof init.body === 'string') {
      const body = rewriteBody(init.body);
      if (body !== init.body) args = [input, { ...init, body }];
    }
    if (auth) args = [args[0], { ...(args[1] || {}), headers: withAuthHeaders(args[1]?.headers || (typeof input === 'object' ? input.headers : undefined)) }];
    const requestBody = await bodyToText(args[1]?.body);
    const res = await origFetch.apply(this, args);
    const ctype = res.headers.get('content-type') || '';
    if (!ctype.includes('event-stream')) {
      res.clone().text().then(
        (t) => keep({ ts: new Date().toISOString(), page: location.href, via: 'fetch', method, url: new URL(url, location.href).href, status: res.status, contentType: ctype, requestBody: cap(requestBody), responseBody: cap(t) }),
        () => {}
      );
    }
    return res;
  };
  window.fetch = wrappedFetch;

  const XHR = window.XMLHttpRequest.prototype;
  const origOpen = XHR.open;
  const origSend = XHR.send;
  XHR.open = function (method, url) {
    this.__ftListRec = isSiteCall(url) ? { method: String(method).toUpperCase(), url: new URL(url, location.href).href } : null;
    return origOpen.apply(this, arguments);
  };
  const origSetHeader = XHR.setRequestHeader;
  XHR.setRequestHeader = function (name, value) {
    (this.__ftSetHeaders = this.__ftSetHeaders || new Set()).add(String(name).toLowerCase());
    return origSetHeader.apply(this, arguments);
  };
  XHR.send = function (body) {
    const rec = this.__ftListRec;
    if (rec && auth) {
      for (const k of [TOKEN_A, TOKEN_B]) if (auth[k] && !this.__ftSetHeaders?.has(k)) origSetHeader.call(this, k, auth[k]);
    }
    if (rec) {
      body = rewriteBody(body);
      const bodyText = bodyToText(body);
      this.addEventListener('loadend', () => {
        let text = '';
        try {
          text = this.responseType === '' || this.responseType === 'text' ? this.responseText : `[responseType=${this.responseType}]`;
        } catch (e) {
          text = '[unreadable]';
        }
        bodyText.then((requestBody) =>
          keep({ ts: new Date().toISOString(), page: location.href, via: 'xhr', method: rec.method, url: rec.url, status: this.status, contentType: this.getResponseHeader?.('content-type') || '', requestBody: cap(requestBody), responseBody: cap(text) })
        );
      });
      return origSend.call(this, body);
    }
    return origSend.apply(this, arguments);
  };

  window.__ftListRec = {
    /** The calls kept since the last drain (and forgets them). */
    drain() {
      return entries.splice(0, entries.length);
    },
    /** Puts fetch/XHR back as they were. */
    uninstall() {
      if (window.fetch === wrappedFetch) window.fetch = origFetch;
      XHR.open = origOpen;
      XHR.send = origSend;
      XHR.setRequestHeader = origSetHeader;
      entries.length = 0;
      try {
        sessionStorage.removeItem(REWRITE_KEY);
        sessionStorage.removeItem(AUTH_KEY);
      } catch (e) {}
      delete window.__ftListRec;
    },
  };
})();
