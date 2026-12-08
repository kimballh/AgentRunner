import { redactSecrets } from "./redact.js";
import { AttemptRecorder } from "./recorder.js";
import { CompletionSpool, createCompletionReceipt, defaultSpoolDirectory, persistCompletion } from "./completion.js";
import type { CompletionReceipt } from "./completion.js";
import type { ExecutionObserver } from "./types.js";
import { randomUUID } from "node:crypto";
import { startDashboard, type DashboardServer } from "./dashboard.js";
import { runAgent } from "./executors/index.js";
import { runT3, T3RunError } from "./executors/t3.js";
import { T3Auth } from "./t3/auth.js";
import { connectT3, t3Reachable } from "./t3/client.js";
import { runPreflightPhase } from "./preflight.js";
import { AgentRunStore, type CancellationRequestResult, type RetryRequestOutcome } from "./store.js";
import type {
  AgentProvider,
  ClaimedRun,
  ExecutionResult,
  ServiceConfig,
  WorkerStats,
  WorkspaceResult,
} from "./types.js";
import { prepareReusedWorkspace, prepareWorkspace, runWorkspaceSetup, WorkspaceSetupError } from "./workspace.js";

export class AgentRunnerService {
  private readonly store: AgentRunStore;
  private readonly completionSpool: CompletionSpool;
  private readonly pendingCompletions = new Map<string, {
    runId: number;
    attemptNumber: number;
    workerId: string;
    result?: ExecutionResult;
    receipt?: CompletionReceipt;
    ready: boolean;
  }>();
  private completionRetry?: Promise<void>;
  private nextCompletionRetryAt = 0;
  private readonly workerIdPrefix = `agentrunner-${process.pid}-${randomUUID().slice(0, 8)}`;
  private readonly providerActive: Record<AgentProvider, number> = {
    codex: 0,
    claude: 0,
  };
  private readonly providerWaiters: Record<AgentProvider, Array<() => void>> = {
    codex: [],
    claude: [],
  };
  private active = 0;
  private queued = 0;
  private stopping = false;
  private dashboard?: DashboardServer;
  private pollTimer?: NodeJS.Timeout;
  private workers: Promise<void>[] = [];
  private readonly sleepers = new Set<() => void>();
  private stopPromise?: Promise<void>;
  private readonly activeRuns = new Map<number, { workerId: string; controller: AbortController }>();
  private readonly t3Auth: T3Auth;
  private t3Down = false;

  constructor(private readonly config: ServiceConfig) {
    this.store = new AgentRunStore(config);
    this.t3Auth = new T3Auth(config.t3);
    this.completionSpool = new CompletionSpool(defaultSpoolDirectory(config));
  }

  async start(): Promise<void> {
    await this.store.queue.validate();
    await this.recoverCompletions();
    await this.store.recoverStaleRuns();
    this.dashboard = await startDashboard({
      config: this.config,
      store: this.store,
      stats: () => this.stats(),
      cancelRun: (id) => this.cancelRun(id),
      retryRun: (id) => this.retryRun(id),
    });
    console.log(`AgentRunner dashboard: ${this.dashboard.url}`);

    for (const provider of this.enabledProviders()) {
      for (let index = 0; index < this.config.numWorkers; index++) {
        const workerId = `${this.workerIdPrefix}-${provider}-${index + 1}`;
        this.workers.push(
          this.workerLoop(workerId, provider).catch((error) => {
            if (!this.stopping) {
              console.error(`Worker ${workerId} stopped unexpectedly: ${errorMessage(error)}`);
            }
          }),
        );
      }
    }
    this.pollTimer = setInterval(
      () => {
        void this.refreshQueued();
        if (this.pendingCompletions.size && Date.now() >= this.nextCompletionRetryAt) {
          void this.flushCompletions();
        }
      },
      Math.min(this.config.pollFrequencyMs, 10_000),
    );
    await this.refreshQueued();
  }

  async stop(): Promise<void> {
    this.stopPromise ??= this.shutdown();
    return this.stopPromise;
  }
  private async shutdown(): Promise<void> {
    this.stopping = true;
    if (this.pollTimer) clearInterval(this.pollTimer);
    for (const wake of this.sleepers) wake();
    for (const active of this.activeRuns.values()) active.controller.abort(new Error("runner shutdown"));
    await Promise.allSettled(this.workers);
    await this.completionRetry;
    await this.dashboard?.close();
    await this.store.close();
  }

