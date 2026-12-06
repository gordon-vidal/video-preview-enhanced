'use strict';
const { finish } = require('../lib/finish');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parseArgs, scan } = require('../../.agents/skills/harness-dream/scripts/scan-transcripts');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vpe-scan-transcripts-'));

function writeLines(rel, rows) {
  const full = path.join(tmp, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
}

try {
  writeLines('.claude/projects/repo-my-app/sess-1.jsonl', [
    {
      type: 'assistant',
      message: {
        content: [
          { type: 'tool_use', name: 'Read', input: { file_path: '.agents/skills/run-tests/SKILL.md' } },
          { type: 'tool_use', name: 'Bash', input: { command: 'node -e "console.log(1)"' } },
          { type: 'tool_use', name: 'Bash', input: { command: 'python3 -m http.server' } },
        ],
      },
    },
    {
      type: 'user',
      message: {
        content: [
          { type: 'tool_result', is_error: true, content: 'PreToolUse:Bash hook error: Blocked (code)' },
          { type: 'tool_result', is_error: true, content: "The user doesn't want to proceed with this tool use." },
        ],
      },
    },
  ]);

  // Real Codex rollout shape: CommandExecution events + array custom_tool_call_output.
  writeLines('.codex/sessions/2026/12/06/rollout-1.jsonl', [
    { type: 'session_meta', payload: { cwd: '/work/my-app' } },
    {
      type: 'event_msg',
      payload: {
        type: 'item_completed',
        item: { type: 'CommandExecution', command: ['powershell.exe', '-Command', 'python3 -c "print(1)"'], exit_code: 1 },
      },
    },
    {
      type: 'event_msg',
      payload: {
        type: 'item_completed',
        item: { type: 'CommandExecution', command: ['powershell.exe', '-Command', 'Get-Content .agents/skills/ui-notices/SKILL.md'], exit_code: 0 },
      },
    },
    {
      type: 'response_item',
      payload: {
        type: 'custom_tool_call_output',
        output: [{ type: 'input_text', text: 'Blocked (code): agent runs must never open a visible VS Code window' }],
      },
    },
  ]);

  // Non-matching repo should be ignored by Codex first-line filter.
  writeLines('.codex/sessions/2026/12/06/rollout-other.jsonl', [
    { type: 'session_meta', payload: { cwd: '/work/my-app-other' } },
    {
      type: 'event_msg',
      payload: { type: 'item_completed', item: { type: 'CommandExecution', command: ['node', '-e', '1'], exit_code: 1 } },
    },
  ]);

  writeLines('.t3/userdata/providers/antigravity/hash/antigravity-acp/brain/conv-1234/.system_generated/logs/transcript.jsonl', [
    { type: 'USER_INPUT', content: 'Work on my-app please' },
    {
      type: 'PLANNER_RESPONSE',
      tool_calls: [
        { name: 'read_file', args: { Path: '.agents/skills/show-me/SKILL.md' } },
        { name: 'write_file', args: { Content: 'node -e "not a command"' } },
        { name: 'run_command', args: { CommandLine: 'node.exe --eval "1+1"' } },
      ],
    },
    { type: 'GENERIC', content: 'Command exited with code 0.' },
  ]);

  const report = scan({ home: tmp, repo: 'my-app', days: 30, limit: 10 });
  assert.strictEqual(report.totalSessions, 3);
  assert.strictEqual(report.providers.claude.totalTools, 3);
  assert.strictEqual(report.providers.claude.hookBlocks, 1);
  assert.strictEqual(report.providers.claude.inlineScripts, 1, 'python -m must not count as inline script');
  assert.strictEqual(report.providers.claude.errorRatePct, 33.3, 'user rejection must not count as tool error');
  assert.strictEqual(report.providers.codex.totalTools, 2);
  assert.strictEqual(report.providers.codex.errorRatePct, 50);
  assert.strictEqual(report.providers.codex.hookBlocks, 1);
  assert.strictEqual(report.providers.codex.inlineScripts, 1);
  assert.strictEqual(report.providers.antigravity.totalTools, 3);
  assert.strictEqual(report.providers.antigravity.inlineScripts, 1, 'write_file must not count as inline script');
  assert.strictEqual(report.skills['run-tests'], 1);
  assert.strictEqual(report.skills['ui-notices'], 1);
  assert.strictEqual(report.skills['show-me'], 1);

  assert.throws(() => parseArgs(['--days', '0']), /Invalid --days/);
  assert.throws(() => parseArgs(['--bogus']), /Unknown argument/);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

finish('scan-transcripts: parses Claude Code, Codex (CommandExecution), and Antigravity JSONL fixtures');
