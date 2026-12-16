const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const FitSync = require('../gist-sync.js');

const TOKEN = 'token-test-123';
const { KEYS, GIST_DESC, GIST_FILE, MSG_TOKEN, MSG_OFFLINE } = FitSync;

function memStore() {
  const m = new Map();
  return {
    getItem(k) { return m.has(k) ? m.get(k) : null; },
    setItem(k, v) { m.set(String(k), String(v)); },
    removeItem(k) { m.delete(k); },
    keys() { return [...m.keys()]; }
  };
}

function jsonResponse(status, body, headers) {
  const h = {};
  if (headers) {
    for (const [k, v] of Object.entries(headers)) h[k.toLowerCase()] = v;
  }
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: { get(name) { return h[String(name).toLowerCase()] || null; } },
    json: async () => body
  };
}

function fakeClock() {
  let q = [];
  let n = 1;
  return {
    setTimer(fn, ms) {
      const id = n++;
      q.push({ id, fn, ms });
      return id;
    },
    clearTimer(id) { q = q.filter(t => t.id !== id); },
    async advance(ms) {
      q.forEach(t => { t.ms -= ms; });
      const due = q.filter(t => t.ms <= 0);
      q = q.filter(t => t.ms > 0);
      for (const t of due) await t.fn();
    },
    pending() { return q.length; }
  };
}

function gist(id, description, file) {
  const files = {};
  files[file] = { filename: file };
  return { id, description, files };
}

function filler(n, start) {
  const out = [];
  for (let i = 0; i < n; i++) out.push(gist('other-' + (start || 0) + '-' + i, 'notes', 'readme.md'));
  return out;
}

function controller(overrides) {
  const calls = [];
  const storage = overrides.storage || memStore();
  const clock = overrides.clock || fakeClock();
  let online = overrides.online != null ? overrides.online : true;
  const fetchFn = overrides.fetch || (async () => jsonResponse(500, {}));
  const ctl = FitSync.createController({
    storage,
    fetch: async (url, opt) => {
      calls.push({ url: String(url), opt: opt || {} });
      return fetchFn(url, opt, calls);
    },
    getState: overrides.getState || (() => ({ v: 1, sessions: [], run: { i: 1 } })),
    now: overrides.now || (() => '2026-12-16T01:02:03.000Z'),
    isOnline: () => online,
    debounceMs: overrides.debounceMs != null ? overrides.debounceMs : FitSync.DEBOUNCE_MS,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    onStatus: overrides.onStatus
  });
  return {
    ctl, calls, storage, clock,
    setOnline(v) { online = v; }
  };
}

function fileContent(call) {
  const body = JSON.parse(call.opt.body);
  return JSON.parse(body.files[GIST_FILE].content);
}

function pageOf(url) {
  const m = String(url).match(/[?&]page=(\d+)(?:&|$)/);
  return m ? m[1] : '';
}

function authOk(call) {
  assert.equal(call.opt.headers.Authorization, 'Bearer ' + TOKEN);
  assert.equal(call.opt.headers.Accept, 'application/vnd.github+json');
  assert.ok(!call.url.includes(TOKEN));
}

test('sync payload drops the live run and never includes photos', () => {
  const run = { i: 4, stage: 'run' };
  const state = { v: 1, sessions: [{ id: 's' }], run };
  const body = FitSync.syncBody(state, '2026-12-16T01:02:03.000Z');
  assert.deepEqual(body, {
    app: 'fit30',
    v: 1,
    at: '2026-12-16T01:02:03.000Z',
    state: { v: 1, sessions: [{ id: 's' }], run: null }
  });
  assert.equal(state.run, run);
  assert.equal('photos' in body, false);
  assert.equal(JSON.stringify(body).includes(TOKEN), false);
});

