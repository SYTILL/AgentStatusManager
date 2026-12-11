// Adds/removes the Agent Status hooks in ~/.claude/settings.json.
// Existing settings and other hooks are kept; a backup is written before any change.
const fs = require('fs');
const path = require('path');
const os = require('os');

const SETTINGS = path.join(os.homedir(), '.claude', 'settings.json');
// [event, matcher, script, arg, extra hook fields]
const EVENTS = [
  ['SessionStart'], ['UserPromptSubmit'], ['PreToolUse', '*'], ['PostToolUse', '*'],
  ['Notification'], ['Stop'], ['SessionEnd'],
  // Subagents are folded into their parent session's row; these tell when they start and finish
  ['SubagentStart'], ['SubagentStop'],
  // Phone remote control (hooks/remote.js) — switched off for now (see MOBILE_ENABLED in main.js):
  // - permission requests wait up to an hour for an answer from the phone (the PC dialog works meanwhile)
  // - after Claude stops, a background hook waits for a message from the phone and wakes the session with it
  // ['PermissionRequest', '*', 'remote.js', 'PermissionRequest', { timeout: 3600 }],
  // ['Stop', null, 'remote.js', 'Wait', { asyncRewake: true, timeout: 86400 }],
];
// Matches both the dev path (AgentStatusManager/hooks/report.js) and the installed app path (agent-status-manager/hooks/report.js)
const OURS = /(agentstatusmanager|agent-status-manager|agent status)[^"]*\/hooks\/(report|remote)\.js/i;
const isOurs = (h) => typeof h.command === 'string' && OURS.test(h.command.replace(/\\/g, '/'));

function read() {
  if (!fs.existsSync(SETTINGS)) return { settings: {}, raw: null };
  const raw = fs.readFileSync(SETTINGS, 'utf8');
  return { settings: JSON.parse(raw), raw };
}

// Script paths currently registered by us
function installedScripts() {
  try {
    const { settings } = read();
    const out = new Set();
    for (const groups of Object.values(settings.hooks || {})) {
      for (const g of groups || []) for (const h of g.hooks || []) {
        if (isOurs(h)) { const m = h.command.match(/"([^"]+report\.js)"/); if (m) out.add(m[1]); }
      }
    }
    return [...out];
  } catch { return []; }
}

// true if every hook this version needs is registered (older versions had no remote.js hooks)
function isCurrent() {
  try {
    const { settings } = read();
    const cmds = Object.entries(settings.hooks || {}).flatMap(([ev, groups]) =>
      (groups || []).flatMap((g) => (g.hooks || []).filter(isOurs).map((h) => `${ev} ${h.command.replace(/\\/g, '/')}`)));
    // exactly this set: a missing hook means an older install; an extra one (e.g. the disabled remote.js hooks) must go
    return cmds.length === EVENTS.length && EVENTS.every(([ev, , script = 'report.js', arg = ev]) =>
      cmds.some((c) => c.startsWith(`${ev} `) && c.includes(`/hooks/${script}`) && c.endsWith(` ${arg}`)));
  } catch { return false; }
}

function write(scriptPath) {
  const { settings, raw } = read();
  let backup = null;
  if (raw != null) {
    backup = `${SETTINGS}.bak-${new Date().toISOString().replace(/[:.]/g, '-')}`;
    fs.writeFileSync(backup, raw);
  } else {
    fs.mkdirSync(path.dirname(SETTINGS), { recursive: true });
  }

  const hooks = settings.hooks || {};
  for (const ev of Object.keys(hooks)) {
    hooks[ev] = (hooks[ev] || [])
      .map((g) => ({ ...g, hooks: (g.hooks || []).filter((h) => !isOurs(h)) }))
      .filter((g) => g.hooks.length);
    if (!hooks[ev].length) delete hooks[ev];
  }
  if (scriptPath) {
    const dir = path.dirname(scriptPath).replace(/\\/g, '/');
    for (const [ev, matcher, script = 'report.js', arg = ev, extra] of EVENTS) {
      const group = { hooks: [{ type: 'command', command: `node "${dir}/${script}" ${arg}`, timeout: 5, ...extra }] };
      if (matcher) group.matcher = matcher;
      (hooks[ev] = hooks[ev] || []).push(group);
    }
  }
  if (Object.keys(hooks).length) settings.hooks = hooks; else delete settings.hooks;
  fs.writeFileSync(SETTINGS, JSON.stringify(settings, null, 2) + '\n');
  return { file: SETTINGS, backup };
}

module.exports = {
  SETTINGS,
  installedScripts,
  isCurrent,
  install: (scriptPath) => write(scriptPath),
  uninstall: () => write(null),
};
