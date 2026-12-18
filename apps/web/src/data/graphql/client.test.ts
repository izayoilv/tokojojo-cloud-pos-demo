// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  graphqlData,
  graphqlFailure,
  jsonResponse,
  originRejection,
  resetCsrfCookie,
  setCsrfCookie,
  stubFetch,
  type StubRequest,
} from "../../test/fetchStub";
import {
  readCsrfToken,
  requestLogin,
  requestLogout,
  requestMe,
  setSessionExpiredHandler,
} from "./client";
import { AppError, NetworkError, RequestRejected, ServerError } from "./errors";

const apiUser = {
  id: "USR-01",
  name: "Ko Jojo Halim",
  username: "owner",
  role: "OWNER",
  isActive: true,
  lastLoginAt: null,
};

const fixtureInput = { username: "owner", password: "fixture-value" };

let stub: ReturnType<typeof stubFetch> | undefined;

function respond(request: StubRequest): Response {
  switch (request.body?.operationName) {
    case "Login":
      return graphqlData({ login: { user: apiUser } });
    case "Logout":
      return graphqlData({ logout: true });
    case "Me":
      return graphqlData({ me: apiUser });
    default:
      throw new Error(`Unexpected operation ${request.body?.operationName}`);
  }
}

afterEach(() => {
  stub?.restore();
  stub = undefined;
  resetCsrfCookie();
});

describe("GraphQL error mapping", () => {
  const mappings: Array<[string, string]> = [
    ["UNAUTHENTICATED", "Sesi berakhir. Silakan masuk kembali."],
    ["USER_DISABLED", "Akun dinonaktifkan. Hubungi admin."],
    ["FORBIDDEN", "Anda tidak punya akses."],
    ["RATE_LIMITED", "Terlalu banyak percobaan. Coba lagi nanti."],
    ["VALIDATION_FAILED", "Periksa kembali isian."],
    ["NOT_FOUND", "Data tidak ditemukan."],
    ["CONFLICT", "Data sudah berubah."],
    ["PENDING_APPROVAL", "Menunggu persetujuan OWNER/ADMIN."],
  ];

  it.each(mappings)(
    "maps HTTP 200 %s to an AppError",
    async (code, message) => {
      stub = stubFetch(() => graphqlFailure(code));

      await expect(requestMe()).rejects.toMatchObject({
        name: "AppError",
        code,
        message,
      });
    },
  );

  it("keeps the localized message and records the server detail", async () => {
    stub = stubFetch(() =>
      graphqlFailure(
        "CONFLICT",
        "Unit produk sudah dipakai transaksi dan tidak dapat dihapus.",
      ),
    );

    await expect(requestMe()).rejects.toMatchObject({
      name: "AppError",
      code: "CONFLICT",
      message: "Data sudah berubah.",
      detail: "Unit produk sudah dipakai transaksi dan tidak dapat dihapus.",
    });
  });

  it("maps every documented API error code without collapsing to unknown", async () => {
    const documented = [
      "UNAUTHENTICATED",
      "DEVICE_REVOKED",
      "USER_DISABLED",
      "OFFLINE_TOKEN_EXPIRED",
      "GRACE_EXPIRED",
      "INVALID_SIGNATURE",
      "INVALID_NONCE",
      "CLOCK_SKEW",
      "RATE_LIMITED",
      "DUPLICATE_ORDER",
      "ORDER_FLAGGED",
      "QUEUE_LIMIT",
      "FORBIDDEN",
      "SHIFT_NOT_FOUND",
      "SHIFT_CLOSED",
      "SHIFT_SYNC_REQUIRED",
      "INVALID_SHIFT",
      "CUSTOMER_INACTIVE",
      "VALIDATION_FAILED",
      "NOT_FOUND",
      "CONFLICT",
      "PENDING_APPROVAL",
      "DEVICE_PENDING",
      "STALE_CATALOG",
      "SYNC_REJECTED",
    ];
    for (const code of documented) {
      stub?.restore();
      stub = stubFetch(() => graphqlFailure(code));
      const error = await requestMe().catch((caught: unknown) => caught);
      expect(error).toMatchObject({ name: "AppError", code });
      expect((error as Error).message.length).toBeGreaterThan(0);
    }
  });

  it("turns unknown and validation codes into a generic error", async () => {
    for (const code of ["SOMETHING_NEW", "GRAPHQL_VALIDATION_FAILED"]) {
      stub?.restore();
      stub = stubFetch(() => graphqlFailure(code));

      await expect(requestMe()).rejects.toMatchObject({
        name: "AppError",
        code: "UNKNOWN",
        message: "Terjadi kesalahan. Coba lagi.",
      });
    }
  });

  it("treats a pre-GraphQL 403 as an origin rejection, not an auth failure", async () => {
    stub = stubFetch(() => originRejection());

    const error = await requestMe().catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(RequestRejected);
    expect(error).toMatchObject({ code: "REQUEST_REJECTED" });
    expect(error).not.toBeInstanceOf(AppError);
  });

  it("maps other non-2xx responses to ServerError with their status", async () => {
    stub = stubFetch(() => jsonResponse({ message: "boom" }, 503));

    await expect(requestMe()).rejects.toMatchObject({
      name: "ServerError",
      status: 503,
    });
    await expect(requestMe()).rejects.toBeInstanceOf(ServerError);
  });

  it("never treats HTTP 401 as a session signal", async () => {
    stub = stubFetch(() => jsonResponse({ message: "unauthorized" }, 401));

    const error = await requestMe().catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(ServerError);
    expect(error).not.toBeInstanceOf(AppError);
    expect(error).toMatchObject({ status: 401 });
  });

  it("maps network failures to NetworkError", async () => {
    stub = stubFetch(() => {
      throw new TypeError("network down");
    });

    await expect(requestMe()).rejects.toBeInstanceOf(NetworkError);
  });

  it("maps proxy HTML to NetworkError", async () => {
    stub = stubFetch(
      () =>
        new Response("<html>proxy</html>", {
          status: 200,
          headers: { "Content-Type": "text/html" },
        }),
    );

    await expect(requestMe()).rejects.toBeInstanceOf(NetworkError);
  });
});

