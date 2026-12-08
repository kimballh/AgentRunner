import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import { z } from "zod";
import { parseRunWorkspaceMode } from "../config.js";
import type { T3Tools } from "../t3/client.js";
import { T3ToolError } from "../t3/client.js";
import type {
  AgentProvider,
  AgentRunRow,
  ExecutionObserver,
  ExecutionResult,
  ResolvedRunConfig,
  ServiceConfig,
} from "../types.js";
import { defaultWorkspaceRunner, resolveUpstreamBranch, slugify } from "../workspace.js";

/** T3 names its Claude provider instance `claudeAgent`; Codex keeps its name. */
const T3_PROVIDER_INSTANCE: Record<AgentProvider, string> = { codex: "codex", claude: "claudeAgent" };
const T3_EFFORT_OPTION: Record<AgentProvider, string> = { codex: "reasoningEffort", claude: "effort" };
const GROUP_NAMESPACE = "6f1d4f7e-4a3b-4c55-9a59-7a2a5d1e0c11";
const MAX_CONSECUTIVE_WAIT_ERRORS = 10;

const runStatus = z.string();
const launchResult = z.object({
  threadId: z.string(),
  link: z.string().nullish(),
  runId: z.string().nullish(),
});
const sendResult = z.object({ threadId: z.string(), runId: z.string(), link: z.string().nullish() });
const waitResult = z.object({ runId: z.string().nullable(), status: runStatus, timedOut: z.boolean() });
const readResult = z.object({
  thread: z.object({
    link: z.string().nullish(),
    status: runStatus,
    activeRunId: z.string().nullish(),
    latestRunId: z.string().nullish(),
    pullRequests: z.array(z.object({ watching: z.boolean().optional() })).optional(),
    pendingBackgroundTasks: z.array(z.unknown()).optional(),
  }),
  items: z.array(z.object({ type: z.string().optional(), text: z.string().optional() })).default([]),
});
const projectList = z.object({
  projects: z.array(z.object({ id: z.string(), title: z.string(), workspaceRoot: z.string() })),
});

/** A failure that retrying the same row cannot fix, such as a model T3 does not offer. */
export class T3RunError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
    readonly result?: ExecutionResult,
  ) {
    super(message);
    this.name = "T3RunError";
  }
}

export interface T3RunInput {
  row: AgentRunRow;
  resolved: ResolvedRunConfig;
  requestedBaseBranch?: string | null;
  config: ServiceConfig;
  tools: T3Tools;
  signal?: AbortSignal;
  observe?: ExecutionObserver;
  recordThread(threadId: string, link: string | null): Promise<void>;
}

export async function runT3(input: T3RunInput): Promise<ExecutionResult> {
  const { row, tools, config } = input;
  const attempt = row.attempts ?? 1;
  const logs: string[] = [];
  const note = async (text: string): Promise<void> => {
    logs.push(text);
    await input.observe?.({ source: "lifecycle", kind: "t3", text });
  };

  const groupName = row.group_name?.trim() || undefined;
  const canGroup = groupName ? await tools.hasTool("t3_thread_group") : false;

  let threadId = row.t3_thread_id ?? undefined;
  let link: string | null = row.link ?? null;
  let runId: string | undefined;
  let launchedHere = false;

  if (!threadId) {
    // One clientRequestId per row: a launch repeated after a crash returns the same thread.
    const launched = launchResult.parse(
      await callTool(tools, "t3_thread_launch", {
        projectId: await resolveProjectId(tools, config),
        title: threadTitle(row, groupName, canGroup),
        // A group-name prefix stands in for groups, so T3 must not replace that title.
        generateTitle: !(groupName && !canGroup),
        clientRequestId: `agentrunner-run-${row.id}`,
        message: row.prompt,
        modelSelection: modelSelection(input.resolved),
        runtimeMode: config.t3.runtimeMode,
        workspaceStrategy: await workspaceStrategy(row, input.requestedBaseBranch, config),
      }),
    );
    threadId = launched.threadId;
    link = launched.link ?? link;
    launchedHere = attempt === 1;
    runId = launched.runId ?? undefined;
    await input.recordThread(threadId, link);
    await note(`launched T3 thread ${threadId}${link ? ` (${link})` : ""}`);
    if (groupName && canGroup) {
      await callTool(tools, "t3_thread_group", {
        threadId,
        action: "group",
        group: { id: uuidV5(groupName), name: groupName },
      }).catch((error: unknown) => note(`could not group thread: ${messageOf(error)}`));
    }
  }

  if (!launchedHere) {
    // A retry, or a launch replayed after a crash: adopt a run still in progress, otherwise ask again.
    const thread = readResult.parse(await callTool(tools, "t3_thread_read", { threadId, limit: 1 })).thread;
    link = thread.link ?? link;
    if (thread.activeRunId) {
      runId = thread.activeRunId;
      await note(`attempt ${attempt} adopted active T3 run ${runId}`);
    } else {
      const sent = sendResult.parse(
        await callTool(tools, "t3_thread_send", {
          threadId,
          mode: "queue",
          clientRequestId: `agentrunner-run-${row.id}-attempt-${attempt}`,
          message: retryMessage(row, attempt),
        }),
      );
      runId = sent.runId;
      link = sent.link ?? link;
      await note(`attempt ${attempt} sent to T3 run ${runId}`);
    }
  }

  const firstStatus = await waitForRun(tools, threadId, runId, config.t3.waitTimeoutMs, input.signal, note);
  const autoSettle = row.auto_settle ?? config.t3.autoSettle;
  // Without auto-settle the thread keeps its PR watches, so T3 carries the work on and settles
  // the thread when its PR merges; the row need not hold a worker meanwhile.
  const { status, detached } = autoSettle
    ? await followUp(tools, threadId, { runId, status: firstStatus }, config, input.signal, note)
    : { status: firstStatus, detached: true };
  const lastMessage = await readLastMessage(tools, threadId).catch(() => undefined);
  const result: ExecutionResult = {
    exitCode: status === "completed" ? 0 : 1,
    link: link ?? undefined,
    lastMessage,
    logs: logs.join("\n"),
    result: { t3: { threadId, runId, status, link, detached } },
  };

  if (status === "completed" && detached) {
    if (!autoSettle) await note("auto_settle is off; the T3 thread stays active");
    result.logs = logs.join("\n");
    return result;
  }
  if (status === "completed") {
    await callTool(tools, "t3_thread_organize", { threadId, action: "settle" })
      .then(() => note("settled T3 thread"))
      .catch((error: unknown) => note(`could not settle thread: ${messageOf(error)}`));
    result.logs = logs.join("\n");
    return result;
  }
  if (status === "waiting") {
    throw new T3RunError(`T3 thread is waiting for user input: ${link ?? threadId}`, false, result);
  }
  return result;
}

