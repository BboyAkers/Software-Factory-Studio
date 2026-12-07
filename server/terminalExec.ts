import { spawn } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { Run, Workpack } from '../src/contracts';
import type { ProjectState } from '../src/mocks/backend/store';

export interface LiveTerminalExecOptions {
  ps: ProjectState;
  wp: Workpack;
  run: Run;
  argv: readonly string[];
  repoRoot?: string;
  onLine: (stream: 'stdout' | 'stderr', text: string) => void;
}

const MAX_OUTPUT_LINES = 350;
const MAX_CAT_BYTES = 128 * 1024;

function resolveWithinRoot(repoRoot: string, relPath: string): string | null {
  const abs = resolve(repoRoot, relPath);
  const prefix = repoRoot.endsWith('/') ? repoRoot : `${repoRoot}/`;
  if (abs !== repoRoot && !abs.startsWith(prefix)) return null;
  return abs;
}

function runLogsCommand(
  ps: ProjectState,
  run: Run,
  args: readonly string[],
  onLine: LiveTerminalExecOptions['onLine'],
): number {
  const at = args.indexOf('--tail');
  const n = at >= 0 ? Number(args[at + 1]) : 25;
  const entries = (ps.logs.get(run.id) ?? []).slice(-Math.max(1, Math.min(500, n)));
  if (entries.length === 0) {
    onLine('stdout', 'No log lines recorded for this run yet.');
    return 0;
  }
  for (const e of entries) {
    const time = new Date(e.ts).toISOString().slice(11, 23);
    onLine(e.level === 'error' ? 'stderr' : 'stdout', `${time} ${e.tag} ${e.message}`);
  }
  return 0;
}

function runCatCommand(
  ps: ProjectState,
  wp: Workpack,
  pathArg: string,
  repoRoot: string,
  onLine: LiveTerminalExecOptions['onLine'],
): number {
  // Prefer workpack's synthesized/edited buffer so live changes are inspectable immediately
  const memFile = (ps.files.get(wp.id) ?? []).find((f) => f.path === pathArg);
  if (memFile && memFile.modified.length > 0) {
    const lines = memFile.modified.split(/\r?\n/);
    for (const line of lines.slice(0, MAX_OUTPUT_LINES)) {
      onLine('stdout', line);
    }
    if (lines.length > MAX_OUTPUT_LINES) {
      onLine('stderr', `… truncated (${lines.length - MAX_OUTPUT_LINES} more lines)`);
    }
    return 0;
  }

  const abs = resolveWithinRoot(repoRoot, pathArg);
  if (!abs || !existsSync(abs)) {
    onLine('stderr', `cat: ${pathArg}: No such file or directory`);
    return 1;
  }
  const stat = statSync(abs);
  if (stat.isDirectory()) {
    onLine('stderr', `cat: ${pathArg}: Is a directory`);
    return 1;
  }
  const content = readFileSync(abs, 'utf8').slice(0, MAX_CAT_BYTES);
  const lines = content.split(/\r?\n/);
  for (const line of lines.slice(0, MAX_OUTPUT_LINES)) {
    onLine('stdout', line);
  }
  if (lines.length > MAX_OUTPUT_LINES || stat.size > MAX_CAT_BYTES) {
    onLine('stderr', `… output truncated for terminal display`);
  }
  return 0;
}

function runLsCommand(
  ps: ProjectState,
  wp: Workpack,
  pathArg: string | undefined,
  repoRoot: string,
  onLine: LiveTerminalExecOptions['onLine'],
): number {
  const cleanRel = (pathArg ?? '').replace(/\/+$/, '');
  const abs = cleanRel === '' || cleanRel === '.' ? repoRoot : resolveWithinRoot(repoRoot, cleanRel);
  const entries = new Set<string>();

  if (abs && existsSync(abs)) {
    const stat = statSync(abs);
    if (!stat.isDirectory()) {
      onLine('stdout', cleanRel || pathArg || '.');
      return 0;
    }
    for (const dirent of readdirSync(abs, { withFileTypes: true })) {
      if (dirent.name === '.git' || dirent.name.startsWith('.env')) continue;
      entries.add(dirent.isDirectory() ? `${dirent.name}/` : dirent.name);
    }
  }

  // Merge virtual/synthesized workpack target paths under this directory
  const prefix = cleanRel === '' || cleanRel === '.' ? '' : `${cleanRel}/`;
  for (const p of [...wp.targetFiles, ...(ps.files.get(wp.id) ?? []).map((f) => f.path)]) {
    if (p.includes('*')) continue;
    if (p.startsWith(prefix) && p.length > prefix.length) {
      const rest = p.slice(prefix.length);
      const first = rest.split('/')[0] ?? '';
      if (first) entries.add(rest.includes('/') ? `${first}/` : first);
    }
  }

  if (entries.size === 0 && (!abs || !existsSync(abs))) {
    onLine('stderr', `ls: cannot access '${pathArg ?? '.'}': No such file or directory`);
    return 2;
  }

  for (const entry of [...entries].sort()) {
    onLine('stdout', entry);
  }
  return 0;
}

