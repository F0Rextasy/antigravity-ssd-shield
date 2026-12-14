import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function discoverBrainDirs(homeDir = os.homedir()) {
  const geminiDir = path.join(homeDir, '.gemini');
  const candidates = [
    path.join(geminiDir, 'antigravity', 'brain'),
    path.join(geminiDir, 'antigravity-cli', 'brain'),
    path.join(geminiDir, 'antigravity-ide', 'brain'),
  ];
  return candidates.filter((dir) => fs.existsSync(dir));
}

export function scanTaskLogs(brainDirs) {
  const logs = [];

  for (const brainDir of brainDirs) {
    let convEntries;
    try {
      convEntries = fs.readdirSync(brainDir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of convEntries) {
      if (!entry.isDirectory()) continue;
      const tasksDir = path.join(brainDir, entry.name, '.system_generated', 'tasks');
      if (!fs.existsSync(tasksDir)) continue;

      let taskFiles;
      try {
        taskFiles = fs.readdirSync(tasksDir, { withFileTypes: true });
      } catch {
        continue;
      }

      for (const file of taskFiles) {
        if (!file.isFile() || !/^task-.*\.log$/i.test(file.name)) continue;
        const fullPath = path.join(tasksDir, file.name);
        try {
          const stat = fs.statSync(fullPath);
          logs.push({
            path: fullPath,
            name: file.name,
            conversationId: entry.name,
            bytes: stat.size,
            mtime: stat.mtime,
          });
        } catch {
          // skip unreadable files
        }
      }
    }
  }

  logs.sort((a, b) => b.bytes - a.bytes);
  const totalBytes = logs.reduce((sum, f) => sum + f.bytes, 0);
  const largeLogs = logs.filter((f) => f.bytes >= 1024 * 1024);

  return {
    count: logs.length,
    totalBytes,
    maxBytes: logs[0]?.bytes ?? 0,
    largeCount: largeLogs.length,
    topLogs: logs.slice(0, 10),
  };
}

export function loadShieldStats(homeDir = os.homedir()) {
  const candidates = [
    process.env.PLUGIN_DATA ? path.join(process.env.PLUGIN_DATA, 'stats.json') : '',
    path.join(homeDir, '.gemini', 'antigravity', 'plugin_data', 'antigravity-ssd-shield', 'stats.json'),
    path.join(os.tmpdir(), 'antigravity-ssd-shield', 'stats.json'),
  ].filter(Boolean);

  for (const p of candidates) {
    try {
      if (fs.existsSync(p)) {
        return { path: p, ...JSON.parse(fs.readFileSync(p, 'utf8')) };
      }
    } catch {
      // ignore corrupted stats
    }
  }
  return null;
}

export function cleanTempLogs(tempDir = path.join(os.tmpdir(), 'antigravity-ssd-shield'), maxAgeHours = 24) {
  if (!fs.existsSync(tempDir)) return { removed: 0, freedBytes: 0 };
  const cutoff = Date.now() - maxAgeHours * 3600 * 1000;
  let removed = 0;
  let freedBytes = 0;

  for (const entry of fs.readdirSync(tempDir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.log')) continue;
    const full = path.join(tempDir, entry.name);
    try {
      const stat = fs.statSync(full);
      if (maxAgeHours <= 0 || stat.mtimeMs <= cutoff) {
        fs.unlinkSync(full);
        removed += 1;
        freedBytes += stat.size;
      }
    } catch {
      // skip busy files
    }
  }

  return { removed, freedBytes };
}

function main() {
  const args = new Set(process.argv.slice(2));
  const asJson = args.has('--json');
  const shouldClean = args.has('--clean-temp');

  const brainDirs = discoverBrainDirs();
  const scan = scanTaskLogs(brainDirs);
  const stats = loadShieldStats();
  const cleaned = shouldClean ? cleanTempLogs(undefined, args.has('--all') ? 0 : 24) : null;

  if (asJson) {
    process.stdout.write(JSON.stringify({ brainDirs, scan, stats, cleaned }, null, 2) + '\n');
    return;
  }

  console.log('Antigravity SSD Shield — Task Log Audit');
  console.log('=======================================');
  console.log(`Scanned brain dirs : ${brainDirs.length}`);
  console.log(`Total task-*.log   : ${scan.count} files (${formatBytes(scan.totalBytes)})`);
  console.log(`Largest task log   : ${formatBytes(scan.maxBytes)}`);
  console.log(`Risky logs (>=1MB) : ${scan.largeCount}`);

  if (scan.topLogs.length > 0) {
    console.log('\nLargest task-*.log files:');
    for (const item of scan.topLogs.slice(0, 5)) {
      const badge = item.bytes >= 5 * 1024 * 1024 ? '[HIGH]' : item.bytes >= 1024 * 1024 ? '[WARN]' : '[ OK ]';
      console.log(`  ${badge} ${formatBytes(item.bytes).padStart(9)}  ${item.conversationId.slice(0, 8)}/${item.name}`);
    }
  }

  if (stats) {
    console.log('\nSSD Shield Protection Telemetry:');
    console.log(`  Wrapped runs     : ${stats.wrappedRuns} (daemons: ${stats.daemonRuns})`);
    console.log(`  Output captured  : ${formatBytes(stats.capturedBytes)}`);
    console.log(`  Kept out of brain: ${formatBytes(stats.shieldedBytes)}`);
  }

  if (cleaned) {
    console.log(`\nTemp cleanup       : removed ${cleaned.removed} files (${formatBytes(cleaned.freedBytes)} freed)`);
  }
}

const isEntrypoint =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));

if (isEntrypoint) {
  main();
}