  stats(): WorkerStats {
    const maxWorkers = this.config.numWorkers * this.enabledProviders().length;
    return {
      active: this.active,
      queued: this.queued,
      maxWorkers,
      availableWorkers: this.pendingCompletions.size ? 0 : Math.max(0, maxWorkers - this.active),
    };
  }

  private enabledProviders(): AgentProvider[] {
    return this.config.agentProvider === "both" ? ["codex", "claude"] : [this.config.agentProvider];
  }

  private async refreshQueued(): Promise<void> {
    this.queued = await this.store.countQueued().catch(() => this.queued);
  }

  private async workerLoop(workerId: string, provider: AgentProvider): Promise<void> {
    while (!this.stopping) {
      // Bound retained output and database pressure while a completion cannot be
      // acknowledged. Only the completion path may make progress for these runs.
      if (this.pendingCompletions.size) {
        await this.sleep(this.config.pollFrequencyMs);
        continue;
      }
      if (this.config.executor === "t3" && !(await this.t3Available())) {
        await this.sleep(this.config.pollFrequencyMs);
        continue;
      }
      let claimed;
      try {
        claimed = await this.store.claimNext(workerId, this.config.agentProvider === "both" ? provider : undefined);
      } catch (error) {
        this.logWorkerError(workerId, "claiming next run", error);
        await this.sleep(this.config.pollFrequencyMs);
        continue;
      }

      if (!claimed) {
        await this.sleep(this.config.pollFrequencyMs);
        continue;
      }

      const controller = new AbortController();
      this.activeRuns.set(claimed.row.id, { workerId, controller });
      if (this.stopping) controller.abort(new Error("runner shutdown"));
      const recorder = new AttemptRecorder(
        this.store.queue,
        claimed.row.id,
        claimed.row.attempts!,
        workerId,
        (error) => controller.abort(error),
        this.config.outputMaxBytes,
      );
      recorder.phase("workspace");
      void this.store
        .isCancellationRequested(claimed.row.id, workerId)
        .then((cancelRequested) => {
          if (cancelRequested) {
            controller.abort();
          }
        })
        .catch((error) => this.logWorkerError(workerId, `checking cancellation for run ${claimed.row.id}`, error));
      this.active++;
      await this.refreshQueued();
      const heartbeat = setInterval(
        () => {
          void this.store
            .heartbeat(claimed.row.id, workerId, claimed.row.attempts ?? 1)
            .then((cancelRequested) => {
              if (cancelRequested) {
                controller.abort();
              }
            })
            .catch((error) => this.logWorkerError(workerId, `heartbeating run ${claimed.row.id}`, error));
        },
        Math.min(30_000, Math.max(5_000, Math.floor(this.config.staleAfterMs / 3))),
      );

      const cancellationPoll = setInterval(() => {
        void this.store
          .isCancellationRequested(claimed.row.id, workerId)
          .then((requested) => {
            if (requested) controller.abort(new Error("cancelled by user"));
          })
          .catch((error) => this.logWorkerError(workerId, "polling cancellation", error));
      }, 1000);
      let workspace: WorkspaceResult | undefined;
      let executionResult: ExecutionResult | undefined;
      try {
        if (this.config.executor === "t3") {
          recorder.phase("executing");
          executionResult = await this.executeT3(claimed, workerId, controller.signal, recorder.observe);
          await this.finishExecution(claimed, workerId, executionResult, recorder, controller.signal);
          continue;
        }
        const reuseRequested = Boolean(
          claimed.row.session_id && claimed.row.reused_from_run_id && claimed.row.worktree_path,
        );
        if (reuseRequested) {
          try {
            workspace = await prepareReusedWorkspace({
              config: this.config,
              run: claimed.row,
              signal: controller.signal,
              observe: recorder.observe,
            });
            await this.preflightPhase(workerId, claimed.row.id, "persist reused workspace metadata (database)", () =>
              this.store.recordWorkspace(claimed.row.id, workerId, workspace!),
            );
          } catch (error) {
            if (controller.signal.aborted) {
              throw error;
            }
            recorder.observe({ source: "lifecycle", kind: "resume_fallback", text: errorMessage(error) });
            claimed.row = await this.preflightPhase(
              workerId,
              claimed.row.id,
              "record session reuse fallback (database)",
              () =>
                this.store.abandonSessionReuse(
                  claimed.row.id,
                  workerId,
                  claimed.requested,
                  claimed.requestedBaseBranch,
                  `reusable workspace unavailable: ${errorMessage(error)}`,
                ),
            );
            claimed.resolved = claimed.requested;
          }
        }

        workspace ??= await this.prepareFreshWorkspace(claimed, workerId, controller.signal, recorder.observe);
        const initialCwd = workspace.cwd;

        recorder.phase("executing");
        await this.recordExecutionStarted(claimed, workerId);
        let result = await this.withProviderSlot(claimed.resolved.provider, () =>
          runAgent({
            prompt: claimed.row.prompt,
            cwd: initialCwd,
            resolved: claimed.resolved,
            config: this.config,
            sessionId: claimed.row.reused_from_run_id ? (claimed.row.session_id ?? undefined) : undefined,
            signal: controller.signal,
            observe: recorder.observe,
          }),
        );
        if (!controller.signal.aborted && result.resumeUnavailable && claimed.row.reused_from_run_id) {
          recorder.observe({
            source: "lifecycle",
            kind: "resume_fallback",
            text: "provider could not resume retained session",
          });
          recorder.phase("workspace");
          claimed.row = await this.preflightPhase(
            workerId,
            claimed.row.id,
            "record missing session fallback (database)",
            () =>
              this.store.abandonSessionReuse(
                claimed.row.id,
                workerId,
                claimed.requested,
                claimed.requestedBaseBranch,
                "provider could not resume the retained session",
              ),
          );
          claimed.resolved = claimed.requested;
          workspace = await this.prepareFreshWorkspace(claimed, workerId, controller.signal, recorder.observe);
          const fallbackCwd = workspace.cwd;
          recorder.phase("executing");
          await this.recordExecutionStarted(claimed, workerId);
          result = await this.withProviderSlot(claimed.resolved.provider, () =>
            runAgent({
              prompt: claimed.row.prompt,
              cwd: fallbackCwd,
              resolved: claimed.resolved,
              config: this.config,
              signal: controller.signal,
              observe: recorder.observe,
            }),
          );
        }
        executionResult = result;
        result.workspace = workspace;
        if (workspace.setupLogs) {
          result.logs = `${workspace.setupLogs}\n${result.logs}`;
        }
        if (workspace.reuseLogs) {
          result.logs = `--- session reuse workspace refresh ---\n${workspace.reuseLogs}\n${result.logs}`;
        }
        await this.finishExecution(claimed, workerId, result, recorder, controller.signal);
      } catch (error) {
        if (executionResult?.exitCode === 0) {
          // An executor outcome is not a database outcome. In particular, never
          // replace a successful result with a setup-only failure or requeue it.
          this.logWorkerError(workerId, "saving successful execution", error);
          executionResult.outputComplete ??= await recorder.finish();
          await this.retainSuccessfulCompletion(claimed, workerId, executionResult);
          await this.flushCompletions();
          continue;
        }
        recorder.phase("finalizing");
        const t3Failure = error instanceof T3RunError ? error : undefined;
        const result =
          t3Failure?.result ?? (workspace ? failureResultForWorkspace(workspace) : { exitCode: 1, logs: "" });
        result.outputComplete = await recorder.finish();
        await this.preflightPhase(workerId, claimed.row.id, "persist run failure (database)", () =>
          this.finalizeError(claimed, workerId, error, result, t3Failure?.retryable ?? true),
        ).catch((markError) => {
          this.logWorkerError(workerId, `marking run ${claimed.row.id} failed`, markError);
        });
      } finally {
        clearInterval(heartbeat);
        clearInterval(cancellationPoll);
        await recorder.finish();
        if (this.activeRuns.get(claimed.row.id)?.controller === controller) {
          this.activeRuns.delete(claimed.row.id);
        }
        this.active--;
        await this.refreshQueued();
      }
    }
  }

