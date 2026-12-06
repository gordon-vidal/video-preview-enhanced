'use strict';
const { finish } = require('../lib/finish');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { scan } = require('../../.agents/skills/harness-dream/scripts/scan-transcripts');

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
        ],
      },
    },
    {
      type: 'user',
      message: {
        content: [{ type: 'tool_result', is_error: true, content: 'PreToolUse:Bash hook error: Blocked (code)' }],
      },
    },
  ]);

  writeLines('.codex/sessions/2026/12/06/rollout-1.jsonl', [
    { type: 'session_meta', payload: { cwd: '/work/my-app' } },
    { type: 'response_item', payload: { type: 'function_call', name: 'exec_command', arguments: '{"cmd":"python3 -c \\"print(1)\\""}' } },
    { type: 'response_item', payload: { type: 'function_call_output', output: 'Exit code: 1' } },
  ]);

  writeLines('.t3/userdata/providers/antigravity/hash/antigravity-acp/brain/conv-1234/.system_generated/logs/transcript.jsonl', [
    { type: 'USER_INPUT', content: 'Work on my-app please' },
    {
      type: 'PLANNER_RESPONSE',
      tool_calls: [
        { name: 'read_file', args: { Path: '.agents/skills/show-me/SKILL.md' } },
        { name: 'run_command', args: { CommandLine: 'node -e "1+1"' } },
      ],
    },
    { type: 'GENERIC', content: 'Command exited with code 0.' },
  ]);

  const report = scan({ home: tmp, repo: 'my-app', days: 30, limit: 10 });
  assert.strictEqual(report.totalSessions, 3);
  assert.strictEqual(report.providers.claude.totalTools, 2);
  assert.strictEqual(report.providers.claude.hookBlocks, 1);
  assert.strictEqual(report.providers.claude.inlineScripts, 1);
  assert.strictEqual(report.providers.codex.totalTools, 1);
  assert.strictEqual(report.providers.codex.errorRatePct, 100);
  assert.strictEqual(report.providers.codex.inlineScripts, 1);
  assert.strictEqual(report.providers.antigravity.totalTools, 2);
  assert.strictEqual(report.providers.antigravity.inlineScripts, 1);
  assert.strictEqual(report.skills['run-tests'], 1);
  assert.strictEqual(report.skills['show-me'], 1);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

finish('scan-transcripts: parses Claude Code, Codex, and Antigravity JSONL fixtures');
