import { describe, expect, it } from 'vitest';
import { escapeHtml, renderHtml } from '../../src/ts/agent-instructions';
import { AGENT_SNIPPET, SKILL_COMMAND } from '../../src/ts/walkthrough';

const page = (overrides: Partial<Parameters<typeof renderHtml>[0]> = {}): string =>
  renderHtml({ snippet: 'snippet', skillCommand: 'npx skills add x', nonce: 'N0NCE', ...overrides });

describe('escapeHtml', () => {
  it('escapes the four characters that matter in text and attributes', () => {
    expect(escapeHtml('<a href="x">&</a>')).toBe('&lt;a href=&quot;x&quot;&gt;&amp;&lt;/a&gt;');
  });

  it('escapes an ampersand once, not twice', () => {
    expect(escapeHtml('&lt;')).toBe('&amp;lt;');
  });

  it('leaves single quotes and plain text alone and stringifies other values', () => {
    expect(escapeHtml("it's fine")).toBe("it's fine");
    expect(escapeHtml(42)).toBe('42');
    expect(escapeHtml(null)).toBe('null');
    expect(escapeHtml(undefined)).toBe('undefined');
  });
});

describe('renderHtml', () => {
  it('renders a complete document with the strict webview policy', () => {
    const html = page();
    expect(html.startsWith('<!DOCTYPE html>\n<html lang="en">')).toBe(true);
    expect(html.endsWith('</html>')).toBe(true);
    expect(html).toContain("default-src 'none'; style-src 'nonce-N0NCE'; script-src 'nonce-N0NCE';");
    expect(html).toContain('<title>AI Tool Video-Link Instructions</title>');
  });

  it('puts the nonce on the style and the script and on nothing else', () => {
    const html = page({ nonce: 'abc123' });
    expect(html).toContain('<style nonce="abc123">');
    expect(html).toContain('<script nonce="abc123">');
    expect(html.match(/nonce="/g)).toHaveLength(2);
  });

  it('shows the snippet and the command escaped inside their code blocks', () => {
    const html = page({ snippet: '<script>alert("x")</script> & `code`', skillCommand: 'a && b > c' });
    expect(html).toContain(
      '<code id="snippet-code">&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; `code`</code>',
    );
    expect(html).toContain('<code id="skill-code">a &amp;&amp; b &gt; c</code>');
    expect(html).not.toContain('<script>alert');
  });

  it('carries the real snippet and install command text, links included', () => {
    const html = page({ snippet: AGENT_SNIPPET, skillCommand: SKILL_COMMAND });
    expect(html).toContain('vscode://gordon-vidal.video-preview-enhanced/open?frame=&lt;N&gt;');
    expect(html).toContain(escapeHtml(SKILL_COMMAND));
  });

  it('wires the copy and run buttons to the messages the host expects', () => {
    const html = page();
    expect(html).toContain('data-copy="snippet"');
    expect(html).toContain('data-copy="skill"');
    expect(html).toContain("vscode.postMessage({ type: 'copy', which })");
    expect(html).toContain("vscode.postMessage({ type: 'runSkill' })");
  });

  it('is deterministic for the same input', () => {
    expect(page()).toBe(page());
  });
});