  private async finishExecution(
    claimed: ClaimedRun,
    workerId: string,
    result: ExecutionResult,
    recorder: AttemptRecorder,
    signal: AbortSignal,
  ): Promise<void> {
    recorder.observe({
      source: "lifecycle",
      kind: "result",
      data: {
        exit_code: result.exitCode,
        session_id: result.sessionId,
        last_message: result.lastMessage?.slice(0, 1024),
      },
    });
    recorder.phase("finalizing");
    if (result.exitCode === 0) {
      // Save full output before waiting on any journal or another worker's
      // completion transaction. The marker lets storage verify drain state.
      result.outputComplete = false;
      result.journalEndSequence = recorder.sequenceNumber;
      await this.retainSuccessfulCompletion(claimed, workerId, result, false);
      await recorder.finish();
      if (recorder.error) this.logWorkerError(workerId, "flushing successful execution output", recorder.error);
      const pending = this.pendingCompletions.get(`${claimed.row.id}:${claimed.row.attempts ?? 1}`);
      if (pending) pending.ready = true;
      await this.flushCompletions();
      return;
    }
    result.outputComplete = await recorder.finish();
    if (recorder.error) throw recorder.error;
    await this.finalizeResult(claimed, workerId, result, signal);
  }

  /** Runs a claimed row as a T3 Code thread; T3 owns the worktree and the transcript. */
  private async executeT3(
    claimed: ClaimedRun,
    workerId: string,
    signal: AbortSignal,
    observe: ExecutionObserver,
  ): Promise<ExecutionResult> {
    if (claimed.row.session_id && claimed.row.reused_from_run_id) {
      claimed.row = await this.preflightPhase(workerId, claimed.row.id, "decline session reuse (database)", () =>
        this.store.abandonSessionReuse(
          claimed.row.id,
          workerId,
          claimed.requested,
          claimed.requestedBaseBranch,
          "the t3 executor does not resume CLI sessions",
        ),
      );
      claimed.resolved = claimed.requested;
    }
    await this.recordExecutionStarted(claimed, workerId);
    const tools = await this.preflightPhase(workerId, claimed.row.id, "connect to T3 Code", () =>
      connectT3(this.config.t3, this.t3Auth),
    );
    try {
      return await this.withProviderSlot(claimed.resolved.provider, () =>
        runT3({
          row: claimed.row,
          resolved: claimed.resolved,
          requestedBaseBranch: claimed.requestedBaseBranch,
          config: this.config,
          tools,
          signal,
          observe,
          recordThread: (threadId, link) =>
            this.preflightPhase(workerId, claimed.row.id, "persist T3 thread (database)", () =>
              this.store.recordT3Thread(claimed.row.id, workerId, threadId, link),
            ),
        }),
      );
    } finally {
      await tools.close().catch(() => undefined);
    }
  }

