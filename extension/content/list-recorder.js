/**
 * "🎙 למד את רשימת הבקשות" - a short-lived recorder in the site page's own JS world (MAIN).
 *
 * The side panel injects this only while the operator is recording (into the open tab, and
 * as a temporary document_start script for pages loaded meanwhile), and removes it when they
 * finish. It watches the page's own fetch/XHR calls to the site and keeps each call's URL,
 * request body and response body - never its headers, which carry the login. The panel
 * drains the kept calls every second or so and picks out the one that returned the request
 * list (see shared/list-capture.js).
 */
(() => {
  if (window.__ftListRec) return;

  const MAX_BODY = 5 * 1024 * 1024;
  const MAX_ENTRIES = 40;
  const entries = [];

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
    const requestBody = await bodyToText(init?.body);
    const res = await origFetch.apply(this, arguments);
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
  XHR.send = function (body) {
    const rec = this.__ftListRec;
    if (rec) {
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
      entries.length = 0;
      delete window.__ftListRec;
    },
  };
})();
