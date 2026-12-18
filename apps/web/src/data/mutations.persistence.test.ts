// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";

afterEach(() => {
  sessionStorage.clear();
  vi.resetModules();
});

describe("persisted keyed intents", () => {
  it("keeps a clientRequestId across module reload until release or reset", async () => {
    sessionStorage.clear();
    const payload = { amount: "25000.00", category: "OTHER" };

    vi.resetModules();
    const first = await import("./mutations");
    const key = first.keyedClientRequestId("createCashFlow", payload);
    expect(sessionStorage.length).toBeGreaterThan(0);

    vi.resetModules();
    const reloaded = await import("./mutations");
    expect(reloaded.keyedClientRequestId("createCashFlow", payload)).toBe(key);

    reloaded.releaseKeyedIntent("createCashFlow", payload);
    vi.resetModules();
    const afterRelease = await import("./mutations");
    expect(
      afterRelease.keyedClientRequestId("createCashFlow", payload),
    ).not.toBe(key);

    const retainedKey = afterRelease.keyedClientRequestId(
      "createCashFlow",
      payload,
    );
    afterRelease.resetKeyedIntents();
    vi.resetModules();
    const afterReset = await import("./mutations");
    expect(afterReset.keyedClientRequestId("createCashFlow", payload)).not.toBe(
      retainedKey,
    );
  });

  it("releases a keyed intent by remembered result id across module reloads", async () => {
    sessionStorage.clear();
    const payload = { location: "STORE", items: [] };
    vi.resetModules();
    const first = await import("./mutations");
    const key = first.keyedClientRequestId("createOpname", payload);
    first.rememberKeyedResult("createOpname", payload, "opn-1");

    vi.resetModules();
    const reloaded = await import("./mutations");
    reloaded.releaseKeyedIntentForResult("createOpname", "opn-1");
    expect(reloaded.keyedClientRequestId("createOpname", payload)).not.toBe(
      key,
    );
  });
});
