# Agent Status

A tiny always-on-top widget for Windows that shows the status of every running **Claude Code** session (VS Code extension or CLI) at a glance.

- One flat line per session: status color · project name · run timer
- Hover to expand: status, summary of what it's doing, active session time, token usage
- Speech-bubble alerts beside the widget (with sound) when a session is **ready** or **needs attention**; click one to jump to that VS Code window
- Vertical (side dock) or horizontal (top bar) layout, light / dark mode, drag anywhere (optionally snapping to the screen edge)

| Color | Status | Meaning |
|---|---|---|
| 🟡 | Working | Claude is running (prompt submitted / using tools) |
| 🔴 | Needs attention | Waiting for a permission prompt or your answer |
| 🟢 | Ready | Finished; your turn |
| ⚪ | Idle | Not started yet, or no activity for a while |

## Install

### Option A — installer

Download **`AgentStatus-Setup-<version>.exe`** from [Releases](https://github.com/SYTILL/AgentStatusManager/releases/latest) and run it. On first launch the app registers its Claude Code hooks automatically.

To build it yourself: `npm install && npm run dist` → `dist/AgentStatus-Setup-<version>.exe`.

- The build is unsigned, so SmartScreen may warn on first run ("More info" → "Run anyway").

### Option B — run from source

```bash
npm install
npm run install-hooks    # registers hooks in ~/.claude/settings.json (writes a backup; other hooks are kept)
npm start
```

`npm run uninstall-hooks` removes only this app's hooks.

**Requirements:** Windows 10/11, Node.js on `PATH` (the hooks run `node`).

## Usage

- **Hover** the session list → expands. Hovering the top bar does not expand it.
- **Top bar:** drag to move · ⟳ refresh (drops sessions whose VS Code window is gone) · 🌙 dark mode · ⚙ settings (same menu as the tray)
- **🔔** per session (on by default): alerts on *ready* / *needs attention*.
- **Click** a row: bring that session's VS Code window to the front; if it's already in front, minimize it (🔔 only toggles notifications)
- **Subagents** never get a row of their own: their activity shows on the parent session (which stays *Working* while they run), with a **+N** badge for the number running.
- **Right-click** a row: open in VS Code · open folder · show last alert again · toggle notifications · minimize VS Code on send · remove from list
- **Minimize button** (next to 🔔, on by default): that project's VS Code window is minimized the moment you send a prompt (Enter). Remembered per project folder.
- **Tray icon:** color shows the overall status. Menu (also under ⚙): show/hide, layout (vertical / horizontal), snap to screen edge, always expanded, Claude Code hooks, sound, reset position, launch at login, quit.
- **Horizontal layout:** a bar at the top of the screen split into one segment per session (colored stripe = status). Hover a segment for its details; with *Always expanded*, a card shows under every segment. Alert bubbles appear under the segment.

Alerts:

- A speech bubble appears beside the session's row (on the screen-center side of the widget): project, status, and a two-line summary.
- **Click** the bubble → it closes and the session's VS Code window comes to the front. **×** (on hover) closes it without switching.
- One bubble per session; it closes on its own when the session starts working again, goes idle, or ends.
- **Sound** (tray → Sound): on/off, volume, built-in tones or your own audio file per status (mp3 / wav / ogg / m4a), and test buttons. Built-in: two soft rising notes for *ready*, three short beeps for *needs attention*.
- Alerts don't go through Windows notifications, so Focus / Do Not Disturb doesn't silence them; turn the sound off in the tray menu if needed.

Plan usage (like `/usage`):

- **5h** (5-hour session) and **7d** (weekly) usage bars: at the right end of the horizontal bar, or one line at the bottom of the vertical dock. Hover for the reset time. Blue < 80% · orange ≥ 80% · red ≥ 95%.
- A **"now" tick** on each bar marks how much of the window has passed: if the bar runs past it, you are using faster than time. The hover card adds a pace badge (*+23% ahead of time* / *31% under pace* / *On pace*) and a projection at the current average rate (*Limit in ~31m* / *Ends at ~46%*). The tick moves every 5 minutes.
- Refreshed every 5 minutes while a session is running and once when a session finishes; never while everything is idle (the last value is cached).
- Uses the same endpoint Claude Code calls, with the login token in `~/.claude/.credentials.json` (sent only to api.anthropic.com). It isn't a documented public API, so if it stops working the bars just hide. Toggle with ⚙ → *Show usage*.

Timers:

- **Run timer** (always visible): time since the prompt was submitted; after it finishes, `✓ 4m 12s` shows how long the run took.
- **Session time** (expanded): total non-idle time. It does not start until the first prompt and pauses while idle.

Token count = input + cache write + output. Cache reads are excluded because they grow on every turn of a long conversation; the full breakdown is in the tooltip.

## How it works

```
[Claude Code sessions] --hook--> hooks/report.js --HTTP POST--> [widget on 127.0.0.1:7777]
```

Claude Code [hooks](https://docs.claude.com/en/docs/claude-code/hooks) run on every session event, so the agent never has to be told to report anything. Registering them once in `~/.claude/settings.json` covers every project.

| Hook event | Status | Summary |
|---|---|---|
| `UserPromptSubmit` | Working | First line of the prompt |
| `PreToolUse` | Working (`AskUserQuestion` / `ExitPlanMode` → Needs attention) | Tool in use, e.g. `Edit: App.tsx` |
| `PostToolUse` | Back to Working after an approval | |
| `Notification` | Needs attention (the "waiting for your input" idle reminder is ignored) | Notification message |
| `Stop` | Ready | First sentence of the final answer |
| `SessionEnd` | Removed | |

Tokens, the final answer and Esc interruptions are read incrementally from the session's transcript (`transcript_path`). Sessions that are *ready* for an hour become *idle*, sessions *working* with no activity for 20 minutes become *idle*, and idle sessions are dropped after a day.

The hook script always exits 0 within ~1.5 s, so Claude Code is never blocked, even when the widget isn't running.

## Project layout

```
hooks/report.js           Called by each hook: forwards the stdin JSON to the widget
scripts/install-hooks.js  Adds/removes hooks in ~/.claude/settings.json (dev)
scripts/make-icon.js      Generates build/icon.png
src/main/main.js          Electron main: window, click-through, drag/snap, tray, notifications
src/main/server.js        Local HTTP server (127.0.0.1 only)
src/main/store.js         Session state machine
src/main/transcript.js    Incremental JSONL transcript reader (tokens, last answer, interrupts)
src/main/hooks-config.js  Hook install/uninstall shared by the app and the script
src/preload.js            Renderer ↔ main bridge
src/renderer/             Widget UI
```

App data lives in `%APPDATA%/agent-status-manager/` (`settings.json`, `sessions.json`, and the hook script copied there by the installed app).

Set `AGENT_STATUS_PORT` to use a port other than 7777. The hooks read the same variable.

## License

MIT
