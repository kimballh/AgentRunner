import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { parse as parseToml } from "smol-toml";
import { parseRunWorkspaceMode } from "./config.js";
import { runPreflightPhase } from "./preflight.js";
import { CommandError, runCommandOrThrow, runProcess, type OutputLineHandler, type ProcessResult } from "./process.js";
import type {
  AgentRunRow,
  CompletedRunForCleanup,
  ServiceConfig,
  WorkspaceResult,
  ExecutionObserver,
} from "./types.js";

export interface WorkspaceCommandRunner {
  run(command: string[], options: { cwd: string; label: string; signal?: AbortSignal }): Promise<ProcessResult>;
}

export const defaultWorkspaceRunner: WorkspaceCommandRunner = {
  run: (command, options) => runCommandOrThrow(command, options),
};

export interface WorkspacePreparationInput {
  config: ServiceConfig;
  run: AgentRunRow;
  completedRuns: Iterable<CompletedRunForCleanup> | AsyncIterable<CompletedRunForCleanup>;
  recordedWorktreePaths?: Iterable<string>;
  loadCleanupState?: () => Promise<{
    completedRuns: Iterable<CompletedRunForCleanup> | AsyncIterable<CompletedRunForCleanup>;
    recordedWorktreePaths: Iterable<string>;
  }>;
  withCleanupLock?: <T>(repoRoot: string, operation: () => Promise<T>) => Promise<T>;
  onWorktreeRemoved?: (id: number, note: string) => Promise<void>;
  runner?: WorkspaceCommandRunner;
  signal?: AbortSignal;
  observe?: ExecutionObserver;
}

export async function prepareWorkspace(input: WorkspacePreparationInput): Promise<WorkspaceResult> {
  const runner = withAbortSignal(input.runner ?? observedRunner(input.observe), input.signal);
  const workspaceMode = parseRunWorkspaceMode(input.run.workspace_mode);
  const repo = await workspacePhase(input.config, "resolve Git repository", () =>
    resolveRepo(input.config, runner, input.signal, workspaceMode),
  );
  if (!repo.enabled) {
    return { cwd: input.config.cwd };
  }

  const requestedBaseBranch = input.run.base_branch?.trim() || input.config.git.baseBranch;
  const worktreeRoot = resolveConfiguredPath(input.config.git.worktreeDir, repo.root);
  const suffix = shortId();
  const runName = `${slugify(input.run.uid)}-${input.run.id}-${suffix}`;
  const branchName = `${input.config.git.branchPrefix}/${runName}`;
  const worktreePath = path.join(worktreeRoot, runName);

  const cleanUp = async (): Promise<string | undefined> => {
    const cleanupState = input.loadCleanupState
      ? await input.loadCleanupState()
      : {
          completedRuns: input.completedRuns,
          recordedWorktreePaths: input.recordedWorktreePaths ?? [],
        };
    return workspacePhase(
      input.config,
      "clean up old worktrees",
      () =>
        cleanupOldWorktrees({
          config: input.config,
          repoRoot: repo.root,
          worktreeRoot,
          completedRuns: cleanupState.completedRuns,
          recordedWorktreePaths: cleanupState.recordedWorktreePaths,
          onWorktreeRemoved: input.onWorktreeRemoved,
          runner,
        }),
      0,
    );
  };
  const cleanupNote = input.withCleanupLock ? await input.withCleanupLock(repo.root, cleanUp) : await cleanUp();

  await workspacePhase(input.config, "create worktree directory", () => fs.mkdir(worktreeRoot, { recursive: true }));
  await workspacePhase(input.config, "fetch Git base branch", () =>
    runner.run(["git", "fetch", input.config.git.remote], {
      cwd: repo.root,
      label: "fetch base branch",
    }),
  );
  const baseBranch =
    requestedBaseBranch ??
    (await workspacePhase(input.config, "resolve Git base branch", () => resolveUpstreamBranch(repo.root, runner)));
  await workspacePhase(input.config, "create Git worktree", () =>
    runner.run(["git", "worktree", "add", "-b", branchName, worktreePath, baseBranch], {
      cwd: repo.root,
      label: "create worktree",
    }),
  );

  return {
    cwd: worktreePath,
    repoPath: repo.root,
    worktreePath,
    branchName,
    baseBranch,
    cleanupNote,
  };
}