  private async t3Available(): Promise<boolean> {
    const reachable = await t3Reachable(this.config.t3);
    if (reachable === this.t3Down) {
      console.warn(reachable ? "T3 Code is reachable again; resuming claims" : "T3 Code is not reachable; holding claims");
    }
    this.t3Down = !reachable;
    return reachable;
  }

  private async recordExecutionStarted(claimed: ClaimedRun, workerId: string): Promise<void> {
    const started = await this.preflightPhase(workerId, claimed.row.id, "persist execution start (database)", () =>
      this.store.markExecutionStarted(claimed.row.id, workerId, claimed.row.attempts ?? 1),
    );
    if (!started) throw new Error("Worker no longer owns the execution attempt");
  }

  private async retainSuccessfulCompletion(claimed: ClaimedRun, workerId: string, result: ExecutionResult, ready = true): Promise<void> {
    const attemptNumber = claimed.row.attempts ?? 1;
    const key = `${claimed.row.id}:${attemptNumber}`;
    // Retain the original result even if local disk persistence itself fails.
    let pending = this.pendingCompletions.get(key);
    if (!pending) {
      pending = { runId: claimed.row.id, attemptNumber, workerId, result, ready };
      this.pendingCompletions.set(key, pending);
    }
    try {
      pending.receipt ??= createCompletionReceipt(pending.runId, attemptNumber, workerId, result);
      await this.completionSpool.put(pending.receipt);
    } catch (error) {
      this.logWorkerError(workerId, `spooling successful completion ${claimed.row.id}; result retained in memory`, error);
    }
  }

  private async recoverCompletions(): Promise<void> {
    for (const receipt of await this.completionSpool.list()) {
      const key = `${receipt.runId}:${receipt.attemptNumber}`;
      const existing = this.pendingCompletions.get(key);
      if (existing && existing.receipt?.digest !== receipt.digest) {
        throw new Error("Conflicting successful completion receipts prevent worker startup; evidence retained");
      }
      this.pendingCompletions.set(key, {
        runId: receipt.runId, attemptNumber: receipt.attemptNumber, workerId: receipt.workerId, receipt, ready: true,
      });
    }
    await this.flushCompletions();
    if (this.pendingCompletions.size) {
      throw new Error("Unresolved successful completions prevent worker startup; retained receipts require reconciliation");
    }
  }

