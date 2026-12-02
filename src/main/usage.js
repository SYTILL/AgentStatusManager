// Claude plan usage (what /usage shows): 5-hour session and 7-day weekly utilization.
// Uses the same endpoint Claude Code calls, with the OAuth token Claude Code stores in ~/.claude/.credentials.json.
// The token is only sent to api.anthropic.com. This endpoint isn't a documented public API, so any failure
// just returns null and the widget hides the usage bars.
const fs = require('fs');
const os = require('os');
const path = require('path');

const CREDENTIALS = path.join(os.homedir(), '.claude', '.credentials.json');
const URL = 'https://api.anthropic.com/api/oauth/usage';

function readToken() {
  try {
    const o = JSON.parse(fs.readFileSync(CREDENTIALS, 'utf8')).claudeAiOauth || {};
    // Claude Code refreshes the token itself; if it has expired, wait for that instead of refreshing here
    if (!o.accessToken || (o.expiresAt && o.expiresAt < Date.now())) return null;
    return o.accessToken;
  } catch { return null; }
}

const pick = (w) => (w && typeof w.utilization === 'number'
  ? { pct: Math.round(w.utilization_precise ?? w.utilization), resetsAt: w.resets_at ? Date.parse(w.resets_at) : null }
  : null);

// Resolves to { session, week, fetchedAt } or null
async function fetchUsage() {
  const token = readToken();
  if (!token) return null;
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 15000);
  try {
    const r = await fetch(URL, {
      headers: { Authorization: `Bearer ${token}`, 'anthropic-beta': 'oauth-2025-04-20', 'User-Agent': 'agent-status' },
      signal: ctrl.signal,
    });
    if (!r.ok) return null;
    const j = await r.json();
    const session = pick(j.five_hour), week = pick(j.seven_day);
    if (!session && !week) return null;
    return { session, week, fetchedAt: Date.now() };
  } catch { return null; } finally { clearTimeout(t); }
}

module.exports = { fetchUsage };
