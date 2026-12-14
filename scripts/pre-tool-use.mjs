import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_CONFIG, evaluateHookPayload } from './core.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RUNNER_PATH = path.resolve(__dirname, 'runner.mjs');

function loadUserConfig() {
  const candidates = [
    process.env.PLUGIN_DATA ? path.join(process.env.PLUGIN_DATA, 'config.json') : '',
    path.join(os.homedir(), '.antigravity-ssd-shield.json'),
  ].filter(Boolean);

  let fileCfg = {};
  for (const cfgPath of candidates) {
    try {
      if (fs.existsSync(cfgPath)) {
        fileCfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
        break;
      }
    } catch {
      // Fail open on malformed config
    }
  }

  const envMode = process.env.AGY_SSD_SHIELD_MODE;
  const envTail = Number.parseInt(process.env.AGY_SSD_SHIELD_TAIL_LINES ?? '', 10);
  const envMaxMb = Number.parseFloat(process.env.AGY_SSD_SHIELD_MAX_LOG_MB ?? '');
  const envDaemonMb = Number.parseFloat(process.env.AGY_SSD_SHIELD_DAEMON_MAX_LOG_MB ?? '');
  const bypass =
    process.env.AGY_SSD_SHIELD_BYPASS === '1' ||
    process.env.AGY_SSD_SHIELD_BYPASS === 'true';

  const statsDir = process.env.PLUGIN_DATA || path.join(os.tmpdir(), 'antigravity-ssd-shield');

  return {
    mode: envMode || fileCfg.mode || DEFAULT_CONFIG.mode,
    tailLines: Number.isFinite(envTail) && envTail > 0 ? envTail : (fileCfg.tailLines ?? DEFAULT_CONFIG.tailLines),
    maxLogMb: Number.isFinite(envMaxMb) && envMaxMb > 0 ? envMaxMb : (fileCfg.maxLogMb ?? DEFAULT_CONFIG.maxLogMb),
    daemonMaxLogMb:
      Number.isFinite(envDaemonMb) && envDaemonMb > 0
        ? envDaemonMb
        : (fileCfg.daemonMaxLogMb ?? DEFAULT_CONFIG.daemonMaxLogMb),
    logDir: process.env.AGY_SSD_SHIELD_LOG_DIR || fileCfg.logDir || path.join(os.tmpdir(), 'antigravity-ssd-shield'),
    statsPath: path.join(statsDir, 'stats.json'),
    bypass,
    runnerPath: RUNNER_PATH,
  };
}

async function readStdin() {
  return new Promise((resolve) => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => {
      data += chunk;
    });
    process.stdin.on('end', () => resolve(data));
    process.stdin.on('error', () => resolve(data));
  });
}

async function main() {
  const raw = await readStdin();
  if (!raw.trim()) {
    process.stdout.write('{}');
    return;
  }

  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    process.stdout.write('{}');
    return;
  }

  const options = loadUserConfig();
  const result = evaluateHookPayload(payload, options);
  process.stdout.write(JSON.stringify(result));
}

main().catch(() => {
  process.stdout.write('{}');
});
