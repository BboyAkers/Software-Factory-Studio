import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface PublishPrFile {
  path: string;
  content: string;
}

export interface PublishWorkpackPrOptions {
  repoRoot?: string;
  repoFullName: string;
  baseBranch: string;
  branch: string;
  title: string;
  body: string;
  commitMessage: string;
  files: readonly PublishPrFile[];
}

export interface PublishWorkpackPrResult {
  created: boolean;
  updated: boolean;
  reason: string | null;
  commitSha: string | null;
  prNumber: number | null;
  prUrl: string | null;
  branch: string;
  filesWritten: string[];
  lintPassed: boolean;
  lintOutput: string;
}

export interface SecretFinding {
  path: string;
  finding: string;
}

const SECRET_RULES: readonly { label: string; pattern: RegExp }[] = [
  { label: 'AWS Access Key ID', pattern: /\bAKIA[0-9A-Z]{16}\b/ },
  { label: 'GitHub Personal Access Token', pattern: /\b(?:ghp|gho|ghu|ghs)_[A-Za-z0-9]{30,}\b/ },
  { label: 'GitHub Fine-Grained Token', pattern: /\bgithub_pat_[A-Za-z0-9_]{22,}\b/ },
  { label: 'Anthropic API Key', pattern: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/ },
  { label: 'OpenAI / Provider Secret Key', pattern: /\bsk-(?:proj-)?[A-Za-z0-9_-]{24,}\b/ },
  { label: 'Slack Bot Token', pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/ },
  { label: 'PEM Private Key', pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/ },
];

export function isSafeRepoRelativePath(filePath: string): boolean {
  const trimmed = filePath.trim();
  if (!trimmed || trimmed.length > 200) return false;
  if (trimmed.startsWith('/') || trimmed.includes('\\') || trimmed.includes('\0')) return false;
  const segments = trimmed.split('/');
  if (segments.some((s) => s === '' || s === '.' || s === '..' || s === '.git')) return false;
  return true;
}

export function scanGeneratedFilesForSecrets(files: readonly PublishPrFile[]): SecretFinding[] {
  const findings: SecretFinding[] = [];
  for (const file of files) {
    for (const rule of SECRET_RULES) {
      if (rule.pattern.test(file.content)) {
        findings.push({ path: file.path, finding: rule.label });
      }
    }
  }
  return findings;
}

function stripOuterCodeFence(raw: string): string {
  const trimmed = raw.trim();
  const match = /^```[a-zA-Z0-9._-]*\n([\s\S]*?)\n```$/.exec(trimmed);
  if (match && match[1] !== undefined) {
    return `${match[1].trimEnd()}\n`;
  }
  return `${trimmed}\n`;
}

/**
 * Extracts `<file path="...">...</file>` blocks from LLM synthesis output,
 * matching against the workpack's declared target files.
 */