  private flushCompletions(): Promise<void> {
    if (this.completionRetry) return this.completionRetry;
    this.nextCompletionRetryAt = Date.now() + Math.max(1000, this.config.pollFrequencyMs);
    this.completionRetry = (async () => {
      for (const [key, pending] of this.pendingCompletions) {
        if (!pending.ready) continue;
        try {
          pending.receipt ??= createCompletionReceipt(pending.runId, pending.attemptNumber, pending.workerId, pending.result!);
          await this.completionSpool.put(pending.receipt);
          const outcome = await persistCompletion(this.store, pending.receipt, {
            maxAttempts: 3,
            delayMs: 100,
            onRetry: (error, attempt, maxAttempts) =>
              this.logWorkerError(pending.workerId, `persisting completion ${pending.runId} (${attempt}/${maxAttempts})`, error),
          });
          if (outcome === "stale") throw new Error("Completion conflicts with the current attempt or receipt; evidence retained");
          await this.completionSpool.remove(pending.receipt);
          this.pendingCompletions.delete(key);
        } catch (error) {
          this.logWorkerError(pending.workerId, `retaining pending completion ${pending.runId}`, error);
        }
      }
    })().finally(() => { this.completionRetry = undefined; });
    return this.completionRetry;
  }

  private async prepareFreshWorkspace(
    claimed: ClaimedRun,
    workerId: string,
    signal: AbortSignal,
    observe: ExecutionObserver,
  ): Promise<WorkspaceResult> {
    const cleanupEnabled = this.config.git.maxWorktrees > 0;
    const workspace = await prepareWorkspace({
      config: this.config,
      run: claimed.row,
      completedRuns: [],
      loadCleanupState: cleanupEnabled
        ? async () => {
            const completedRuns = await this.preflightPhase(
              workerId,
              claimed.row.id,
              "load cleanup candidates (database)",
              () => this.store.completedRunsOldestFirst(),
            );
            const recordedWorktreePaths = await this.preflightPhase(
              workerId,
              claimed.row.id,
              "load recorded worktree paths (database)",
              () => this.store.recordedWorktreePaths(),
            );
            return { completedRuns, recordedWorktreePaths };
          }
        : undefined,
      withCleanupLock: cleanupEnabled
        ? (repoRoot, operation) =>
            this.preflightPhase(workerId, claimed.row.id, "acquire worktree cleanup lock (database)", () =>
              this.store.withWorktreeCleanupLock(repoRoot, operation),
            )
        : undefined,
      onWorktreeRemoved: (id, note) =>
        this.preflightPhase(workerId, claimed.row.id, "persist worktree cleanup (database)", () =>
          this.store.markWorktreeRemoved(id, note),
        ),
      signal,
      observe,
    });
    await this.preflightPhase(workerId, claimed.row.id, "persist workspace metadata (database)", () =>
      this.store.recordWorkspace(claimed.row.id, workerId, workspace),
    );

    try {
      observe({ source: "lifecycle", kind: "phase", text: "setup" });
      const setupLogs = await this.preflightPhase(workerId, claimed.row.id, "workspace setup", () =>
        runWorkspaceSetup(this.config, workspace, signal, observe),
      );
      if (setupLogs) {
        workspace.setupLogs = setupLogs;
        await this.preflightPhase(workerId, claimed.row.id, "persist workspace setup logs (database)", () =>
          this.store.recordWorkspace(claimed.row.id, workerId, workspace),
        );
      }
    } catch (error) {
      const setupError = findWorkspaceSetupError(error);
      if (setupError) {
        workspace.setupLogs = setupError.setupLogs;
        await this.preflightPhase(workerId, claimed.row.id, "persist failed workspace setup logs (database)", () =>
          this.store.recordWorkspace(claimed.row.id, workerId, workspace),
        );
      }
      throw error;
    }
    return workspace;
  }

  private async cancelRun(id: number): Promise<CancellationRequestResult["outcome"]> {
    const result = await this.store.requestCancellation(id);
    if (result.outcome === "requested") {
      const active = this.activeRuns.get(id);
      if (active && active.workerId === result.lockedBy) {
        active.controller.abort();
      }
    }
    return result.outcome;
  }

  private async retryRun(id: number): Promise<RetryRequestOutcome> {
    const outcome = await this.store.retryFailedRun(id);
    if (outcome === "queued") {
      await this.refreshQueued();
    }
    return outcome;
  }

