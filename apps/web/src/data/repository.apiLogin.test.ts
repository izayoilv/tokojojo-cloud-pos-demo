import { afterEach, describe, expect, it, vi } from "vitest";

import { stubFetch } from "../test/fetchStub";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe("API repository login boundary", () => {
  it("never reaches the mock login in API mode", async () => {
    vi.stubEnv("VITE_DATA_SOURCE", "api");
    vi.resetModules();
    const stub = stubFetch(() => {
      throw new Error("login must not reach the network in this test");
    });

    try {
      const { repository } = await import("./repository");
      await expect(repository.login("owner", "fixture-value")).rejects.toThrow(
        "W1",
      );
      expect(stub.calls).toHaveLength(0);
    } finally {
      stub.restore();
    }
  });
});
