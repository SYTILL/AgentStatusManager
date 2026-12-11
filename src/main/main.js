// Electron main process: window, tray, alerts (speech bubbles + sound)
const { app, BrowserWindow, ipcMain, screen, Tray, Menu, Notification, nativeImage, shell, dialog } = require('electron');
const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');
const { Store } = require('./store');
// Phone remote control is switched off for now. The code is kept (remote.js, hooks/remote.js, the pairing
// window below); set this to true — and uncomment the remote hooks in hooks-config.js — to bring it back.
const MOBILE_ENABLED = false;
const { Remote, DEFAULT_PORT } = MOBILE_ENABLED ? require('./remote') : { Remote: null, DEFAULT_PORT: 7778 };
const QRCode = MOBILE_ENABLED ? require('qrcode') : null;
const { startServer } = require('./server');
const hooksCfg = require('./hooks-config');
const { fetchUsage } = require('./usage');
const { focusVSCodeWindow, toggleVSCodeWindow, trackForeground, minimizeVSCodeWindow, listVSCodeTitles, titleParts } = require('./focus-window');

const PORT = Number(process.env.AGENT_STATUS_PORT) || 7777;
// The window size never changes with expand/collapse or bubbles (resizing a transparent window flickers on Windows):
//   width  = expanded dock (OPEN) + room for the alert bubbles on the screen-center side
//   height = from the widget's top down to the bottom of the screen
// Everything except the dock and the bubbles is transparent and click-through.
const OPEN = 421;
const RAIL_W = 201;
const BUBBLE_AREA = 270;
const WIN_W = OPEN + BUBBLE_AREA;
// Horizontal layout: a bar at the top; the window leaves room below it for popovers, cards and bubbles
const H_WIN_W = 1100;
const H_WIN_H = 320;

// Let the renderer play alert sounds without a user gesture
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');

// Use the same data folder in dev and exe (otherwise productName would change it)
app.setPath('userData', path.join(app.getPath('appData'), 'agent-status-manager'));
if (!app.requestSingleInstanceLock()) { app.quit(); }
app.setAppUserModelId(app.isPackaged ? 'com.agentstatus.manager' : process.execPath);

let win, tray, store, settings, remote, pairWin;
let contentH = 60;   // vertical: expanded dock height
let barW = 600;      // horizontal: bar width

// ---------- settings ----------
const settingsFile = () => path.join(app.getPath('userData'), 'settings.json');
const SOUND_DEFAULTS = { enabled: true, volume: 0.6, readyFile: null, attentionFile: null };
// Phone remote control (see remote.js). Off until the user turns it on.
const MOBILE_DEFAULTS = { enabled: false, port: DEFAULT_PORT, push: true, token: null, pushTokens: [] };
// layout: 'vertical' (side dock) | 'horizontal' (top bar)
// snap: stick to the screen edge (left/right for vertical, top for horizontal); off = stays where dropped
// pinned: "Always expanded"
// vertical position: side, y, vx (window x when not snapped) · horizontal position: hx (bar center x), hy (y when not snapped)
// showUsage: plan usage bars (5-hour session / 7-day weekly, like /usage)
const DEFAULTS = { layout: 'vertical', snap: true, side: 'right', y: null, vx: null, hx: null, hy: null, pinned: false, theme: 'light', showUsage: true };
function loadSettings() {
  let s;
  try { s = { ...DEFAULTS, ...JSON.parse(fs.readFileSync(settingsFile(), 'utf8')) }; }
  catch { s = { ...DEFAULTS }; }
  s.sound = { ...SOUND_DEFAULTS, ...(s.sound || {}) };
  s.mobile = { ...MOBILE_DEFAULTS, ...(s.mobile || {}) };
  return s;
}
function saveSettings() {
  try { fs.writeFileSync(settingsFile(), JSON.stringify(settings, null, 2)); } catch { /* ignore */ }
}