test('creates a secret gist when fit30-sync is missing', async () => {
  const seen = [];
  const { ctl, calls, storage } = controller({
    fetch: async (url, opt) => {
      seen.push((opt && opt.method) || 'GET');
      if (!opt || !opt.method || opt.method === 'GET') {
        assert.match(String(url), /^https:\/\/api\.github\.com\/gists\?/);
        return jsonResponse(200, [
          gist('nope', GIST_DESC, 'notes.txt'),
          gist('also', 'other', GIST_FILE)
        ]);
      }
      assert.equal(opt.method, 'POST');
      assert.equal(String(url), 'https://api.github.com/gists');
      const body = JSON.parse(opt.body);
      assert.equal(body.description, GIST_DESC);
      assert.equal(body.public, false);
      const content = JSON.parse(body.files[GIST_FILE].content);
      assert.equal(content.app, 'fit30');
      assert.equal(content.v, 1);
      assert.equal(content.state.run, null);
      assert.equal('photos' in content, false);
      assert.equal(JSON.stringify(content).includes(TOKEN), false);
      return jsonResponse(201, { id: 'created-1' });
    }
  });
  ctl.setToken(TOKEN);
  const result = await ctl.syncNow();
  assert.equal(result.ok, true);
  assert.equal(result.id, 'created-1');
  assert.equal(storage.getItem(KEYS.gistId), 'created-1');
  assert.equal(storage.getItem(KEYS.pending), null);
  assert.deepEqual(seen, ['GET', 'POST']);
  calls.forEach(authOk);
  const line = ctl.statusLine();
  assert.equal(line, '마지막 동기화: ' + new Date('2026-12-16T01:02:03.000Z').toLocaleString('ko-KR'));
});

test('patches an existing gist found on a later page', async () => {
  const page2 = 'https://api.github.com/gists?per_page=100&page=2';
  const { ctl, calls, storage } = controller({
    fetch: async (url, opt) => {
      const method = (opt && opt.method) || 'GET';
      if (method === 'GET' && pageOf(url) === '1') {
        return jsonResponse(200, filler(100), { link: '<' + page2 + '>; rel="next"' });
      }
      if (method === 'GET' && String(url) === page2) {
        return jsonResponse(200, filler(3, 9).concat([gist('found-id', GIST_DESC, GIST_FILE)]));
      }
      assert.equal(method, 'PATCH');
      assert.equal(String(url), 'https://api.github.com/gists/found-id');
      const content = fileContent({ opt });
      assert.equal(content.state.run, null);
      assert.equal('photos' in content, false);
      return jsonResponse(200, { id: 'found-id' });
    }
  });
  ctl.setToken(TOKEN);
  const result = await ctl.syncNow();
  assert.equal(result.ok, true);
  assert.equal(storage.getItem(KEYS.gistId), 'found-id');
  assert.equal(calls.filter(c => (c.opt.method || 'GET') === 'GET').length, 2);
  assert.equal(calls.filter(c => c.opt.method === 'POST').length, 0);
  assert.equal(calls.at(-1).opt.method, 'PATCH');
  authOk(calls.at(-1));
});

test('patches the cached gist without listing', async () => {
  const storage = memStore();
  const { ctl, calls } = controller({
    storage,
    fetch: async (url, opt) => {
      assert.equal(opt.method, 'PATCH');
      assert.equal(String(url), 'https://api.github.com/gists/cached-id');
      return jsonResponse(200, { id: 'cached-id' });
    }
  });
  ctl.setToken(TOKEN);
  storage.setItem(KEYS.gistId, 'cached-id');
  const result = await ctl.syncNow();
  assert.equal(result.ok, true);
  assert.equal(calls.length, 1);
});

test('cached gist 404 clears the id and creates a new secret gist', async () => {
  const storage = memStore();
  const { ctl, calls } = controller({
    storage,
    fetch: async (url, opt) => {
      const method = (opt && opt.method) || 'GET';
      if (method === 'PATCH' && String(url).endsWith('/gone')) return jsonResponse(404, { message: 'Not Found' });
      if (method === 'GET') return jsonResponse(200, []);
      assert.equal(method, 'POST');
      assert.equal(JSON.parse(opt.body).public, false);
      return jsonResponse(201, { id: 'fresh' });
    }
  });
  ctl.setToken(TOKEN);
  storage.setItem(KEYS.gistId, 'gone');
  const result = await ctl.syncNow();
  assert.equal(result.ok, true);
  assert.equal(result.id, 'fresh');
  assert.equal(storage.getItem(KEYS.gistId), 'fresh');
  assert.ok(calls.some(c => c.opt.method === 'PATCH'));
  assert.ok(calls.some(c => (c.opt.method || 'GET') === 'GET'));
  assert.ok(calls.some(c => c.opt.method === 'POST'));
});

