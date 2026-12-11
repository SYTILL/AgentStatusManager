#!/usr/bin/env node
// Phone remote-control hooks. Usage: node remote.js <PermissionRequest|Wait>
//
// PermissionRequest (sync hook): forwards the permission request to the widget, which holds the
//   HTTP response until the phone answers (or the request is answered on the PC / cancelled).
//   VS Code shows its own dialog at the same time; whichever answers first wins.
//   No answer / widget not running → prints nothing → Claude Code's normal dialog decides.
//
// Wait (Stop hook with "asyncRewake": true): runs in the background after Claude finishes and
//   long-polls the widget for a message sent from the phone. When one arrives it is printed to
//   stderr and the script exits with code 2, which wakes the (idle) session with that message.
//   Exits 0 (no effect) when cancelled: the user typed a new prompt, the session ended, etc.
//
// Like report.js this must never break Claude: every failure path exits 0 without output.
const http = require('http');

const PORT = process.env.AGENT_STATUS_PORT || 7777;
const mode = process.argv[2] || '';

function post(path, body) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = http.request(
      { host: '127.0.0.1', port: PORT, path, method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } },
      (res) => {
        let out = '';
        res.setEncoding('utf8');
        res.on('data', (c) => (out += c));
        res.on('end', () => {
          if (res.statusCode !== 200) return reject(Object.assign(new Error(`HTTP ${res.statusCode}`), { status: res.statusCode }));
          try { resolve(JSON.parse(out || '{}')); } catch { resolve({}); }
        });
      }
    );
    req.on('error', reject);
    req.end(data);
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function permission(payload) {
  try {
    const r = await post('/hook/permission', { payload, at: Date.now() });
    if (r && r.output) process.stdout.write(JSON.stringify(r.output));
  } catch { /* widget not running / old version → normal dialog */ }
  process.exit(0);
}

async function wait(payload) {
  const body = { session_id: payload.session_id, cwd: payload.cwd, transcript_path: payload.transcript_path };
  let connected = false;
  let lostAt = 0;
  for (;;) {
    let r;
    try {
      r = await post('/hook/wait', body);
      connected = true;
      lostAt = 0;
    } catch (e) {
      // Widget not running (or an old version without this endpoint) → nothing to wait for
      if (!connected || e.status) process.exit(0);
      // Lost the widget mid-wait (restart?) → keep retrying for 2 minutes
      if (!lostAt) lostAt = Date.now();
      if (Date.now() - lostAt > 2 * 60 * 1000) process.exit(0);
      await sleep(3000);
      continue;
    }
    if (r.action === 'message' && r.text) {
      process.stderr.write(r.text);
      process.exit(2); // asyncRewake: wakes Claude with stderr as a system reminder
    }
    if (r.action === 'retry') continue; // periodic re-poll so dead connections get noticed
    process.exit(0); // cancel / unknown
  }
}

let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => (raw += c));
process.stdin.on('end', () => {
  let payload = {};
  try { payload = JSON.parse(raw || '{}'); } catch { /* ignore */ }
  if (!payload.session_id) process.exit(0);
  if (mode === 'PermissionRequest') permission(payload);
  else if (mode === 'Wait') wait(payload);
  else process.exit(0);
});
