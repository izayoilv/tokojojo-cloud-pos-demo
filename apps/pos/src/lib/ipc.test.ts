import { describe, expect, it } from "vitest";

import { IpcError, isIpcError, POS_EVENTS, toIpcError } from "./ipc";

describe("IpcError", () => {
  it("preserves the Rust code, message, and retry flag", () => {
    const error = toIpcError({
      code: "BLOCKED",
      message: "device revoked; support required",
      retryable: false,
    });

    expect(error).toBeInstanceOf(IpcError);
    expect(isIpcError(error)).toBe(true);
    expect(error.code).toBe("BLOCKED");
    expect(error.message).toBe("device revoked; support required");
    expect(error.retryable).toBe(false);
  });

  it("keeps unknown errors typed without inventing a domain code", () => {
    const error = toIpcError(new Error("boom"));
    expect(error.code).toBe("IPC_ERROR");
    expect(error.message).toBe("boom");
    expect(error.retryable).toBe(false);
  });

  it("defaults a missing retry flag to false", () => {
    expect(toIpcError({ code: "X", message: "y" }).retryable).toBe(false);
  });
});

describe("POS_EVENTS", () => {
  it("uses the five registered pos:// event names", () => {
    expect(POS_EVENTS).toEqual({
      state: "pos://state",
      auth: "pos://auth",
      catalog: "pos://catalog",
      sale: "pos://sale",
      sync: "pos://sync",
    });
  });
});