export async function prepareReusedWorkspace(input: {
  config: ServiceConfig;
  run: AgentRunRow;
  runner?: WorkspaceCommandRunner;
  signal?: AbortSignal;
  observe?: ExecutionObserver;
}): Promise<WorkspaceResult> {
  const runner = withAbortSignal(input.runner ?? observedRunner(input.observe), input.signal);
  const workspaceMode = parseRunWorkspaceMode(input.run.workspace_mode);
  if (workspaceMode === "cwd") {
    throw new Error("session reuse requires a worktree workspace");
  }
  const worktreePath = input.run.worktree_path ? path.resolve(input.run.worktree_path) : undefined;
  if (!worktreePath || !input.run.session_id || !input.run.reused_from_run_id) {
    throw new Error("reusable run is missing its session or worktree metadata");
  }

  const repo = await workspacePhase(input.config, "resolve reusable Git repository", () =>
    resolveRepo(input.config, runner, input.signal, workspaceMode),
  );
  if (!repo.enabled) {
    throw new Error("session reuse requires Git worktrees to be enabled");
  }
  if (input.run.repo_path && path.resolve(input.run.repo_path) !== path.resolve(repo.root)) {
    throw new Error("reusable worktree belongs to a different Git repository");
  }
  const worktreeRoot = resolveConfiguredPath(input.config.git.worktreeDir, repo.root);
  if (!isPathInside(worktreePath, worktreeRoot)) {
    throw new Error("reusable worktree is outside the configured worktree directory");
  }
  if (!(await pathExists(worktreePath))) {
    throw new Error("reusable worktree path no longer exists");
  }

  const listed = await workspacePhase(input.config, "list reusable Git worktrees", () =>
    runner.run(["git", "worktree", "list", "--porcelain"], {
      cwd: repo.root,
      label: "list registered worktrees for reuse",
    }),
  );
  const registered = parseWorktreeList(listed.stdout).some((item) => path.resolve(item.path) === worktreePath);
  if (!registered) {
    throw new Error("reusable worktree is no longer registered with Git");
  }

  const topLevel = await workspacePhase(input.config, "verify reusable Git worktree", () =>
    runner.run(["git", "rev-parse", "--show-toplevel"], {
      cwd: worktreePath,
      label: "verify reusable worktree",
    }),
  );
  if (topLevel.stdout.trim() && path.resolve(topLevel.stdout.trim()) !== worktreePath) {
    throw new Error("reusable worktree resolves to an unexpected Git root");
  }

  const refreshLogs: string[] = [];
  await bestEffortWorkspaceCommand(
    runner,
    ["git", "fetch", input.config.git.remote],
    repo.root,
    "fetch reusable worktree remote",
    refreshLogs,
  );
  const status = await workspacePhase(input.config, "check reusable worktree status", () =>
    runner.run(["git", "status", "--porcelain"], {
      cwd: worktreePath,
      label: "check reusable worktree status",
    }),
  );
  if (status.stdout.trim()) {
    refreshLogs.push("Skipped fast-forward because the reusable worktree has local changes.");
  } else {
    const upstream = await bestEffortWorkspaceCommand(
      runner,
      ["git", "rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"],
      worktreePath,
      "resolve reusable worktree upstream",
      refreshLogs,
    );
    if (upstream?.stdout.trim()) {
      await bestEffortWorkspaceCommand(
        runner,
        ["git", "merge", "--ff-only", "@{u}"],
        worktreePath,
        "fast-forward reusable worktree",
        refreshLogs,
      );
    }
  }

  return {
    cwd: worktreePath,
    repoPath: repo.root,
    worktreePath,
    branchName: input.run.branch_name ?? undefined,
    baseBranch: input.run.base_branch ?? undefined,
    reuseLogs: refreshLogs.join("\n") || undefined,
  };
}

