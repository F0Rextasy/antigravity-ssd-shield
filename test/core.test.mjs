import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  classifyCommand,
  evaluateHookPayload,
  buildWrappedCommand,
} from '../scripts/core.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const PRE_TOOL_USE_SCRIPT = path.join(REPO_ROOT, 'scripts', 'pre-tool-use.mjs');
const RUNNER_SCRIPT = path.join(REPO_ROOT, 'scripts', 'runner.mjs');

test('allows non-run_command tools untouched', () => {
  const result = evaluateHookPayload({
    toolCall: { name: 'read_file', args: { Path: '/tmp/foo.txt' } },
  });
  assert.deepEqual(result, {});
});

test('allows short safe commands untouched', () => {
  for (const cmd of [
    'git status',
    'git diff --stat',
    'node --version',
    'npm --version',
    'echo "hello world"',
    'pwd',
    'docker compose up -d',
    'npm test --help',
  ]) {
    const res = evaluateHookPayload({
      toolCall: { name: 'run_command', args: { CommandLine: cmd } },
    });
    assert.deepEqual(res, { decision: 'allow' }, `expected allow for: ${cmd}`);
  }
});

test('allows commands already redirected outside brain', () => {
  for (const cmd of [
    'npm test > /tmp/test.log 2>&1',
    'pytest *> $env:TEMP\\pytest.log',
    './gradlew build > build.log 2>&1',
    'npm run dev > /dev/null 2>&1',
    'node server.js > nul 2>&1',
  ]) {
    const res = evaluateHookPayload({
      toolCall: { name: 'run_command', args: { CommandLine: cmd } },
    });
    assert.deepEqual(res, { decision: 'allow' }, `expected allow for redirected: ${cmd}`);
  }
});

test('is idempotent and never double-wraps already shielded commands', () => {
  const wrapped = buildWrappedCommand({
    command: 'npm test',
    runnerPath: RUNNER_SCRIPT,
    logPath: path.join(os.tmpdir(), 'antigravity-ssd-shield', 'cmd-test.log'),
    tailLines: 60,
    maxLogMb: 25,
    isDaemon: false,
  });

  const res = evaluateHookPayload({
    toolCall: { name: 'run_command', args: { CommandLine: wrapped } },
  });
  assert.deepEqual(res, { decision: 'allow' });
});

test('does not skip commands merely containing antigravity-ssd-shield in a path', () => {
  const res = evaluateHookPayload(
    {
      toolCall: {
        name: 'run_command',
        args: { CommandLine: 'cd /tmp/antigravity-ssd-shield && npm test' },
      },
    },
    { mode: 'hybrid', runnerPath: RUNNER_SCRIPT },
  );
  assert.equal(res.decision, 'allow');
  assert.ok(res.overwrite?.CommandLine?.includes('--cmd-b64'));
});

test('denies unbounded recursive search commands in hybrid mode', () => {
  for (const cmd of [
    'rg "secret_key"',
    'grep -rn "TODO" .',
    'grep -R "API_KEY" src/',
    'Get-ChildItem -Recurse',
    'gci -r C:\\project',
    'find . -name "*.ts"',
  ]) {
    const res = evaluateHookPayload(
      { toolCall: { name: 'run_command', args: { CommandLine: cmd } } },
      { mode: 'hybrid', runnerPath: RUNNER_SCRIPT },
    );
    assert.equal(res.decision, 'deny', `expected deny for: ${cmd}`);
    assert.match(res.reason, /antigravity-ssd-shield/i);
  }
});