// ---------- window layout ----------
function workArea() {
  const b = win && !win.isDestroyed() ? win.getBounds() : null;
  return (b ? screen.getDisplayMatching(b) : screen.getPrimaryDisplay()).workArea;
}

function layout() {
  if (!win || win.isDestroyed() || dragTimer) return;
  const wa = workArea();
  let x, y, w, h;
  if (settings.layout === 'horizontal') {
    // The bar is centered in the window; the window may hang off-screen by its transparent margin
    // wide enough for the bar (it grows with the number of sessions), never wider than the screen
    w = Math.min(wa.width, Math.max(H_WIN_W, barW + 60));
    h = Math.min(H_WIN_H, wa.height);
    const cx = settings.hx == null ? wa.x + wa.width / 2 : settings.hx;
    const slack = Math.max(0, Math.floor((w - barW) / 2));
    x = Math.round(cx - w / 2);
    x = Math.max(wa.x - slack, Math.min(wa.x + wa.width - w + slack, x));
    y = settings.snap || settings.hy == null ? wa.y : Math.max(wa.y, Math.min(wa.y + wa.height - 40, settings.hy));
  } else {
    w = WIN_W;
    const dockH = Math.max(24, Math.min(contentH, wa.height));
    y = settings.y == null ? wa.y + Math.round(wa.height * 0.25) : settings.y;
    y = Math.max(wa.y, Math.min(wa.y + wa.height - dockH, y));
    h = wa.y + wa.height - y; // down to the bottom of the screen (room for bubbles)
    if (settings.snap || settings.vx == null) x = settings.side === 'left' ? wa.x : wa.x + wa.width - w;
    else x = Math.max(wa.x, Math.min(wa.x + wa.width - w, settings.vx));
  }
  const b = win.getBounds();
  if (b.x === x && b.y === y && b.width === w && b.height === h) return;
  win.setBounds({ x, y, width: w, height: h });
}

// Manual drag: while the button is held, follow the cursor; on release, snap to the nearest left/right edge.
// (-webkit-app-region:drag can't change the cursor on Windows, so this is done by hand)
let dragTimer = null;
function dragStart() {
  const c = screen.getCursorScreenPoint();
  const b = win.getBounds();
  const off = { x: c.x - b.x, y: c.y - b.y };
  clearInterval(dragTimer);
  dragTimer = setInterval(() => {
    const p = screen.getCursorScreenPoint();
    win.setPosition(p.x - off.x, p.y - off.y);
  }, 16);
}
function dragEnd() {
  if (!dragTimer) return;
  clearInterval(dragTimer);
  dragTimer = null;
  snap();
}

// After a drag: remember where it was dropped. layout() then sticks it to the edge if snap is on.
function snap() {
  const b = win.getBounds();
  const wa = screen.getDisplayMatching(b).workArea;
  if (settings.layout === 'horizontal') {
    settings.hx = Math.round(b.x + b.width / 2);
    settings.hy = b.y;
  } else {
    // Side follows which half of the screen the dock is in; keep the dock where it was dropped
    const dockLeft = settings.side === 'left' ? b.x : b.x + b.width - RAIL_W;
    settings.side = dockLeft + RAIL_W / 2 < wa.x + wa.width / 2 ? 'left' : 'right';
    settings.y = b.y;
    settings.vx = settings.side === 'left' ? dockLeft : dockLeft + RAIL_W - WIN_W;
  }
  saveSettings();
  sendSettings();
  layout();
}

const viewSettings = () => ({ layout: settings.layout, side: settings.side, snap: settings.snap, pinned: settings.pinned, theme: settings.theme, showUsage: settings.showUsage });
function sendSettings() {
  if (win && !win.isDestroyed()) win.webContents.send('settings', viewSettings());
}
function setOption(key, value) {
  settings[key] = value;
  saveSettings();
  sendSettings();
  layout();
}

