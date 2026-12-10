import { Pool, type PoolClient } from "pg";
import { QueueApi, finishedAttemptColumns, type FinishedAttemptRow } from "./queue-api.js";
import type { CompletionOutcome, CompletionReceipt } from "./completion.js";
import { redactValue, redactSecrets } from "./redact.js";
import { parseAgentMode, parseAgentProvider, parseRunWorkspaceMode } from "./config.js";
import { qualifiedTable } from "./sql.js";
import { resolveRunConfig } from "./selection.js";
import type {
  AgentRunRow,
  AgentProvider,
  ClaimedRun,
  CompletedRunForCleanup,
  ExecutionResult,
  RunWorkspaceMode,
  RunListItem,
  ServiceConfig,
  WorkspaceResult,
} from "./types.js";

export interface RunListCursor {
  createdAt: string;
  id: number;
}

export interface RunListOptions {
  limit?: number;
  before?: RunListCursor;
  after?: RunListCursor;
}

export interface RunListPage {
  runs: RunListItem[];
  hasMore: boolean;
}

export type CancellationRequestResult =
  | { outcome: "requested"; lockedBy: string | null }
  | { outcome: "not-running" }
  | { outcome: "not-found" };

export type RetryRequestOutcome = "queued" | "not-failed" | "not-found";

export class AgentRunStore {
  private readonly pool: Pool;
  private readonly table: string;
  readonly queue: QueueApi;
  private readonly localCleanupLocks = new Map<string, Promise<void>>();

  constructor(private readonly config: ServiceConfig) {
    this.pool = new Pool({
      connectionString: config.databaseUrl,
      connectionTimeoutMillis: 5000,
      query_timeout: 20000,
    });
    this.pool.on("error", (error) => {
      console.warn(`Database connection error on idle client: ${errorMessage(error)}`);
    });
    this.table = qualifiedTable(config);
    this.queue = new QueueApi(this.pool, config);
  }

  async close(): Promise<void> {
    await this.pool.end();
  }

  async query<T = unknown>(sql: string, params: unknown[] = []): Promise<T[]> {
    const result = await this.pool.query(sql, params);
    return result.rows as T[];
  }

  async setup(): Promise<void> {
    const { migrationSql } = await import("./sql.js");
    // Migrations can build indexes over an existing queue; they have no runtime query deadline.
    const setupPool = new Pool({
      connectionString: this.config.databaseUrl,
      connectionTimeoutMillis: 5000,
    });
    try {
      await setupPool.query(migrationSql(this.config));
    } finally {
      await setupPool.end();
    }
  }

  async dropTable(): Promise<void> {
    const { dropTableSql } = await import("./sql.js");
    await this.pool.query(dropTableSql(this.config));
  }

  async countQueued(): Promise<number> {
    const result = await this.pool.query<{ count: string }>(
      `SELECT COUNT(*) AS count FROM ${this.table} WHERE status IN ('queued', 'retry')`,
    );
    return Number(result.rows[0]?.count ?? 0);
  }

  async listRuns(options: RunListOptions = {}): Promise<RunListPage> {
    const limit = options.limit ?? 25;
    const cursor = options.before ?? options.after;
    const comparison = options.before ? "<" : options.after ? ">" : undefined;
    const order = options.after ? "ASC" : "DESC";
    const params: unknown[] = [limit + 1];
    let where = "";
    if (comparison && cursor) {
      params.push(cursor.createdAt, cursor.id);
      where = `WHERE (created_at, id) ${comparison} (($2::text)::timestamp, $3::integer)`;
    }

    const result = await this.pool.query<RunListItem>(
      `SELECT id,
              status,
              uid,
              created_at,
              to_char(created_at, 'YYYY-MM-DD"T"HH24:MI:SS.US') AS created_at_cursor,
              finished_at,
              link,
              last_message,
              attempts,
              priority,
              model_name,
              reasoning_effort,
              agent_provider,
              agent_mode,
              num_retries,
              started_at,
              updated_at,
              repo_path,
              worktree_path,
              workspace_mode,
              branch_name,
              base_branch,
              cleanup_note,
              reuse_session,
              session_id,
              reused_from_run_id,
              reuse_fallback_reason,
              cancel_requested_at,
              error IS NOT NULL AS has_error,
              logs IS NOT NULL AND logs <> '' AS has_logs,
              setup_logs IS NOT NULL AND setup_logs <> '' AS has_setup_logs,
              conversation IS NOT NULL AS has_conversation
       FROM ${this.table}
       ${where}
       ORDER BY created_at ${order}, id ${order}
       LIMIT $1`,
      params,
    );
    const hasMore = result.rows.length > limit;
    const runs = result.rows.slice(0, limit);
    return { runs: options.after ? runs.reverse() : runs, hasMore };
  }

  async getRun(id: number): Promise<AgentRunRow | undefined> {
    const result = await this.pool.query<AgentRunRow>(`SELECT * FROM ${this.table} WHERE id = $1`, [id]);
    return result.rows[0];
  }