test('allows bounded recursive searches', () => {
  for (const cmd of [
    'rg --max-columns 300 --max-filesize 2M -m 50 "secret_key"',
    'rg -l "TODO"',
    'rg -c "TODO"',
    'rg "TODO" | head -n 50',
    'grep -rn "TODO" src/ | head -n 40',
    'Get-ChildItem -Recurse -Depth 2 | Select-Object -First 30',
    'Get-ChildItem -Recurse | Measure-Object',
    'find . -maxdepth 2 -name "*.ts" | head -n 50',
  ]) {
    const res = evaluateHookPayload(
      { toolCall: { name: 'run_command', args: { CommandLine: cmd } } },
      { mode: 'hybrid', runnerPath: RUNNER_SCRIPT },
    );
    assert.deepEqual(res, { decision: 'allow' }, `expected allow for bounded search: ${cmd}`);
  }
});

test('wraps verbose build, test, and install commands in hybrid mode', () => {
  for (const cmd of [
    'npm test',
    'npm run build',
    'npm ci',
    'pnpm install',
    './gradlew assembleDebug',
    '.\\gradlew.bat test',
    'mvn clean test',
    'cargo test',
    'pytest -v',
    'go test ./...',
    'docker build -t myapp .',
    'flutter build apk',
    'dotnet test',
  ]) {
    const res = evaluateHookPayload(
      { toolCall: { name: 'run_command', args: { CommandLine: cmd } } },
      { mode: 'hybrid', runnerPath: RUNNER_SCRIPT },
    );
    assert.equal(res.decision, 'allow', `expected allow+overwrite for: ${cmd}`);
    assert.ok(res.overwrite?.CommandLine, `expected overwrite.CommandLine for: ${cmd}`);
    assert.match(res.overwrite.CommandLine, /--cmd-b64/);
    assert.doesNotMatch(res.overwrite.CommandLine, /--daemon/);
  }
});

test('wraps daemon and watcher commands with --daemon flag', () => {
  const cases = [
    { CommandLine: 'npm run dev' },
    { CommandLine: 'vite' },
    { CommandLine: 'next dev' },
    { CommandLine: 'tsc --watch' },
    { CommandLine: 'tail -f server.log' },
    { CommandLine: 'docker logs -f api' },
    { CommandLine: 'adb logcat' },
    { CommandLine: 'node server.js', IsDaemon: true },
  ];

  for (const args of cases) {
    const res = evaluateHookPayload(
      { toolCall: { name: 'run_command', args } },
      { mode: 'hybrid', runnerPath: RUNNER_SCRIPT },
    );
    assert.equal(res.decision, 'allow');
    assert.ok(res.overwrite?.CommandLine, `expected daemon wrap for: ${args.CommandLine}`);
    assert.match(res.overwrite.CommandLine, /--daemon/);
  }
});

test('respects strict deny mode and wrap-all mode and off/bypass', () => {
  const buildPayload = { toolCall: { name: 'run_command', args: { CommandLine: 'npm run build' } } };
  const searchPayload = { toolCall: { name: 'run_command', args: { CommandLine: 'rg "needle"' } } };

  const strictBuild = evaluateHookPayload(buildPayload, { mode: 'deny', runnerPath: RUNNER_SCRIPT });
  assert.equal(strictBuild.decision, 'deny');

  const wrapSearch = evaluateHookPayload(searchPayload, { mode: 'wrap', runnerPath: RUNNER_SCRIPT });
  assert.equal(wrapSearch.decision, 'allow');
  assert.ok(wrapSearch.overwrite?.CommandLine);

  const offRes = evaluateHookPayload(buildPayload, { mode: 'off', runnerPath: RUNNER_SCRIPT });
  assert.deepEqual(offRes, { decision: 'allow' });

  const bypassRes = evaluateHookPayload(buildPayload, { mode: 'hybrid', bypass: true, runnerPath: RUNNER_SCRIPT });
  assert.deepEqual(bypassRes, { decision: 'allow' });
});

test('detects unsafe redirection targeting .gemini/antigravity/brain', () => {
  const c = classifyCommand('npm test > ~/.gemini/antigravity/brain/abc/out.log 2>&1');
  assert.equal(c.kind, 'verbose');
});

