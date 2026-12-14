<p align="center">
  <img src="assets/hero-banner.jpg" alt="Antigravity SSD Shield — Stop O(T²) task-*.log Write Amplification" width="100%" />
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-10B981?style=flat-square" alt="MIT License" /></a>
  <img src="https://img.shields.io/badge/node-%3E%3D18-38BDF8?style=flat-square&logo=node.js&logoColor=white" alt="Node >= 18" />
  <img src="https://img.shields.io/badge/dependencies-0-10B981?style=flat-square" alt="Zero Dependencies" />
  <img src="https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-6366F1?style=flat-square" alt="Cross-platform" />
  <img src="https://img.shields.io/badge/Antigravity-PreToolUse%20Hook-0EA5E9?style=flat-square" alt="Antigravity Plugin" />
</p>

<h3 align="center">
  Deterministic <code>PreToolUse</code> hook &amp; capped log runner that stops Google Antigravity's <code>O(T²)</code> <code>task-*.log</code> SSD write amplification.
</h3>

---

## Live Demo

<p align="center">
  <img src="assets/demo.gif" alt="Antigravity SSD Shield Demo — Before vs After" width="860" />
</p>

---

## Why This Exists

Google Antigravity's background task logger writes command output to `.gemini/antigravity/brain/<id>/.system_generated/tasks/task-*.log`. Instead of incremental appends, the logger truncates and rewrites the **entire accumulated buffer from byte 0** on output updates (`O(T²)` write amplification).

- A single verbose build (`gradle`, `npm run build`, `cargo test`, `docker build`) emitting a few megabytes can trigger **gigabytes** of host SSD writes.
- A forgotten dev server (`npm run dev`, `vite`, `next dev`, `tail -f`, `adb logcat`) streaming continuously can burn **tens of gigabytes per day** in TBW wear.
- Prompt-only rules (`AGENTS.md`) help ~80–90% of the time, but models forget under long context pressure.

**Antigravity SSD Shield** upgrades protection from a soft reminder to a **deterministic `PreToolUse` hook** (~60 ms latency, zero npm dependencies) combined with session rules and a built-in task-log auditor.

---

## How It Works

```mermaid
flowchart LR
    A["Agent calls run_command"] --> B{"PreToolUse Hook\n(~60 ms)"}
    B -->|"Short / safe / already redirected"| C["Allow untouched\n(0 ms runtime overhead)"]
    B -->|"Unbounded recursive search\n(rg, grep -r, gci -Recurse, find)"| D["DENY with safe cap hint"]
    B -->|"Verbose build / test / install\n(gradle, npm, cargo, pytest, docker)"| E["OVERWRITE -> runner.mjs\nCapped OS temp log (25 MB)\nCompact tail + exact exit code"]
    B -->|"Daemon / watcher / IsDaemon\n(vite, next dev, tail -f, logcat)"| F["OVERWRITE -> runner.mjs --daemon\nShows startup URL (2.5s), then\nmutes stdout (10 MB cap)"]
```

### Key Features

| Capability | What It Does |
| :--- | :--- |
| **Hybrid `PreToolUse` Enforcement** | Auto-wraps verbose builds/tests/daemons via Antigravity `overwrite` and blocks unbounded recursive searches (`deny`) before they run. |
| **Zero Escaping Bugs** | Encodes wrapped commands in Base64 (`--cmd-b64`) and executes via PowerShell `-EncodedCommand` on Windows or `$SHELL -c` on macOS/Linux, preserving exact exit codes. |
| **Hard Disk Cap (25 MB / 10 MB)** | Caps even redirected OS temp logs in real time so runaway infinite loops cannot fill your SSD outside `brain/`. |
| **Smart Daemon Startup Window** | For dev servers (`vite`, `next dev`, `npm run dev`), relays up to 20 startup lines during the first 2.5s so local URLs (`http://localhost:5173`) stay visible, then silences stdout completely. |
| **Zero Overhead on Safe Commands** | `git status`, `node -v`, `echo`, and already-redirected or bounded commands pass through completely untouched. |
| **Built-in Auditor & Telemetry** | Run `npm run audit` to inspect all Antigravity `task-*.log` files, spot >= 1 MB offenders, view bytes shielded, and clean old temp logs. |
| **Zero Dependencies** | Pure Node.js (`>= 18`), no `npm install` needed, works identically on Windows, macOS, and Linux. |