  async completedRunsOldestFirst(): Promise<CompletedRunForCleanup[]> {
    const result = await this.pool.query<CompletedRunForCleanup>(
      `SELECT id, worktree_path, branch_name, status
       FROM (
         SELECT DISTINCT ON (worktree_path)
                id,
                worktree_path,
                branch_name,
                status,
                COALESCE(finished_at, updated_at, created_at) AS completed_at
         FROM ${this.table} AS completed
         WHERE completed.worktree_path IS NOT NULL
           AND completed.worktree_removed_at IS NULL
           AND completed.status IN ('succeeded', 'failed', 'cancelled')
           AND NOT EXISTS (
             SELECT 1
             FROM ${this.table} AS active
             WHERE active.worktree_path = completed.worktree_path
               AND active.status IN ('queued', 'retry', 'running', 'completion_pending')
           )
         ORDER BY worktree_path, COALESCE(finished_at, updated_at, created_at) DESC, id DESC
       ) AS latest_per_worktree
       ORDER BY completed_at ASC, id ASC`,
    );
    return result.rows;
  }

  async recordedWorktreePaths(): Promise<string[]> {
    const result = await this.pool.query<{ worktree_path: string }>(
      `SELECT DISTINCT worktree_path
       FROM ${this.table}
       WHERE worktree_path IS NOT NULL
         AND worktree_removed_at IS NULL`,
    );
    return result.rows.map((row) => row.worktree_path);
  }

