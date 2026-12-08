import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, test } from "vitest";
import type { T3Config } from "../types.js";
import { T3Auth, type CliRunner } from "./auth.js";

const ORIGIN = "http://127.0.0.1:3773";
const DAY = 24 * 60 * 60 * 1000;

function fakeServer() {
  const requests: Array<{ path: string; body: string }> = [];
  let issued = 0;
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const body = String(init?.body ?? "");
    requests.push({ path: url.pathname, body });
    const json = (value: unknown) => new Response(JSON.stringify(value), { status: 200 });
    switch (url.pathname) {
      case "/oauth/mcp/register":
        return json({ client_id: "client-1" });
      case "/oauth/mcp/decision": {
        const { authorization } = JSON.parse(body);
        return json({ redirectTo: `${authorization.redirect_uri}?code=code-1&state=${authorization.state}` });
      }
      case "/oauth/mcp/token":
        return json({ access_token: `token-${++issued}`, token_type: "Bearer", expires_in: 30 * 24 * 3600, scope: "" });
      case "/oauth/mcp/revoke":
        return new Response("", { status: 200 });
      default:
        return new Response("not found", { status: 404 });
    }
  };
  return { requests, fetchImpl };
}

async function setup() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agentrunner-t3-auth-"));
  const config: T3Config = {
    home: dir,
    cli: ["t3"],
    runtimeMode: "full-access",
    tokenFile: path.join(dir, "auth", "token.json"),
    waitTimeoutMs: 1000,
  };
  const cliCalls: string[][] = [];
  const runCli: CliRunner = async (_cli, args) => {
    cliCalls.push(args);
    return JSON.stringify({ id: "pairing-1", credential: "PAIR-CODE", expiresAt: "", label: "AgentRunner", scopes: [] });
  };
  return { config, cliCalls, runCli };
}

describe("T3Auth", () => {
  test("signs in with a local pairing code and reuses the saved token", async () => {
    const { config, cliCalls, runCli } = await setup();
    const server = fakeServer();
    let now = Date.parse("2026-12-08T00:00:00Z");
    const auth = new T3Auth(config, { runCli, fetch: server.fetchImpl, now: () => now });

    expect(await auth.token(ORIGIN)).toBe("token-1");
    expect(cliCalls[0]).toEqual(expect.arrayContaining(["pairing", "create", "--scope", "source-control:write"]));
    const decision = JSON.parse(server.requests.find((request) => request.path === "/oauth/mcp/decision")!.body);
    expect(decision.decision).toEqual({ _tag: "pairing-code", access: "full-access", code: "PAIR-CODE" });
    expect((await fs.stat(config.tokenFile)).mode & 0o777).toBe(0o600);

    // A new process reads the saved token instead of signing in again.
    const reloaded = new T3Auth(config, { runCli, fetch: server.fetchImpl, now: () => now });
    expect(await reloaded.token(ORIGIN)).toBe("token-1");
    expect(cliCalls).toHaveLength(1);

    // Close to expiry, it signs in again and revokes the old token.
    now += 28 * DAY;
    expect(await reloaded.token(ORIGIN)).toBe("token-2");
    expect(server.requests.at(-1)).toEqual({ path: "/oauth/mcp/revoke", body: "token=token-1" });
  });

  test("concurrent renewals share one sign-in", async () => {
    const { config, cliCalls, runCli } = await setup();
    const server = fakeServer();
    const auth = new T3Auth(config, { runCli, fetch: server.fetchImpl });
    const tokens = await Promise.all([auth.renew(ORIGIN), auth.renew(ORIGIN), auth.renew(ORIGIN)]);
    expect(new Set(tokens)).toEqual(new Set(["token-1"]));
    expect(cliCalls).toHaveLength(1);
  });
});
