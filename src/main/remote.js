// Phone remote control.
//
// Hook side (127.0.0.1, via server.js hookRoutes):
//   permission  — hooks/remote.js PermissionRequest: held until the phone answers, the PC answers, or the hook dies
//   wait        — hooks/remote.js Wait (Stop, asyncRewake): held until the phone sends a message for that session
//
// Phone side (0.0.0.0:<port>, only while enabled; every request needs the pairing token):
//   GET    /api/state                     sessions + pending permission requests
//   GET    /api/sessions/:id/history      recent conversation from the transcript
//   POST   /api/sessions/:id/message      { text } → wakes the session (or queues until it next stops)
//   DELETE /api/sessions/:id/queue        drop queued messages
//   POST   /api/permissions/:id           { behavior: 'allow'|'deny', message?, always?, answers?, mode? }
//   POST   /api/push                      { token, enabled } register this phone for push notifications
//   WS     /api/ws?token=…                pushes { type: 'state', data } on every change
//
// Push notifications go through Expo's push service (Expo → APNs), so no server of our own is needed.
const http = require('http');
const os = require('os');
const crypto = require('crypto');
const EventEmitter = require('events');
const { WebSocketServer } = require('ws');
const { readHistory } = require('./transcript');
const { describeTool } = require('./store');

const DEFAULT_PORT = 7778;
const WAIT_REPOLL_MS = 10 * 60 * 1000; // waiters re-poll this often so dead connections get noticed
const ATTENTION_PUSH_DELAY = 1500;     // let a PermissionRequest arrive first (it sends a richer push)
const ASK_TOOLS = new Set(['AskUserQuestion', 'ExitPlanMode']);

const newToken = () => crypto.randomBytes(24).toString('base64url');

function safeEqual(a, b) {
  const x = Buffer.from(String(a || '')), y = Buffer.from(String(b || ''));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

// Cap long strings (Edit old/new strings, file contents) so the phone payload stays small
function capDeep(v, n = 20000) {
  if (typeof v === 'string') return v.length > n ? v.slice(0, n) + '\n…' : v;
  if (Array.isArray(v)) return v.map((x) => capDeep(x, n));
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, capDeep(x, n)]));
  return v;
}

// IPv4 addresses the phone can try, Tailscale (100.64.0.0/10) first
function localHosts() {
  const out = [];
  for (const [name, addrs] of Object.entries(os.networkInterfaces())) {
    for (const a of addrs || []) {
      if (a.family !== 'IPv4' && a.family !== 4) continue;
      if (a.internal || a.address.startsWith('169.254.')) continue;
      const [p, q] = a.address.split('.').map(Number);
      const tailscale = p === 100 && q >= 64 && q <= 127;
      out.push({ address: a.address, name, tailscale });
    }
  }
  return out.sort((a, b) => (b.tailscale - a.tailscale));
}

const wakeText = (texts) =>
  '[Message from the user, sent from their phone through the Agent Status mobile app. ' +
  'Treat it exactly like the next prompt the user typed and act on it.]\n\n' + texts.join('\n\n');

class Remote extends EventEmitter {
  // cfg(): the settings.mobile object (mutable); save(): persist settings
  constructor({ store, cfg, save, version }) {
    super();
    this.store = store;
    this.cfg = cfg;
    this.save = save;
    this.version = version;
    this.pending = new Map();  // request id -> { id, sessionId, toolName, toolInput, suggestions, createdAt, reply }
    this.waiters = new Map();  // session id -> { reply, timer }
    this.queues = new Map();   // session id -> [text]
    this.sent = new Map();     // session id -> [{ text, at }] messages delivered from the phone (shown in the history)
    this.attnTimers = new Map();
    this.server = null;
    this.wss = null;
    const c = this.cfg();
    if (!c.token) { c.token = newToken(); this.save(); }
    store.on('change', () => this._changed());
  }

  get enabled() { return !!this.cfg().enabled; }
  get port() { return Number(this.cfg().port) || DEFAULT_PORT; }

