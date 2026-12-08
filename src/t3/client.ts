import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport, StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { T3Config } from "../types.js";
import { resolveT3Origin, type T3Auth } from "./auth.js";

/** The subset of the T3 MCP server that the executor uses. */
export interface T3Tools {
  call(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<unknown>;
  hasTool(name: string): Promise<boolean>;
  close(): Promise<void>;
}

export class T3ToolError extends Error {
  constructor(
    readonly tool: string,
    readonly detail: string,
  ) {
    super(`T3 tool ${tool} failed: ${detail}`);
    this.name = "T3ToolError";
  }
}

export async function connectT3(config: T3Config, auth: T3Auth): Promise<T3Tools> {
  const origin = await resolveT3Origin(config);
  let client = await open(origin, await auth.token(origin)).catch(async (error) => {
    if (!isUnauthorized(error)) throw error;
    return open(origin, await auth.renew(origin));
  });
  let tools: Set<string> | undefined;

  const reconnect = async (): Promise<void> => {
    await client.close().catch(() => undefined);
    client = await open(origin, await auth.renew(origin));
    tools = undefined;
  };

  const invoke = async (name: string, args: Record<string, unknown>, signal?: AbortSignal) => {
    try {
      return await client.callTool({ name, arguments: args }, undefined, { signal, timeout: 10 * 60_000 });
    } catch (error) {
      if (!isUnauthorized(error)) throw error;
      await reconnect();
      return client.callTool({ name, arguments: args }, undefined, { signal, timeout: 10 * 60_000 });
    }
  };

  return {
    async call(name, args, signal) {
      const result = await invoke(name, args, signal);
      const text = Array.isArray(result.content)
        ? result.content.map((part) => (part.type === "text" ? part.text : "")).join("")
        : "";
      if (result.isError) throw new T3ToolError(name, text || "unknown error");
      if (result.structuredContent !== undefined) return result.structuredContent;
      try {
        return text ? JSON.parse(text) : {};
      } catch {
        return { text };
      }
    },
    async hasTool(name) {
      tools ??= new Set((await client.listTools()).tools.map((tool) => tool.name));
      return tools.has(name);
    },
    close: () => client.close(),
  };
}

async function open(origin: string, token: string): Promise<Client> {
  const client = new Client({ name: "agentrunner", version: "0.1.0" });
  const transport = new StreamableHTTPClientTransport(new URL("/mcp", origin), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  });
  await client.connect(transport);
  return client;
}

function isUnauthorized(error: unknown): boolean {
  return error instanceof StreamableHTTPError && error.code === 401;
}

/** True when the T3 server answers HTTP at all; used to hold claims while T3 is down. */
export async function t3Reachable(config: T3Config): Promise<boolean> {
  try {
    const origin = await resolveT3Origin(config);
    const response = await fetch(origin, { signal: AbortSignal.timeout(3_000) });
    await response.body?.cancel();
    return true;
  } catch {
    return false;
  }
}
