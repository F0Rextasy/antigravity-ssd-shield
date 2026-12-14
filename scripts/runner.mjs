import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

function parseArgs(argv) {
  const opts = {
    log: '',
    tail: 60,
    maxLogBytes: 25 * 1024 * 1024,
    daemon: false,
    stats: '',
    cmdB64: '',
  };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--log') opts.log = argv[++i] ?? '';
    else if (a === '--tail') opts.tail = Math.max(1, Number.parseInt(argv[++i] ?? '60', 10) || 60);
    else if (a === '--max-log-bytes') opts.maxLogBytes = Math.max(4096, Number.parseInt(argv[++i] ?? '', 10) || opts.maxLogBytes);
    else if (a === '--daemon') opts.daemon = true;
    else if (a === '--stats') opts.stats = argv[++i] ?? '';
    else if (a === '--cmd-b64') opts.cmdB64 = argv[++i] ?? '';
  }
  return opts;
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function updateStats(statsPath, capturedBytes, stdoutBytes, isDaemon) {
  if (!statsPath) return;
  try {
    fs.mkdirSync(path.dirname(statsPath), { recursive: true });
    let data = { wrappedRuns: 0, daemonRuns: 0, capturedBytes: 0, shieldedBytes: 0, updatedAt: '' };
    if (fs.existsSync(statsPath)) {
      try {
        data = { ...data, ...JSON.parse(fs.readFileSync(statsPath, 'utf8')) };
      } catch {
        // reset corrupted stats file
      }
    }
    data.wrappedRuns += 1;
    if (isDaemon) data.daemonRuns += 1;
    data.capturedBytes += capturedBytes;
    data.shieldedBytes += Math.max(0, capturedBytes - stdoutBytes);
    data.updatedAt = new Date().toISOString();
    fs.writeFileSync(statsPath, JSON.stringify(data, null, 2), 'utf8');
  } catch {
    // non-fatal
  }
}

function spawnShell(command) {
  if (process.platform === 'win32') {
    const psScript = [
      '$global:LASTEXITCODE = 0',
      command,
      'if ($null -ne $LASTEXITCODE -and $LASTEXITCODE -ne 0) { exit $LASTEXITCODE }',
      'if (-not $?) { exit 1 }',
      'exit 0',
    ].join('\n');
    const encoded = Buffer.from(psScript, 'utf16le').toString('base64');
    const child = spawn('pwsh', ['-NoProfile', '-EncodedCommand', encoded], {
      stdio: ['inherit', 'pipe', 'pipe'],
      windowsHide: true,
    });
    return {
      child,
      fallback: () =>
        spawn('powershell.exe', ['-NoProfile', '-EncodedCommand', encoded], {
          stdio: ['inherit', 'pipe', 'pipe'],
          windowsHide: true,
        }),
    };
  }

  const shellBin = process.env.SHELL && fs.existsSync(process.env.SHELL) ? process.env.SHELL : '/bin/sh';
  return {
    child: spawn(shellBin, ['-c', command], {
      stdio: ['inherit', 'pipe', 'pipe'],
    }),
    fallback: null,
  };
}