function createWindow() {
  win = new BrowserWindow({
    width: WIN_W, height: 120, show: false,
    frame: false, transparent: true, backgroundColor: '#00000000', hasShadow: false,
    resizable: false, maximizable: false, minimizable: false, fullscreenable: false,
    skipTaskbar: true, alwaysOnTop: true,
    // keep timers and alert sounds running while the widget is hidden
    webPreferences: { preload: path.join(__dirname, '..', 'preload.js'), backgroundThrottling: false },
  });
  win.setAlwaysOnTop(true, 'floating');
  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  win.once('ready-to-show', () => {
    win.setIgnoreMouseEvents(true, { forward: true }); // start click-through; the renderer turns it off over the dock
    layout();
    win.showInactive();
  });
  if (!app.isPackaged) {
    win.webContents.on('console-message', (e) => console.log(`[renderer] ${e.message}`));
    win.webContents.on('preload-error', (_, p, err) => console.log(`[preload-error] ${p}: ${err}`));
  }
}

// ---------- tray ----------
const TRAY_COLORS = { attention: [0xec, 0x3f, 0x3f], working: [0xf0, 0xa0, 0x20], ready: [0x1f, 0xb8, 0x60], idle: [0x9a, 0xa0, 0xab] };
function makeIcon([r, g, b]) {
  const s = 16, buf = Buffer.alloc(s * s * 4);
  for (let y = 0; y < s; y++) for (let x = 0; x < s; x++) {
    const d = Math.hypot(x - 7.5, y - 7.5);
    const a = d < 6 ? 1 : d < 7 ? 7 - d : 0;
    const i = (y * s + x) * 4; // BGRA, premultiplied
    buf[i] = Math.round(b * a); buf[i + 1] = Math.round(g * a); buf[i + 2] = Math.round(r * a); buf[i + 3] = Math.round(255 * a);
  }
  return nativeImage.createFromBitmap(buf, { width: s, height: s });
}

function overall() {
  const st = store.list().map((s) => s.status);
  return ['attention', 'working', 'ready'].find((k) => st.includes(k)) || 'idle';
}

function updateTray() {
  if (!tray) return;
  tray.setImage(makeIcon(TRAY_COLORS[overall()]));
  const c = { working: 0, attention: 0, ready: 0 };
  for (const s of store.list()) if (s.status in c) c[s.status]++;
  tray.setToolTip(`Agents — working ${c.working} · attention ${c.attention} · ready ${c.ready}`);
}

const loginOpts = () => (app.isPackaged ? {} : { path: process.execPath, args: [app.getAppPath()] });
function buildTrayMenu() {
  const hs = hooksStatus();
  return Menu.buildFromTemplate([
    { label: 'Show / hide widget', click: toggleWindow },
    { type: 'separator' },
    {
      label: 'Layout',
      submenu: [
        { label: 'Vertical (side)', type: 'radio', checked: settings.layout !== 'horizontal', click: () => setOption('layout', 'vertical') },
        { label: 'Horizontal (top)', type: 'radio', checked: settings.layout === 'horizontal', click: () => setOption('layout', 'horizontal') },
      ],
    },
    { label: 'Snap to screen edge', type: 'checkbox', checked: settings.snap, click: (mi) => setOption('snap', mi.checked) },
    { label: 'Always expanded', type: 'checkbox', checked: !!settings.pinned, click: (mi) => setOption('pinned', mi.checked) },
    {
      label: 'Show usage (5h / 7d)', type: 'checkbox', checked: settings.showUsage !== false,
      click: (mi) => { setOption('showUsage', mi.checked); if (mi.checked && !usage) refreshUsage(); },
    },
    { type: 'separator' },
    {
      label: `Claude Code hooks (${hs.installed ? (hs.broken ? 'broken path' : 'installed') : 'not installed'})`,
      submenu: [
        { label: hs.installed ? 'Reinstall' : 'Install', click: () => installHooks(false) },
        { label: 'Remove', enabled: hs.installed, click: () => { try { hooksCfg.uninstall(); } catch { /* ignore */ } } },
        { label: 'Open settings file', click: () => shell.openPath(hooksCfg.SETTINGS) },
      ],
    },
    soundMenu(),
    ...(MOBILE_ENABLED ? [phoneMenu()] : []),
    {
      label: 'Reset position',
      click: () => { Object.assign(settings, { side: 'right', y: null, vx: null, hx: null, hy: null }); saveSettings(); sendSettings(); layout(); },
    },
    {
      label: 'Launch at login', type: 'checkbox',
      checked: app.getLoginItemSettings(loginOpts()).openAtLogin,
      click: (mi) => app.setLoginItemSettings({ openAtLogin: mi.checked, ...loginOpts() }),
    },
    { type: 'separator' },
    { label: 'Quit', click: () => app.quit() },
  ]);
}

