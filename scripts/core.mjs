import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_CONFIG = Object.freeze({
  mode: 'hybrid', // 'hybrid' | 'deny' | 'wrap' | 'off'
  tailLines: 60,
  maxLogMb: 25,
  daemonMaxLogMb: 10,
  bypass: false,
});

const SHIELD_MARKER = 'antigravity-ssd-shield';

const SAFE_META_PATTERNS = [
  /(?:^|\s)--(?:version|help)(?:\s|$)/i,
  /(?:^|\s)-(?:h|V)(?:\s|$)/,
  /^(?:node|npm|pnpm|yarn|bun|python|python3|ruby|go|rustc|cargo|java|javac|git|gh|docker|pwsh)\s+-v$/i,
];

// Detects an explicit file/null redirection (>, >>, *>, 2>, Out-File, Set-Content, Tee-Object)
const REDIRECT_REGEX = /(?:^|[\s;|&])(?:\d?>>?|\*>>?)\s*([^\s;&|]+)|\|\s*(?:Out-File|Set-Content|Add-Content|Tee-Object)\b/i;

// Detects output already explicitly bounded via pipe to head/tail/Select-Object/Measure-Object/wc
const BOUNDED_PIPE_REGEX = /\|\s*(?:head|tail|wc|Select-Object\s+-(?:First|Last)|select\s+-(?:First|Last)|Measure-Object|measure)\b/i;

// Detects redirection targeting Antigravity's brain folder (still risky)
const BRAIN_PATH_REGEX = /\.gemini[\\/]+antigravity(?:-[a-z]+)?[\\/]+brain\b/i;

// Unbounded recursive search detectors
const UNBOUNDED_SEARCH_PATTERNS = [
  {
    name: 'ripgrep',
    test(cmd) {
      if (!/(?:^|[;&|]\s*)rg(?:\.exe)?\s+/i.test(cmd)) return false;
      if (BOUNDED_PIPE_REGEX.test(cmd)) return false;
      if (/(?:^|\s)(?:--files|-l|--files-with-matches|-c|--count|-m\s*\d+|--max-count(?:=|\s+)\d+|--max-columns(?:=|\s+)\d+)(?:\s|$)/i.test(cmd)) {
        return false;
      }
      return true;
    },
  },
  {
    name: 'grep-recursive',
    test(cmd) {
      if (!/(?:^|[;&|]\s*)grep(?:\.exe)?\s+/i.test(cmd)) return false;
      if (!/(?:^|\s)(?:-[a-zA-Z]*[rR][a-zA-Z]*|--recursive)(?:\s|$)/.test(cmd)) return false;
      if (BOUNDED_PIPE_REGEX.test(cmd)) return false;
      if (/(?:^|\s)(?:-[a-zA-Z]*[lc][a-zA-Z]*|-m\s*\d+|--max-count(?:=|\s+)\d+)(?:\s|$)/.test(cmd)) {
        return false;
      }
      return true;
    },
  },
  {
    name: 'powershell-recursive-listing',
    test(cmd) {
      if (!/(?:^|[;&|]\s*)(?:Get-ChildItem|gci|dir|ls)\s+/i.test(cmd)) return false;
      if (!/(?:^|\s)(?:-Recurse|-r\b|-s\b)/i.test(cmd)) return false;
      if (BOUNDED_PIPE_REGEX.test(cmd)) return false;
      if (/(?:^|\s)-Depth\s+\d+/i.test(cmd) && !/Select-String/i.test(cmd)) return false;
      return true;
    },
  },
  {
    name: 'unix-find',
    test(cmd) {
      if (!/(?:^|[;&|]\s*)find\s+/i.test(cmd)) return false;
      if (BOUNDED_PIPE_REGEX.test(cmd)) return false;
      if (/(?:^|\s)-maxdepth\s+\d+/i.test(cmd)) return false;
      return true;
    },
  },
];