test('pre-tool-use.mjs CLI reads stdin JSON and outputs valid protojson', () => {
  const input = JSON.stringify({
    toolCall: {
      id: 'toolu_01',
      name: 'run_command',
      args: { CommandLine: 'npm test' },
    },
    hookEventName: 'PreToolUse',
  });

  const out = execFileSync(process.execPath, [PRE_TOOL_USE_SCRIPT], {
    input,
    encoding: 'utf8',
  });
  const parsed = JSON.parse(out);
  assert.equal(parsed.decision, 'allow');
  assert.ok(parsed.overwrite?.CommandLine?.includes('--cmd-b64'));
});

test('runner.mjs captures noisy output to temp log, prints compact tail, and preserves exit code', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ssd-shield-test-'));
  const logFile = path.join(tmpDir, 'noisy.log');

  try {
    const noisyNodeCmd = `node -e "for(let i=1;i<=200;i++)console.log('line-'+i);process.exit(7)"`;
    const b64 = Buffer.from(noisyNodeCmd, 'utf8').toString('base64');

    const res = spawnSync(
      process.execPath,
      [RUNNER_SCRIPT, '--log', logFile, '--tail', '15', '--max-log-bytes', '1048576', '--cmd-b64', b64],
      { encoding: 'utf8' },
    );

    assert.equal(res.status, 7);
    assert.match(res.stdout, /\[antigravity-ssd-shield\] exit=7/);
    assert.match(res.stdout, /line-200/);
    assert.doesNotMatch(res.stdout, /^line-1$/m);

    const fullLog = fs.readFileSync(logFile, 'utf8');
    assert.match(fullLog, /line-1\r?\n/);
    assert.match(fullLog, /line-200/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('runner.mjs enforces hard max-log-bytes cap on runaway output', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ssd-shield-cap-'));
  const logFile = path.join(tmpDir, 'capped.log');

  try {
    // Emit ~120 KB of output while cap is 4096 bytes
    const floodCmd = `node -e "const chunk='X'.repeat(1000);for(let i=0;i<120;i++)console.log(chunk);"`;
    const b64 = Buffer.from(floodCmd, 'utf8').toString('base64');

    const res = spawnSync(
      process.execPath,
      [RUNNER_SCRIPT, '--log', logFile, '--tail', '5', '--max-log-bytes', '4096', '--cmd-b64', b64],
      { encoding: 'utf8' },
    );

    assert.equal(res.status, 0);
    const stat = fs.statSync(logFile);
    assert.ok(stat.size <= 5120, `expected capped log <= 5120 bytes, got ${stat.size}`);
    assert.match(res.stdout, /cap/i);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('runner.mjs daemon mode shows startup lines then mutes stdout while capturing log', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ssd-shield-daemon-'));
  const logFile = path.join(tmpDir, 'daemon.log');
  const statsFile = path.join(tmpDir, 'stats.json');

  try {
    const daemonCmd = `node -e "console.log('Local: http://localhost:5173'); for(let i=1;i<=50;i++) console.log('tick-'+i);"`;
    const b64 = Buffer.from(daemonCmd, 'utf8').toString('base64');

    const res = spawnSync(
      process.execPath,
      [RUNNER_SCRIPT, '--daemon', '--log', logFile, '--max-log-bytes', '65536', '--stats', statsFile, '--cmd-b64', b64],
      { encoding: 'utf8' },
    );

    assert.equal(res.status, 0);
    assert.match(res.stdout, /Local: http:\/\/localhost:5173/);
    assert.match(res.stdout, /stdout muted/);
    assert.doesNotMatch(res.stdout, /tick-50/);

    const fullLog = fs.readFileSync(logFile, 'utf8');
    assert.match(fullLog, /tick-50/);

    const stats = JSON.parse(fs.readFileSync(statsFile, 'utf8'));
    assert.equal(stats.wrappedRuns, 1);
    assert.equal(stats.daemonRuns, 1);
    assert.ok(stats.capturedBytes > 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