function run() {
  const opts = parseArgs(process.argv.slice(2));
  if (!opts.cmdB64 || !opts.log) {
    process.stderr.write('[antigravity-ssd-shield] Missing --cmd-b64 or --log argument.\n');
    process.exit(2);
  }

  const command = Buffer.from(opts.cmdB64, 'base64').toString('utf8');
  fs.mkdirSync(path.dirname(opts.log), { recursive: true });

  const logFd = fs.openSync(opts.log, 'w');
  let bytesCaptured = 0;
  let bytesWrittenToDisk = 0;
  let totalLines = 0;
  let capHit = false;
  let tailRing = [];
  let partialLine = '';
  const MAX_SUMMARY_BYTES = 8 * 1024;

  // Daemon mode relays up to 20 startup lines in the first 2.5s so dev URLs stay visible, then silences stdout
  const daemonStartMs = Date.now();
  let daemonStartupLines = 0;
  let daemonMuted = false;
  let stdoutEmitted = 0;

  if (opts.daemon) {
    const banner = `[antigravity-ssd-shield] daemon output redirected -> ${opts.log} (hard cap: ${formatBytes(opts.maxLogBytes)})\n`;
    process.stdout.write(banner);
    stdoutEmitted += Buffer.byteLength(banner);
  }

  function handleChunk(buf) {
    bytesCaptured += buf.length;

    if (!capHit) {
      const remaining = opts.maxLogBytes - bytesWrittenToDisk;
      if (remaining > 0) {
        const toWrite = buf.length <= remaining ? buf : buf.subarray(0, remaining);
        fs.writeSync(logFd, toWrite);
        bytesWrittenToDisk += toWrite.length;
      }
      if (bytesWrittenToDisk >= opts.maxLogBytes && buf.length > remaining) {
        capHit = true;
        const notice = `\n[antigravity-ssd-shield] HARD LOG CAP REACHED (${formatBytes(opts.maxLogBytes)}); further output discarded to protect SSD.\n`;
        fs.writeSync(logFd, notice);
      }
    }

    const text = partialLine + buf.toString('utf8');
    const lines = text.split(/\r?\n/);
    partialLine = lines.pop() ?? '';

    for (const line of lines) {
      totalLines += 1;
      if (opts.daemon) {
        if (!daemonMuted) {
          if (daemonStartupLines < 20 && Date.now() - daemonStartMs < 2500) {
            const out = `${line.slice(0, 300)}\n`;
            process.stdout.write(out);
            stdoutEmitted += Buffer.byteLength(out);
            daemonStartupLines += 1;
          } else {
            daemonMuted = true;
            const muteMsg = `[antigravity-ssd-shield] stdout muted to prevent task-*.log O(T^2) rewrites; follow ${opts.log} if needed.\n`;
            process.stdout.write(muteMsg);
            stdoutEmitted += Buffer.byteLength(muteMsg);
          }
        }
      } else {
        tailRing.push(line.length > 400 ? `${line.slice(0, 400)}…` : line);
        if (tailRing.length > opts.tail) {
          tailRing.shift();
        }
      }
    }
  }

  function attach(proc, fallbackFn) {
    let fellBack = false;

    proc.stdout.on('data', handleChunk);
    proc.stderr.on('data', handleChunk);

    proc.on('error', (err) => {
      if (err?.code === 'ENOENT' && fallbackFn && !fellBack) {
        fellBack = true;
        attach(fallbackFn(), null);
        return;
      }
      try { fs.closeSync(logFd); } catch {}
      process.stderr.write(`[antigravity-ssd-shield] failed to spawn shell: ${err.message}\n`);
      process.exit(127);
    });

    const forwardSignal = (sig) => {
      try { proc.kill(sig); } catch {}
    };
    process.on('SIGINT', () => forwardSignal('SIGINT'));
    process.on('SIGTERM', () => forwardSignal('SIGTERM'));

    proc.on('close', (code, signal) => {
      if (partialLine) {
        totalLines += 1;
        if (!opts.daemon) {
          tailRing.push(partialLine.length > 400 ? `${partialLine.slice(0, 400)}…` : partialLine);
          if (tailRing.length > opts.tail) tailRing.shift();
        }
      }

      try { fs.closeSync(logFd); } catch {}

      const exitCode = typeof code === 'number' ? code : signal ? 128 : 1;

      if (!opts.daemon) {
        const capNote = capHit ? ` | HARD CAP HIT (${formatBytes(opts.maxLogBytes)})` : '';
        const header =
          `[antigravity-ssd-shield] exit=${exitCode} | captured ${formatBytes(bytesCaptured)} (${totalLines} lines)${capNote} -> ${opts.log}\n`;

        // Trim tail output so stdout never exceeds MAX_SUMMARY_BYTES
        let tailText = tailRing.join('\n');
        if (Buffer.byteLength(tailText, 'utf8') > MAX_SUMMARY_BYTES) {
          tailText = `…(trimmed to ${formatBytes(MAX_SUMMARY_BYTES)})\n` + tailText.slice(-MAX_SUMMARY_BYTES);
        }

        const fullOut = tailText ? `${header}---\n${tailText}\n` : header;
        process.stdout.write(fullOut);
        stdoutEmitted += Buffer.byteLength(fullOut);
      }

      updateStats(opts.stats, bytesCaptured, stdoutEmitted, opts.daemon);
      process.exit(exitCode);
    });
  }

  const { child, fallback } = spawnShell(command);
  attach(child, fallback);
}

run();