// Continuous streaming daemons & watchers
const DAEMON_PATTERNS = [
  /(?:^|[;&|]\s*)(?:npm|pnpm|yarn|bun)(?:\.cmd)?\s+(?:run\s+)?(?:dev|start|serve|watch|storybook)\b/i,
  /(?:^|[;&|]\s*)(?:npx|pnpx|bunx)?\s*(?:vite|next\s+dev|nuxt\s+dev|astro\s+dev|nodemon|ts-node-dev|tsx\s+watch)\b(?!.*\bbuild\b)/i,
  /(?:^|[;&|]\s*)(?:tsc|webpack|rollup|esbuild|jest|vitest|cargo\s+watch)\b.*(?:--watch|\s-w(?:\s|$))/i,
  /(?:^|[;&|]\s*)tail\s+.*(?:-[a-zA-Z]*f|--follow)/i,
  /(?:^|[;&|]\s*)(?:docker|podman)\s+(?:compose\s+)?logs\s+.*(?:-f|--follow)/i,
  /(?:^|[;&|]\s*)(?:docker|podman)\s+compose\s+up\b(?!.*(?:-d|--detach))/i,
  /(?:^|[;&|]\s*)kubectl\s+logs\s+.*(?:-f|--follow)/i,
  /(?:^|[;&|]\s*)flutter\s+run\b/i,
  /(?:^|[;&|]\s*)adb(?:\.exe)?\s+logcat\b(?!.*(?:-d\b|--dump|-t\s+\d+))/i,
];

// Verbose finite commands (builds, test suites, package installs, compilers)
const VERBOSE_PATTERNS = [
  /(?:^|[;&|]\s*)(?:\.?[\\/])?(?:gradlew|gradle|mvnw|mvn)(?:\.bat|\.cmd)?\s+/i,
  /(?:^|[;&|]\s*)(?:npm|pnpm|yarn|bun)(?:\.cmd)?\s+(?:install|i\b|ci\b|add\b|update\b|test\b|t\b|build\b|run\s+(?:build|test|lint|typecheck|check|ci|e2e|compile|bundle))/i,
  /(?:^|[;&|]\s*)(?:npx|pnpx|bunx)\s+(?:tsc|vite\s+build|next\s+build|webpack|jest|vitest|playwright|cypress|turbo|nx|eslint|prettier)\b/i,
  /(?:^|[;&|]\s*)cargo(?:\.exe)?\s+(?:build|test|check|clippy|doc|run|bench|install)\b/i,
  /(?:^|[;&|]\s*)go(?:\.exe)?\s+(?:test|build|vet|generate)\b/i,
  /(?:^|[;&|]\s*)(?:pytest|py\.test|python(?:3)?\s+-m\s+(?:pytest|unittest|pip\s+install)|pip(?:3)?\s+install|uv\s+(?:sync|pip\s+install)|poetry\s+install)\b/i,
  /(?:^|[;&|]\s*)(?:docker|podman)\s+(?:build|compose\s+build|pull|push)\b/i,
  /(?:^|[;&|]\s*)dotnet(?:\.exe)?\s+(?:build|test|publish|restore)\b/i,
  /(?:^|[;&|]\s*)flutter(?:\.bat)?\s+(?:build|test|pub\s+get|analyze)\b/i,
  /(?:^|[;&|]\s*)(?:cmake\s+--build|make\b|ninja\b|msbuild(?:\.exe)?|xcodebuild)\b/i,
  /(?:^|[;&|]\s*)adb(?:\.exe)?\s+logcat\b/i,
];

export function hasSafeRedirection(cmd) {
  const match = REDIRECT_REGEX.exec(cmd);
  if (!match) return false;
  if (BRAIN_PATH_REGEX.test(cmd)) return false;
  return true;
}

export function isAlreadyShielded(cmd) {
  return cmd.includes(SHIELD_MARKER) || cmd.includes('--cmd-b64');
}

export function classifyCommand(command, { isDaemon = false } = {}) {
  const cmd = String(command ?? '').trim();
  if (!cmd || cmd.startsWith('#')) {
    return { kind: 'safe', reason: 'empty or comment' };
  }

  if (isAlreadyShielded(cmd)) {
    return { kind: 'safe', reason: 'already shielded' };
  }

  // Help/version checks are always tiny unless explicitly marked as a daemon
  if (!isDaemon && SAFE_META_PATTERNS.some((re) => re.test(cmd))) {
    return { kind: 'safe', reason: 'help or version query' };
  }

  if (hasSafeRedirection(cmd)) {
    return { kind: 'safe', reason: 'already redirected outside brain' };
  }

  // Daemons first when explicitly flagged or matching continuous streaming commands
  if (isDaemon || DAEMON_PATTERNS.some((re) => re.test(cmd))) {
    return { kind: 'daemon', reason: 'continuous daemon or watcher stream' };
  }

  for (const detector of UNBOUNDED_SEARCH_PATTERNS) {
    if (detector.test(cmd)) {
      return { kind: 'unbounded_search', reason: `unbounded ${detector.name} search` };
    }
  }

  if (!BOUNDED_PIPE_REGEX.test(cmd) && VERBOSE_PATTERNS.some((re) => re.test(cmd))) {
    return { kind: 'verbose', reason: 'verbose build, test, or install command' };
  }

  return { kind: 'safe', reason: 'short or bounded command' };
}