async function bestEffortWorkspaceCommand(
  runner: WorkspaceCommandRunner,
  command: string[],
  cwd: string,
  label: string,
  logs: string[],
): Promise<ProcessResult | undefined> {
  try {
    const result = await runner.run(command, { cwd, label });
    if (result.stdout.trim()) {
      logs.push(`${label}: ${result.stdout.trim()}`);
    }
    if (result.stderr.trim()) {
      logs.push(`${label}: ${result.stderr.trim()}`);
    }
    return result;
  } catch (error) {
    logs.push(`${label} skipped: ${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  }
}

export async function runWorkspaceSetup(
  config: ServiceConfig,
  workspace: WorkspaceResult,
  signal?: AbortSignal,
  observe?: ExecutionObserver,
): Promise<string | undefined> {
  if (!workspace.worktreePath || config.git.setup === "never") {
    return undefined;
  }

  if (config.git.setupCommand.length > 0) {
    const result = await runProcess(config.git.setupCommand, {
      cwd: workspace.worktreePath,
      signal,
      ...observedOutput(observe),
    });
    const logs = logsFor(result);
    if (result.exitCode !== 0) {
      throw new WorkspaceSetupError(`setup command failed with exit ${result.exitCode}`, logs);
    }
    return logs;
  }

  const script = await resolveSetupScript(config, workspace);
  if (!script) {
    if (config.git.setup === "always") {
      throw new Error("git.setup is always but no setup script was found");
    }
    return undefined;
  }

  const result = await runProcess(["bash", script.path], {
    cwd: workspace.worktreePath,
    ...observedOutput(observe),
    stdin: script.inlineScript,
    signal,
  });
  const logs = logsFor(result);
  if (result.exitCode !== 0) {
    throw new WorkspaceSetupError(`setup failed with exit ${result.exitCode}`, logs);
  }
  return logs;
}

export class WorkspaceSetupError extends Error {
  constructor(
    message: string,
    readonly setupLogs: string,
  ) {
    super(message);
    this.name = "WorkspaceSetupError";
  }
}

async function resolveRepo(
  config: ServiceConfig,
  runner: WorkspaceCommandRunner,
  signal?: AbortSignal,
  runWorkspaceMode?: "cwd" | "worktree",
): Promise<{ enabled: false } | { enabled: true; root: string }> {
  const createWorktrees =
    runWorkspaceMode === "worktree" ? "always" : runWorkspaceMode === "cwd" ? "never" : config.git.createWorktrees;
  if (createWorktrees === "never") {
    return { enabled: false };
  }
  const configuredRepo = config.git.repo ? path.resolve(config.cwd, config.git.repo) : undefined;
  if (configuredRepo) {
    return { enabled: true, root: configuredRepo };
  }

  const result = await runProcess(["git", "rev-parse", "--show-toplevel"], {
    cwd: config.cwd,
    signal,
  });
  if (result.exitCode !== 0) {
    if (createWorktrees === "always") {
      throw new Error("git.create_worktrees is always but cwd is not inside a Git repository");
    }
    return { enabled: false };
  }

  const root = result.stdout.trim();
  if (!root) {
    if (createWorktrees === "always") {
      throw new Error("Unable to resolve Git repository root");
    }
    return { enabled: false };
  }

  await runner.run(["git", "rev-parse", "--git-dir"], {
    cwd: root,
    label: "verify git repository",
  });
  return { enabled: true, root };
}

function withAbortSignal(runner: WorkspaceCommandRunner, signal?: AbortSignal): WorkspaceCommandRunner {
  if (!signal) {
    return runner;
  }
  return {
    run: (command, options) => runner.run(command, { ...options, signal }),
  };
}

export async function resolveUpstreamBranch(repoRoot: string, runner: WorkspaceCommandRunner): Promise<string> {
  let result: ProcessResult;
  try {
    result = await runner.run(["git", "rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"], {
      cwd: repoRoot,
      label: "resolve upstream branch",
    });
  } catch (error) {
    throw new Error("No upstream branch found; set [git].base_branch in agentrunner_config.toml", { cause: error });
  }
  const branch = result.stdout.trim();
  if (!branch) {
    throw new Error("No upstream branch found; set [git].base_branch in agentrunner_config.toml");
  }
  return branch;
}

async function cleanupOldWorktrees(input: {
  config: ServiceConfig;
  repoRoot: string;
  worktreeRoot: string;
  completedRuns: Iterable<CompletedRunForCleanup> | AsyncIterable<CompletedRunForCleanup>;
  recordedWorktreePaths: Iterable<string>;
  onWorktreeRemoved?: (id: number, note: string) => Promise<void>;
  runner: WorkspaceCommandRunner;
}): Promise<string | undefined> {
  if (input.config.git.maxWorktrees <= 0) {
    return undefined;
  }

  const existing: CleanupCandidate[] = await orphanedRegisteredWorktrees(input);
  let cleanupRequired = existing.length >= input.config.git.maxWorktrees;
  let checked = 0;
  let removed = 0;
  let dirty = 0;
  let deletedDirty = 0;
  for await (const run of input.completedRuns) {
    if (!run.worktree_path || !isPathInside(run.worktree_path, input.worktreeRoot)) {
      continue;
    }
    if (!(await pathExists(run.worktree_path))) {
      await input.onWorktreeRemoved?.(run.id, "worktree path was already absent during cleanup reconciliation");
      continue;
    }
    existing.push({
      path: run.worktree_path,
      branchName: run.branch_name ?? undefined,
      runId: run.id,
    });
    if (!cleanupRequired && existing.length >= input.config.git.maxWorktrees) {
      cleanupRequired = true;
    }
    if (!cleanupRequired) {
      continue;
    }

    ({ checked, removed, dirty, deletedDirty } = await removeCleanupCandidates(
      input,
      existing,
      checked,
      removed,
      dirty,
      deletedDirty,
    ));
    if (removed >= input.config.git.cleanupBatchSize) {
      break;
    }
  }

  if (!cleanupRequired) {
    return undefined;
  }

  ({ checked, removed, dirty, deletedDirty } = await removeCleanupCandidates(
    input,
    existing,
    checked,
    removed,
    dirty,
    deletedDirty,
  ));

  if (removed === 0) {
    return dirty > 0
      ? `max_worktrees reached; no clean completed worktrees were available to remove (${dirty} dirty skipped)`
      : "max_worktrees reached; no completed worktrees were available to remove";
  }
  if (deletedDirty > 0) {
    return `max_worktrees reached; removed ${removed} old worktree${removed === 1 ? "" : "s"} (${deletedDirty} dirty force-deleted)`;
  }
  return `max_worktrees reached; removed ${removed} old clean worktree${removed === 1 ? "" : "s"}`;
}

interface CleanupCandidate {
  path: string;
  branchName?: string;
  runId?: number;
}

async function removeCleanupCandidates(
  input: {
    config: ServiceConfig;
    repoRoot: string;
    runner: WorkspaceCommandRunner;
    onWorktreeRemoved?: (id: number, note: string) => Promise<void>;
  },
  candidates: CleanupCandidate[],
  checked: number,
  removed: number,
  dirty: number,
  deletedDirty: number,
): Promise<{
  checked: number;
  removed: number;
  dirty: number;
  deletedDirty: number;
}> {
  while (checked < candidates.length && removed < input.config.git.cleanupBatchSize) {
    const candidate = candidates[checked++];
    let status: ProcessResult;
    try {
      status = await input.runner.run(["git", "status", "--porcelain"], {
        cwd: candidate.path,
        label: "check worktree cleanliness",
      });
    } catch {
      dirty++;
      continue;
    }
    const candidateIsDirty = status.stdout.trim().length > 0;
    if (candidateIsDirty && !input.config.git.deleteDirtyWorktrees) {
      dirty++;
      continue;
    }
    try {
      await workspacePhase(input.config, "remove old Git worktree", () =>
        input.runner.run(
          candidateIsDirty
            ? ["git", "worktree", "remove", "--force", candidate.path]
            : ["git", "worktree", "remove", candidate.path],
          {
            cwd: input.repoRoot,
            label: "remove old worktree",
          },
        ),
      );
    } catch (error) {
      if (!(await pathExists(candidate.path))) {
        if (candidate.runId !== undefined) {
          await input.onWorktreeRemoved?.(
            candidate.runId,
            "worktree disappeared during concurrent cleanup reconciliation",
          );
        }
        if (candidateIsDirty) {
          deletedDirty++;
        }
        removed++;
        continue;
      }
      if (isMissingWorktreeMetadataError(error) && !(await pathExists(path.join(candidate.path, ".git")))) {
        dirty++;
        continue;
      }
      throw error;
    }
    if (candidate.runId !== undefined) {
      await input.onWorktreeRemoved?.(candidate.runId, "worktree removed by cleanup");
    }
    const branchName = candidate.branchName;
    if (input.config.git.cleanupDeleteBranches && branchName) {
      await workspacePhase(input.config, "delete old Git worktree branch", () =>
        deleteWorktreeBranch(input.runner, input.repoRoot, branchName),
      );
    }
    if (candidateIsDirty) {
      deletedDirty++;
    }
    removed++;
  }

  return { checked, removed, dirty, deletedDirty };
}

async function deleteWorktreeBranch(runner: WorkspaceCommandRunner, cwd: string, branchName: string): Promise<void> {
  try {
    await runner.run(["git", "branch", "-D", "--", branchName], { cwd, label: "delete old worktree branch" });
  } catch (error) {
    if (!(error instanceof CommandError) || error.exitCode !== 1) {
      throw error;
    }

    // Check the exact ref after the failure so concurrent deletion is safe even with localized Git output.
    const ref = `refs/heads/${branchName}`;
    const remaining = await runner.run(["git", "for-each-ref", "--format=%(refname)", "--", ref], {
      cwd,
      label: "verify old worktree branch absence",
    });
    if (remaining.stderr.trim() || remaining.stdout.split(/\r?\n/).includes(ref)) {
      throw error;
    }
  }
}

async function orphanedRegisteredWorktrees(input: {
  config: ServiceConfig;
  repoRoot: string;
  worktreeRoot: string;
  recordedWorktreePaths: Iterable<string>;
  runner: WorkspaceCommandRunner;
}): Promise<CleanupCandidate[]> {
  const listed = await workspacePhase(input.config, "list registered Git worktrees", () =>
    input.runner.run(["git", "worktree", "list", "--porcelain"], {
      cwd: input.repoRoot,
      label: "list registered worktrees",
    }),
  );
  const recorded = new Set(Array.from(input.recordedWorktreePaths, (item) => path.resolve(item)));
  const branchPrefix = `refs/heads/${input.config.git.branchPrefix}/`;
  const graceCutoff = Date.now() - input.config.staleAfterMs;
  const candidates: Array<CleanupCandidate & { modifiedAt: number }> = [];

  for (const worktree of parseWorktreeList(listed.stdout)) {
    const resolvedPath = path.resolve(worktree.path);
    if (
      recorded.has(resolvedPath) ||
      !isPathInside(resolvedPath, input.worktreeRoot) ||
      !worktree.branch?.startsWith(branchPrefix)
    ) {
      continue;
    }
    try {
      const stat = await fs.stat(resolvedPath);
      if (stat.mtimeMs > graceCutoff) {
        continue;
      }
      candidates.push({
        path: resolvedPath,
        branchName: worktree.branch.slice("refs/heads/".length),
        modifiedAt: stat.mtimeMs,
      });
    } catch {
      // Missing registered worktrees are left for Git's own prune mechanism.
    }
  }

  return candidates.sort((left, right) => left.modifiedAt - right.modifiedAt);
}

function parseWorktreeList(output: string): Array<{ path: string; branch?: string }> {
  const worktrees: Array<{ path: string; branch?: string }> = [];
  let current: { path: string; branch?: string } | undefined;
  for (const line of output.split("\n")) {
    if (line.startsWith("worktree ")) {
      if (current) {
        worktrees.push(current);
      }
      current = { path: line.slice("worktree ".length) };
    } else if (current && line.startsWith("branch ")) {
      current.branch = line.slice("branch ".length);
    } else if (current && line.length === 0) {
      worktrees.push(current);
      current = undefined;
    }
  }
  if (current) {
    worktrees.push(current);
  }
  return worktrees;
}

async function resolveSetupScript(
  config: ServiceConfig,
  workspace: WorkspaceResult,
): Promise<{ path: string; inlineScript?: string } | undefined> {
  if (config.git.setupScript) {
    return {
      path: resolveConfiguredPath(config.git.setupScript, workspace.repoPath ?? workspace.worktreePath ?? config.cwd),
    };
  }

  const environmentPath = path.join(workspace.worktreePath ?? config.cwd, ".codex", "environments", "environment.toml");
  if (!(await pathExists(environmentPath))) {
    return undefined;
  }
  const parsed = parseToml(await fs.readFile(environmentPath, "utf8")) as Record<string, unknown>;
  const setup = section(parsed.setup);
  const script = typeof setup.script === "string" ? setup.script : "";
  if (!script) {
    return undefined;
  }
  return { path: "-", inlineScript: script };
}

function logsFor(result: ProcessResult): string {
  return [`--- setup stdout ---\n${result.stdout}`, `--- setup stderr ---\n${result.stderr}`].join("\n");
}

function resolveConfiguredPath(input: string, base: string): string {
  if (input.startsWith("~")) {
    return path.join(process.env.HOME ?? "", input.slice(1));
  }
  return path.isAbsolute(input) ? input : path.resolve(base, input);
}

export function slugify(input: string): string {
  const slug = input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return slug || "run";
}

function shortId(): string {
  return crypto
    .randomUUID()
    .replace(/[^a-zA-Z0-9]/g, "")
    .slice(0, 8);
}

function isPathInside(candidate: string, parent: string): boolean {
  const relative = path.relative(path.resolve(parent), path.resolve(candidate));
  return Boolean(relative) && !relative.startsWith("..") && !path.isAbsolute(relative);
}

async function pathExists(input: string): Promise<boolean> {
  try {
    await fs.stat(input);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return false;
    }
    throw error;
  }
}

function isMissingWorktreeMetadataError(error: unknown): boolean {
  let current: unknown = error;
  const seen = new Set<unknown>();
  while (current && !seen.has(current)) {
    seen.add(current);
    if (typeof current !== "object") {
      return /\.git.*does not exist|not a working tree/i.test(String(current));
    }
    const record = current as Record<string, unknown>;
    const diagnostics = [record.message, record.stderr].filter((value): value is string => typeof value === "string");
    if (diagnostics.some((value) => /\.git.*does not exist|not a working tree/i.test(value))) {
      return true;
    }
    current = record.cause;
  }
  return false;
}

function section(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function workspacePhase<T>(
  config: ServiceConfig,
  phase: string,
  operation: () => Promise<T>,
  retries = config.preflightRetries,
): Promise<T> {
  return runPreflightPhase(phase, operation, {
    retries,
    delayMs: config.preflightRetryDelayMs,
    onRetry: (error, attempt, maxAttempts) => {
      console.warn(
        `Preflight phase "${phase}" failed on attempt ${attempt}/${maxAttempts}; retrying: ${errorMessage(error)}`,
      );
    },
  });
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function observedOutput(observe?: ExecutionObserver): {
  onStdoutLine: OutputLineHandler;
  onStderrLine: OutputLineHandler;
} {
  return {
    onStdoutLine: (line) => observe?.({ source: "setup", kind: "stdout", text: line }),
    onStderrLine: (line) => observe?.({ source: "setup", kind: "stderr", text: line }),
  };
}
function observedRunner(observe?: ExecutionObserver): WorkspaceCommandRunner {
  return {
    run: (command, options) => runCommandOrThrow(command, { ...options, ...observedOutput(observe) }),
  };
}
