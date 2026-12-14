import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { scanTaskLogs, cleanTempLogs, formatBytes } from '../scripts/audit.mjs';

test('scanTaskLogs aggregates task-*.log files across brain directories', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ssd-shield-audit-'));
  try {
    const t1 = path.join(root, 'conv-1', '.system_generated', 'tasks');
    const t2 = path.join(root, 'conv-2', '.system_generated', 'tasks');
    fs.mkdirSync(t1, { recursive: true });
    fs.mkdirSync(t2, { recursive: true });

    fs.writeFileSync(path.join(t1, 'task-1.log'), 'a'.repeat(2048));
    fs.writeFileSync(path.join(t2, 'task-2.log'), 'b'.repeat(1024 * 1024 + 50));
    fs.writeFileSync(path.join(t2, 'ignore-me.txt'), 'ignored');

    const res = scanTaskLogs([root]);
    assert.equal(res.count, 2);
    assert.equal(res.largeCount, 1);
    assert.equal(res.maxBytes, 1024 * 1024 + 50);
    assert.equal(res.topLogs[0].name, 'task-2.log');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('cleanTempLogs removes aged .log files while keeping non-log files', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ssd-shield-clean-'));
  try {
    const logPath = path.join(dir, 'cmd-old.log');
    const statsPath = path.join(dir, 'stats.json');
    fs.writeFileSync(logPath, 'old log data');
    fs.writeFileSync(statsPath, '{}');

    const res = cleanTempLogs(dir, 0);
    assert.equal(res.removed, 1);
    assert.ok(res.freedBytes >= 12);
    assert.equal(fs.existsSync(logPath), false);
    assert.equal(fs.existsSync(statsPath), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('formatBytes formats B, KB, MB, and GB cleanly', () => {
  assert.equal(formatBytes(512), '512 B');
  assert.equal(formatBytes(2048), '2.0 KB');
  assert.equal(formatBytes(5 * 1024 * 1024), '5.00 MB');
  assert.equal(formatBytes(2 * 1024 * 1024 * 1024), '2.00 GB');
});