function toggleWindow() {
  if (win.isVisible()) win.hide(); else { win.showInactive(); layout(); }
}

// ---------- Claude Code hook integration ----------
// In the exe, report.js lives inside asar where external node can't run it → copy it to the userData folder
const BUNDLED_HOOK = path.join(__dirname, '..', '..', 'hooks', 'report.js');
const BUNDLED_HOOKS = ['report.js', 'remote.js'];
const hookScript = () => (app.isPackaged ? path.join(app.getPath('userData'), 'hooks', 'report.js') : BUNDLED_HOOK);

function ensureHookScript() {
  if (!app.isPackaged) return;
  try {
    const dir = path.dirname(hookScript());
    fs.mkdirSync(dir, { recursive: true });
    for (const f of BUNDLED_HOOKS) fs.writeFileSync(path.join(dir, f), fs.readFileSync(path.join(path.dirname(BUNDLED_HOOK), f)));
  } catch (e) { console.error('hook copy failed', e); }
}

function hooksStatus() {
  const list = hooksCfg.installedScripts();
  return { installed: list.length > 0, broken: list.some((p) => !fs.existsSync(p)) };
}

function installHooks(silent) {
  try {
    hooksCfg.install(hookScript());
    if (!silent) new Notification({ title: 'Agent Status', body: 'Claude Code hooks installed. Sessions will show up from their next event.' }).show();
  } catch (e) {
    new Notification({ title: 'Agent Status', body: `Failed to install hooks: ${e.message}` }).show();
  }
}

// First packaged run: install automatically. If the registered script path is missing (e.g. project folder deleted), fix it
function autoSetupHooks() {
  const st = hooksStatus();
  if (st.broken || (!st.installed && !settings.hooksSetupDone && app.isPackaged)) installHooks(true);
  // Installed by an older version (no phone hooks yet) → add them
  else if (st.installed && !hooksCfg.isCurrent()) installHooks(true);
  if (!settings.hooksSetupDone) { settings.hooksSetupDone = true; saveSettings(); }
}

// ---------- helpers ----------
// If a VS Code window for the folder is already open, bring it to the front ourselves.
// (`code <folder>` only selects the existing window; Windows' focus-stealing protection leaves it flashing in the taskbar.)
// If it isn't open, open it with `code` and bring the new window up once it appears.
async function openInVSCode(cwd) {
  if (!cwd) return;
  const name = path.basename(cwd);
  if ((await focusVSCodeWindow(name)) === 'focused') return;
  const p = spawn(`code "${cwd.replace(/"/g, '')}"`, { shell: true, detached: true, stdio: 'ignore', windowsHide: true });
  p.on('error', () => shell.openPath(cwd));
  p.unref();
  // Bring the new window up as soon as it appears (check every 400 ms, up to 15 s)
  const until = Date.now() + 15000;
  const poll = async () => {
    if ((await focusVSCodeWindow(name)) === 'focused' || Date.now() > until) return;
    setTimeout(poll, 400);
  };
  setTimeout(poll, 400);
}