function spawnStreaming(
  bin: string,
  args: readonly string[],
  cwd: string,
  timeoutMs: number,
  onLine: LiveTerminalExecOptions['onLine'],
): Promise<number> {
  return new Promise((resolveExit) => {
    const child = spawn(bin, [...args], {
      cwd,
      shell: false,
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: '0',
        NO_COLOR: '1',
        FORCE_COLOR: '0',
      },
    });

    let lineCount = 0;
    let truncated = false;
    let outBuf = '';
    let errBuf = '';

    const emitLine = (stream: 'stdout' | 'stderr', text: string) => {
      if (lineCount >= MAX_OUTPUT_LINES) {
        if (!truncated) {
          truncated = true;
          onLine('stderr', `… output truncated at ${MAX_OUTPUT_LINES} lines`);
        }
        return;
      }
      lineCount += 1;
      onLine(stream, text);
    };

    const handleChunk = (stream: 'stdout' | 'stderr', chunk: Buffer) => {
      const incoming = chunk.toString('utf8');
      if (stream === 'stdout') {
        outBuf += incoming;
        const parts = outBuf.split(/\r?\n/);
        outBuf = parts.pop() ?? '';
        for (const p of parts) emitLine('stdout', p);
      } else {
        errBuf += incoming;
        const parts = errBuf.split(/\r?\n/);
        errBuf = parts.pop() ?? '';
        for (const p of parts) emitLine('stderr', p);
      }
    };

    child.stdout.on('data', (chunk: Buffer) => handleChunk('stdout', chunk));
    child.stderr.on('data', (chunk: Buffer) => handleChunk('stderr', chunk));

    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      emitLine('stderr', `Command timed out after ${Math.round(timeoutMs / 1000)}s.`);
    }, timeoutMs);

    child.on('error', (err) => {
      clearTimeout(timer);
      emitLine('stderr', `Failed to execute ${bin}: ${err.message}`);
      resolveExit(127);
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      if (outBuf.length > 0) emitLine('stdout', outBuf);
      if (errBuf.length > 0) emitLine('stderr', errBuf);
      resolveExit(code ?? 0);
    });
  });
}

/**
 * Executes an already-validated §7.3 read-only command directly on the host repository
 * without shell interpolation, streaming stdout/stderr lines as they arrive.
 */
export async function executeLiveTerminalCommand(
  opts: LiveTerminalExecOptions,
): Promise<number> {
  const repoRoot = resolve(opts.repoRoot ?? process.cwd());
  const [command, ...args] = opts.argv;

  switch (command) {
    case 'logs':
      return runLogsCommand(opts.ps, opts.run, args, opts.onLine);

    case 'cat':
      return runCatCommand(opts.ps, opts.wp, args[0] ?? '', repoRoot, opts.onLine);

    case 'ls':
      return runLsCommand(opts.ps, opts.wp, args[0], repoRoot, opts.onLine);

    case 'git':
      return spawnStreaming('git', args, repoRoot, 15_000, opts.onLine);

    case 'tsc': {
      const tscBin = join(repoRoot, 'node_modules', '.bin', 'tsc');
      const bin = existsSync(tscBin) ? tscBin : 'tsc';
      return spawnStreaming(
        bin,
        ['-p', 'tsconfig.app.json', '--noEmit', '--incremental', 'false'],
        repoRoot,
        35_000,
        opts.onLine,
      );
    }

    case 'vitest': {
      const vitestBin = join(repoRoot, 'node_modules', '.bin', 'vitest');
      const bin = existsSync(vitestBin) ? vitestBin : 'vitest';
      const rest = args[0] === 'run' ? args.slice(1) : args;
      return spawnStreaming(bin, ['run', ...rest], repoRoot, 45_000, opts.onLine);
    }

    default:
      opts.onLine('stderr', `${command ?? ''}: command not allowed`);
      return 127;
  }
}