---

## Installation

### Option 1: Antigravity CLI (Recommended)

```bash
agy plugin install https://github.com/F0Rextasy/antigravity-ssd-shield
```

### Option 2: Manual Global Plugin Install

Clone directly into your Antigravity global plugins directory:

**Windows (PowerShell):**
```powershell
git clone https://github.com/F0Rextasy/antigravity-ssd-shield.git "$env:USERPROFILE\.gemini\config\plugins\antigravity-ssd-shield"
```

**macOS / Linux:**
```bash
git clone https://github.com/F0Rextasy/antigravity-ssd-shield.git "$HOME/.gemini/config/plugins/antigravity-ssd-shield"
```

Antigravity auto-discovers the plugin on the next turn — no `npm install` or build step required.

---

## Configuration

Works out of the box with zero configuration (`hybrid` mode). Customize via environment variables or a JSON file at `$PLUGIN_DATA/config.json` (or `~/.antigravity-ssd-shield.json`):

```json
{
  "mode": "hybrid",
  "tailLines": 60,
  "maxLogMb": 25,
  "daemonMaxLogMb": 10
}
```

| Environment Variable | Default | Description |
| :--- | :--- | :--- |
| `AGY_SSD_SHIELD_MODE` | `hybrid` | `hybrid` (wrap builds/daemons, deny unbounded searches), `deny` (block all risky commands without rewriting), `wrap` (wrap everything), or `off`. |
| `AGY_SSD_SHIELD_TAIL_LINES` | `60` | Number of trailing lines returned to stdout after a wrapped command finishes (max 8 KB summary). |
| `AGY_SSD_SHIELD_MAX_LOG_MB` | `25` | Hard byte cap for wrapped build/test temp logs. |
| `AGY_SSD_SHIELD_DAEMON_MAX_LOG_MB` | `10` | Hard byte cap for daemon/watcher temp logs. |
| `AGY_SSD_SHIELD_LOG_DIR` | `<os.tmpdir>/antigravity-ssd-shield` | Directory where full captured logs are written (outside `.gemini/antigravity/brain`). |
| `AGY_SSD_SHIELD_BYPASS` | `0` | Set to `1` to temporarily bypass interception for a single shell session. |

---

## Audit Your Existing `task-*.log` Files

Inspect Antigravity Desktop, CLI, and IDE `brain/` directories for oversized task logs and view protection stats:

```bash
# Summary report
node scripts/audit.mjs

# JSON output
node scripts/audit.mjs --json

# Clean temp logs older than 24 hours (add --all to purge all temp logs)
node scripts/audit.mjs --clean-temp
```

---

## Development & Tests

```bash
npm test
```

Runs the built-in `node:test` suite covering command classification, `PreToolUse` stdin/stdout protojson contract, Windows/POSIX exit-code preservation, hard log byte capping, smart daemon muting, and the task-log auditor.

---

## Known Limitations

- **Does not patch Antigravity's binary:** This plugin prevents `task-*.log` growth deterministically at the `run_command` boundary; it does not modify Antigravity's internal logger binary.
- **Swarm / isolated subagents:** Antigravity may not mount user plugins into every isolated swarm worker. The bundled [rules/AGENTS.md](rules/AGENTS.md) reminds the main agent to include output-capping instructions when delegating shell-heavy work.
- **Fail-open safety:** Per Antigravity's user hook contract, if Node is unavailable or stdin is malformed, the hook emits `{}` and fails open rather than bricking tool execution.

---

## License

[MIT](LICENSE) © 2026 [F0Rextasy](https://github.com/F0Rextasy)