let pushT = null;
function push() {
  if (pushT) return;
  pushT = setTimeout(() => {
    pushT = null;
    if (win && !win.isDestroyed()) win.webContents.send('sessions', store.list());
    updateTray();
  }, 60);
}

// ---------- alerts: speech bubble beside the widget + sound (instead of Windows notifications) ----------
// ---------- plan usage (5h / 7d) ----------
// The last value is cached on disk so it shows right away after a restart, even before the next refresh.
const USAGE_EVERY = 5 * 60 * 1000;
const usageFile = () => path.join(app.getPath('userData'), 'usage.json');
let usage = null;
let usageFetchedAt = 0;
let usageBusy = false;
function loadUsageCache() {
  try { usage = JSON.parse(fs.readFileSync(usageFile(), 'utf8')); } catch { usage = null; }
}
const anyRunning = () => store.list().some((s) => s.status === 'working' || s.status === 'attention');
async function refreshUsage() {
  if (settings.showUsage === false || usageBusy) return;
  usageBusy = true;
  try {
    const u = await fetchUsage();
    if (u) {
      usage = u;
      try { fs.writeFileSync(usageFile(), JSON.stringify(u)); } catch { /* ignore */ }
      if (win && !win.isDestroyed()) win.webContents.send('usage', usage);
    }
  } finally {
    usageFetchedAt = Date.now();
    usageBusy = false;
  }
}

// Last alert per session, so a dismissed bubble can be shown again from the row's right-click menu
const lastAlerts = new Map();
function notify(s) {
  if (!win || win.isDestroyed()) return;
  const text = s.status === 'attention' ? s.detail || 'Needs your attention' : s.summary || 'Finished';
  const alert = { id: s.id, status: s.status, project: s.project, cwd: s.cwd, text };
  lastAlerts.set(s.id, alert);
  win.webContents.send('alert', { ...alert, sound: soundPayload(s.status) });
}
// Only while the session is still in the state the alert was about (otherwise the bubble would be stale)
function canReshow(s) {
  const a = s && lastAlerts.get(s.id);
  return !!a && a.status === s.status;
}
function reshowAlert(s) {
  if (!canReshow(s) || !win || win.isDestroyed()) return;
  win.webContents.send('alert', { ...lastAlerts.get(s.id), sound: { enabled: false } });
}

// Sound: the renderer plays it. Built-in tones are synthesized there; custom files are sent as data URLs
const AUDIO_MIME = { '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.m4a': 'audio/mp4', '.aac': 'audio/aac', '.flac': 'audio/flac' };
const audioCache = new Map();
function audioDataUrl(file) {
  if (audioCache.has(file)) return audioCache.get(file);
  try {
    const buf = fs.readFileSync(file);
    if (buf.length > 10 * 1024 * 1024) return null;
    const url = `data:${AUDIO_MIME[path.extname(file).toLowerCase()] || 'audio/mpeg'};base64,${buf.toString('base64')}`;
    audioCache.set(file, url);
    return url;
  } catch { return null; }
}
function soundPayload(kind) {
  const s = settings.sound;
  const file = kind === 'attention' ? s.attentionFile : s.readyFile;
  return { enabled: s.enabled, volume: s.volume, src: file ? audioDataUrl(file) : null };
}
function testSound(kind) {
  if (win && !win.isDestroyed()) win.webContents.send('play-sound', { kind, sound: { ...soundPayload(kind), enabled: true } });
}
async function chooseSound(key, kind) {
  const r = await dialog.showOpenDialog({
    title: kind === 'attention' ? 'Needs-attention sound' : 'Ready sound',
    properties: ['openFile'],
    filters: [{ name: 'Audio', extensions: ['mp3', 'wav', 'ogg', 'm4a', 'aac', 'flac'] }],
  });
  if (r.canceled || !r.filePaths[0]) return;
  settings.sound[key] = r.filePaths[0];
  audioCache.delete(r.filePaths[0]);
  saveSettings();
  testSound(kind);
}
function soundMenu() {
  const s = settings.sound;
  const fileItem = (key, kind, label) => ({
    label,
    submenu: [
      { label: 'Built-in', type: 'radio', checked: !s[key], click: () => { s[key] = null; saveSettings(); testSound(kind); } },
      { label: s[key] ? `Custom: ${path.basename(s[key])}  (change…)` : 'Custom file…', type: 'radio', checked: !!s[key], click: () => chooseSound(key, kind) },
    ],
  });
  return {
    label: 'Sound',
    submenu: [
      { label: 'Play sounds', type: 'checkbox', checked: s.enabled, click: (mi) => { s.enabled = mi.checked; saveSettings(); } },
      {
        label: 'Volume',
        submenu: [['Low', 0.3], ['Medium', 0.6], ['High', 1]].map(([l, v]) => ({
          label: l, type: 'radio', checked: Math.abs(s.volume - v) < 0.01,
          click: () => { s.volume = v; saveSettings(); testSound('ready'); },
        })),
      },
      { type: 'separator' },
      fileItem('readyFile', 'ready', 'Ready sound'),
      fileItem('attentionFile', 'attention', 'Needs-attention sound'),
      { type: 'separator' },
      { label: 'Test ready sound', click: () => testSound('ready') },
      { label: 'Test needs-attention sound', click: () => testSound('attention') },
    ],
  };
}