test('cached gist 404 re-looks up another fit30-sync gist and patches it', async () => {
  const storage = memStore();
  const { ctl, calls } = controller({
    storage,
    fetch: async (url, opt) => {
      const method = (opt && opt.method) || 'GET';
      if (method === 'PATCH' && String(url).endsWith('/gone')) return jsonResponse(404, {});
      if (method === 'GET') return jsonResponse(200, [gist('other-one', GIST_DESC, GIST_FILE)]);
      assert.equal(method, 'PATCH');
      assert.equal(String(url), 'https://api.github.com/gists/other-one');
      return jsonResponse(200, { id: 'other-one' });
    }
  });
  ctl.setToken(TOKEN);
  storage.setItem(KEYS.gistId, 'gone');
  await ctl.syncNow();
  assert.equal(storage.getItem(KEYS.gistId), 'other-one');
  assert.equal(calls.filter(c => c.opt.method === 'POST').length, 0);
});

test('full page without a Link header still requests the next page', async () => {
  const { ctl, calls } = controller({
    fetch: async (url, opt) => {
      const method = (opt && opt.method) || 'GET';
      if (method === 'GET' && pageOf(url) === '1') return jsonResponse(200, filler(100));
      if (method === 'GET' && pageOf(url) === '2') {
        return jsonResponse(200, [gist('page2-id', GIST_DESC, GIST_FILE)]);
      }
      return jsonResponse(200, { id: 'page2-id' });
    }
  });
  ctl.setToken(TOKEN);
  await ctl.syncNow();
  assert.ok(calls.some(c => pageOf(c.url) === '2'));
  assert.equal(calls.filter(c => c.opt.method === 'PATCH').at(-1).url, 'https://api.github.com/gists/page2-id');
});

test('debounces saves into a single patch of the latest state', async () => {
  const clock = fakeClock();
  const storage = memStore();
  let state = { v: 1, sessions: [], run: { i: 1 } };
  const { ctl, calls } = controller({
    clock,
    storage,
    getState: () => state,
    fetch: async () => jsonResponse(200, { id: 'cached-id' })
  });
  ctl.setToken(TOKEN);
  storage.setItem(KEYS.gistId, 'cached-id');
  ctl.schedule();
  state = { v: 1, sessions: [{ id: 'a' }], run: { i: 2 } };
  ctl.schedule();
  state = { v: 1, sessions: [{ id: 'a' }, { id: 'b' }], run: { i: 3 } };
  ctl.schedule();
  assert.equal(calls.length, 0);
  assert.equal(clock.pending(), 1);
  assert.equal(FitSync.DEBOUNCE_MS, 1500);
  await clock.advance(FitSync.DEBOUNCE_MS - 1);
  assert.equal(calls.length, 0);
  await clock.advance(1);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].opt.method, 'PATCH');
  const content = fileContent(calls[0]);
  assert.deepEqual(content.state.sessions, [{ id: 'a' }, { id: 'b' }]);
  assert.equal(content.state.run, null);
  assert.equal(clock.pending(), 0);
});

test('a save during an in-flight sync is sent after it finishes', async () => {
  const clock = fakeClock();
  const storage = memStore();
  let release;
  let started;
  const gate = new Promise(r => { release = r; });
  const startedP = new Promise(r => { started = r; });
  let state = { v: 1, n: 1, run: { i: 1 } };
  const bodies = [];
  const { ctl } = controller({
    clock,
    storage,
    getState: () => state,
    fetch: async (url, opt) => {
      if (opt && opt.method === 'PATCH') {
        bodies.push(fileContent({ opt }));
        if (bodies.length === 1) { started(); await gate; }
      }
      return jsonResponse(200, { id: 'cached-id' });
    }
  });
  ctl.setToken(TOKEN);
  storage.setItem(KEYS.gistId, 'cached-id');
  const first = ctl.syncNow();
  await startedP;
  state = { v: 1, n: 2, run: { i: 9 } };
  ctl.schedule();
  const pending = clock.advance(FitSync.DEBOUNCE_MS);
  release();
  await first;
  await pending;
  await ctl.idle();
  assert.equal(bodies.length, 2);
  assert.equal(bodies[0].state.n, 1);
  assert.equal(bodies[1].state.n, 2);
  assert.equal(bodies[0].state.run, null);
  assert.equal(bodies[1].state.run, null);
});

