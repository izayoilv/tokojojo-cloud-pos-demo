// @vitest-environment happy-dom
import { QueryClientProvider } from "@tanstack/solid-query";
import { render } from "solid-js/web";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  graphqlData,
  graphqlFailure,
  jsonResponse,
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

const fixtureInput = "fixture-value";

let auth: ReturnType<typeof useAuth> | undefined;
let stub: ReturnType<typeof stubFetch> | undefined;
let dispose: (() => void) | undefined;

function Capture() {
  auth = useAuth();
  return null;
}

function mount() {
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
  return { queryClient };
}

const wait = (milliseconds = 10) =>
  new Promise((resolve) => setTimeout(resolve, milliseconds));

async function waitUntilReady() {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    if (auth?.ready()) return;
    await wait(5);
  }
  throw new Error("auth did not become ready");
}

function operation(request: StubRequest): string | undefined {
  return request.body?.operationName;
}

beforeEach(() => {
  vi.stubEnv("VITE_DATA_SOURCE", "api");
  resetAuthSession();
  window.history.replaceState(null, "", "/");
});

afterEach(() => {
  dispose?.();
  dispose = undefined;
  auth = undefined;
  document.body.innerHTML = "";
  window.history.replaceState(null, "", "/");
  stub?.restore();
  stub = undefined;
  resetCsrfCookie();
  vi.unstubAllEnvs();
});

describe("API login", () => {
  it("stores only the session user and clears cached data", async () => {
    stub = stubFetch((request) => {
      if (operation(request) === "Me") {
        return graphqlFailure("UNAUTHENTICATED");
      }
      if (operation(request) === "Login") {
        return graphqlData({ login: { user: apiUser } });
      }
      throw new Error("unexpected operation");
    });
    const { queryClient } = mount();
    await waitUntilReady();

    queryClient.setQueryData(["stale"], { value: 1 });
    await auth!.login("owner", fixtureInput);

    expect(auth!.user()).toMatchObject({
      id: "USR-01",
      name: "Ko Jojo Halim",
      role: "OWNER",
    });
    expect(queryClient.getQueryData(["stale"])).toBeUndefined();
    expect(localStorage.length).toBe(0);
    expect(sessionStorage.length).toBe(0);

    const login = stub.calls.find((request) => operation(request) === "Login");
    expect(login?.headers.get("x-client-platform")).toBe("WEB");
    expect(login?.headers.get("x-csrf-token")).toBeNull();
  });

  it("shows a generic message for bad credentials", async () => {
    stub = stubFetch((request) =>
      operation(request) === "Me"
        ? graphqlFailure("UNAUTHENTICATED")
        : graphqlFailure("UNAUTHENTICATED"),
    );
    mount();
    await waitUntilReady();

    await expect(auth!.login("owner", "wrong")).rejects.toMatchObject({
      name: "AppError",
      code: "INVALID_CREDENTIALS",
      message: "Username atau password salah.",
    });
    expect(auth!.user()).toBeNull();
  });

  it("maps rate limiting and disabled accounts to their copy", async () => {
    for (const [code, message] of [
      ["RATE_LIMITED", "Terlalu banyak percobaan. Coba lagi nanti."],
      ["USER_DISABLED", "Akun dinonaktifkan. Hubungi admin."],
    ] as const) {
      stub?.restore();
      stub = stubFetch((request) =>
        operation(request) === "Me"
          ? graphqlFailure("UNAUTHENTICATED")
          : graphqlFailure(code),
      );
      resetAuthSession();
      const { queryClient } = mount();
      await waitUntilReady();

      await expect(auth!.login("owner", fixtureInput)).rejects.toMatchObject({
        code,
        message,
      });

      dispose?.();
      dispose = undefined;
      auth = undefined;
      document.body.innerHTML = "";
      queryClient.clear();
    }
  });
});

describe("logout", () => {
  it("calls Logout, then clears the session user and query cache", async () => {
    stub = stubFetch((request) => {
      if (operation(request) === "Me") {
        return graphqlData({ me: apiUser });
      }
      if (operation(request) === "Login") {
        return graphqlData({ login: { user: apiUser } });
      }
      if (operation(request) === "Logout") {
        return graphqlData({ logout: true });
      }
      throw new Error("unexpected operation");
    });
    setCsrfCookie("csrf-one");
    const { queryClient } = mount();
    await waitUntilReady();
    await auth!.login("owner", fixtureInput);

    queryClient.setQueryData(["stale"], { value: 1 });
    await auth!.logout();

    expect(auth!.user()).toBeNull();
    expect(queryClient.getQueryData(["stale"])).toBeUndefined();
    expect(stub.calls.some((request) => operation(request) === "Logout")).toBe(
      true,
    );
  });

  it("still clears local state when Logout fails", async () => {
    stub = stubFetch((request) => {
      if (operation(request) === "Me") {
        return graphqlData({ me: apiUser });
      }
      if (operation(request) === "Login") {
        return graphqlData({ login: { user: apiUser } });
      }
      return jsonResponse({ message: "boom" }, 503);
    });
    setCsrfCookie("csrf-one");
    const { queryClient } = mount();
    await waitUntilReady();
    await auth!.login("owner", fixtureInput);

    queryClient.setQueryData(["stale"], { value: 1 });
    await auth!.logout();

    expect(auth!.user()).toBeNull();
    expect(queryClient.getQueryData(["stale"])).toBeUndefined();
  });

  it("clears local state without sending when the CSRF cookie is gone", async () => {
    stub = stubFetch((request) => {
      if (operation(request) === "Me") {
        return graphqlData({ me: apiUser });
      }
      if (operation(request) === "Login") {
        return graphqlData({ login: { user: apiUser } });
      }
      return graphqlData({ logout: true });
    });
    setCsrfCookie("csrf-one");
    const { queryClient } = mount();
    await waitUntilReady();
    await auth!.login("owner", fixtureInput);
    setCsrfCookie(null);

    queryClient.setQueryData(["stale"], { value: 1 });
    await auth!.logout();

    expect(auth!.user()).toBeNull();
    expect(queryClient.getQueryData(["stale"])).toBeUndefined();
    expect(stub.calls.some((request) => operation(request) === "Logout")).toBe(
      false,
    );
  });
});
