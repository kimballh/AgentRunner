import os from "node:os";
import { describe, expect, test } from "vitest";
import { T3ToolError, type T3Tools } from "../t3/client.js";
import type { AgentRunRow, ServiceConfig } from "../types.js";
import { runT3, T3RunError, uuidV5 } from "./t3.js";

type Call = { name: string; args: Record<string, unknown> };

function fakeTools(
  handlers: Record<string, (args: Record<string, unknown>) => unknown>,
  available: string[] = [],
): T3Tools & { calls: Call[] } {
  const calls: Call[] = [];
  return {
    calls,
    async call(name, args) {
      calls.push({ name, args });
      const handler = handlers[name];
      if (!handler) throw new Error(`unexpected tool ${name}`);
      return handler(args);
    },
    async hasTool(name) {
      return available.includes(name);
    },
    async close() {},
  };
}

const baseHandlers = {
  t3_project_list: () => ({ projects: [{ id: "project-1", title: "repo", workspaceRoot: os.tmpdir() }] }),
  t3_thread_launch: () => ({ threadId: "thread-1", link: "https://t3/thread-1", runId: "run-1" }),
  t3_thread_wait: () => ({ runId: "run-1", status: "completed", timedOut: false }),
  t3_thread_read: () => ({
    thread: { link: "https://t3/thread-1", status: "completed", activeRunId: null, latestRunId: "run-1" },
    items: [{ type: "assistant_message", text: "done" }],
  }),
  t3_thread_organize: () => ({}),
  t3_thread_group: () => ({}),
};

function row(overrides: Partial<AgentRunRow> = {}): AgentRunRow {
  return {
    id: 42,
    status: "running",
    raw_webhook_data: {},
    prompt: "Use $triage-cs-bug for CS-7\nMore detail",
    uid: "cs-7",
    created_at: new Date(),
    finished_at: null,
    link: null,
    last_message: null,
    conversation: null,
    attempts: 1,
    logs: null,
    priority: 0,
    error: null,
    model_name: "claude-opus-4-8",
    reasoning_effort: "high",
    agent_provider: "claude",
    agent_mode: null,
    num_retries: 1,
    workspace_mode: "worktree",
    base_branch: "origin/dev",
    group_name: "CS triage",
    ...overrides,
  };
}

function config(): ServiceConfig {
  return {
    cwd: os.tmpdir(),
    git: { remote: "origin", branchPrefix: "agentrunner", createWorktrees: "auto" },
    t3: {
      runtimeMode: "full-access",
      waitTimeoutMs: 10,
      followUpTimeoutMs: 60_000,
      autoSettle: true,
      home: os.tmpdir(),
      cli: [],
      tokenFile: "",
    },
  } as ServiceConfig;
}

async function run(
  tools: T3Tools,
  rowOverrides: Partial<AgentRunRow> = {},
  signal?: AbortSignal,
  followUpTimeoutMs = 60_000,
) {
  const recorded: Array<[string, string | null]> = [];
  const target = row(rowOverrides);
  const result = await runT3({
    row: target,
    resolved: {
      provider: target.agent_provider === "codex" ? "codex" : "claude",
      mode: "exec",
      modelName: target.model_name ?? undefined,
      reasoningEffort: target.reasoning_effort ?? undefined,
    },
    requestedBaseBranch: target.base_branch,
    config: { ...config(), t3: { ...config().t3, followUpTimeoutMs } },
    tools,
    signal,
    recordThread: async (threadId, link) => {
      recorded.push([threadId, link]);
    },
  });
  return { result, recorded };
}