describe("session-expired transport notifications", () => {
  it("notifies once when a mutation is attempted without a CSRF cookie", async () => {
    const handler = vi.fn();
    const clear = setSessionExpiredHandler(handler);
    try {
      setCsrfCookie(null);
      stub = stubFetch(respond);
      await expect(requestLogout()).rejects.toMatchObject({
        code: "UNAUTHENTICATED",
      });
      expect(stub.calls).toHaveLength(0);
      expect(handler).toHaveBeenCalledTimes(1);
      expect(handler).toHaveBeenCalledWith("UNAUTHENTICATED");
    } finally {
      clear();
    }
  });

  it("notifies once when a FORBIDDEN recheck returns UNAUTHENTICATED", async () => {
    const handler = vi.fn();
    const clear = setSessionExpiredHandler(handler);
    try {
      setCsrfCookie("csrf-one");
      stub = stubFetch((request) =>
        request.body?.operationName === "Me"
          ? graphqlFailure("UNAUTHENTICATED")
          : graphqlFailure("FORBIDDEN"),
      );
      await expect(requestLogout()).rejects.toMatchObject({
        code: "UNAUTHENTICATED",
      });
      expect(stub.calls.map((call) => call.body?.operationName)).toEqual([
        "Logout",
        "Me",
      ]);
      expect(handler).toHaveBeenCalledTimes(1);
      expect(handler).toHaveBeenCalledWith("UNAUTHENTICATED");
    } finally {
      clear();
    }
  });
});

describe("GraphQL transport headers", () => {
  it("sends X-Client-Platform WEB on every operation", async () => {
    stub = stubFetch(respond);
    setCsrfCookie("csrf-one");

    await requestMe();
    await requestLogin(fixtureInput);
    await requestLogout();

    expect(stub.calls).toHaveLength(3);
    for (const call of stub.calls) {
      expect(call.headers.get("x-client-platform")).toBe("WEB");
      expect(call.url.endsWith("/graphql")).toBe(true);
    }
  });

  it("sends the CSRF token on mutations but never on login", async () => {
    stub = stubFetch(respond);
    setCsrfCookie("csrf-one");

    await requestLogin(fixtureInput);
    await requestLogout();

    expect(stub.calls[0]?.headers.get("x-csrf-token")).toBeNull();
    expect(stub.calls[1]?.headers.get("x-csrf-token")).toBe("csrf-one");
  });

  it("reads the CSRF cookie fresh on every call", async () => {
    stub = stubFetch(respond);

    setCsrfCookie("csrf-one");
    expect(readCsrfToken()).toBe("csrf-one");
    await requestLogout();

    setCsrfCookie("csrf-two");
    expect(readCsrfToken()).toBe("csrf-two");
    await requestLogout();

    expect(stub.calls[0]?.headers.get("x-csrf-token")).toBe("csrf-one");
    expect(stub.calls[1]?.headers.get("x-csrf-token")).toBe("csrf-two");
  });

  it("does not send a mutation without a CSRF cookie", async () => {
    stub = stubFetch(respond);
    setCsrfCookie(null);

    await expect(requestLogout()).rejects.toMatchObject({
      name: "AppError",
      code: "UNAUTHENTICATED",
    });
    expect(stub.calls).toHaveLength(0);
  });
});

describe("FORBIDDEN mutation re-check", () => {
  it("keeps FORBIDDEN when me still has a session", async () => {
    stub = stubFetch((request) =>
      request.body?.operationName === "Me"
        ? graphqlData({ me: apiUser })
        : graphqlFailure("FORBIDDEN"),
    );
    setCsrfCookie("csrf-one");

    await expect(requestLogout()).rejects.toMatchObject({
      code: "FORBIDDEN",
      message: "Anda tidak punya akses.",
    });

    expect(stub.calls.map((call) => call.body?.operationName)).toEqual([
      "Logout",
      "Me",
    ]);
  });

  it("surfaces the session error when me is no longer authenticated", async () => {
    stub = stubFetch((request) =>
      request.body?.operationName === "Me"
        ? graphqlFailure("UNAUTHENTICATED")
        : graphqlFailure("FORBIDDEN"),
    );
    setCsrfCookie("csrf-one");

    await expect(requestLogout()).rejects.toMatchObject({
      code: "UNAUTHENTICATED",
      message: "Sesi berakhir. Silakan masuk kembali.",
    });

    expect(stub.calls).toHaveLength(2);
  });
});
