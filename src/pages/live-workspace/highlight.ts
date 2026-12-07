import hljs from 'highlight.js/lib/core';
import bash from 'highlight.js/lib/languages/bash';
import css from 'highlight.js/lib/languages/css';
import javascript from 'highlight.js/lib/languages/javascript';
import json from 'highlight.js/lib/languages/json';
import markdown from 'highlight.js/lib/languages/markdown';
import plaintext from 'highlight.js/lib/languages/plaintext';
import sql from 'highlight.js/lib/languages/sql';
import typescript from 'highlight.js/lib/languages/typescript';
import xml from 'highlight.js/lib/languages/xml';
import yaml from 'highlight.js/lib/languages/yaml';
import type { DiffLine } from '../../contracts';

hljs.registerLanguage('typescript', typescript);
hljs.registerLanguage('javascript', javascript);
hljs.registerLanguage('xml', xml);
hljs.registerLanguage('json', json);
hljs.registerLanguage('css', css);
hljs.registerLanguage('markdown', markdown);
hljs.registerLanguage('yaml', yaml);
hljs.registerLanguage('bash', bash);
hljs.registerLanguage('sql', sql);
hljs.registerLanguage('plaintext', plaintext);

const EXT_TO_LANG: Record<string, string> = {
  ts: 'typescript',
  tsx: 'typescript',
  mts: 'typescript',
  cts: 'typescript',
  js: 'javascript',
  jsx: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  json: 'json',
  jsonc: 'json',
  css: 'css',
  scss: 'css',
  md: 'markdown',
  mdx: 'markdown',
  yml: 'yaml',
  yaml: 'yaml',
  html: 'xml',
  htm: 'xml',
  svg: 'xml',
  xml: 'xml',
  sh: 'bash',
  bash: 'bash',
  zsh: 'bash',
  sql: 'sql',
};

export function languageForPath(filePath: string | null | undefined): string {
  if (!filePath) return 'plaintext';
  const base = filePath.split('/').pop() ?? '';
  const dot = base.lastIndexOf('.');
  if (dot <= 0) return 'plaintext';
  const ext = base.slice(dot + 1).toLowerCase();
  return EXT_TO_LANG[ext] ?? 'plaintext';
}

/**
 * Splits highlight.js HTML across newlines while balancing open `<span>` tags
 * on every line so multi-line comments and template literals stay highlighted
 * cleanly in per-line diff tables.
 */
export function splitHighlightedLines(html: string): string[] {
  const rawLines = html.split('\n');
  const openTags: string[] = [];
  const tagRegex = /<(\/?)span([^>]*)>/g;

  return rawLines.map((line) => {
    const prefix = openTags.join('');
    let match: RegExpExecArray | null;
    tagRegex.lastIndex = 0;

    while ((match = tagRegex.exec(line)) !== null) {
      if (match[1] === '/') {
        openTags.pop();
      } else {
        openTags.push(`<span${match[2] ?? ''}>`);
      }
    }

    const suffix = '</span>'.repeat(openTags.length);
    return `${prefix}${line}${suffix}`;
  });
}

/**
 * Highlights a complete source code string with highlight.js (HTML-escaped output).
 */
export function highlightCode(code: string, filePath?: string | null): string {
  if (code.length === 0) return '';
  const language = languageForPath(filePath);
  return hljs.highlight(code, { language, ignoreIllegals: true }).value;
}

/**
 * Highlights both sides of a unified diff as continuous code streams so multi-line
 * syntax (block comments, template strings) stays accurate across context, added,
 * and removed lines. Returns a map of DiffLine reference -> self-contained HTML string.
 */
export function highlightDiffLines(
  lines: readonly DiffLine[],
  filePath?: string | null,
): Map<DiffLine, string> {
  const result = new Map<DiffLine, string>();
  if (lines.length === 0) return result;

  const language = languageForPath(filePath);
  const oldLines: DiffLine[] = [];
  const oldTexts: string[] = [];
  const newLines: DiffLine[] = [];
  const newTexts: string[] = [];

  for (const line of lines) {
    if (line.type === 'removed' || line.type === 'context') {
      oldLines.push(line);
      oldTexts.push(line.text);
    }
    if (line.type === 'added' || line.type === 'context') {
      newLines.push(line);
      newTexts.push(line.text);
    }
  }

  if (oldTexts.length > 0) {
    const oldHtml = hljs.highlight(oldTexts.join('\n'), { language, ignoreIllegals: true }).value;
    const oldSplit = splitHighlightedLines(oldHtml);
    oldLines.forEach((line, i) => {
      result.set(line, oldSplit[i] ?? '');
    });
  }

  if (newTexts.length > 0) {
    const newHtml = hljs.highlight(newTexts.join('\n'), { language, ignoreIllegals: true }).value;
    const newSplit = splitHighlightedLines(newHtml);
    newLines.forEach((line, i) => {
      result.set(line, newSplit[i] ?? '');
    });
  }

  return result;
}
