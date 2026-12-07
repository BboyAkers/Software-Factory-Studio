import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createStore } from '../src/mocks/backend/store';
import { DOGFOOD_PROJECT_ID, seedWorld } from '../src/mocks/seeds';
import { executeLiveTerminalCommand } from './terminalExec';

describe('server/terminalExec — real read-only terminal command execution', () => {
  let repoDir: string;

  beforeEach(() => {
    repoDir = mkdtempSync(join(tmpdir(), 'sf-term-exec-'));
    writeFileSync(join(repoDir, 'README.md'), '# Test Repo\nLine 2\n', 'utf8');
    writeFileSync(join(repoDir, '.env'), 'SECRET=should_not_list\n', 'utf8');
  });

  afterEach(() => {
    rmSync(repoDir, { recursive: true, force: true });
  });

  it('lists real directory entries (hiding .env), reads synthesized buffers via cat, and tails run logs', async () => {
    const store = createStore();
    await seedWorld(store, 'healthy');
    const ps = store.projects.get(DOGFOOD_PROJECT_ID)!;
    const run = ps.runs[0]!;
    const wp = ps.workpacks.find((w) => w.id === run.workpackId)!;

    ps.files.set(wp.id, [
      {
        path: 'src/virtualDemo.ts',
        original: '',
        modified: 'export const liveBuffer = true;\n',
        final: 'export const liveBuffer = true;\n',
        lockedBy: null,
        writing: false,
      },
    ]);

    const lsLines: string[] = [];
    const lsCode = await executeLiveTerminalCommand({
      ps,
      wp,
      run,
      argv: ['ls'],
      repoRoot: repoDir,
      onLine: (_s, text) => lsLines.push(text),
    });
    expect(lsCode).toBe(0);
    expect(lsLines).toContain('README.md');
    expect(lsLines).toContain('src/');
    expect(lsLines).not.toContain('.env');

    // cat prefers synthesized in-memory file buffer first
    const catVirtual: string[] = [];
    const catVirtualCode = await executeLiveTerminalCommand({
      ps,
      wp,
      run,
      argv: ['cat', 'src/virtualDemo.ts'],
      repoRoot: repoDir,
      onLine: (_s, text) => catVirtual.push(text),
    });
    expect(catVirtualCode).toBe(0);
    expect(catVirtual[0]).toBe('export const liveBuffer = true;');

    // cat falls back to real repo file on disk
    const catDisk: string[] = [];
    const catDiskCode = await executeLiveTerminalCommand({
      ps,
      wp,
      run,
      argv: ['cat', 'README.md'],
      repoRoot: repoDir,
      onLine: (_s, text) => catDisk.push(text),
    });
    expect(catDiskCode).toBe(0);
    expect(catDisk).toEqual(['# Test Repo', 'Line 2', '']);

    // logs tails run log entries
    const logLines: string[] = [];
    const logCode = await executeLiveTerminalCommand({
      ps,
      wp,
      run,
      argv: ['logs', '--tail', '5'],
      repoRoot: repoDir,
      onLine: (_s, text) => logLines.push(text),
    });
    expect(logCode).toBe(0);
    expect(logLines.length).toBeGreaterThan(0);
  });
});