  async withWorktreeCleanupLock<T>(repoRoot: string, operation: () => Promise<T>): Promise<T> {
    const lockName = worktreeCleanupLockName(repoRoot);
    return this.withLocalCleanupLock(lockName, async () => {
      const client = await this.pool.connect();
      try {
        await client.query("BEGIN");
        await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0::bigint))", [lockName]);
        const result = await operation();
        await client.query("COMMIT");
        return result;
      } catch (error) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    });
  }

  async markWorktreeRemoved(id: number, note: string): Promise<void> {
    await this.pool.query(
      `UPDATE ${this.table}
       SET worktree_removed_at = COALESCE(worktree_removed_at, NOW()),
           cleanup_note = COALESCE(cleanup_note, $2),
           updated_at = NOW()
       WHERE worktree_path = (SELECT worktree_path FROM ${this.table} WHERE id = $1)
         AND worktree_removed_at IS NULL`,
      [id, sanitizePostgresText(note)],
    );
  }

  async recoverStaleRuns(): Promise<number> {
    const result = await this.pool.query(
      `WITH stale AS (SELECT r.id,r.heartbeat_at AS observed_heartbeat,
         EXISTS (SELECT 1 FROM ${this.queue.attempts} a WHERE a.run_id=r.id AND a.attempt_number=r.attempts
           AND (a.metadata->>'execution_started'='true' OR a.phase IN ('executing','finalizing'))) OR
         EXISTS (SELECT 1 FROM ${this.queue.events} e WHERE e.run_id=r.id AND e.attempt_number=r.attempts
           AND e.source='lifecycle' AND e.kind='result') AS execution_started
       FROM ${this.table} r WHERE r.status='running' AND r.heartbeat_at IS NOT NULL
         AND r.heartbeat_at < NOW() - ($1::text)::interval),
       recovered AS (UPDATE ${this.table} target
       SET status = CASE
             WHEN stale.execution_started THEN 'completion_pending'
             WHEN target.cancel_requested_at IS NOT NULL THEN 'cancelled'
             WHEN COALESCE(target.attempts, 0) <= COALESCE(target.num_retries, 0) THEN 'retry'
             ELSE 'failed'
           END,
           finished_at = CASE
             WHEN stale.execution_started OR (target.cancel_requested_at IS NULL AND COALESCE(target.attempts, 0) <= COALESCE(target.num_retries, 0)) THEN target.finished_at
             ELSE COALESCE(target.finished_at, NOW())
           END,
           updated_at = NOW(),
           locked_by = CASE WHEN stale.execution_started THEN target.locked_by ELSE NULL END,
           locked_at = CASE WHEN stale.execution_started THEN target.locked_at ELSE NULL END,
           heartbeat_at = CASE WHEN stale.execution_started THEN target.heartbeat_at ELSE NULL END,
           error = CASE WHEN stale.execution_started THEN target.error
             ELSE COALESCE(target.error, CASE WHEN target.cancel_requested_at IS NOT NULL THEN $3::jsonb ELSE $2::jsonb END) END
       FROM stale WHERE target.id=stale.id AND target.status='running'
         AND target.heartbeat_at=stale.observed_heartbeat
         AND target.heartbeat_at < NOW() - ($1::text)::interval RETURNING target.id,target.attempts,target.status,target.error)
        , closed_attempts AS (UPDATE ${this.queue.attempts} a SET status=CASE WHEN r.status='retry' THEN 'failed' ELSE r.status END,
         phase='finished', finished_at=now(),error=r.error,output_complete=false
       FROM recovered r WHERE a.run_id=r.id AND a.attempt_number=r.attempts AND a.status='running' AND r.status<>'completion_pending'
       RETURNING a.run_id) SELECT count(*)::integer AS recovered_count FROM recovered`,
      [
        `${this.config.staleAfterMs} milliseconds`,
        stringifyPostgresJson({ message: "runner heartbeat expired" }),
        stringifyPostgresJson({ message: "cancelled by user" }),
      ],
    );
    return result.rows[0]?.recovered_count ?? 0;
  }

  async claimNext(workerId: string, provider?: AgentProvider): Promise<ClaimedRun | undefined> {
    const client = await this.pool.connect();
    let clientError: Error | undefined;
    const onClientError = (error: Error): void => {
      clientError = error;
      console.warn(`Database connection error on active client: ${errorMessage(error)}`);
    };

    client.on("error", onClientError);
    try {
      await client.query("BEGIN");
      const selected = await client.query<AgentRunRow>(
        `SELECT candidate.* FROM ${this.table} AS candidate
         WHERE candidate.status IN ('queued', 'retry')
           AND NOT EXISTS (SELECT 1 FROM ${this.table} active WHERE active.id<>candidate.id
             AND active.session_id=candidate.session_id AND active.status='completion_pending')
           AND NOT EXISTS (SELECT 1 FROM ${this.queue.attempts} a WHERE a.run_id=candidate.id AND a.attempt_number=candidate.attempts
             AND (a.exit_code=0 OR a.metadata ? 'completion_digest'))
           AND NOT EXISTS (SELECT 1 FROM ${this.queue.events} e WHERE e.run_id=candidate.id AND e.attempt_number=candidate.attempts
             AND e.source='lifecycle' AND e.kind='result' AND e.data->>'exit_code'='0')
           AND ($1::text IS NULL OR ${this.claimProviderExpression()} = $1)
         ORDER BY candidate.priority DESC, candidate.created_at ASC
         FOR UPDATE SKIP LOCKED
         LIMIT 1`,
        [provider ?? null],
      );
      const row = selected.rows[0];
      if (!row) {
        await client.query("COMMIT");
        return undefined;
      }

      let requested;
      let requestedBaseBranch: string | null | undefined;
      let workspaceMode: RunWorkspaceMode | undefined;
      try {
        requested = row.requested_agent_provider
          ? this.resolvePersistedRequestedConfig(row)
          : resolveRunConfig(row, this.config);
        requestedBaseBranch = row.requested_agent_provider ? row.requested_base_branch : row.base_branch;
        parseAgentProvider(requested.provider);
        parseAgentMode(requested.mode);
        workspaceMode = parseRunWorkspaceMode(row.workspace_mode);
      } catch (error) {
        await this.markInvalidClaim(client, row, error);
        await client.query("COMMIT");
        return undefined;
      }

      let reuseSource: AgentRunRow | undefined;
      let resolved = requested;
      let reuseFallbackReason: string | null = row.reuse_fallback_reason ?? null;
      if (row.session_id) {
        try {
          resolved = this.resolvePersistedSessionConfig(row);
        } catch (error) {
          await this.markInvalidClaim(client, row, error);
          await client.query("COMMIT");
          return undefined;
        }
      } else if (row.reuse_session && workspaceMode !== "cwd") {
        const reusableRepo = await client.query<{ repo_path: string }>(
          `SELECT prior.repo_path
           FROM ${this.table} AS prior
           WHERE prior.uid = $1
             AND prior.status = 'succeeded'
             AND prior.session_id IS NOT NULL
             AND prior.repo_path IS NOT NULL
             AND prior.worktree_path IS NOT NULL
             AND prior.worktree_removed_at IS NULL
             AND NOT EXISTS (
               SELECT 1
               FROM ${this.table} AS active
               WHERE active.session_id = prior.session_id
                 AND active.status IN ('queued', 'retry', 'running', 'completion_pending')
             )
           ORDER BY prior.finished_at DESC NULLS LAST, prior.id DESC
           LIMIT 1`,
          [row.uid],
        );
        const reusableRepoPath = reusableRepo.rows[0]?.repo_path;
        if (reusableRepoPath) {
          await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0::bigint))", [
            worktreeCleanupLockName(reusableRepoPath),
          ]);
        }
        const reusable = reusableRepoPath
          ? await client.query<AgentRunRow>(
              `SELECT prior.*
               FROM ${this.table} AS prior
               WHERE prior.uid = $1
                 AND prior.repo_path = $2
                 AND prior.status = 'succeeded'
                 AND prior.session_id IS NOT NULL
                 AND prior.worktree_path IS NOT NULL
                 AND prior.worktree_removed_at IS NULL
                 AND NOT EXISTS (
                   SELECT 1
                   FROM ${this.table} AS active
                   WHERE active.session_id = prior.session_id
                     AND active.status IN ('queued', 'retry', 'running', 'completion_pending')
                 )
               ORDER BY prior.finished_at DESC NULLS LAST, prior.id DESC
               FOR UPDATE OF prior SKIP LOCKED
               LIMIT 1`,
              [row.uid, reusableRepoPath],
            )
          : { rows: [] as AgentRunRow[] };
        reuseSource = reusable.rows[0];
        if (reuseSource) {
          try {
            resolved = this.resolvePersistedSessionConfig(reuseSource);
            reuseFallbackReason = null;
          } catch {
            reuseSource = undefined;
            reuseFallbackReason = "latest matching run has invalid persisted provider configuration";
          }
        } else {
          reuseFallbackReason = "no available successful run with the same uid and a retained session worktree";
        }
      } else if (row.reuse_session) {
        reuseFallbackReason = "workspace_mode=cwd disables session reuse";
      }

      // The provider expression above is a non-locking preview. Re-check after
      // session leasing in case another transaction changed reuse availability.
      if (provider && resolved.provider !== provider) {
        await client.query("ROLLBACK");
        return undefined;
      }

      const updated = await client.query<AgentRunRow>(
        `UPDATE ${this.table}
         SET status = 'running',
             attempts = COALESCE(attempts, 0) + 1,
             started_at = COALESCE(started_at, NOW()),
             updated_at = NOW(),
             locked_by = $2,
             locked_at = NOW(),
             heartbeat_at = NOW(),
             agent_provider = $3,
             agent_mode = $4,
             model_name = $5,
             reasoning_effort = $6,
             session_id = COALESCE(session_id, $7),
             reused_from_run_id = COALESCE(reused_from_run_id, $8),
             repo_path = COALESCE(repo_path, $9),
             worktree_path = COALESCE(worktree_path, $10),
             branch_name = COALESCE(branch_name, $11),
             base_branch = COALESCE($12, base_branch),
             reuse_fallback_reason = $13,
             requested_agent_provider = COALESCE(requested_agent_provider, $14),
             requested_agent_mode = COALESCE(requested_agent_mode, $15),
             requested_model_name = COALESCE(requested_model_name, $16),
             requested_reasoning_effort = COALESCE(requested_reasoning_effort, $17),
             requested_base_branch = CASE
               WHEN requested_agent_provider IS NULL THEN $18
               ELSE requested_base_branch
             END
         WHERE id = $1
         RETURNING *`,
        [
          row.id,
          workerId,
          resolved.provider,
          resolved.mode,
          resolved.modelName ?? null,
          resolved.reasoningEffort ?? null,
          reuseSource?.session_id ?? null,
          reuseSource?.id ?? null,
          reuseSource?.repo_path ?? null,
          reuseSource?.worktree_path ?? null,
          reuseSource?.branch_name ?? null,
          reuseSource?.base_branch ?? null,
          reuseFallbackReason,
          requested.provider,
          requested.mode,
          requested.modelName ?? null,
          requested.reasoningEffort ?? null,
          requestedBaseBranch ?? null,
        ],
      );
      await this.queue.beginAttempt(client, updated.rows[0]!, workerId);
      await client.query("COMMIT");
      return { row: updated.rows[0], resolved, requested, requestedBaseBranch };
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.removeListener("error", onClientError);
      client.release(clientError);
    }
  }

  private claimProviderExpression(): string {
    const configuredProvider = `'${
      this.config.agentProvider === "both" ? this.config.defaultAgentProvider : this.config.agentProvider
    }'`;
    const requestedProvider =
      this.config.agentProvider === "both"
        ? `CASE
            WHEN COALESCE(candidate.requested_agent_provider, candidate.agent_provider) IN ('codex', 'claude')
              THEN COALESCE(candidate.requested_agent_provider, candidate.agent_provider)
            ELSE ${configuredProvider}
          END`
        : configuredProvider;

    return `CASE
      WHEN candidate.session_id IS NOT NULL THEN
        CASE
          WHEN candidate.agent_provider IN ('codex', 'claude') THEN candidate.agent_provider
          ELSE ${requestedProvider}
        END
      WHEN candidate.reuse_session AND COALESCE(candidate.workspace_mode, '') <> 'cwd' THEN COALESCE(
        (
          SELECT CASE
                   WHEN prior.agent_provider IN ('codex', 'claude') THEN prior.agent_provider
                 END
          FROM ${this.table} AS prior
          WHERE prior.uid = candidate.uid
            AND prior.status = 'succeeded'
            AND prior.session_id IS NOT NULL
            AND prior.repo_path IS NOT NULL
            AND prior.worktree_path IS NOT NULL
            AND prior.worktree_removed_at IS NULL
            AND NOT EXISTS (
              SELECT 1
              FROM ${this.table} AS active
              WHERE active.session_id = prior.session_id
                AND active.status IN ('queued', 'retry', 'running', 'completion_pending')
            )
          ORDER BY prior.finished_at DESC NULLS LAST, prior.id DESC
          LIMIT 1
        ),
        ${requestedProvider}
      )
      ELSE ${requestedProvider}
    END`;
  }

  async abandonSessionReuse(
    id: number,
    workerId: string,
    requested: ClaimedRun["requested"],
    requestedBaseBranch: string | null | undefined,
    reason: string,
  ): Promise<AgentRunRow> {
    const result = await this.pool.query<AgentRunRow>(
      `UPDATE ${this.table}
       SET agent_provider = $3,
           agent_mode = $4,
           model_name = $5,
           reasoning_effort = $6,
           session_id = NULL,
           reused_from_run_id = NULL,
           repo_path = NULL,
           worktree_path = NULL,
           branch_name = NULL,
           base_branch = $7,
           setup_logs = NULL,
           cleanup_note = NULL,
           worktree_removed_at = NULL,
           reuse_fallback_reason = $8,
           updated_at = NOW()
       WHERE id = $1 AND locked_by = $2 AND status = 'running'
       RETURNING *`,
      [
        id,
        workerId,
        requested.provider,
        requested.mode,
        requested.modelName ?? null,
        requested.reasoningEffort ?? null,
        requestedBaseBranch ?? null,
        reason,
      ],
    );
    const row = result.rows[0];
    if (!row) {
      throw new Error(`run ${id} was no longer owned by ${workerId} while abandoning session reuse`);
    }
    return row;
  }

  async requestCancellation(id: number): Promise<CancellationRequestResult> {
    const row = await this.queue.cancel(this.pool, id);
    if (row) return { outcome: "requested", lockedBy: row.locked_by ?? null };
    const existing = await this.getRun(id);
    return existing ? { outcome: "not-running" } : { outcome: "not-found" };
  }

  async retryFailedRun(id: number): Promise<RetryRequestOutcome> {
    if (await this.queue.retry(this.pool, id)) return "queued";
    return (await this.getRun(id)) ? "not-failed" : "not-found";
  }

  async isCancellationRequested(id: number, workerId: string): Promise<boolean> {
    const result = await this.pool.query<{ requested: boolean }>(
      `SELECT cancel_requested_at IS NOT NULL AS requested
       FROM ${this.table}
       WHERE id = $1 AND locked_by = $2 AND status IN ('running','completion_pending')`,
      [id, workerId],
    );
    return result.rows[0]?.requested ?? false;
  }

  async heartbeat(id: number, workerId: string, attemptNumber?: number): Promise<boolean> {
    const result = await this.pool.query<{ cancel_requested: boolean }>(
      `UPDATE ${this.table}
       SET heartbeat_at = NOW(), updated_at = NOW()
       WHERE id = $1 AND locked_by = $2 AND status IN ('running','completion_pending')
         AND ($3::integer IS NULL OR attempts=$3)
       RETURNING cancel_requested_at IS NOT NULL AS cancel_requested`,
      [id, workerId, attemptNumber ?? null],
    );
    return result.rows[0]?.cancel_requested ?? false;
  }

  /** Acknowledged before invoking a provider, so an expired lease cannot rerun uncertain external work. */
  async markExecutionStarted(id: number, workerId: string, attemptNumber: number): Promise<boolean> {
    return this.queue.transaction(async (client) => {
      const owned = await client.query(
        `UPDATE ${this.table} SET heartbeat_at=NOW(),updated_at=NOW()
         WHERE id=$1 AND locked_by=$2 AND attempts=$3
         AND status='running' AND cancel_requested_at IS NULL RETURNING id`,
        [id, workerId, attemptNumber],
      );
      if (!owned.rows[0]) return false;
      const updated = await client.query(
        `UPDATE ${this.queue.attempts} SET metadata=metadata || '{"execution_started":true}'::jsonb,phase='executing'
         WHERE run_id=$1 AND worker_id=$2 AND attempt_number=$3 AND status='running' RETURNING run_id`,
        [id, workerId, attemptNumber],
      );
      return (updated.rowCount ?? 0) === 1;
    });
  }

  /** An uncertain COMMIT is only accepted when this exact receipt closed this exact attempt. */
  async readCompletion(receipt: CompletionReceipt): Promise<CompletionOutcome> {
    const response = await this.pool.query<{
      status: string; attempts: number; locked_by: string | null;
      worker_id: string; attempt_status: string; completion_digest: string | null;
    }>(
      `SELECT r.status,r.attempts,r.locked_by,a.worker_id,a.status AS attempt_status,
         a.metadata->>'completion_digest' AS completion_digest
       FROM ${this.table} r JOIN ${this.queue.attempts} a ON a.run_id=r.id AND a.attempt_number=$2
       WHERE r.id=$1`,
      [receipt.runId, receipt.attemptNumber],
    );
    const row = response.rows[0];
    if (!row || row.attempts !== receipt.attemptNumber || row.worker_id !== receipt.workerId) return "stale";
    if (row.completion_digest === receipt.digest && row.status === row.attempt_status
      && (row.status === "succeeded" || row.status === "cancelled")) return row.status;
    return ["running", "completion_pending"].includes(row.status) && row.locked_by === receipt.workerId
      && row.attempt_status === "running" ? "pending" : "stale";
  }

  /** Persistence replay only: never claims a job or invokes an executor. */
  async completeSuccess(receipt: CompletionReceipt): Promise<CompletionOutcome> {
    if (receipt.result.exitCode !== 0) throw new Error("Success completion requires exitCode=0");
    const result = receipt.result;
    // Prepare potentially large output before opening a transaction. Local
    // redaction/serialization must not leave the database idle in transaction.
    const params = [receipt.runId, receipt.workerId, receipt.attemptNumber,
      nullablePostgresText(result.link), nullablePostgresText(result.lastMessage),
      stringifyPostgresJson(redactValue(result.conversation ?? null)), sanitizePostgresText(redactSecrets(result.logs)),
      stringifyPostgresJson(redactValue(result.result ?? null)), result.exitCode, nullablePostgresText(result.sessionId),
      nullablePostgresText(result.workspace?.setupLogs), nullablePostgresText(result.workspace?.cleanupNote),
      stringifyPostgresJson({ message: "cancelled by user" })];
    const outcome = await this.queue.transaction(async (client): Promise<CompletionOutcome | undefined> => {
      const updated = await client.query<FinishedAttemptRow>(
        `UPDATE ${this.table}
         SET status=CASE WHEN cancel_requested_at IS NULL THEN 'succeeded' ELSE 'cancelled' END,
             finished_at=NOW(),updated_at=NOW(),link=$4,last_message=$5,conversation=$6::jsonb,
             logs=$7,result=$8::jsonb,exit_code=$9,session_id=COALESCE($10,session_id),
             setup_logs=COALESCE($11,setup_logs),cleanup_note=COALESCE($12,cleanup_note),
             error=CASE WHEN cancel_requested_at IS NULL THEN NULL ELSE $13::jsonb END,
             locked_by=NULL,locked_at=NULL,heartbeat_at=NULL
         WHERE id=$1 AND locked_by=$2 AND attempts=$3 AND status IN ('running','completion_pending')
         RETURNING ${finishedAttemptColumns}`,
        params,
      );
      const row = updated.rows[0];
      if (!row) return undefined;
      let finishedResult = result;
      if (result.journalEndSequence !== undefined) {
        const journal = await client.query<{ output_complete: boolean }>(
          `SELECT EXISTS (SELECT 1 FROM ${this.queue.events} WHERE run_id=$1 AND attempt_number=$2 AND sequence=$3
             AND source='lifecycle' AND kind='phase' AND text='finalizing') AS output_complete`,
          [receipt.runId, receipt.attemptNumber, result.journalEndSequence],
        );
        finishedResult = { ...result, outputComplete: journal.rows[0]?.output_complete ?? false };
      }
      await this.queue.finishAttempt(client, row, finishedResult, { workerId: receipt.workerId, digest: receipt.digest });
      return row.status === "cancelled" ? "cancelled" : "succeeded";
    });
    return outcome ?? this.readCompletion(receipt);
  }

  async recordWorkspace(id: number, workerId: string, workspace: WorkspaceResult): Promise<void> {
    await this.pool.query(
      `UPDATE ${this.table}
       SET repo_path = $3,
           worktree_path = $4,
           branch_name = $5,
           base_branch = $6,
           setup_logs = COALESCE($7, setup_logs),
           cleanup_note = COALESCE($8, cleanup_note),
           worktree_removed_at = NULL,
           updated_at = NOW()
       WHERE id = $1 AND locked_by = $2`,
      [
        id,
        workerId,
        nullablePostgresText(workspace.repoPath),
        nullablePostgresText(workspace.worktreePath),
        nullablePostgresText(workspace.branchName),
        nullablePostgresText(workspace.baseBranch),
        nullablePostgresText(workspace.setupLogs),
        nullablePostgresText(workspace.cleanupNote),
      ],
    );
  }

  async recordT3Thread(id: number, workerId: string, threadId: string, link: string | null): Promise<void> {
    await this.pool.query(
      `UPDATE ${this.table}
       SET t3_thread_id = $3, link = COALESCE($4, link), updated_at = NOW()
       WHERE id = $1 AND locked_by = $2`,
      [id, workerId, threadId, link],
    );
  }

  async markSucceeded(id: number, workerId: string, result: ExecutionResult, attemptNumber?: number): Promise<boolean> {
    const updated = await this.finalizeQuery(
      `UPDATE ${this.table}
       SET status = 'succeeded',
           finished_at = NOW(),
           updated_at = NOW(),
           link = $3,
           last_message = $4,
           conversation = $5::jsonb,
           logs = $6,
           result = $7::jsonb,
           exit_code = $8,
           session_id = COALESCE($9, session_id),
           setup_logs = COALESCE($10, setup_logs),
           cleanup_note = COALESCE($11, cleanup_note),
           error = NULL,
           locked_by = NULL,
           locked_at = NULL,
           heartbeat_at = NULL
       WHERE id = $1 AND locked_by = $2 AND status = 'running' AND cancel_requested_at IS NULL RETURNING *`,
      [
        id,
        workerId,
        nullablePostgresText(result.link),
        nullablePostgresText(result.lastMessage),
        stringifyPostgresJson(redactValue(result.conversation ?? null)),
        sanitizePostgresText(redactSecrets(result.logs)),
        stringifyPostgresJson(redactValue(result.result ?? null)),
        result.exitCode,
        nullablePostgresText(result.sessionId),
        nullablePostgresText(result.workspace?.setupLogs),
        nullablePostgresText(result.workspace?.cleanupNote),
      ],
      result,
      attemptNumber,
    );
    return (updated.rowCount ?? 0) > 0;
  }

  async markFailed(
    id: number,
    workerId: string,
    run: AgentRunRow,
    error: unknown,
    result?: ExecutionResult,
    options: { retryable?: boolean } = {},
  ): Promise<boolean> {
    const attempts = run.attempts ?? 1;
    const retries = run.num_retries ?? 0;
    const shouldRetry = options.retryable !== false && attempts <= retries;
    const updated = await this.finalizeQuery(
      `UPDATE ${this.table}
       SET status = $3,
           finished_at = CASE WHEN $3 = 'failed' THEN NOW() ELSE finished_at END,
           updated_at = NOW(),
           link = COALESCE($4, link),
           last_message = COALESCE($5, last_message),
           conversation = COALESCE($6::jsonb, conversation),
           logs = COALESCE($7, logs),
           result = COALESCE($8::jsonb, result),
           exit_code = $9,
           session_id = COALESCE($10, session_id),
           error = $11::jsonb,
           setup_logs = COALESCE($12, setup_logs),
           cleanup_note = COALESCE($13, cleanup_note),
           locked_by = NULL,
           locked_at = NULL,
           heartbeat_at = NULL
       WHERE id = $1 AND locked_by = $2 AND status = 'running' AND cancel_requested_at IS NULL RETURNING *`,
      [
        id,
        workerId,
        shouldRetry ? "retry" : "failed",
        nullablePostgresText(result?.link),
        nullablePostgresText(result?.lastMessage),
        result?.conversation === undefined ? null : stringifyPostgresJson(redactValue(result.conversation)),
        nullablePostgresText(result?.logs),
        result?.result === undefined ? null : stringifyPostgresJson(redactValue(result.result)),
        result?.exitCode ?? 1,
        nullablePostgresText(result?.sessionId),
        stringifyPostgresJson(errorToJson(error)),
        nullablePostgresText(result?.workspace?.setupLogs),
        nullablePostgresText(result?.workspace?.cleanupNote),
      ],
      result,
      run.attempts ?? 1,
    );
    return (updated.rowCount ?? 0) > 0;
  }

  async markCancelled(
    id: number,
    workerId: string,
    result?: ExecutionResult,
    attemptNumber?: number,
  ): Promise<boolean> {
    const updated = await this.finalizeQuery(
      `UPDATE ${this.table}
       SET status = 'cancelled',
           finished_at = NOW(),
           updated_at = NOW(),
           link = COALESCE($3, link),
           last_message = COALESCE($4, last_message),
           conversation = COALESCE($5::jsonb, conversation),
           logs = COALESCE($6, logs),
           result = COALESCE($7::jsonb, result),
           exit_code = COALESCE($8, exit_code, 1),
           session_id = COALESCE($9, session_id),
           error = $10::jsonb,
           setup_logs = COALESCE($11, setup_logs),
           cleanup_note = COALESCE($12, cleanup_note),
           cancel_requested_at = COALESCE(cancel_requested_at, NOW()),
           locked_by = NULL,
           locked_at = NULL,
           heartbeat_at = NULL
       WHERE id = $1 AND locked_by = $2 AND status = 'running' RETURNING *`,
      [
        id,
        workerId,
        nullablePostgresText(result?.link),
        nullablePostgresText(result?.lastMessage),
        result?.conversation === undefined ? null : stringifyPostgresJson(redactValue(result.conversation)),
        nullablePostgresText(result?.logs),
        result?.result === undefined ? null : stringifyPostgresJson(redactValue(result.result)),
        result?.exitCode ?? null,
        nullablePostgresText(result?.sessionId),
        stringifyPostgresJson({ message: "cancelled by user" }),
        nullablePostgresText(result?.workspace?.setupLogs),
        nullablePostgresText(result?.workspace?.cleanupNote),
      ],
      result,
      attemptNumber,
    );
    return (updated.rowCount ?? 0) > 0;
  }

  private async finalizeQuery(
    sql: string,
    params: unknown[],
    result?: ExecutionResult,
    attemptNumber?: number,
  ): Promise<{ rowCount: number }> {
    if (attemptNumber !== undefined) {
      params.push(attemptNumber);
      sql = sql.replace(" RETURNING *", ` AND attempts=$${params.length} RETURNING ${finishedAttemptColumns}`);
    } else {
      sql = sql.replace(" RETURNING *", ` RETURNING ${finishedAttemptColumns}`);
    }
    return this.queue.transaction(async (client) => {
      const updated = await client.query<FinishedAttemptRow>(sql, params);
      if (updated.rows[0]) await this.queue.finishAttempt(client, updated.rows[0], result);
      return { rowCount: updated.rowCount ?? 0 };
    });
  }

  private async markInvalidClaim(client: PoolClient, row: AgentRunRow, error: unknown): Promise<void> {
    await client.query(
      `UPDATE ${this.table}
       SET status = 'failed',
           finished_at = NOW(),
           updated_at = NOW(),
           error = $2::jsonb
       WHERE id = $1`,
      [row.id, stringifyPostgresJson(errorToJson(error))],
    );
  }

  private async withLocalCleanupLock<T>(key: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.localCleanupLocks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => current);
    this.localCleanupLocks.set(key, tail);

    await previous;
    try {
      return await operation();
    } finally {
      release();
      if (this.localCleanupLocks.get(key) === tail) {
        this.localCleanupLocks.delete(key);
      }
    }
  }

  private resolvePersistedSessionConfig(row: AgentRunRow): ClaimedRun["resolved"] {
    if (!row.agent_provider) {
      throw new Error("reusable session is missing agent_provider");
    }
    const provider = parseAgentProvider(row.agent_provider);
    const mode = parseAgentMode(row.agent_mode ?? "exec");
    return {
      provider,
      mode,
      modelName: row.model_name ?? undefined,
      reasoningEffort: row.reasoning_effort ?? undefined,
    };
  }

  private resolvePersistedRequestedConfig(row: AgentRunRow): ClaimedRun["requested"] {
    if (!row.requested_agent_provider) {
      throw new Error("persisted requested configuration is missing agent_provider");
    }
    const provider = parseAgentProvider(row.requested_agent_provider);
    const mode = parseAgentMode(row.requested_agent_mode ?? "exec");
    return {
      provider,
      mode,
      modelName: row.requested_model_name ?? undefined,
      reasoningEffort: row.requested_reasoning_effort ?? undefined,
    };
  }
}