export function buildLogPath(logDir, prefix = 'cmd') {
  const baseDir = logDir || path.join(os.tmpdir(), SHIELD_MARKER);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const id = crypto.randomBytes(3).toString('hex');
  return path.join(baseDir, `${prefix}-${stamp}-${id}.log`);
}

function quoteArg(value) {
  // Double-quoted path works consistently across pwsh, cmd, and POSIX sh for standard paths
  return `"${String(value).replace(/"/g, '\\"')}"`;
}

export function buildWrappedCommand({
  command,
  runnerPath,
  logPath,
  tailLines = DEFAULT_CONFIG.tailLines,
  maxLogMb = DEFAULT_CONFIG.maxLogMb,
  isDaemon = false,
  statsPath = '',
}) {
  const b64 = Buffer.from(command, 'utf8').toString('base64');
  const maxLogBytes = Math.max(64 * 1024, Math.round(maxLogMb * 1024 * 1024));
  const parts = [
    'node',
    quoteArg(runnerPath),
    '--log',
    quoteArg(logPath),
    '--tail',
    String(tailLines),
    '--max-log-bytes',
    String(maxLogBytes),
  ];

  if (isDaemon) {
    parts.push('--daemon');
  }
  if (statsPath) {
    parts.push('--stats', quoteArg(statsPath));
  }
  parts.push('--cmd-b64', b64);
  return parts.join(' ');
}

export function evaluateHookPayload(payload, options = {}) {
  const toolCall = payload?.toolCall;
  if (!toolCall || toolCall.name !== 'run_command') {
    return {};
  }

  const mode = (options.mode ?? DEFAULT_CONFIG.mode).toLowerCase();
  if (mode === 'off' || options.bypass) {
    return { decision: 'allow' };
  }

  const args = toolCall.args ?? {};
  const cmdKey =
    typeof args.CommandLine === 'string'
      ? 'CommandLine'
      : typeof args.command === 'string'
        ? 'command'
        : null;

  if (!cmdKey) {
    return { decision: 'allow' };
  }

  const originalCmd = args[cmdKey];
  const isDaemon = Boolean(args.IsDaemon || args.isDaemon);
  const classification = classifyCommand(originalCmd, { isDaemon });

  if (classification.kind === 'safe') {
    return { decision: 'allow' };
  }

  // Decide action: deny vs wrap
  const shouldDeny =
    mode === 'deny' || (mode === 'hybrid' && classification.kind === 'unbounded_search');

  if (shouldDeny) {
    const guidance =
      classification.kind === 'unbounded_search'
        ? 'Add output caps (e.g. `--max-columns 300 --max-filesize 2M -m 50`, `-Depth 2`, or pipe to `head -n 80` / `Select-Object -First 80`) or use a dedicated search tool.'
        : classification.kind === 'daemon'
          ? 'Redirect continuous daemon/watcher output to OS temp (e.g. `> $env:TEMP\\daemon.log 2>&1` or `> /tmp/daemon.log 2>&1`) so task-*.log is not rewritten continuously.'
          : 'Redirect verbose build/test output outside `.gemini/antigravity/brain` (e.g. `> $env:TEMP\\cmd.log 2>&1` or `> /tmp/cmd.log 2>&1`) and print only exit code + tail lines.';

    return {
      decision: 'deny',
      reason: `[antigravity-ssd-shield] Blocked ${classification.reason} to prevent O(T^2) task-*.log SSD write amplification. ${guidance}`,
    };
  }

  const runnerPath = options.runnerPath;
  if (!runnerPath) {
    return { decision: 'allow' };
  }

  const isDaemonWrap = classification.kind === 'daemon';
  const logPath = buildLogPath(options.logDir, isDaemonWrap ? 'daemon' : 'cmd');
  const wrapped = buildWrappedCommand({
    command: originalCmd,
    runnerPath,
    logPath,
    tailLines: options.tailLines ?? DEFAULT_CONFIG.tailLines,
    maxLogMb: isDaemonWrap
      ? (options.daemonMaxLogMb ?? DEFAULT_CONFIG.daemonMaxLogMb)
      : (options.maxLogMb ?? DEFAULT_CONFIG.maxLogMb),
    isDaemon: isDaemonWrap,
    statsPath: options.statsPath ?? '',
  });

  return {
    decision: 'allow',
    reason: `[antigravity-ssd-shield] Wrapped ${classification.reason} -> ${logPath}`,
    overwrite: {
      [cmdKey]: wrapped,
    },
  };
}