test('offline save stays pending and retries on online and on next open', async () => {
  const clock = fakeClock();
  const storage = memStore();
  const { ctl, calls, setOnline } = controller({
    clock,
    storage,
    online: false,
    fetch: async () => jsonResponse(200, { id: 'cached-id' })
  });
  ctl.setToken(TOKEN);
  storage.setItem(KEYS.gistId, 'cached-id');
  ctl.schedule();
  await clock.advance(FitSync.DEBOUNCE_MS);
  assert.equal(calls.length, 0);
  assert.equal(storage.getItem(KEYS.pending), '1');
  assert.equal(ctl.statusLine(), MSG_OFFLINE);

  setOnline(true);
  const target = new EventTarget();
  ctl.attachOnline(target);
  target.dispatchEvent(new Event('online'));
  await ctl.idle();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].opt.method, 'PATCH');
  assert.equal(storage.getItem(KEYS.pending), null);
  assert.match(ctl.statusLine(), /^마지막 동기화: /);

  calls.length = 0;
  storage.setItem(KEYS.pending, '1');
  await ctl.retryIfPending();
  assert.equal(calls.length, 1);
  assert.equal(storage.getItem(KEYS.pending), null);
});

test('a failed request is pending and a dropped connection uses the offline message', async () => {
  const storage = memStore();
  const { ctl } = controller({
    storage,
    fetch: async () => { throw new TypeError('Failed to fetch'); }
  });
  ctl.setToken(TOKEN);
  const result = await ctl.syncNow();
  assert.equal(result.ok, false);
  assert.equal(result.error, MSG_OFFLINE);
  assert.equal(storage.getItem(KEYS.pending), '1');
  assert.equal(ctl.statusLine(), MSG_OFFLINE);
});

test('401 is a token error and stays pending', async () => {
  const storage = memStore();
  const { ctl, calls } = controller({
    storage,
    fetch: async () => jsonResponse(401, { message: 'Bad credentials' })
  });
  ctl.setToken(TOKEN);
  const result = await ctl.syncNow();
  assert.equal(result.ok, false);
  assert.equal(result.error, MSG_TOKEN);
  assert.equal(ctl.statusLine(), MSG_TOKEN);
  assert.equal(storage.getItem(KEYS.pending), '1');
  assert.equal(calls.length, 1);
});

test('no token means sync stays off', async () => {
  const { ctl, calls, storage } = controller({
    fetch: async () => { throw new Error('should not be called'); }
  });
  ctl.schedule();
  const result = await ctl.syncNow();
  assert.equal(result.skipped, true);
  assert.equal(calls.length, 0);
  assert.equal(storage.getItem(KEYS.pending), null);
  await ctl.retryIfPending();
  assert.equal(calls.length, 0);
});