// ---------- phone remote control ----------
function startPhoneServer() {
  remote.start((err) => {
    new Notification({
      title: 'Agent Status',
      body: err.code === 'EADDRINUSE' ? `Phone access: port ${remote.port} is already in use.` : `Phone access failed: ${err.message}`,
    }).show();
  });
}

function phoneMenu() {
  const m = settings.mobile;
  const n = (m.pushTokens || []).length;
  return {
    label: `Phone remote${m.enabled ? ' (on)' : ''}`,
    submenu: [
      { label: 'Allow phone access', type: 'checkbox', checked: !!m.enabled, click: (mi) => { remote.setEnabled(mi.checked); if (mi.checked) startPhoneServer(); if (pairWin && !pairWin.isDestroyed()) refreshPairWindow(); } },
      { label: 'Pair a phone…', click: openPairWindow },
      { label: `Push notifications${n ? ` (${n} device${n > 1 ? 's' : ''})` : ''}`, type: 'checkbox', checked: !!m.push, click: (mi) => { m.push = mi.checked; saveSettings(); } },
      { type: 'separator' },
      {
        label: 'Unpair all phones (new key)',
        click: () => { remote.resetToken(); if (pairWin && !pairWin.isDestroyed()) refreshPairWindow(); },
      },
    ],
  };
}

