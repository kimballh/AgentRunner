import { describe, expect, test, vi } from "vitest";
import { PreflightError, runPreflightPhase } from "./preflight.js";

describe("runPreflightPhase", () => {
  test("retries transient failures and then succeeds", async () => {
    const operation = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(Object.assign(new Error("connection reset"), { code: "ECONNRESET" }))
      .mockRejectedValueOnce(Object.assign(new Error("database starting"), { code: "57P03" }))
      .mockResolvedValue("ok");
    const onRetry = vi.fn();

    await expect(
      runPreflightPhase("load cleanup candidates (database)", operation, {
        retries: 2,
        delayMs: 0,
        onRetry,
      }),
    ).resolves.toBe("ok");

    expect(operation).toHaveBeenCalledTimes(3);
    expect(onRetry).toHaveBeenCalledTimes(2);
  });

  test("retries a fetch that lost a ref lock to a concurrent Git process", async () => {
    const operation = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(
        new Error(
          "fetch base branch failed with exit 1: git fetch origin\nerror: cannot lock ref 'refs/remotes/origin/dev': is at a5db6ceec2 but expected 9e232e0828",
        ),
      )
      .mockResolvedValue("ok");

    await expect(runPreflightPhase("fetch Git base branch", operation, { retries: 2, delayMs: 0 })).resolves.toBe("ok");

    expect(operation).toHaveBeenCalledTimes(2);
  });

  test("does not retry deterministic failures and records the phase", async () => {
    const cause = Object.assign(new Error("permission denied"), { code: "42501", detail: "table agent_runs" });
    const operation = vi.fn<() => Promise<never>>().mockRejectedValue(cause);

    const failure = await runPreflightPhase("load cleanup candidates (database)", operation, {
      retries: 2,
      delayMs: 0,
    }).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(PreflightError);
    expect(failure).toMatchObject({
      phase: "load cleanup candidates (database)",
      attempt: 1,
      maxAttempts: 3,
      transient: false,
      cause,
    });
    expect(operation).toHaveBeenCalledTimes(1);
  });
});