test('token lives outside fit30.v1 and outside the backup payload', () => {
  const storage = memStore();
  const run = { i: 1 };
  const ST = { v: 1, plan: [{ id: 'warm' }], sessions: [{ id: 's' }], run, notice: null };
  storage.setItem('fit30.v1', JSON.stringify(ST));
  const { ctl } = controller({ storage });
  ctl.setToken(TOKEN);
  ctl.setToken(TOKEN);
  assert.equal(storage.getItem(KEYS.token), TOKEN);
  assert.equal(storage.getItem('fit30.v1'), JSON.stringify(ST));
  assert.equal(storage.getItem('fit30.v1').includes(TOKEN), false);
  assert.equal(JSON.parse(storage.getItem('fit30.v1')).run.i, 1);

  const html = fs.readFileSync(path.join(__dirname, '../index.html'), 'utf8');
  const exprMatch = html.match(/const data=JSON\.stringify\((\{app:'fit30',v:1,at:Date\.now\(\),state:Object\.assign\(\{\},ST,\{run:null\}\),photos\})\);/);
  assert.ok(exprMatch, 'exportAll payload expression');
  const photos = [{ id: 'p', data: 'data:image/jpeg;base64,AAAA' }];
  const exported = new Function('ST', 'photos', 'Date', 'return (' + exprMatch[1] + ');')(
    ST, photos, { now: () => 1700000000000 }
  );
  const text = JSON.stringify(exported);
  assert.equal(text.includes(TOKEN), false);
  assert.equal(text.includes('syncToken'), false);
  assert.equal(text.includes(KEYS.token), false);
  assert.equal(exported.state.run, null);
  assert.equal(exported.photos.length, 1);
  assert.equal(ST.run, run);

  const exportFn = html.slice(html.indexOf('async function exportAll'), html.indexOf("$('impF').addEventListener"));
  assert.ok(exportFn.includes('async function exportAll'));
  assert.equal(exportFn.includes('syncToken'), false);
  assert.equal(exportFn.includes(KEYS.token), false);
  assert.equal(exportFn.includes('fit30.sync'), false);

  const sw = fs.readFileSync(path.join(__dirname, '../sw.js'), 'utf8');
  assert.equal(sw.includes('fit30-20261115-1947'), false);
  assert.match(sw, /gist-sync\.js/);
  assert.match(html, /자동 동기화 토큰/);
  assert.match(html, /지금 동기화/);
  assert.match(html, /function save\(\)\{try\{localStorage\.setItem\(LS,JSON\.stringify\(ST\)\);\}catch\(e\)\{toast\('저장 공간이 부족해요'\);\}scheduleSync\(\);\}/);
  assert.equal(html.includes('ghp_'), false);
  assert.equal(fs.readFileSync(path.join(__dirname, '../gist-sync.js'), 'utf8').includes('ghp_'), false);
});

test('changing or clearing the token drops the cached gist id', () => {
  const storage = memStore();
  const { ctl } = controller({ storage });
  ctl.setToken('token-a');
  storage.setItem(KEYS.gistId, 'gist-a');
  storage.setItem(KEYS.pending, '1');
  ctl.setToken('token-a');
  assert.equal(storage.getItem(KEYS.gistId), 'gist-a');
  ctl.setToken('token-b');
  assert.equal(storage.getItem(KEYS.gistId), null);
  assert.equal(storage.getItem(KEYS.token), 'token-b');
  storage.setItem(KEYS.gistId, 'gist-b');
  ctl.clearToken();
  assert.equal(storage.getItem(KEYS.token), null);
  assert.equal(storage.getItem(KEYS.gistId), null);
  assert.equal(storage.getItem(KEYS.pending), null);
  assert.equal(storage.getItem('fit30.v1'), null);
});

function pageHooks(visibility) {
  const doc = new EventTarget();
  const win = new EventTarget();
  doc.visibilityState = visibility || 'visible';
  return { doc, win };
}

test('hiding the page flushes a pending sync and skips when nothing is pending', async () => {
  const clock = fakeClock();
  const storage = memStore();
  const { ctl, calls } = controller({
    clock,
    storage,
    fetch: async () => jsonResponse(200, { id: 'cached-id' })
  });
  ctl.setToken(TOKEN);
  storage.setItem(KEYS.gistId, 'cached-id');
  ctl.schedule();
  assert.equal(storage.getItem(KEYS.pending), '1');
  assert.equal(clock.pending(), 1);
  assert.equal(calls.length, 0);

  const { doc, win } = pageHooks('hidden');
  ctl.attachLifecycle(win, doc);
  doc.dispatchEvent(new Event('visibilitychange'));
  win.dispatchEvent(new Event('pagehide'));
  doc.dispatchEvent(new Event('freeze'));
  await ctl.idle();

  assert.equal(calls.length, 1);
  assert.equal(calls[0].opt.method, 'PATCH');
  assert.equal(calls[0].opt.keepalive, true);
  assert.equal(clock.pending(), 0);
  assert.equal(storage.getItem(KEYS.pending), null);
  const content = fileContent(calls[0]);
  assert.equal(content.app, 'fit30');
  assert.equal(content.state.run, null);
  assert.equal(JSON.stringify(content).includes(TOKEN), false);

  calls.length = 0;
  doc.dispatchEvent(new Event('visibilitychange'));
  win.dispatchEvent(new Event('pagehide'));
  doc.dispatchEvent(new Event('freeze'));
  await clock.advance(FitSync.DEBOUNCE_MS);
  await ctl.idle();
  assert.equal(calls.length, 0);
  assert.equal(clock.pending(), 0);
});