describe("t3 executor", () => {
  test("launches, groups, waits, reads and settles a fresh run", async () => {
    const tools = fakeTools(baseHandlers, ["t3_thread_group"]);
    const { result, recorded } = await run(tools);

    expect(recorded).toEqual([["thread-1", "https://t3/thread-1"]]);
    expect(result).toMatchObject({ exitCode: 0, link: "https://t3/thread-1", lastMessage: "done" });
    const launch = tools.calls.find((call) => call.name === "t3_thread_launch")!.args;
    expect(launch).toMatchObject({
      projectId: "project-1",
      title: "Use $triage-cs-bug for CS-7",
      generateTitle: true,
      clientRequestId: "agentrunner-run-42",
      runtimeMode: "full-access",
      modelSelection: { instanceId: "claudeAgent", model: "claude-opus-4-8", options: [{ id: "effort", value: "high" }] },
      workspaceStrategy: { type: "worktree", baseRef: "origin/dev", startFromOrigin: true, branch: "agentrunner/cs-7-42" },
    });
    expect(tools.calls.find((call) => call.name === "t3_thread_group")!.args).toMatchObject({
      group: { id: uuidV5("CS triage"), name: "CS triage" },
    });
    expect(tools.calls.at(-1)).toEqual({ name: "t3_thread_organize", args: { threadId: "thread-1", action: "settle" } });
  });

  test("falls back to a title prefix when T3 has no thread groups", async () => {
    const tools = fakeTools(baseHandlers);
    await run(tools, { agent_provider: "codex", model_name: "gpt-6.1-sol", workspace_mode: "cwd" });

    const launch = tools.calls.find((call) => call.name === "t3_thread_launch")!.args;
    expect(launch).toMatchObject({
      title: "[CS triage] Use $triage-cs-bug for CS-7",
      generateTitle: false,
      modelSelection: { instanceId: "codex", options: [{ id: "reasoningEffort", value: "high" }] },
      workspaceStrategy: { type: "root" },
    });
    expect(tools.calls.some((call) => call.name === "t3_thread_group")).toBe(false);
  });

  test("a retry continues the recorded thread, or adopts its run still in progress", async () => {
    const send = fakeTools({
      ...baseHandlers,
      t3_thread_send: () => ({ threadId: "thread-1", runId: "run-2" }),
      t3_thread_wait: () => ({ runId: "run-2", status: "completed", timedOut: false }),
    });
    await run(send, { attempts: 2, t3_thread_id: "thread-1" });
    expect(send.calls.some((call) => call.name === "t3_thread_launch")).toBe(false);
    expect(send.calls.find((call) => call.name === "t3_thread_send")!.args).toMatchObject({
      threadId: "thread-1",
      mode: "queue",
      clientRequestId: "agentrunner-run-42-attempt-2",
    });

    const adopt = fakeTools({
      ...baseHandlers,
      t3_thread_read: () => ({
        thread: { status: "running", activeRunId: "run-1", latestRunId: "run-1" },
        items: [],
      }),
    });
    await run(adopt, { attempts: 2, t3_thread_id: "thread-1" });
    expect(adopt.calls.some((call) => call.name === "t3_thread_send")).toBe(false);
    expect(adopt.calls.find((call) => call.name === "t3_thread_wait")!.args).toMatchObject({ runId: "run-1" });
  });

  test("failed runs stay unsettled and runs waiting on a person fail without retry", async () => {
    const failed = fakeTools({ ...baseHandlers, t3_thread_wait: () => ({ runId: "run-1", status: "failed", timedOut: false }) });
    const { result } = await run(failed);
    expect(result.exitCode).toBe(1);
    expect(failed.calls.some((call) => call.name === "t3_thread_organize")).toBe(false);

    const waiting = fakeTools({ ...baseHandlers, t3_thread_wait: () => ({ runId: "run-1", status: "waiting", timedOut: false }) });
    const error = await run(waiting).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(T3RunError);
    expect(error).toMatchObject({ retryable: false, result: { link: "https://t3/thread-1" } });
    expect(waiting.calls.some((call) => call.name === "t3_thread_organize")).toBe(false);
  });

  test("a model T3 does not offer fails without retry", async () => {
    const tools = fakeTools({
      ...baseHandlers,
      t3_thread_launch: () => {
        throw new T3ToolError("t3_thread_launch", "model_unavailable: Model gpt-9 is not advertised by provider codex.");
      },
    });
    await expect(run(tools)).rejects.toMatchObject({ name: "T3RunError", retryable: false });
  });

  test("a user cancel interrupts the T3 run; a runner shutdown leaves it running", async () => {
    const cancelled = new AbortController();
    cancelled.abort(new Error("cancelled by user"));
    const cancelTools = fakeTools({ ...baseHandlers, t3_thread_interrupt: () => ({ status: "interrupt_requested" }) });
    const { result } = await run(cancelTools, {}, cancelled.signal);
    expect(result.exitCode).toBe(1);
    expect(cancelTools.calls.find((call) => call.name === "t3_thread_interrupt")!.args).toMatchObject({
      threadId: "thread-1",
      runId: "run-1",
      stop: true,
    });

    const shutdown = new AbortController();
    shutdown.abort(new Error("runner shutdown"));
    const shutdownTools = fakeTools(baseHandlers);
    await run(shutdownTools, {}, shutdown.signal);
    expect(shutdownTools.calls.some((call) => call.name === "t3_thread_interrupt")).toBe(false);
  });

  test("a thread still watching a PR keeps the job open and follows the run its wake starts", async () => {
    const reads = [
      { status: "completed", activeRunId: null, latestRunId: "run-1", pullRequests: [{ watching: true }] },
      { status: "running", activeRunId: "run-2", latestRunId: "run-2", pullRequests: [{ watching: true }] },
    ];
    const settled = { status: "completed", activeRunId: null, latestRunId: "run-2", pullRequests: [] };
    const tools = fakeTools({
      ...baseHandlers,
      t3_thread_read: (args) =>
        args.view === "messages"
          ? { thread: settled, items: [{ type: "assistant_message", text: "merged" }] }
          : { thread: reads.shift() ?? settled, items: [] },
      t3_thread_wait: (args) => ({ runId: args.runId, status: "completed", timedOut: false }),
    });
    const { result } = await run(tools);

    expect(result).toMatchObject({ exitCode: 0, lastMessage: "merged" });
    expect(tools.calls.filter((call) => call.name === "t3_thread_wait").map((call) => call.args.runId)).toEqual([
      "run-1",
      "run-2",
    ]);
    expect(tools.calls.at(-1)).toEqual({ name: "t3_thread_organize", args: { threadId: "thread-1", action: "settle" } });
  });

  test("with auto_settle off the job ends with the turn and leaves the thread and its watch to T3", async () => {
    const tools = fakeTools({
      ...baseHandlers,
      t3_thread_read: () => ({
        thread: { status: "completed", activeRunId: null, latestRunId: "run-1", pullRequests: [{ watching: true }] },
        items: [{ type: "assistant_message", text: "PR open; watching CI" }],
      }),
    });
    const { result } = await run(tools, { auto_settle: false });

    expect(result).toMatchObject({ exitCode: 0, lastMessage: "PR open; watching CI" });
    expect(tools.calls.filter((call) => call.name === "t3_thread_read")).toHaveLength(1);
    expect(tools.calls.some((call) => call.name === "t3_thread_organize")).toBe(false);
  });

  test("after the follow-up timeout the job succeeds and the watching thread stays active", async () => {
    const tools = fakeTools({
      ...baseHandlers,
      t3_thread_read: () => ({
        thread: { status: "completed", activeRunId: null, latestRunId: "run-1", pullRequests: [{ watching: true }] },
        items: [{ type: "assistant_message", text: "waiting on CI" }],
      }),
    });
    const { result } = await run(tools, {}, undefined, 0);

    expect(result).toMatchObject({ exitCode: 0, result: { t3: { detached: true } } });
    expect(tools.calls.some((call) => call.name === "t3_thread_organize")).toBe(false);
  });

  test("group ids are RFC 4122 name-based UUIDs", () => {
    expect(uuidV5("www.example.com", "6ba7b810-9dad-11d1-80b4-00c04fd430c8")).toBe(
      "2ed6657d-e927-568b-95e1-2665a8aea6a2",
    );
  });
});
