import { describe, expect, it } from 'vitest';

const sources = import.meta.glob<string>('../src/**/*.svelte', { query: '?raw', import: 'default', eager: true });

const COLOR_LITERAL = /#[0-9a-f]{3,8}\b|\b(?:rgba?|hsla?|oklch|oklab|lab|lch|hwb)\(/i;
const PALETTE_UTILITY =
  /\b(?:bg|text|border|outline|ring|fill|stroke|shadow)-(?:white|black|(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-\d{2,3})\b/;

describe('component sources', () => {
  it.each(Object.entries(sources).filter(([path]) => path.includes('/features/')))(
    '%s takes its stacking from --vpe-z-* tokens',
    (_, text) => {
      expect(text).not.toMatch(/z-\[\d/);
    },
  );

  const files = Object.entries(sources);

  it('finds the primitives', () => {
    expect(files.length).toBeGreaterThanOrEqual(7);
  });

  it.each(files)('%s uses only --vpe-* tokens for colour', (_, text) => {
    expect(text).not.toMatch(COLOR_LITERAL);
    expect(text).not.toMatch(PALETTE_UTILITY);
    expect(text).not.toMatch(/\bstyle="/);
  });
});