test('pagehide alone flushes a pending sync inside the debounce window', async () => {
  const clock = fakeClock();
  const storage = memStore();
  const { ctl, calls } = controller({
    clock,
    storage,
    fetch: async () => jsonResponse(200, { id: 'cached-id' })
  });
  ctl.setToken(TOKEN);
  storage.setItem(KEYS.gistId, 'cached-id');
  ctl.schedule();
  const { win } = pageHooks('visible');
  ctl.attachLifecycle(win, new EventTarget());
  win.dispatchEvent(new Event('pagehide'));
  await ctl.idle();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].opt.method, 'PATCH');
  assert.equal(calls[0].opt.keepalive, true);
  assert.equal(clock.pending(), 0);
  assert.equal(storage.getItem(KEYS.pending), null);
});

test('hide flush skips when there is no token or nothing is pending', async () => {
  const storage = memStore();
  const { ctl, calls } = controller({
    storage,
    fetch: async () => { throw new Error('should not be called'); }
  });
  const hidden = pageHooks('hidden');
  ctl.attachLifecycle(hidden.win, hidden.doc);
  storage.setItem(KEYS.pending, '1');
  hidden.doc.dispatchEvent(new Event('visibilitychange'));
  hidden.win.dispatchEvent(new Event('pagehide'));
  hidden.doc.dispatchEvent(new Event('freeze'));
  await ctl.idle();
  assert.equal(calls.length, 0);

  ctl.setToken(TOKEN);
  storage.removeItem(KEYS.pending);
  hidden.doc.dispatchEvent(new Event('visibilitychange'));
  hidden.win.dispatchEvent(new Event('pagehide'));
  await ctl.idle();
  assert.equal(calls.length, 0);
  assert.equal(storage.getItem(KEYS.pending), null);
});

test('becoming visible, pageshow, and focus retry a pending sync', async () => {
  const storage = memStore();
  const { ctl, calls } = controller({
    storage,
    fetch: async () => jsonResponse(200, { id: 'cached-id' })
  });
  ctl.setToken(TOKEN);
  storage.setItem(KEYS.gistId, 'cached-id');
  storage.setItem(KEYS.pending, '1');
  const { doc, win } = pageHooks('visible');
  ctl.attachLifecycle(win, doc);

  doc.dispatchEvent(new Event('visibilitychange'));
  win.dispatchEvent(new Event('pageshow'));
  win.dispatchEvent(new Event('focus'));
  await ctl.idle();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].opt.method, 'PATCH');
  assert.equal(calls[0].opt.keepalive, true);
  assert.equal(storage.getItem(KEYS.pending), null);

  calls.length = 0;
  doc.dispatchEvent(new Event('visibilitychange'));
  win.dispatchEvent(new Event('pageshow'));
  win.dispatchEvent(new Event('focus'));
  await ctl.idle();
  assert.equal(calls.length, 0);

  storage.setItem(KEYS.pending, '1');
  win.dispatchEvent(new Event('pageshow'));
  await ctl.idle();
  assert.equal(calls.length, 1);
  assert.equal(storage.getItem(KEYS.pending), null);

  calls.length = 0;
  storage.setItem(KEYS.pending, '1');
  win.dispatchEvent(new Event('focus'));
  await ctl.idle();
  assert.equal(calls.length, 1);
  assert.equal(storage.getItem(KEYS.pending), null);
});