export function parseSynthesizedFiles(
  llmText: string,
  targetFiles: readonly string[],
): Record<string, string> {
  const extracted: Record<string, string> = {};
  const normalizedMap = new Map<string, string>();
  for (const target of targetFiles) {
    normalizedMap.set(target.replace(/^\.\//, ''), target);
  }

  const tagRegex = /<file\s+path=["']([^"']+)["']\s*>([\s\S]*?)<\/file>/gi;
  let match: RegExpExecArray | null;
  while ((match = tagRegex.exec(llmText)) !== null) {
    const rawPath = (match[1] ?? '').trim().replace(/^\.\//, '');
    const rawBody = match[2] ?? '';
    const canonical = normalizedMap.get(rawPath);
    if (canonical && rawBody.trim().length > 0) {
      extracted[canonical] = stripOuterCodeFence(rawBody);
    }
  }

  // Fallback: fenced blocks annotated with a file path header (e.g. ```ts src/foo.ts)
  if (Object.keys(extracted).length < targetFiles.length) {
    for (const target of targetFiles) {
      if (extracted[target]) continue;
      const escaped = target.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const fenceRegex = new RegExp(
        `\`\`\`[a-zA-Z0-9._-]*[ \\t]+(?:path=)?["']?\\.?/?${escaped}["']?\\r?\\n([\\s\\S]*?)\\r?\\n\`\`\``,
        'i',
      );
      const m = fenceRegex.exec(llmText);
      if (m && m[1] && m[1].trim().length > 0) {
        extracted[target] = `${m[1].trimEnd()}\n`;
      }
    }
  }

  return extracted;
}

async function runCmd(
  bin: string,
  args: string[],
  cwd: string,
  timeoutMs = 60_000,
): Promise<{ stdout: string; stderr: string }> {
  const res = await execFileAsync(bin, args, {
    cwd,
    timeout: timeoutMs,
    maxBuffer: 4 * 1024 * 1024,
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: '0',
    },
  });
  return { stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
}

function parsePrNumberFromUrl(url: string): number | null {
  const match = /\/pull\/(\d+)\b/.exec(url);
  return match && match[1] ? Number(match[1]) : null;
}

/**
 * Publishes a workpack's synthesized files into an isolated temporary git worktree,
 * commits on the workpack's branch, pushes to `origin`, and creates (or updates)
 * a real GitHub Pull Request via `gh`.
 *
 * Never mutates the main working tree or touches uncommitted local files.
 */
export async function publishWorkpackPullRequest(
  opts: PublishWorkpackPrOptions,
): Promise<PublishWorkpackPrResult> {
  const baseResult: PublishWorkpackPrResult = {
    created: false,
    updated: false,
    reason: null,
    commitSha: null,
    prNumber: null,
    prUrl: null,
    branch: opts.branch,
    filesWritten: [],
    lintPassed: true,
    lintOutput: '',
  };

  if (
    process.env.VITEST ||
    process.env.NODE_ENV === 'test' ||
    process.env.FACTORY_ENABLE_GIT_PR === 'false'
  ) {
    return { ...baseResult, reason: 'disabled_in_test' };
  }

  const safeFiles = opts.files.filter((f) => isSafeRepoRelativePath(f.path));
  if (safeFiles.length === 0) {
    return { ...baseResult, reason: 'no_valid_files' };
  }

  const repoRoot = resolve(opts.repoRoot ?? process.cwd());
  const branch = opts.branch.trim();
  if (!branch || branch === opts.baseBranch || branch === 'main' || branch === 'master') {
    return { ...baseResult, reason: `refusing_to_publish_on_protected_branch:${branch}` };
  }

  // Verify git repo
  try {
    await runCmd('git', ['rev-parse', '--is-inside-work-tree'], repoRoot, 10_000);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ...baseResult, reason: `not_a_git_repo: ${msg}` };
  }

  // Never check out a branch currently active in the main worktree
  try {
    const { stdout } = await runCmd('git', ['symbolic-ref', '--short', 'HEAD'], repoRoot, 10_000);
    if (stdout.trim() === branch) {
      return { ...baseResult, reason: `branch_checked_out_in_main_worktree:${branch}` };
    }
  } catch {
    // Detached HEAD in main worktree is fine
  }

  // Best-effort fetch of base branch from origin so PR branches cleanly off remote HEAD
  try {
    await runCmd('git', ['fetch', 'origin', opts.baseBranch], repoRoot, 30_000);
  } catch {
    // Continue with local ref if fetch is unavailable
  }

  let baseRef = 'HEAD';
  for (const candidate of [`origin/${opts.baseBranch}`, opts.baseBranch, 'HEAD']) {
    try {
      await runCmd('git', ['rev-parse', '--verify', candidate], repoRoot, 10_000);
      baseRef = candidate;
      break;
    } catch {
      // try next
    }
  }

  const tmpDir = mkdtempSync(join(tmpdir(), 'sf-worktree-'));
  let lintPassed = true;
  let lintOutput = '';

  try {
    await runCmd('git', ['worktree', 'add', '--force', '-B', branch, tmpDir, baseRef], repoRoot, 30_000);

    const writtenPaths: string[] = [];
    for (const file of safeFiles) {
      const dest = resolve(tmpDir, file.path);
      if (!dest.startsWith(tmpDir + '/')) {
        continue;
      }
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, file.content, 'utf8');
      writtenPaths.push(file.path);
    }

    if (writtenPaths.length === 0) {
      return { ...baseResult, reason: 'no_files_written' };
    }

    // Run oxlint on generated TypeScript/TSX files if installed in the host repo
    const tsTargets = writtenPaths.filter((p) => /\.(?:ts|tsx|js|jsx)$/.test(p));
    const oxlintBin = join(repoRoot, 'node_modules', '.bin', 'oxlint');
    if (tsTargets.length > 0 && existsSync(oxlintBin)) {
      try {
        const lintRes = await runCmd(oxlintBin, tsTargets, tmpDir, 20_000);
        lintPassed = true;
        lintOutput = (lintRes.stdout || lintRes.stderr || 'oxlint passed with 0 warnings').trim();
      } catch (err) {
        const e = err as { stdout?: string; stderr?: string; message?: string };
        lintPassed = false;
        lintOutput = (e.stdout || e.stderr || e.message || 'oxlint reported issues').trim();
      }
    }

    await runCmd('git', ['add', '--', ...writtenPaths], tmpDir, 15_000);
    const { stdout: statusOut } = await runCmd('git', ['status', '--porcelain'], tmpDir, 10_000);
    if (statusOut.trim().length > 0) {
      await runCmd(
        'git',
        [
          '-c',
          'commit.gpgsign=false',
          'commit',
          '-m',
          opts.commitMessage,
        ],
        tmpDir,
        20_000,
      );
    }

    const { stdout: shaOut } = await runCmd('git', ['rev-parse', 'HEAD'], tmpDir, 10_000);
    const commitSha = shaOut.trim();

    // Push branch to origin
    try {
      await runCmd('git', ['push', '--force-with-lease', '-u', 'origin', branch], tmpDir, 60_000);
    } catch (err) {
      const e = err as { stderr?: string; message?: string };
      return {
        ...baseResult,
        commitSha,
        filesWritten: writtenPaths,
        lintPassed,
        lintOutput,
        reason: `git_push_failed: ${(e.stderr || e.message || String(err)).trim()}`,
      };
    }

    // Check if PR already exists for this branch
    try {
      const existing = await runCmd(
        'gh',
        ['pr', 'view', branch, '--repo', opts.repoFullName, '--json', 'number,url'],
        tmpDir,
        30_000,
      );
      const parsed = JSON.parse(existing.stdout) as { number?: number; url?: string };
      if (parsed.number && parsed.url) {
        await runCmd(
          'gh',
          [
            'pr',
            'edit',
            String(parsed.number),
            '--repo',
            opts.repoFullName,
            '--title',
            opts.title,
            '--body',
            opts.body,
          ],
          tmpDir,
          30_000,
        );
        return {
          created: true,
          updated: true,
          reason: null,
          commitSha,
          prNumber: parsed.number,
          prUrl: parsed.url,
          branch,
          filesWritten: writtenPaths,
          lintPassed,
          lintOutput,
        };
      }
    } catch {
      // No existing PR — create a new one below
    }

    // Create new GitHub PR via `gh pr create`
    try {
      const created = await runCmd(
        'gh',
        [
          'pr',
          'create',
          '--repo',
          opts.repoFullName,
          '--base',
          opts.baseBranch,
          '--head',
          branch,
          '--title',
          opts.title,
          '--body',
          opts.body,
        ],
        tmpDir,
        45_000,
      );
      const prUrl =
        created.stdout
          .split(/\r?\n/)
          .map((l) => l.trim())
          .find((l) => /^https:\/\/github\.com\/.+\/pull\/\d+/.test(l)) ??
        created.stdout.trim();
      const prNumber = parsePrNumberFromUrl(prUrl);

      return {
        created: Boolean(prNumber && prUrl),
        updated: false,
        reason: prNumber ? null : `gh_pr_create_unrecognized_output: ${created.stdout.trim()}`,
        commitSha,
        prNumber,
        prUrl: prUrl || null,
        branch,
        filesWritten: writtenPaths,
        lintPassed,
        lintOutput,
      };
    } catch (err) {
      const e = err as { stderr?: string; message?: string };
      return {
        ...baseResult,
        commitSha,
        filesWritten: writtenPaths,
        lintPassed,
        lintOutput,
        reason: `gh_pr_create_failed: ${(e.stderr || e.message || String(err)).trim()}`,
      };
    }
  } finally {
    try {
      await runCmd('git', ['worktree', 'remove', '--force', tmpDir], repoRoot, 15_000);
    } catch {
      // ignore cleanup errors
    }
    try {
      await runCmd('git', ['worktree', 'prune'], repoRoot, 10_000);
    } catch {
      // ignore
    }
    try {
      rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
}