  // ---------------- hook side ----------------
  hookRoutes() {
    return {
      permission: (j, reply, res) => this._hookPermission(j, reply, res),
      wait: (j, reply, res) => this._hookWait(j, reply, res),
    };
  }

  _hookPermission(j, reply, res) {
    const p = j.payload || {};
    const at = j.at || Date.now();
    if (!this.enabled || !p.session_id) {
      this.store.handle('PermissionRequest', p, at);
      reply({});
      return;
    }
    const req = {
      id: crypto.randomUUID(),
      sessionId: p.session_id,
      toolName: String(p.tool_name || ''),
      toolInput: p.tool_input || {},
      suggestions: Array.isArray(p.permission_suggestions) ? p.permission_suggestions : [],
      createdAt: Date.now(),
      reply,
    };
    this.pending.set(req.id, req);
    // Hook killed (answered on the PC, Esc, timeout) → forget the request
    res.on('close', () => { if (this.pending.get(req.id) === req) { this.pending.delete(req.id); this._changed(); } });
    this.store.handle('PermissionRequest', p, at); // after pending is set, so the plain attention push is skipped
    this._pushPermission(req);
    this._changed();
  }

  _hookWait(j, reply, res) {
    const sid = j.session_id;
    if (!this.enabled || !sid) { reply({ action: 'cancel' }); return; }
    const old = this.waiters.get(sid);
    if (old) { clearTimeout(old.timer); old.reply({ action: 'cancel' }); }
    const queued = this.queues.get(sid);
    if (queued && queued.length) {
      this.queues.delete(sid);
      reply({ action: 'message', text: wakeText(queued) });
      this._woke(sid, queued);
      return;
    }
    const w = { reply };
    w.timer = setTimeout(() => {
      if (this.waiters.get(sid) === w) this.waiters.delete(sid);
      reply({ action: 'retry' });
    }, WAIT_REPOLL_MS);
    this.waiters.set(sid, w);
    res.on('close', () => {
      clearTimeout(w.timer);
      if (this.waiters.get(sid) === w) { this.waiters.delete(sid); this._changed(); }
    });
    this._changed();
  }

  // Every hook event (from /event). Clears requests the PC already answered and stale waiters.
  onEvent(event, p) {
    const sid = p && p.session_id;
    if (!sid) return;
    if (event === 'PostToolUse') {
      // The tool ran → its permission request was approved (on the PC, or just now by us)
      const key = JSON.stringify(p.tool_input || {});
      for (const r of this.pending.values()) {
        if (r.sessionId === sid && r.toolName === p.tool_name && JSON.stringify(r.toolInput) === key) this._drop(r);
      }
    }
    if (event === 'UserPromptSubmit' || event === 'Stop' || event === 'SessionEnd') {
      for (const r of [...this.pending.values()]) if (r.sessionId === sid) this._drop(r);
    }
    // The user typed on the PC (or the session ended) → the background waiter has nothing to do
    if (event === 'UserPromptSubmit' || event === 'SessionEnd') {
      const w = this.waiters.get(sid);
      if (w) { clearTimeout(w.timer); this.waiters.delete(sid); w.reply({ action: 'cancel' }); }
    }
    if (event === 'SessionEnd') { this.queues.delete(sid); this.sent.delete(sid); }
  }

  _drop(r) {
    this.pending.delete(r.id);
    r.reply({}); // no decision → whatever the PC decided stands
    this._changed();
  }

