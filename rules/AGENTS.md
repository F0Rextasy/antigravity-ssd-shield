# Antigravity SSD Shield

Antigravity's background task logger (`task-*.log` under `.gemini/antigravity/brain`) truncates and rewrites the full accumulated log buffer on output updates, causing quadratic (`O(T^2)`) SSD write amplification when commands stream megabytes of output or run continuously.

This plugin enforces a deterministic `PreToolUse` hook on `run_command`, paired with these session rules:

1. **Builds, Tests, Installs, and Compilers** (Gradle, Maven, Cargo, npm/pnpm/yarn/bun, pytest, Docker, compilers):
   - Prefer quiet or compact flags (`-q`, `--quiet`, `--console=plain`).
   - For verbose runs, redirect full output outside `.gemini/antigravity/brain` (e.g., `$env:TEMP` or `/tmp`) and print only exit status plus matching error lines or the last 50–80 lines.
   - Note: Unredirected verbose commands are automatically wrapped by the `PreToolUse` hook into a capped temp log outside `brain/`.

2. **Search Commands**:
   - Never run unbounded recursive `rg`, `grep -r`, `find`, or `Get-ChildItem -Recurse` in `run_command` where minified files or `node_modules` can flood stdout.
   - Prefer dedicated search tools or pass explicit caps (`--max-columns 300 --max-filesize 2M -m 50` or pipe to `head` / `Select-Object -First`). Unbounded searches are blocked by the hook.

3. **Background Tasks, Watchers, and Daemons**:
   - Never leave noisy dev servers, watchers, or `tail -f` / `docker logs -f` streaming unbounded output into a background task log.
   - Stop or kill background tasks promptly once they are no longer needed.

4. **Subagents and Swarm Workers**:
   - Antigravity does not always propagate plugin rules into spawned swarm workers or isolated subagents. When delegating shell-heavy work, instruct subagents to keep stdout compact and redirect verbose build/test logs to OS temp.
