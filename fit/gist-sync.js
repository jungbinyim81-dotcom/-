/* fit30 → secret GitHub gist (fit30.json). Token never enters fit30.v1 or backups. */
(function (root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.FitSync = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  var GIST_DESC = 'fit30-sync';
  var GIST_FILE = 'fit30.json';
  var API = 'https://api.github.com/gists';
  var DEBOUNCE_MS = 1500;
  var KEEPALIVE_MAX = 64 * 1024;
  var KEYS = {
    token: 'fit30.syncToken',
    gistId: 'fit30.syncGistId',
    pending: 'fit30.syncPending',
    status: 'fit30.syncStatus'
  };
  var MSG_TOKEN = '토큰 오류';
  var MSG_OFFLINE = '오프라인 - 나중에 다시 시도';
  var MSG_FAIL = '동기화 실패 - 나중에 다시 시도';

  function syncBody(state, at) {
    return {
      app: 'fit30',
      v: 1,
      at: at,
      state: Object.assign({}, state || {}, { run: null })
    };
  }

  function statusLine(rec) {
    if (!rec) return '';
    if (!rec.ok) return rec.msg || MSG_FAIL;
    if (!rec.at) return '';
    var label = rec.at;
    try {
      var d = new Date(rec.at);
      if (!isNaN(d.getTime())) label = d.toLocaleString('ko-KR');
    } catch (e) {}
    return '마지막 동기화: ' + label;
  }

  function utf8Size(s) {
    s = String(s == null ? '' : s);
    try {
      if (typeof TextEncoder === 'function') return new TextEncoder().encode(s).length;
    } catch (e) {}
    var n = 0;
    for (var i = 0; i < s.length; i++) {
      var c = s.charCodeAt(i);
      if (c < 0x80) n += 1;
      else if (c < 0x800) n += 2;
      else if (c >= 0xD800 && c <= 0xDBFF) { n += 4; i++; }
      else n += 3;
    }
    return n;
  }

  function ghHeaders(token) {
    return {
      Authorization: 'Bearer ' + token,
      Accept: 'application/vnd.github+json',
      'Content-Type': 'application/json'
    };
  }

  function fileMap(content) {
    var files = {};
    files[GIST_FILE] = { content: content };
    return files;
  }

  function isFitGist(g) {
    return !!(g && g.description === GIST_DESC && g.files &&
      Object.prototype.hasOwnProperty.call(g.files, GIST_FILE));
  }

  function nextUrl(res) {
    if (!res || !res.headers || typeof res.headers.get !== 'function') return '';
    var link = res.headers.get('link') || res.headers.get('Link') || '';
    if (!link) return '';
    var parts = String(link).split(',');
    for (var i = 0; i < parts.length; i++) {
      if (/rel="next"/.test(parts[i])) {
        var m = parts[i].match(/<([^>]+)>/);
        if (m) return m[1];
      }
    }
    return '';
  }

  function createController(opts) {
    opts = opts || {};
    var storage = opts.storage;
    var fetchFn = opts.fetch;
    var getState = opts.getState || function () { return {}; };
    var now = opts.now || function () { return new Date().toISOString(); };
    var isOnline = opts.isOnline || function () { return true; };
    var onStatus = opts.onStatus || function () {};
    var debounceMs = opts.debounceMs != null ? opts.debounceMs : DEBOUNCE_MS;
    var setTimer = opts.setTimer || function (fn, ms) { return setTimeout(fn, ms); };
    var clearTimer = opts.clearTimer || function (id) { clearTimeout(id); };

    var timer = null;
    var inflight = null;
    var again = false;
    var retryAfter = false;
    var tail = Promise.resolve();

    function storageGet(k) {
      try { return storage.getItem(k); } catch (e) { return null; }
    }
    function storageSet(k, v) {
      try { storage.setItem(k, v); } catch (e) {}
    }
    function storageDel(k) {
      try { storage.removeItem(k); } catch (e) {}
    }
    function getToken() {
      return String(storageGet(KEYS.token) || '').trim();
    }
    function markPending() { storageSet(KEYS.pending, '1'); }
    function clearPending() { storageDel(KEYS.pending); }

    function writeStatus(rec) {
      storageSet(KEYS.status, JSON.stringify(rec));
      try { onStatus(rec); } catch (e) {}
    }
    function readStatus() {
      try {
        var raw = storageGet(KEYS.status);
        if (!raw) return null;
        var rec = JSON.parse(raw);
        return rec && typeof rec === 'object' ? rec : null;
      } catch (e) { return null; }
    }
    function track(p) {
      var out = Promise.resolve(p);
      tail = out.then(function () {}, function () {});
      return out;
    }

    function setToken(value) {
      var next = String(value || '').trim();
      if (!next) { clearToken(); return; }
      var prev = getToken();
      if (next !== prev) storageDel(KEYS.gistId);
      storageSet(KEYS.token, next);
    }
    function clearToken() {
      storageDel(KEYS.token);
      storageDel(KEYS.gistId);
      storageDel(KEYS.pending);
      storageDel(KEYS.status);
      if (timer) { clearTimer(timer); timer = null; }
      try { onStatus(null); } catch (e) {}
    }

    function messageFor(e) {
      if (e && e.code === 'token') return MSG_TOKEN;
      if (e && e.code === 'offline') return MSG_OFFLINE;
      return MSG_FAIL;
    }
    function fail(code, status) {
      var err = new Error(code);
      err.code = code;
      if (status) err.status = status;
      return err;
    }
    async function request(url, opt) {
      try {
        return await fetchFn(url, opt);
      } catch (e) {
        throw fail('offline');
      }
    }
    function assertOk(res) {
      var status = res && res.status;
      if (status === 401 || status === 403) throw fail('token', status);
      var ok = res && (typeof res.ok === 'boolean' ? res.ok : status >= 200 && status < 300);
      if (!ok) throw fail('http', status);
    }

    async function findGist(token) {
      var url = API + '?per_page=100&page=1';
      for (var guard = 0; url && guard < 20; guard++) {
        var res = await request(url, { method: 'GET', headers: ghHeaders(token) });
        assertOk(res);
        var list = await res.json();
        if (!Array.isArray(list) || !list.length) return '';
        for (var i = 0; i < list.length; i++) {
          if (isFitGist(list[i]) && list[i].id) return String(list[i].id);
        }
        var n = nextUrl(res);
        if (n) { url = n; continue; }
        if (list.length < 100) return '';
        var m = String(url).match(/[?&]page=(\d+)/);
        var nextPage = m ? (Number(m[1]) + 1) : (guard + 2);
        url = String(url).split('?')[0] + '?per_page=100&page=' + nextPage;
      }
      return '';
    }

    async function createGist(token, content) {
      var res = await request(API, {
        method: 'POST',
        headers: ghHeaders(token),
        body: JSON.stringify({
          description: GIST_DESC,
          public: false,
          files: fileMap(content)
        })
      });
      assertOk(res);
      var g = await res.json();
      if (!g || !g.id) throw fail('http', res.status);
      return String(g.id);
    }

    function patchOptions(token, content) {
      var body = JSON.stringify({ files: fileMap(content) });
      var opt = {
        method: 'PATCH',
        headers: ghHeaders(token),
        body: body
      };
      // keepalive lets the PATCH finish after iOS suspends the page (~64KB cap).
      if (utf8Size(body) <= KEEPALIVE_MAX) opt.keepalive = true;
      return opt;
    }

    async function patchGist(token, id, content) {
      return request(API + '/' + encodeURIComponent(id), patchOptions(token, content));
    }

    async function putContent(token, content) {
      var id = String(storageGet(KEYS.gistId) || '');
      if (id) {
        var cached = await patchGist(token, id, content);
        if (cached.status !== 404) {
          assertOk(cached);
          return id;
        }
        storageDel(KEYS.gistId);
      }
      id = await findGist(token);
      if (id) {
        storageSet(KEYS.gistId, id);
        var found = await patchGist(token, id, content);
        if (found.status !== 404) {
          assertOk(found);
          return id;
        }
        storageDel(KEYS.gistId);
      }
      id = await createGist(token, content);
      storageSet(KEYS.gistId, id);
      return id;
    }

    async function run() {
      var token = getToken();
      if (!token) return { skipped: true };
      if (!isOnline()) {
        markPending();
        writeStatus({ ok: false, at: '', msg: MSG_OFFLINE });
        return { ok: false, pending: true };
      }
      var at = now();
      var content;
      try {
        content = JSON.stringify(syncBody(getState(), at));
      } catch (e) {
        markPending();
        writeStatus({ ok: false, at: '', msg: MSG_FAIL });
        return { ok: false, error: MSG_FAIL };
      }
      try {
        var id = await putContent(token, content);
        clearPending();
        writeStatus({ ok: true, at: at, msg: '' });
        return { ok: true, id: id };
      } catch (e) {
        markPending();
        var msg = messageFor(e);
        writeStatus({ ok: false, at: '', msg: msg });
        return { ok: false, error: msg };
      }
    }

    function syncNow() {
      if (timer) { clearTimer(timer); timer = null; }
      if (!getToken()) return track(Promise.resolve({ skipped: true }));
      if (inflight) {
        again = true;
        return inflight;
      }
      inflight = run().finally(function () {
        inflight = null;
        if (again) {
          again = false;
          return syncNow();
        }
        if (retryAfter) {
          retryAfter = false;
          return retryIfPending();
        }
      });
      return track(inflight);
    }

    function schedule() {
      if (!getToken()) return;
      markPending();
      if (timer) clearTimer(timer);
      timer = setTimer(function () {
        timer = null;
        return syncNow();
      }, debounceMs);
    }

    function retryIfPending() {
      if (!getToken()) return track(Promise.resolve({ skipped: true }));
      if (storageGet(KEYS.pending) !== '1') return track(Promise.resolve({ skipped: true }));
      return syncNow();
    }

    function flushNow() {
      if (!getToken() || storageGet(KEYS.pending) !== '1') {
        if (timer) { clearTimer(timer); timer = null; }
        return track(Promise.resolve({ skipped: true }));
      }
      // A second hide/pagehide/freeze while this sync is already running
      // must not queue a duplicate. A save that arrived mid-flight still
      // has a debounce timer; syncNow turns that into one follow-up.
      if (inflight && !timer) return inflight;
      return syncNow();
    }

    function onVisible() {
      if (inflight) {
        retryAfter = true;
        return inflight;
      }
      return retryIfPending();
    }

    function attachOnline(target) {
      if (!target || typeof target.addEventListener !== 'function') return;
      target.addEventListener('online', function () { retryIfPending(); });
    }

    function attachLifecycle(win, doc) {
      if (doc && typeof doc.addEventListener === 'function') {
        doc.addEventListener('visibilitychange', function () {
          if (doc.visibilityState === 'hidden') flushNow();
          else if (doc.visibilityState === 'visible') onVisible();
        });
        doc.addEventListener('freeze', function () { flushNow(); });
      }
      if (win && typeof win.addEventListener === 'function') {
        win.addEventListener('pagehide', function () { flushNow(); });
        win.addEventListener('pageshow', function () { onVisible(); });
        win.addEventListener('focus', function () { onVisible(); });
      }
    }

    return {
      schedule: schedule,
      syncNow: syncNow,
      retryIfPending: retryIfPending,
      attachOnline: attachOnline,
      attachLifecycle: attachLifecycle,
      setToken: setToken,
      clearToken: clearToken,
      getToken: getToken,
      readStatus: readStatus,
      statusLine: function (rec) { return statusLine(arguments.length ? rec : readStatus()); },
      idle: function () { return tail; },
      syncBody: syncBody
    };
  }

  return {
    KEYS: KEYS,
    GIST_DESC: GIST_DESC,
    GIST_FILE: GIST_FILE,
    API: API,
    DEBOUNCE_MS: DEBOUNCE_MS,
    MSG_TOKEN: MSG_TOKEN,
    MSG_OFFLINE: MSG_OFFLINE,
    MSG_FAIL: MSG_FAIL,
    syncBody: syncBody,
    statusLine: statusLine,
    createController: createController
  };
});
