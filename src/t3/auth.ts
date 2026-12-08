import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import type { T3Config, T3RuntimeMode } from "../types.js";

const execFileAsync = promisify(execFile);

/** Never opened: T3 only checks that the redirect matches the registration. */
const REDIRECT_URI = "http://127.0.0.1:9/agentrunner/oauth/callback";
const RENEW_BEFORE_MS = 3 * 24 * 60 * 60 * 1000;

const storedTokenSchema = z.object({ accessToken: z.string(), expiresAt: z.string(), origin: z.string() });
type StoredToken = z.infer<typeof storedTokenSchema>;

export interface T3Cli {
  command: string;
  args: string[];
  env: Record<string, string>;
}

export type CliRunner = (cli: T3Cli, args: string[]) => Promise<string>;

const defaultCliRunner: CliRunner = async (cli, args) => {
  const { stdout } = await execFileAsync(cli.command, [...cli.args, ...args], {
    env: { ...process.env, ...cli.env },
    timeout: 60_000,
    maxBuffer: 1024 * 1024,
  });
  return stdout;
};

/** The MCP origin of the T3 server on this machine. */
export async function resolveT3Origin(config: T3Config): Promise<string> {
  if (config.url) return new URL(config.url).origin;
  const runtimePath = path.join(config.home, "userdata", "server-runtime.json");
  let text: string;
  try {
    text = await fs.readFile(runtimePath, "utf8");
  } catch (error) {
    throw new Error(`T3 Code is not running: ${runtimePath} is missing. Start T3 Code or set [t3].url.`, {
      cause: error,
    });
  }
  return new URL(z.object({ origin: z.string() }).parse(JSON.parse(text)).origin).origin;
}

/** The access an MCP sign-in grants carries exactly these scopes; the pairing code must hold them. */
function scopesFor(access: T3RuntimeMode): string[] {
  const base = ["orchestration:read", "orchestration:operate"];
  return access === "full-access" ? [...base, "settings:write", "source-control:write"] : base;
}

export async function resolveT3Cli(config: T3Config): Promise<T3Cli> {
  if (config.cli.length) return { command: config.cli[0]!, args: config.cli.slice(1), env: {} };
  for (const dir of (process.env.PATH ?? "").split(path.delimiter).filter(Boolean)) {
    const candidate = path.join(dir, "t3");
    if (await isExecutable(candidate)) return { command: candidate, args: [], env: {} };
  }
  for (const root of ["/Applications", path.join(process.env.HOME ?? "", "Applications")]) {
    const entries = await fs.readdir(root).catch(() => [] as string[]);
    for (const entry of entries.filter((name) => /^T3 Code.*\.app$/.test(name)).sort()) {
      const contents = path.join(root, entry, "Contents");
      const server = path.join(contents, "Resources", "app.asar", "apps", "server", "dist", "bin.mjs");
      const executable = path.join(contents, "MacOS", entry.slice(0, -".app".length));
      if (await isExecutable(executable)) {
        return { command: executable, args: [server], env: { ELECTRON_RUN_AS_NODE: "1" } };
      }
    }
  }
  throw new Error("Could not find the T3 Code CLI. Install `t3` on PATH or set [t3].cli.");
}

async function isExecutable(file: string): Promise<boolean> {
  try {
    await fs.access(file, fs.constants.X_OK);
    return (await fs.stat(file)).isFile();
  } catch {
    return false;
  }
}

/**
 * Holds the MCP sign-in for the local T3 server. T3 issues 30-day tokens without
 * refresh tokens, so a new one is minted from a one-time local pairing code.
 */
export class T3Auth {
  private current?: StoredToken;
  private minting?: Promise<string>;

  constructor(
    private readonly config: T3Config,
    private readonly deps: { runCli?: CliRunner; fetch?: typeof fetch; now?: () => number } = {},
  ) {}

  async token(origin: string): Promise<string> {
    this.current ??= await this.load();
    const usable =
      this.current &&
      this.current.origin === origin &&
      Date.parse(this.current.expiresAt) - this.now() > RENEW_BEFORE_MS;
    return usable ? this.current!.accessToken : this.renew(origin);
  }