/**
 * A turn can end while the agent still waits on T3: a watched pull request or background
 * work wakes the thread with a new run. The job finishes when nothing is left to wake it,
 * or, after follow_up_timeout_ms, is released with the thread left active to carry on.
 */
async function followUp(
  tools: T3Tools,
  threadId: string,
  first: { runId: string | undefined; status: string },
  config: ServiceConfig,
  signal: AbortSignal | undefined,
  note: (text: string) => Promise<void>,
): Promise<{ status: string; detached: boolean }> {
  const deadline = Date.now() + config.t3.followUpTimeoutMs;
  let current = first;
  let announced = false;
  for (;;) {
    if (current.status !== "completed") return { status: current.status, detached: false };
    const thread = readResult.parse(await tools.call("t3_thread_read", { threadId, limit: 1 })).thread;
    const nextRunId = thread.activeRunId ?? thread.latestRunId ?? undefined;
    if (nextRunId && nextRunId !== current.runId) {
      await note(`following T3 run ${nextRunId}`);
      current = {
        runId: nextRunId,
        status: await waitForRun(tools, threadId, nextRunId, config.t3.waitTimeoutMs, signal, note),
      };
      continue;
    }
    const watching = (thread.pullRequests ?? []).filter((pullRequest) => pullRequest.watching).length;
    const background = thread.pendingBackgroundTasks?.length ?? 0;
    if (!watching && !background) return { status: "completed", detached: false };
    if (signal?.aborted) return { status: "cancelled", detached: false };
    if (Date.now() >= deadline) {
      await note("follow-up timed out; the T3 thread stays active to finish on its own");
      return { status: "completed", detached: true };
    }
    if (!announced) {
      await note(`waiting for T3 to wake the thread (${watching} watched PR, ${background} background task)`);
      announced = true;
    }
    await sleep(Math.min(config.t3.waitTimeoutMs, deadline - Date.now()), signal);
  }
}

function sleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
    function done(): void {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    }
  });
}

async function waitForRun(
  tools: T3Tools,
  threadId: string,
  runId: string | undefined,
  timeoutMs: number,
  signal: AbortSignal | undefined,
  note: (text: string) => Promise<void>,
): Promise<string> {
  let consecutiveErrors = 0;
  for (;;) {
    if (signal?.aborted) return interrupt(tools, threadId, runId, signal, note);
    try {
      const waited = waitResult.parse(
        await tools.call("t3_thread_wait", { threadId, ...(runId ? { runId } : {}), timeoutMs }, signal),
      );
      consecutiveErrors = 0;
      runId ??= waited.runId ?? undefined;
      if (!waited.timedOut) return waited.status;
    } catch (error) {
      if (signal?.aborted) return interrupt(tools, threadId, runId, signal, note);
      if (error instanceof T3ToolError || ++consecutiveErrors >= MAX_CONSECUTIVE_WAIT_ERRORS) throw error;
      await note(`waiting on T3 failed (${consecutiveErrors}/${MAX_CONSECUTIVE_WAIT_ERRORS}): ${messageOf(error)}`);
      await new Promise((resolve) => setTimeout(resolve, Math.min(timeoutMs, 5_000)));
    }
  }
}