  // Phone answered a permission request
  respond(id, d = {}) {
    const r = this.pending.get(id);
    if (!r) return false;
    let decision;
    if (d.behavior === 'allow') {
      decision = { behavior: 'allow' };
      if (r.toolName === 'AskUserQuestion') {
        decision.updatedInput = { ...r.toolInput, answers: d.answers && typeof d.answers === 'object' ? d.answers : {} };
      } else if (r.toolName === 'ExitPlanMode') {
        decision.updatedInput = r.toolInput;
        if (d.mode === 'acceptEdits') decision.updatedPermissions = [{ type: 'setMode', mode: 'acceptEdits', destination: 'session' }];
      }
      if (d.always && r.suggestions.length) decision.updatedPermissions = r.suggestions;
    } else {
      decision = { behavior: 'deny', message: String(d.message || '').trim() || 'The user denied this from their phone.' };
    }
    this.pending.delete(id);
    r.reply({ output: { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision } } });
    // Claude carries on either way (runs the tool, or reads the denial) → back to working right away
    if (![...this.pending.values()].some((x) => x.sessionId === r.sessionId)) {
      this.store.handle('PostToolUse', { session_id: r.sessionId });
    }
    this._changed();
    return true;
  }

  // Phone sent a message to a session
  sendMessage(sid, text) {
    text = String(text || '').trim();
    if (!text) return { ok: false, error: 'empty' };
    if (!this.store.get(sid)) return { ok: false, error: 'no-session' };
    const w = this.waiters.get(sid);
    if (w) {
      clearTimeout(w.timer);
      this.waiters.delete(sid);
      if (w.reply({ action: 'message', text: wakeText([text]) })) {
        this._woke(sid, [text]);
        return { ok: true, delivered: true };
      }
    }
    const q = this.queues.get(sid) || [];
    q.push(text);
    this.queues.set(sid, q);
    this._changed();
    return { ok: true, delivered: false, queued: q.length };
  }

  clearQueue(sid) { this.queues.delete(sid); this._changed(); }

  _woke(sid, texts) {
    const log = this.sent.get(sid) || [];
    for (const text of texts) log.push({ text, at: Date.now() });
    this.sent.set(sid, log.slice(-30));
    this.store.remoteWake(sid, texts[texts.length - 1]);
    this._changed();
  }

  // Remote mode turned off / app quitting: let every held hook go
  releaseAll() {
    for (const r of [...this.pending.values()]) this._drop(r);
    for (const [sid, w] of this.waiters) { clearTimeout(w.timer); w.reply({ action: 'cancel' }); this.waiters.delete(sid); }
  }

  // Transcript history + messages sent from the phone (Claude sees those as system reminders,
  // so they don't show up as user turns in the transcript)
  _history(s) {
    const h = s.transcriptPath ? readHistory(s.transcriptPath, 60, describeTool) : [];
    const sent = (this.sent.get(s.id) || []).filter((m) => !h.some((e) => e.role === 'user' && e.text.includes(m.text)));
    if (!sent.length) return h;
    const from = h.length ? h[0].at : 0;
    return [...h, ...sent.filter((m) => m.at >= from).map((m) => ({ role: 'user', text: m.text, at: m.at, phone: true }))]
      .sort((a, b) => (a.at || 0) - (b.at || 0));
  }

  // ---------------- state for the phone ----------------
  state() {
    return {
      pc: os.hostname(),
      version: this.version,
      serverTime: Date.now(),
      push: !!this.cfg().push,
      sessions: this.store.list().map((s) => ({
        id: s.id, project: s.project, cwd: s.cwd, status: s.status, summary: s.summary, detail: s.detail,
        runStartedAt: s.runStartedAt, lastDurationMs: s.lastDurationMs,
        sessionStartedAt: s.sessionStartedAt, sessionSegStart: s.sessionSegStart, sessionAccumMs: s.sessionAccumMs,
        tokens: s.tokens, updatedAt: s.updatedAt, lastMessage: s.lastMessage || '',
        listening: this.waiters.has(s.id),
        queued: (this.queues.get(s.id) || []).length,
      })),
      pending: [...this.pending.values()].map((r) => ({
        id: r.id, sessionId: r.sessionId, toolName: r.toolName, toolInput: capDeep(r.toolInput),
        title: describeTool(r.toolName, r.toolInput), canAlways: r.suggestions.length > 0, createdAt: r.createdAt,
      })),
    };
  }

  _changed() {
    if (this._chT) return;
    this._chT = setTimeout(() => {
      this._chT = null;
      this.emit('change');
      this._broadcast();
    }, 120);
  }

  _broadcast() {
    if (!this.wss || !this.wss.clients.size) return;
    const msg = JSON.stringify({ type: 'state', data: this.state() });
    for (const c of this.wss.clients) if (c.readyState === 1) c.send(msg);
  }

  // ---------------- push ----------------
  // Called by main.js on every status transition
  onTransition(s) {
    if (!this.enabled || !s.notify) return;
    clearTimeout(this.attnTimers.get(s.id));
    if (s.status === 'ready') {
      this._push({
        title: `${s.project} · 완료`, body: s.summary || '작업이 끝났습니다',
        data: { sessionId: s.id, kind: 'ready' }, categoryId: 'reply',
      });
    } else if (s.status === 'attention') {
      this.attnTimers.set(s.id, setTimeout(() => {
        const cur = this.store.get(s.id);
        if (!cur || cur.status !== 'attention') return;
        for (const r of this.pending.values()) if (r.sessionId === s.id) return; // already pushed with buttons
        this._push({ title: `${cur.project} · 확인 필요`, body: cur.detail || 'PC에서 확인이 필요합니다', data: { sessionId: s.id, kind: 'attention' } });
      }, ATTENTION_PUSH_DELAY));
    }
  }

  _pushPermission(r) {
    const s = this.store.get(r.sessionId);
    const project = (s && s.project) || 'Claude';
    const ask = r.toolName === 'AskUserQuestion';
    const plan = r.toolName === 'ExitPlanMode';
    this._push({
      title: `${project} · ${ask ? '질문' : plan ? '계획 승인' : '권한 요청'}`,
      body: describeTool(r.toolName, r.toolInput),
      data: { sessionId: r.sessionId, requestId: r.id, kind: 'permission' },
      // Allow / deny buttons right on the notification (questions and plans open the app)
      categoryId: ask || plan ? undefined : 'permission',
    });
  }

  async _push(msg) {
    const c = this.cfg();
    const tokens = (c.pushTokens || []).filter(Boolean);
    if (!c.push || !tokens.length) return;
    const messages = tokens.map((to) => ({
      to, sound: 'default', priority: 'high', interruptionLevel: 'time-sensitive', ...msg,
    }));
    try {
      const r = await fetch('https://exp.host/--/api/v2/push/send', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify(messages),
      });
      const j = await r.json().catch(() => ({}));
      const tickets = Array.isArray(j.data) ? j.data : [];
      const dead = tickets
        .map((t, i) => (t && t.status === 'error' && t.details && t.details.error === 'DeviceNotRegistered' ? tokens[i] : null))
        .filter(Boolean);
      if (dead.length) { c.pushTokens = tokens.filter((t) => !dead.includes(t)); this.save(); }
    } catch (e) { console.error('push failed', e.message); }
  }

  // ---------------- phone server ----------------
  pairing() {
    const c = this.cfg();
    const hosts = localHosts();
    const q = new URLSearchParams({ n: os.hostname(), p: String(this.port), t: c.token, h: hosts.map((h) => h.address).join(',') });
    return { url: `agentstatus://pair?${q}`, hosts, port: this.port, token: c.token, name: os.hostname() };
  }

  resetToken() {
    const c = this.cfg();
    c.token = newToken();
    c.pushTokens = [];
    this.save();
    if (this.wss) for (const ws of this.wss.clients) ws.close(4001, 'token reset');
  }

  setEnabled(on) {
    this.cfg().enabled = !!on;
    this.save();
    if (!on) { this.stop(); this.releaseAll(); } // main.js starts the server (it owns the error handler)
    this._changed();
  }

  _authed(req, url) {
    const h = req.headers.authorization || '';
    const t = h.startsWith('Bearer ') ? h.slice(7) : url.searchParams.get('token');
    return safeEqual(t, this.cfg().token);
  }

  start(onError) {
    if (this.server || !this.enabled) return;
    const json = (res, code, obj) => {
      res.statusCode = code;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(obj));
    };
    const srv = http.createServer((req, res) => {
      const url = new URL(req.url, 'http://x');
      // CORS: lets the app's web preview call the API (every request still needs the token)
      res.setHeader('Access-Control-Allow-Origin', '*');
      if (req.method === 'OPTIONS') {
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE');
        res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
        res.statusCode = 204;
        return res.end();
      }
      if (!url.pathname.startsWith('/api/')) return json(res, 404, { error: 'not-found' });
      if (!this._authed(req, url)) return json(res, 401, { error: 'unauthorized' });
      let body = '';
      req.setEncoding('utf8');
      req.on('data', (c) => { body += c; if (body.length > 1024 * 1024) req.destroy(); });
      req.on('end', () => {
        let j = {};
        try { j = body ? JSON.parse(body) : {}; } catch { return json(res, 400, { error: 'bad-json' }); }
        try { this._route(req.method, url.pathname, j, res, json); } catch (e) { json(res, 500, { error: String(e.message) }); }
      });
    });
    const wss = new WebSocketServer({ noServer: true });
    srv.on('upgrade', (req, sock, head) => {
      const url = new URL(req.url, 'http://x');
      if (url.pathname !== '/api/ws' || !this._authed(req, url)) { sock.write('HTTP/1.1 401 Unauthorized\r\n\r\n'); sock.destroy(); return; }
      wss.handleUpgrade(req, sock, head, (ws) => {
        ws.isAlive = true;
        ws.on('pong', () => { ws.isAlive = true; });
        ws.on('error', () => {});
        ws.send(JSON.stringify({ type: 'state', data: this.state() }));
      });
    });
    // Drop phones that vanished without closing (sleep, network change)
    this._ping = setInterval(() => {
      for (const ws of wss.clients) {
        if (!ws.isAlive) { ws.terminate(); continue; }
        ws.isAlive = false;
        try { ws.ping(); } catch { /* ignore */ }
      }
    }, 25000);
    srv.on('error', (e) => { this.stop(); if (onError) onError(e); });
    srv.listen(this.port, '0.0.0.0');
    this.server = srv;
    this.wss = wss;
  }

  stop() {
    clearInterval(this._ping);
    if (this.wss) { for (const ws of this.wss.clients) ws.terminate(); this.wss.close(); }
    if (this.server) this.server.close();
    this.server = null;
    this.wss = null;
  }

  _route(method, path, j, res, json) {
    let m;
    if (method === 'GET' && path === '/api/state') return json(res, 200, this.state());
    if (method === 'GET' && (m = /^\/api\/sessions\/([^/]+)\/history$/.exec(path))) {
      const s = this.store.get(decodeURIComponent(m[1]));
      if (!s) return json(res, 404, { error: 'no-session' });
      return json(res, 200, { history: this._history(s) });
    }
    if (method === 'POST' && (m = /^\/api\/sessions\/([^/]+)\/message$/.exec(path))) {
      const r = this.sendMessage(decodeURIComponent(m[1]), j.text);
      return json(res, r.ok ? 200 : 400, r);
    }
    if (method === 'DELETE' && (m = /^\/api\/sessions\/([^/]+)\/queue$/.exec(path))) {
      this.clearQueue(decodeURIComponent(m[1]));
      return json(res, 200, { ok: true });
    }
    if (method === 'POST' && (m = /^\/api\/permissions\/([^/]+)$/.exec(path))) {
      const ok = this.respond(decodeURIComponent(m[1]), j);
      return json(res, ok ? 200 : 410, ok ? { ok: true } : { ok: false, error: 'gone' });
    }
    if (method === 'POST' && path === '/api/push') {
      const c = this.cfg();
      const list = new Set(c.pushTokens || []);
      if (typeof j.token === 'string' && /^Expo(nent)?PushToken\[.+\]$/.test(j.token)) list.add(j.token);
      c.pushTokens = [...list];
      if (typeof j.enabled === 'boolean') c.push = j.enabled;
      this.save();
      this._changed();
      return json(res, 200, { ok: true, push: c.push });
    }
    return json(res, 404, { error: 'not-found' });
  }
}

module.exports = { Remote, DEFAULT_PORT, localHosts };
