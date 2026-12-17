// @vitest-environment happy-dom
import { QueryClientProvider } from "@tanstack/solid-query";
import { render } from "solid-js/web";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { requestMe } from "../data/graphql/client";
import {
  APP_ERROR_MESSAGES,
  AppError,
  NetworkError,
  RequestRejected,
  ServerError,
  shouldRetryQuery,
} from "../data/graphql/errors";
import { repository } from "../data/repository";
import {
  graphqlData,
  graphqlFailure,
  resetCsrfCookie,
  setCsrfCookie,
  stubFetch,
  type StubRequest,
} from "../test/fetchStub";
import { AuthProvider, resetAuthSession, useAuth } from "./auth";
import { createAppQueryClient } from "./queryClient";

const apiUser = {
  id: "USR-01",
  name: "Ko Jojo Halim",
  username: "owner",
  role: "OWNER",
  isActive: true,
  lastLoginAt: null,
};

let auth: ReturnType<typeof useAuth> | undefined;
let dispose: (() => void) | undefined;

function Capture() {
  auth = useAuth();
  return null;
}

const wait = (milliseconds = 10) =>
  new Promise((resolve) => setTimeout(resolve, milliseconds));

beforeEach(() => {
  vi.stubEnv("VITE_DATA_SOURCE", "mock");
  resetAuthSession();
  window.history.replaceState(null, "", "/");
});

afterEach(() => {
  dispose?.();
  dispose = undefined;
  auth = undefined;
  document.body.innerHTML = "";
  window.history.replaceState(null, "", "/");
  vi.unstubAllEnvs();
});

async function mount() {
  const root = document.createElement("div");
  document.body.append(root);
  const queryClient = createAppQueryClient();
  dispose = render(
    () => (
      <QueryClientProvider client={queryClient}>
        <AuthProvider>
          <Capture />
        </AuthProvider>
      </QueryClientProvider>
    ),
    root,
  );
  await wait();
  return queryClient;
}