  /** Replaces a token the server rejected. Concurrent callers share one sign-in. */
  renew(origin: string): Promise<string> {
    this.minting ??= this.mint(origin).finally(() => {
      this.minting = undefined;
    });
    return this.minting;
  }

  private async mint(origin: string): Promise<string> {
    const previous = this.current;
    const cli = await resolveT3Cli(this.config);
    const scopeArgs = scopesFor(this.config.runtimeMode).flatMap((scope) => ["--scope", scope]);
    const pairingOutput = await (this.deps.runCli ?? defaultCliRunner)(cli, [
      "auth", "pairing", "create",
      "--base-dir", this.config.home,
      "--ttl", "5m",
      "--label", "AgentRunner",
      "--json",
      "--log-level", "error",
      ...scopeArgs,
    ]);
    const pairing = z.object({ credential: z.string() }).parse(JSON.parse(pairingOutput));

    const registered = z
      .object({ client_id: z.string() })
      .parse(
        await this.post(origin, "/oauth/mcp/register", {
          client_name: "AgentRunner",
          redirect_uris: [REDIRECT_URI],
          token_endpoint_auth_method: "none",
        }),
      );

    const verifier = randomBytes(48).toString("base64url");
    const state = randomBytes(16).toString("base64url");
    const authorization = {
      response_type: "code",
      client_id: registered.client_id,
      redirect_uri: REDIRECT_URI,
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256",
      state,
      resource: `${origin}/mcp`,
    };
    const decision = z.object({ redirectTo: z.string() }).parse(
      await this.post(origin, "/oauth/mcp/decision", {
        authorization,
        decision: { _tag: "pairing-code", access: this.config.runtimeMode, code: pairing.credential },
      }),
    );
    const redirect = new URL(decision.redirectTo);
    const code = redirect.searchParams.get("code");
    if (!code || redirect.searchParams.get("state") !== state) {
      throw new Error(`T3 Code did not approve the AgentRunner sign-in: ${redirect.searchParams.get("error") ?? "no code"}`);
    }

    const issued = z.object({ access_token: z.string(), expires_in: z.number() }).parse(
      await this.post(
        origin,
        "/oauth/mcp/token",
        {
          grant_type: "authorization_code",
          code,
          redirect_uri: REDIRECT_URI,
          client_id: registered.client_id,
          code_verifier: verifier,
          resource: `${origin}/mcp`,
        },
        true,
      ),
    );
    const next: StoredToken = {
      accessToken: issued.access_token,
      expiresAt: new Date(this.now() + issued.expires_in * 1000).toISOString(),
      origin,
    };
    await this.save(next);
    this.current = next;
    if (previous && previous.origin === origin && previous.accessToken !== next.accessToken) {
      await this.post(origin, "/oauth/mcp/revoke", { token: previous.accessToken }, true).catch(() => undefined);
    }
    return next.accessToken;
  }

  private async post(origin: string, pathname: string, body: Record<string, unknown>, form = false): Promise<unknown> {
    const response = await (this.deps.fetch ?? fetch)(`${origin}${pathname}`, {
      method: "POST",
      headers: { "Content-Type": form ? "application/x-www-form-urlencoded" : "application/json" },
      body: form
        ? new URLSearchParams(Object.entries(body).map(([key, value]) => [key, String(value)])).toString()
        : JSON.stringify(body),
    });
    const text = await response.text();
    if (!response.ok) {
      throw new Error(`T3 Code sign-in step ${pathname} failed with HTTP ${response.status}: ${text.slice(0, 300)}`);
    }
    return text ? JSON.parse(text) : {};
  }

  private async load(): Promise<StoredToken | undefined> {
    try {
      return storedTokenSchema.parse(JSON.parse(await fs.readFile(this.config.tokenFile, "utf8")));
    } catch {
      return undefined;
    }
  }

  private async save(token: StoredToken): Promise<void> {
    await fs.mkdir(path.dirname(this.config.tokenFile), { recursive: true, mode: 0o700 });
    const temporary = `${this.config.tokenFile}.${process.pid}.tmp`;
    await fs.writeFile(temporary, JSON.stringify(token), { mode: 0o600 });
    await fs.rename(temporary, this.config.tokenFile);
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }
}