test('patch keepalive is passed to fetch under 64KB and omitted above it', async () => {
  const storage = memStore();
  const { ctl, calls } = controller({
    storage,
    fetch: async () => jsonResponse(200, { id: 'cached-id' })
  });
  ctl.setToken(TOKEN);
  storage.setItem(KEYS.gistId, 'cached-id');
  await ctl.syncNow();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].opt.method, 'PATCH');
  assert.equal(calls[0].opt.keepalive, true);
  assert.ok(Buffer.byteLength(calls[0].opt.body) <= 64 * 1024);

  const big = '가'.repeat(30000);
  assert.ok(big.length < 64 * 1024);
  assert.ok(Buffer.byteLength(big) > 64 * 1024);
  const oversized = controller({
    getState: () => ({ v: 1, sessions: [], note: big, run: { i: 1 } }),
    fetch: async () => jsonResponse(200, { id: 'cached-id' })
  });
  oversized.ctl.setToken(TOKEN);
  oversized.storage.setItem(KEYS.gistId, 'cached-id');
  const result = await oversized.ctl.syncNow();
  assert.equal(result.ok, true);
  assert.equal(oversized.calls.length, 1);
  assert.equal(oversized.calls[0].opt.method, 'PATCH');
  assert.equal(oversized.calls[0].opt.keepalive, undefined);
  assert.ok(Buffer.byteLength(oversized.calls[0].opt.body) > 64 * 1024);
  const content = fileContent(oversized.calls[0]);
  assert.equal(content.app, 'fit30');
  assert.equal(content.v, 1);
  assert.equal(content.state.run, null);
  assert.equal(content.state.note, big);
});

test('a save queued during an in-flight sync still flushes when the page hides', async () => {
  const clock = fakeClock();
  const storage = memStore();
  let release;
  let started;
  const gate = new Promise(r => { release = r; });
  const startedP = new Promise(r => { started = r; });
  let state = { v: 1, n: 1, run: { i: 1 } };
  const bodies = [];
  const { ctl } = controller({
    clock,
    storage,
    getState: () => state,
    fetch: async (url, opt) => {
      if (opt && opt.method === 'PATCH') {
        bodies.push(fileContent({ opt }));
        if (bodies.length === 1) { started(); await gate; }
      }
      return jsonResponse(200, { id: 'cached-id' });
    }
  });
  ctl.setToken(TOKEN);
  storage.setItem(KEYS.gistId, 'cached-id');
  const { doc } = pageHooks('visible');
  ctl.attachLifecycle(new EventTarget(), doc);
  const first = ctl.syncNow();
  await startedP;
  state = { v: 1, n: 2, run: { i: 9 } };
  ctl.schedule();
  doc.visibilityState = 'hidden';
  doc.dispatchEvent(new Event('visibilitychange'));
  release();
  await first;
  await ctl.idle();
  assert.equal(bodies.length, 2);
  assert.equal(bodies[0].state.n, 1);
  assert.equal(bodies[1].state.n, 2);
  assert.equal(bodies[0].state.run, null);
  assert.equal(bodies[1].state.run, null);
  assert.equal(storage.getItem(KEYS.pending), null);
});

test('a visible event during a failing sync retries once that attempt settles', async () => {
  const storage = memStore();
  let release;
  let started;
  const gate = new Promise(r => { release = r; });
  const startedP = new Promise(r => { started = r; });
  let failNext = true;
  const { ctl, calls } = controller({
    storage,
    fetch: async () => {
      if (failNext) {
        failNext = false;
        started();
        await gate;
        return jsonResponse(500, {});
      }
      return jsonResponse(200, { id: 'cached-id' });
    }
  });
  ctl.setToken(TOKEN);
  storage.setItem(KEYS.gistId, 'cached-id');
  storage.setItem(KEYS.pending, '1');
  const { win } = pageHooks('visible');
  ctl.attachLifecycle(win, new EventTarget());
  const first = ctl.retryIfPending();
  await startedP;
  win.dispatchEvent(new Event('focus'));
  release();
  await first;
  await ctl.idle();
  assert.equal(calls.length, 2);
  assert.equal(calls[0].opt.keepalive, true);
  assert.equal(calls[1].opt.keepalive, true);
  assert.equal(storage.getItem(KEYS.pending), null);
});

test('lifecycle hook and flush build are wired into the page', () => {
  const html = fs.readFileSync(path.join(__dirname, '../index.html'), 'utf8');
  const sw = fs.readFileSync(path.join(__dirname, '../sw.js'), 'utf8');
  assert.match(html, /FitSyncCtl\.attachLifecycle\(window, document\)/);
  assert.match(html, /const VER='2026-12-17'/);
  assert.match(sw, /const CACHE = "fit30-20261217-flush"/);
  assert.equal(html.includes('fit30.syncToken'), true);
});
