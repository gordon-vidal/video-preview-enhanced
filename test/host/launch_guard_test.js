'use strict';
const { finish } = require('../lib/finish');
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..', '..');
const HOOK = path.join(ROOT, 'tools', 'hooks', 'block-visible-launch.js');

function guard(command, toolName) {
  const r = spawnSync(process.execPath, [HOOK], { input: JSON.stringify({ ...(toolName ? { tool_name: toolName } : {}), tool_input: { command } }), encoding: 'utf8' });
  return { blocked: r.status === 2, status: r.status, message: r.stderr };
}

for (const command of [
  'node test/run.js unit --grep launch_guard',
  'node --check test/host/player_state_test.js',
  'node -c test/host/player_state_test.js',
  "python3 - <<'EOF'\nopen('media/player-ui.js')\nstart = 1\ncode = 2\nEOF",
  "git commit -F - <<'EOF'\nNotices: open panel\nstart clean\nEOF",
  'node test/vscode/run.js',
  'git status',
  'npm run verify:fast',
  'node tools/check-personal-data.js',
  // heredoc bodies, commit messages and quoted/escaped arguments are text, not commands
  "git commit -m \"$(cat <<'EOF'\nfix: open the review panel\ncode review\nchrome explorer\nEOF\n)\"",
  "cat > notes.md <<'EOF'\nopen the door\nreview.cmd code chrome explorer\nEOF",
  "cat <<END-MSG\nopen x\nEND-MSG",
  'git commit -m "review: open the code explorer in chrome"',
  "git commit -m 'it'\\''s a review; open code'",
  'git commit -m "a" -m "Start-Process msedge x.html"',
  'git log --grep="open" --format=%s | grep -E "review|code"',
  'grep -rn "open\\|review" src',
  'grep -rn open\\|review src',
  'rg "code|chrome|explorer" docs',
  "sed -n '/open/p;/review/p' README.md",
  "node -e \"console.log('open review; code chrome')\"",
  "node -e \"console.log('Start-Process code x.html')\"",
  'echo "review; code ." | wc -l',
  'echo ok; echo "open https://example.com"',
  'command -v code',
  'git commit -m @\'\nit\'s a review\nopen the code\n\'@',
  'git commit \\\n  -m "open review"',
  'Set-Content notes.md @"\nStart-Process code x.html\n"@',
]) assert.strictEqual(guard(command).status, 0, `allowed: ${command}`);

for (const command of [
  'code .',
  'start https://example.com',
  'Start-Process msedge',
  'cmd /c code .',
  "python3 - <<'EOF'\nimport webbrowser\nwebbrowser.open('https://example.com')\nEOF",
  "bash <<'EOF'\ncode .\nEOF",
  "sh <<EOF\nstart https://example.com\nEOF",
  "cat <<EOF > f\nx\nEOF\ncode .",
  "cat <<-EOF\n\topen x\n\tEOF\ncode .",
  "python3 - <<'EOF'\r\nopen('a.js')\r\nEOF\r\ncode .",
  'cat <<< hello\ncode .',
  'echo "<<EOF"\ncode .',
  '# <<EOF\ncode .',
  'echo $((1<<FOO))\ncode .',
  'cat <<A <<B\nx\nA\ny\nB\ncode .',
  'git commit -m "review: x"; code .',
  'git commit -m "x" && review.cmd main',
  "cat <<'EOF'\nopen x\nEOF\nexplorer .",
  'git log | open',
  'grep -rn open src; chrome https://example.com',
  "git commit -m @'\nnote\n'@\ncode .",
  'Start-Process code',
  'Start-Process -FilePath "code.exe"',
  'Get-ChildItem | ForEach-Object { Start-Process $_.FullName x.html }',
  'powershell -Command "Start-Process msedge"',
]) {
  const r = guard(command);
  assert.ok(r.blocked, `blocked: ${command}`);
  assert.match(r.message, /visible VS Code window or a browser/);
}

for (const [command, name] of [
  ['node test/host/player_state_test.js', 'player_state'],
  ['node test/host/player_state_test.js --check', 'player_state'],
  ['node test/host/player_state_test.js -c', 'player_state'],
  ['cd x && node --trace-warnings .\\test\\host\\scenario_map_test.js', 'scenario_map'],
  ['node C:/repo/test/host/fake-dom.js', 'fake-dom'],
]) {
  const r = guard(command);
  assert.ok(r.blocked, `blocked bare host test: ${command}`);
  assert.ok(r.message.includes(`node test/run.js unit --grep ${name}`), r.message);
  assert.doesNotMatch(r.message, /visible VS Code/);
}

assert.strictEqual(guard('node test/engine/unit.js').status, 0, 'only test/host is guarded');
assert.strictEqual(spawnSync(process.execPath, [HOOK], { input: 'not json' }).status, 0, 'bad input: no opinion');

function guardAgy(CommandLine) {
  const r = spawnSync(process.execPath, [HOOK], {
    input: JSON.stringify({ toolCall: { name: 'run_command', args: { CommandLine } } }),
    encoding: 'utf8',
  });
  assert.strictEqual(r.status, 0, `Antigravity hook must exit 0: ${CommandLine}`);
  return JSON.parse(r.stdout);
}

assert.strictEqual(guardAgy('npm run verify:fast').decision, 'allow');
assert.strictEqual(guardAgy('Select-String "a; code example" README.md').decision, 'allow');
assert.strictEqual(guardAgy('gio info README.md').decision, 'allow');
assert.strictEqual(guardAgy('gio open https://example.com').decision, 'deny');
assert.strictEqual(guardAgy('echo ok & code .').decision, 'deny');
const agyVis = guardAgy('code .');
assert.strictEqual(agyVis.decision, 'deny');
assert.match(agyVis.reason, /visible VS Code window or a browser/);
const agyBare = guardAgy('node test/host/player_state_test.js');
assert.strictEqual(agyBare.decision, 'deny');
assert.ok(agyBare.reason.includes('node test/run.js unit --grep player_state'), agyBare.reason);

// A backslash is no escape in PowerShell: `\;` still separates statements there, but stays literal text in bash.
assert.strictEqual(guard('Write-Host x\\; code .', 'PowerShell').blocked, true, 'PowerShell tool: backslash-semicolon is not an escape');
assert.strictEqual(guard('Write-Host x\\; code .').blocked, true, 'PowerShell cmdlets without tool_name are detected');
assert.strictEqual(guard('Write-Host x\\| code .', 'PowerShell').blocked, true);
assert.strictEqual(guard('echo a\\; code .', 'Bash').blocked, false, 'bash keeps the escape: one echo with literal text');
assert.strictEqual(guard('git status', 'PowerShell').blocked, false);

// Smoke-test the configured Antigravity hook entry point from .agents/ (hooks.json runs with cwd=.agents).
const agentsDir = path.join(ROOT, '.agents');
const hooksCfg = JSON.parse(fs.readFileSync(path.join(agentsDir, 'hooks.json'), 'utf8'));
const entry = hooksCfg['block-visible-launch'].PreToolUse[0];
assert.strictEqual(entry.matcher, 'run_command');
const cfgRun = spawnSync(entry.hooks[0].command, {
  cwd: agentsDir,
  shell: true,
  input: JSON.stringify({ toolCall: { name: 'run_command', args: { CommandLine: 'code .' } } }),
  encoding: 'utf8',
});
assert.strictEqual(cfgRun.status, 0, 'configured Antigravity hook exits 0');
assert.strictEqual(JSON.parse(cfgRun.stdout).decision, 'deny');

finish('launch guard: visible launches and bare host tests blocked, runner and tools allowed');
