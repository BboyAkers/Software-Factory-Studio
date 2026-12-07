import { describe, expect, it } from 'vitest';
import type { DiffLine } from '../../contracts';
import {
  highlightCode,
  highlightDiffLines,
  languageForPath,
  splitHighlightedLines,
} from './highlight';

describe('live-workspace/highlight (highlight.js)', () => {
  it('detects languages from repository file paths', () => {
    expect(languageForPath('src/domain/agentFleetSmoke.ts')).toBe('typescript');
    expect(languageForPath('src/pages/live-workspace/index.tsx')).toBe('typescript');
    expect(languageForPath('docs/AGENT_FLEET_VERIFICATION.md')).toBe('markdown');
    expect(languageForPath('package.json')).toBe('json');
    expect(languageForPath('src/index.css')).toBe('css');
    expect(languageForPath('docker-compose.yml')).toBe('yaml');
    expect(languageForPath('README')).toBe('plaintext');
    expect(languageForPath(null)).toBe('plaintext');
  });

  it('highlights TypeScript syntax and escapes raw HTML safely', () => {
    const html = highlightCode('export const x = "<script>alert(1)</script>";', 'src/demo.ts');
    expect(html).toContain('hljs-keyword');
    expect(html).toContain('hljs-string');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).not.toContain('<script>');
  });

  it('balances multi-line highlight spans cleanly across newlines', () => {
    const html = highlightCode('/* line one\nline two */\nexport const ok = true;', 'src/a.ts');
    const lines = splitHighlightedLines(html);
    expect(lines).toHaveLength(3);
    expect(lines[0]).toContain('<span class="hljs-comment">');
    expect(lines[0]).toContain('</span>');
    expect(lines[1]).toContain('<span class="hljs-comment">');
    expect(lines[1]).toContain('</span>');
    expect(lines[2]).toContain('hljs-keyword');
  });

  it('highlights both sides of a unified diff with multi-line comment continuity', () => {
    const lines: DiffLine[] = [
      { type: 'hunk', text: '@@ -1 +1 @@', oldNumber: null, newNumber: null },
      { type: 'context', text: '/* block start', oldNumber: 1, newNumber: 1 },
      { type: 'removed', text: 'old comment line */', oldNumber: 2, newNumber: null },
      { type: 'added', text: 'new comment line */', oldNumber: null, newNumber: 2 },
      { type: 'added', text: 'export const ready = true;', oldNumber: null, newNumber: 3 },
    ];

    const map = highlightDiffLines(lines, 'src/demo.ts');
    expect(map.has(lines[0]!)).toBe(false);
    expect(map.get(lines[1]!)).toContain('hljs-comment');
    expect(map.get(lines[2]!)).toContain('hljs-comment');
    expect(map.get(lines[3]!)).toContain('hljs-comment');
    expect(map.get(lines[4]!)).toContain('hljs-keyword');
  });
});