function worktreeCleanupLockName(repoRoot: string): string {
  return `agentrunner:worktree-cleanup:${repoRoot}`;
}

export function errorToJson(error: unknown): Record<string, unknown> {
  const serialized = redactValue(serializeErrorValue(error, new Set()));
  if (serialized && typeof serialized === "object" && !Array.isArray(serialized)) {
    return serialized as Record<string, unknown>;
  }
  return { message: String(serialized) };
}

const JSON_NUL_ESCAPE = /(^|[^\\])((?:\\\\)*)\\u0000/g;

/** PostgreSQL text and jsonb values cannot contain U+0000. */
export function sanitizePostgresText(value: string): string {
  return value.replaceAll("\u0000", "\ufffd");
}

/**
 * Serialize JSON while replacing only escapes produced from real NUL
 * characters. Literal text such as `\\u0000` remains unchanged.
 */
export function stringifyPostgresJson(value: unknown): string {
  const serialized = JSON.stringify(value);
  if (serialized === undefined) {
    return "null";
  }
  return serialized.replace(
    JSON_NUL_ESCAPE,
    (_match, prefix: string, escapedBackslashes: string) => `${prefix}${escapedBackslashes}\\ufffd`,
  );
}

function nullablePostgresText(value: string | null | undefined): string | null {
  return value == null ? null : sanitizePostgresText(redactSecrets(value));
}

function serializeErrorValue(value: unknown, seen: Set<object>): unknown {
  if (
    value === null ||
    value === undefined ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  ) {
    return value;
  }
  if (typeof value === "bigint" || typeof value === "symbol" || typeof value === "function") {
    return String(value);
  }
  if (typeof value !== "object") {
    return String(value);
  }
  if (seen.has(value)) {
    return "[Circular]";
  }
  seen.add(value);
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (Array.isArray(value)) {
    return value.map((item) => serializeErrorValue(item, seen));
  }

  const output: Record<string, unknown> = {};
  const isError = value instanceof Error;
  if (isError) {
    output.message = value.message;
    output.name = value.name;
    output.stack = value.stack;
  }
  for (const key of new Set([...Object.getOwnPropertyNames(value), ...Object.keys(value)])) {
    if (isError && (key === "message" || key === "name" || key === "stack")) {
      continue;
    }
    try {
      output[key] = serializeErrorValue((value as Record<string, unknown>)[key], seen);
    } catch {
      output[key] = "[Unserializable]";
    }
  }
  return output;
}

function errorMessage(error: unknown): string {
  return redactSecrets(error instanceof Error ? error.message : String(error));
}