const esc = (t) => String(t).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
async function pairHtml() {
  const p = remote.pairing();
  const qr = await QRCode.toDataURL(p.url, { margin: 1, width: 300, errorCorrectionLevel: 'M' });
  const dark = settings.theme === 'dark';
  const hosts = p.hosts.length
    ? p.hosts.map((h) => `<li><code>${esc(h.address)}:${p.port}</code> <span>${h.tailscale ? 'Tailscale ✓' : esc(h.name)}</span></li>`).join('')
    : '<li>No network address found</li>';
  const ts = p.hosts.some((h) => h.tailscale);
  return `<!doctype html><html><head><meta charset="utf-8"><title>Pair a phone</title>
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'">
<style>
:root{color-scheme:${dark ? 'dark' : 'light'}}
body{margin:0;padding:20px 22px;font:13px/1.5 "Segoe UI",system-ui,sans-serif;background:${dark ? '#1e1f22' : '#fff'};color:${dark ? '#e6e6e6' : '#1d1d1f'}}
h1{font-size:16px;margin:0 0 4px}p{margin:6px 0;color:${dark ? '#aaa' : '#555'}}
.qr{display:block;margin:14px auto;background:#fff;padding:8px;border-radius:10px;width:260px}
ul{margin:4px 0 10px;padding-left:18px}li span{color:${dark ? '#8a8' : '#2a7'};margin-left:6px}
code{font:12px Consolas,monospace;background:${dark ? '#2b2d31' : '#f2f2f5'};padding:1px 5px;border-radius:4px;word-break:break-all}
.warn{color:${dark ? '#f0a020' : '#b36b00'}}.off{color:#e44;font-weight:600}
</style></head><body>
<h1>Pair a phone</h1>
${settings.mobile.enabled ? '' : '<p class="off">Phone access is off — turn on “Allow phone access” first.</p>'}
<p>Open the <b>Agent Status</b> app on the iPhone and scan this code (or scan it with the Camera app).</p>
<img class="qr" src="${qr}" alt="pairing QR">
<p>Addresses the phone will try:</p><ul>${hosts}</ul>
${ts ? '' : '<p class="warn">Tailscale not detected: the phone only reaches this PC on the same Wi-Fi. Install Tailscale on both to use it anywhere.</p>'}
<p>Manual entry — key: <code>${esc(p.token)}</code></p>
<p>Anyone with this code can control your Claude sessions. “Unpair all phones” makes a new key.</p>
</body></html>`;
}
async function refreshPairWindow() {
  try { await pairWin.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(await pairHtml())); } catch { /* closed */ }
}
async function openPairWindow() {
  if (pairWin && !pairWin.isDestroyed()) { pairWin.show(); pairWin.focus(); return; }
  pairWin = new BrowserWindow({
    width: 380, height: 700, resizable: false, minimizable: false, maximizable: false, autoHideMenuBar: true,
    title: 'Pair a phone', backgroundColor: settings.theme === 'dark' ? '#1e1f22' : '#ffffff',
    webPreferences: { javascript: false },
  });
  pairWin.on('closed', () => { pairWin = null; });
  await refreshPairWindow();
}

// ---------- IPC ----------
function registerIpc() {
  ipcMain.handle('init', () => ({ sessions: store.list(), settings: viewSettings(), usage }));
  ipcMain.on('set-ignore', (_, v) => { if (win) win.setIgnoreMouseEvents(!!v, { forward: true }); });
  ipcMain.on('content-size', (_, size) => {
    const nh = Math.ceil((size && size.h) || contentH), nw = Math.ceil((size && size.w) || barW);
    if (nh !== contentH || nw !== barW) { contentH = nh; barW = nw; layout(); }
  });
  // Top bar right-click → same menu as the tray
  ipcMain.on('settings-menu', () => {
    buildTrayMenu().popup({ window: win, callback: () => win.webContents.send('menu-closed') });
  });
  ipcMain.on('toggle-notify', (_, id) => store.toggleNotify(id));
  ipcMain.on('toggle-automin', (_, id) => store.toggleAutoMin(id));
  // Refresh: reconcile the list with open VS Code windows
  ipcMain.handle('refresh', async () => {
    const usageDone = refreshUsage(); // ⟳ also refreshes the plan usage
    const titles = await listVSCodeTitles();
    await usageDone;
    if (!titles) return { ok: false };
    const open = new Set(titles.flatMap(titleParts));
    return { ok: true, removed: store.reconcile(open) };
  });
  // Row click: VS Code window in front → minimize it; otherwise open / bring it to the front
  ipcMain.on('open-vscode', async (_, id) => {
    const s = store.get(id);
    if (!s || !s.cwd) return;
    const r = await toggleVSCodeWindow(path.basename(s.cwd));
    if (r === 'not-found' || r === 'error') openInVSCode(s.cwd);
  });
  // Bubble click: go to that session's VS Code window (cwd is a fallback if the session already ended)
  ipcMain.on('bubble-open', (_, id, cwd) => { const s = store.get(id); openInVSCode((s && s.cwd) || cwd); });
  ipcMain.on('set-pinned', (_, v) => { settings.pinned = !!v; saveSettings(); });
  ipcMain.on('drag-start', dragStart);
  ipcMain.on('drag-end', dragEnd);
  ipcMain.on('set-theme', (_, t) => { settings.theme = t === 'dark' ? 'dark' : 'light'; saveSettings(); });
  ipcMain.on('row-menu', (_, id) => {
    const s = store.get(id);
    if (!s) return;
    Menu.buildFromTemplate([
      { label: 'Open in VS Code', enabled: !!s.cwd, click: () => openInVSCode(s.cwd) },
      { label: 'Open folder', enabled: !!s.cwd, click: () => shell.openPath(s.cwd) },
      { type: 'separator' },
      { label: 'Show last alert', enabled: canReshow(s), click: () => reshowAlert(s) },
      { label: s.notify ? 'Turn off notifications' : 'Turn on notifications', click: () => store.toggleNotify(id) },
      { label: 'Minimize VS Code when I send a prompt', type: 'checkbox', checked: store.isAutoMin(s), enabled: !!s.slotKey, click: () => store.toggleAutoMin(id) },
      { label: 'Remove from list', click: () => store.remove(id) },
    ]).popup({ window: win, callback: () => win.webContents.send('menu-closed') });
  });
}