  private async finalizeResult(
    claimed: ClaimedRun,
    workerId: string,
    result: ExecutionResult,
    signal: AbortSignal,
  ): Promise<void> {
    if (await this.cancellationRequested(claimed.row.id, workerId)) {
      await this.store.markCancelled(claimed.row.id, workerId, result, claimed.row.attempts ?? 1);
      return;
    }

    if (signal.aborted) {
      await this.store.markFailed(
        claimed.row.id,
        workerId,
        claimed.row,
        signal.reason ?? new Error("execution interrupted"),
        { ...result, exitCode: 1 },
      );
      return;
    }
    const finalized =
      result.exitCode === 0
        ? await this.store.markSucceeded(claimed.row.id, workerId, result, claimed.row.attempts ?? 1)
        : await this.store.markFailed(
            claimed.row.id,
            workerId,
            claimed.row,
            { message: `agent exited with code ${result.exitCode}` },
            result,
          );
    if (!finalized && (await this.store.isCancellationRequested(claimed.row.id, workerId))) {
      await this.store.markCancelled(claimed.row.id, workerId, result, claimed.row.attempts ?? 1);
    }
  }

  private async finalizeError(
    claimed: ClaimedRun,
    workerId: string,
    error: unknown,
    result: ExecutionResult | undefined,
    retryable: boolean,
  ): Promise<void> {
    if (await this.cancellationRequested(claimed.row.id, workerId)) {
      await this.store.markCancelled(claimed.row.id, workerId, result, claimed.row.attempts ?? 1);
      return;
    }

    const finalized = await this.store.markFailed(claimed.row.id, workerId, claimed.row, error, result, { retryable });
    if (!finalized && (await this.store.isCancellationRequested(claimed.row.id, workerId))) {
      await this.store.markCancelled(claimed.row.id, workerId, result, claimed.row.attempts ?? 1);
    }
  }

  private async cancellationRequested(id: number, workerId: string): Promise<boolean> {
    return this.store.isCancellationRequested(id, workerId);
  }

  private logWorkerError(workerId: string, action: string, error: unknown): void {
    console.warn(`Worker ${workerId} error while ${action}: ${errorMessage(error)}`);
  }

  private async withProviderSlot<T>(provider: AgentProvider, operation: () => Promise<T>): Promise<T> {
    await this.acquireProviderSlot(provider);
    try {
      return await operation();
    } finally {
      this.releaseProviderSlot(provider);
    }
  }

  private async acquireProviderSlot(provider: AgentProvider): Promise<void> {
    if (this.providerActive[provider] < this.config.numWorkers) {
      this.providerActive[provider]++;
      return;
    }
    await new Promise<void>((resolve) => this.providerWaiters[provider].push(resolve));
  }

  private releaseProviderSlot(provider: AgentProvider): void {
    const next = this.providerWaiters[provider].shift();
    if (next) {
      next();
      return;
    }
    this.providerActive[provider]--;
  }

  private preflightPhase<T>(workerId: string, runId: number, phase: string, operation: () => Promise<T>): Promise<T> {
    return runPreflightPhase(phase, operation, {
      retries: this.config.preflightRetries,
      delayMs: this.config.preflightRetryDelayMs,
      onRetry: (error, attempt, maxAttempts) => {
        this.logWorkerError(
          workerId,
          `running preflight phase "${phase}" for run ${runId}; retrying after attempt ${attempt}/${maxAttempts}`,
          error,
        );
      },
    });
  }

  private sleep(ms: number): Promise<void> {
    if (this.stopping) return Promise.resolve();
    return new Promise((resolve) => {
      const wake = (): void => {
        clearTimeout(timer);
        this.sleepers.delete(wake);
        resolve();
      };
      const timer = setTimeout(wake, ms);
      this.sleepers.add(wake);
    });
  }
}

function failureResultForWorkspace(workspace: WorkspaceResult): ExecutionResult {
  return {
    exitCode: 1,
    logs: workspace.setupLogs ?? "",
    workspace,
  };
}

function errorMessage(error: unknown): string {
  return redactSecrets(error instanceof Error ? error.message : String(error));
}

function findWorkspaceSetupError(error: unknown): WorkspaceSetupError | undefined {
  let current: unknown = error;
  const seen = new Set<unknown>();
  while (current && !seen.has(current)) {
    if (current instanceof WorkspaceSetupError) {
      return current;
    }
    seen.add(current);
    current = current instanceof Error ? current.cause : undefined;
  }
  return undefined;
}