/** A user cancel stops the T3 run; a runner shutdown leaves it running so the next attempt can adopt it. */
async function interrupt(
  tools: T3Tools,
  threadId: string,
  runId: string | undefined,
  signal: AbortSignal,
  note: (text: string) => Promise<void>,
): Promise<string> {
  const reason: unknown = signal.reason;
  if (reason instanceof Error && reason.message === "runner shutdown") {
    await note("runner shutdown; T3 run left running");
    return "interrupted";
  }
  await callTool(tools, "t3_thread_interrupt", {
    threadId,
    ...(runId ? { runId } : {}),
    stop: true,
    reason: "Cancelled in AgentRunner",
  }).catch((error: unknown) => note(`could not interrupt T3 run: ${messageOf(error)}`));
  await note("interrupted T3 run");
  return "cancelled";
}

async function readLastMessage(tools: T3Tools, threadId: string): Promise<string | undefined> {
  const read = readResult.parse(
    await tools.call("t3_thread_read", { threadId, view: "messages", limit: 1, maxCharsPerItem: 20_000 }),
  );
  const item = read.items[0];
  return item?.type === "assistant_message" ? item.text : undefined;
}

async function callTool(tools: T3Tools, name: string, args: Record<string, unknown>): Promise<unknown> {
  try {
    return await tools.call(name, args);
  } catch (error) {
    if (error instanceof T3ToolError && /model_unavailable|not advertised|needs provider/.test(error.detail)) {
      throw new T3RunError(error.message, false);
    }
    throw error;
  }
}

export function modelSelection(resolved: ResolvedRunConfig): Record<string, unknown> {
  if (!resolved.modelName) {
    throw new T3RunError(`The t3 executor needs a model; set model_name or [${resolved.provider}].default_model`, false);
  }
  return {
    instanceId: T3_PROVIDER_INSTANCE[resolved.provider],
    model: resolved.modelName,
    ...(resolved.reasoningEffort
      ? { options: [{ id: T3_EFFORT_OPTION[resolved.provider], value: resolved.reasoningEffort }] }
      : {}),
  };
}

export async function workspaceStrategy(
  row: AgentRunRow,
  requestedBaseBranch: string | null | undefined,
  config: ServiceConfig,
): Promise<Record<string, unknown>> {
  const mode = parseRunWorkspaceMode(row.workspace_mode);
  if (mode === "cwd" || (mode === undefined && config.git.createWorktrees === "never")) return { type: "root" };
  const baseRef =
    requestedBaseBranch?.trim() ||
    config.git.baseBranch ||
    (await resolveUpstreamBranch(config.git.repo ?? config.cwd, defaultWorkspaceRunner));
  return {
    type: "worktree",
    baseRef,
    startFromOrigin: baseRef.startsWith(`${config.git.remote}/`),
    branch: `${config.git.branchPrefix}/${slugify(row.uid)}-${row.id}`,
  };
}

async function resolveProjectId(tools: T3Tools, config: ServiceConfig): Promise<string> {
  const { projects } = projectList.parse(await tools.call("t3_project_list", {}));
  if (config.t3.project) {
    const named = projects.find((project) => project.id === config.t3.project || project.title === config.t3.project);
    if (!named) throw new T3RunError(`T3 project ${config.t3.project} was not found`, false);
    return named.id;
  }
  const folder = await realpath(config.git.repo ?? config.cwd);
  for (const project of projects) {
    if ((await realpath(project.workspaceRoot)) === folder) return project.id;
  }
  throw new T3RunError(`No T3 project uses ${folder}; add it to T3 Code or set [t3].project`, false);
}

async function realpath(folder: string): Promise<string> {
  return fs.realpath(folder).catch(() => folder);
}

export function threadTitle(row: AgentRunRow, groupName: string | undefined, canGroup: boolean): string {
  const firstLine = row.prompt.split("\n").map((line) => line.trim()).find(Boolean) ?? `Run ${row.id}`;
  const summary = firstLine.length > 80 ? `${firstLine.slice(0, 77)}...` : firstLine;
  return groupName && !canGroup ? `[${groupName}] ${summary}` : summary;
}

function retryMessage(row: AgentRunRow, attempt: number): string {
  const total = (row.num_retries ?? 0) + 1;
  return [
    `AgentRunner retry: attempt ${attempt} of ${total}. The previous attempt did not finish successfully.`,
    "Run the original task again, reusing earlier work in this thread only where it is still valid.",
    "",
    row.prompt,
  ].join("\n");
}

/** RFC 4122 name-based UUID, so every machine puts a group name in the same T3 group. */
export function uuidV5(name: string, namespace = GROUP_NAMESPACE): string {
  const hash = createHash("sha1")
    .update(Buffer.from(namespace.replaceAll("-", ""), "hex"))
    .update(name)
    .digest();
  hash[6] = (hash[6]! & 0x0f) | 0x50;
  hash[8] = (hash[8]! & 0x3f) | 0x80;
  const hex = hash.subarray(0, 16).toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