// ---------- boot ----------
app.whenReady().then(() => {
  settings = loadSettings();
  loadUsageCache();
  ensureHookScript();
  autoSetupHooks();
  store = new Store(path.join(app.getPath('userData'), 'sessions.json'));
  store.on('change', push);
  if (MOBILE_ENABLED) remote = new Remote({ store, cfg: () => settings.mobile, save: saveSettings, version: app.getVersion() });
  // Usage: refresh every 5 min while something is running, once when a session finishes, never while all idle
  setInterval(() => {
    if (anyRunning() && Date.now() - usageFetchedAt >= USAGE_EVERY) refreshUsage();
  }, 30 * 1000);
  store.on('transition', (s) => {
    if (s.status === 'ready') setTimeout(refreshUsage, 2000);
  });

  store.on('transition', (s) => {
    if (s.notify && (s.status === 'ready' || s.status === 'attention')) notify(s);
    if (remote) remote.onTransition(s);
  });
  if (remote) startPhoneServer();
  // Remember the last foreground window that isn't ours (so a row click knows if VS Code was in front)
  setInterval(() => trackForeground(process.pid), 250);

  // "Minimize VS Code on send": the prompt was just submitted (Enter) → minimize that folder's window
  store.on('prompt', (s) => {
    if (store.isAutoMin(s) && s.cwd) minimizeVSCodeWindow(path.basename(s.cwd));
  });

  registerIpc();
  createWindow();

  tray = new Tray(makeIcon(TRAY_COLORS.idle));
  tray.setContextMenu(buildTrayMenu());
  tray.on('click', toggleWindow);
  tray.on('right-click', () => tray.setContextMenu(buildTrayMenu()));
  updateTray();

  const onEvent = (event, payload, at) => { if (remote) remote.onEvent(event, payload); store.handle(event, payload, at); };
  startServer(PORT, onEvent, (err) => {
    new Notification({
      title: 'Agent Status Manager',
      body: err.code === 'EADDRINUSE' ? `Port ${PORT} is already in use. Is another instance running?` : String(err.message),
    }).show();
  }, remote ? remote.hookRoutes() : {});

  screen.on('display-metrics-changed', layout);
  screen.on('display-removed', layout);
});

// Let held hooks go so Claude Code falls back to its own dialogs
app.on('before-quit', () => { if (remote) { remote.releaseAll(); remote.stop(); } });

app.on('second-instance', () => { if (win) { win.showInactive(); layout(); } });
app.on('window-all-closed', (e) => e.preventDefault());