describe("global auth failure handler", () => {
  it("clears the cache and redirects when a fetch-backed query loses its session", async () => {
    vi.stubEnv("VITE_DATA_SOURCE", "api");
    const stub = stubFetch(() => graphqlFailure("UNAUTHENTICATED"));

    try {
      const queryClient = await mount();
      queryClient.setQueryData(["stale"], { value: 1 });
      window.history.replaceState(null, "", "/produk");

      await expect(
        queryClient.fetchQuery({
          queryKey: ["session-check"],
          queryFn: () => requestMe(),
        }),
      ).rejects.toMatchObject({ code: "UNAUTHENTICATED" });

      expect(queryClient.getQueryData(["stale"])).toBeUndefined();
      expect(window.location.pathname).toBe("/login");
      expect(auth?.notice()).toBe(APP_ERROR_MESSAGES.UNAUTHENTICATED);
    } finally {
      stub.restore();
    }
  });

  it("clears the cache and redirects from a repository request outside query callbacks", async () => {
    vi.stubEnv("VITE_DATA_SOURCE", "api");
    const stub = stubFetch((request: StubRequest) => {
      if (request.body?.operationName === "Me") {
        return graphqlData({ me: apiUser });
      }
      return graphqlFailure("UNAUTHENTICATED");
    });

    try {
      const queryClient = await mount();
      queryClient.setQueryData(["stale"], { value: 1 });
      window.history.replaceState(null, "", "/produk");

      await expect(repository.listProducts()).rejects.toMatchObject({
        code: "UNAUTHENTICATED",
      });

      expect(queryClient.getQueryData(["stale"])).toBeUndefined();
      expect(window.location.pathname).toBe("/login");
      expect(auth?.notice()).toBe(APP_ERROR_MESSAGES.UNAUTHENTICATED);
    } finally {
      stub.restore();
    }
  });

  it("clears the cache and redirects when a mutation has no CSRF cookie", async () => {
    vi.stubEnv("VITE_DATA_SOURCE", "api");
    const stub = stubFetch((request: StubRequest) => {
      if (request.body?.operationName === "Me") {
        return graphqlData({ me: apiUser });
      }
      throw new Error(`unexpected ${request.body?.operationName}`);
    });

    try {
      setCsrfCookie("csrf-one");
      const queryClient = await mount();
      setCsrfCookie(null);
      queryClient.setQueryData(["stale"], { value: 1 });
      window.history.replaceState(null, "", "/produk");

      await expect(
        repository.setProductActive("prd-1", true),
      ).rejects.toMatchObject({ code: "UNAUTHENTICATED" });

      expect(stub.calls.map((call) => call.body?.operationName)).toEqual([
        "Me",
      ]);
      expect(queryClient.getQueryData(["stale"])).toBeUndefined();
      expect(window.location.pathname).toBe("/login");
      expect(auth?.notice()).toBe(APP_ERROR_MESSAGES.UNAUTHENTICATED);
    } finally {
      resetCsrfCookie();
      stub.restore();
    }
  });

  it("clears the cache once when the FORBIDDEN recheck is unauthenticated", async () => {
    vi.stubEnv("VITE_DATA_SOURCE", "api");
    let meCalls = 0;
    const stub = stubFetch((request: StubRequest) => {
      if (request.body?.operationName === "Me") {
        meCalls += 1;
        return meCalls === 1
          ? graphqlData({ me: apiUser })
          : graphqlFailure("UNAUTHENTICATED");
      }
      if (request.body?.operationName === "WebSetProductActive") {
        return graphqlFailure("FORBIDDEN");
      }
      throw new Error(`unexpected ${request.body?.operationName}`);
    });

    try {
      setCsrfCookie("csrf-one");
      const queryClient = await mount();
      queryClient.setQueryData(["stale"], { value: 1 });
      window.history.replaceState(null, "", "/produk");

      await expect(
        repository.setProductActive("prd-1", true),
      ).rejects.toMatchObject({ code: "UNAUTHENTICATED" });

      expect(stub.calls.map((call) => call.body?.operationName)).toEqual([
        "Me",
        "WebSetProductActive",
        "Me",
      ]);
      expect(queryClient.getQueryData(["stale"])).toBeUndefined();
      expect(window.location.pathname).toBe("/login");
      expect(auth?.notice()).toBe(APP_ERROR_MESSAGES.UNAUTHENTICATED);
    } finally {
      resetCsrfCookie();
      stub.restore();
    }
  });

  it("clears the query cache and redirects to login", async () => {
    const queryClient = await mount();
    queryClient.setQueryData(["stale"], { value: 1 });
    window.history.replaceState(null, "", "/produk");

    queryClient
      .getQueryCache()
      .config.onError?.(new AppError("UNAUTHENTICATED"), {} as never);

    expect(queryClient.getQueryData(["stale"])).toBeUndefined();
    expect(window.location.pathname).toBe("/login");
    expect(auth?.notice()).toBe(APP_ERROR_MESSAGES.UNAUTHENTICATED);
  });

  it("does not redirect again when already on login", async () => {
    const queryClient = await mount();
    window.history.replaceState(null, "", "/login");

    queryClient
      .getMutationCache()
      .config.onError?.(
        new AppError("USER_DISABLED"),
        undefined,
        undefined,
        {} as never,
        {} as never,
      );

    expect(window.location.pathname).toBe("/login");
    expect(auth?.notice()).toBe(APP_ERROR_MESSAGES.USER_DISABLED);
  });
});

describe("retry policy", () => {
  it("never retries auth, forbidden, validation, conflict, or request rejection", () => {
    for (const code of [
      "UNAUTHENTICATED",
      "USER_DISABLED",
      "FORBIDDEN",
      "VALIDATION_FAILED",
      "NOT_FOUND",
      "CONFLICT",
    ] as const) {
      expect(shouldRetryQuery(0, new AppError(code))).toBe(false);
    }
    expect(shouldRetryQuery(0, new RequestRejected())).toBe(false);
  });

  it("retries network and 5xx failures at most twice", () => {
    expect(shouldRetryQuery(0, new NetworkError())).toBe(true);
    expect(shouldRetryQuery(1, new NetworkError())).toBe(true);
    expect(shouldRetryQuery(2, new NetworkError())).toBe(false);

    expect(shouldRetryQuery(0, new ServerError(500))).toBe(true);
    expect(shouldRetryQuery(2, new ServerError(503))).toBe(false);
    expect(shouldRetryQuery(0, new ServerError(400))).toBe(false);
  });

  it("never retries mutations", async () => {
    const queryClient = await mount();
    expect(queryClient.getDefaultOptions().mutations?.retry).toBe(false);
  });
});
