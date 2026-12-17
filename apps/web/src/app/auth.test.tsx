// @vitest-environment happy-dom
import { QueryClientProvider } from "@tanstack/solid-query";
import { render } from "solid-js/web";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  keyedClientRequestId,
  loadReturnIntents,
  resetKeyedIntents,
  saveReturnIntent,
} from "../data/mutations";
import { queryKeys } from "../data/queryKeys";
import {
  graphqlData,
  graphqlFailure,
  jsonResponse,
  resetCsrfCookie,
  setCsrfCookie,
  stubFetch,
  type StubRequest,
} from "../test/fetchStub";
import {
  AuthProvider,
  expireAuthSession,
  resetAuthSession,
  useAuth,
} from "./auth";
import { createAppQueryClient } from "./queryClient";

const apiUser = {
  id: "USR-01",
  name: "Ko Jojo Halim",
  username: "owner",
  role: "OWNER",
  isActive: true,
  lastLoginAt: null,
};

const secondUser = {
  id: "USR-02",
  name: "Kasir Dua",
  username: "kasir2",
  role: "CASHIER",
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
  resetKeyedIntents();
  sessionStorage.clear();
  localStorage.clear();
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

describe("persisted intent lifecycle", () => {
  const payload = { marker: "persisted-probe" };
  const seedIntents = () => {
    const key = keyedClientRequestId("createTransfer", payload);
    const returnIntent = {
      id: crypto.randomUUID(),
      fingerprint: "return-fingerprint",
    };
    saveReturnIntent("USR-01", "sale-1", returnIntent);
    return { key, returnIntent };
  };

  it("clears persisted intents when load finds an expired session", async () => {
    const { key } = seedIntents();
    stub = stubFetch(() => graphqlFailure("UNAUTHENTICATED"));
    mount();
    await waitUntilReady();

    expect(keyedClientRequestId("createTransfer", payload)).not.toBe(key);
    expect(loadReturnIntents("USR-01").get("sale-1")).toBeUndefined();
  });

  it("keeps intents for the same user and clears them for a different login", async () => {
    const { key, returnIntent } = seedIntents();
    let nextUser = apiUser;
    stub = stubFetch((request) => {
      if (operation(request) === "Me") {
        return graphqlData({ me: apiUser });
      }
      if (operation(request) === "Login") {
        return graphqlData({ login: { user: nextUser } });
      }
      throw new Error("unexpected operation");
    });
    mount();
    await waitUntilReady();

    expect(keyedClientRequestId("createTransfer", payload)).toBe(key);
    expect(loadReturnIntents("USR-01").get("sale-1")).toEqual(returnIntent);

    nextUser = apiUser;
    await auth!.login("owner", fixtureInput);
    expect(loadReturnIntents("USR-01").get("sale-1")).toEqual(returnIntent);
    expect(keyedClientRequestId("createTransfer", payload)).toBe(key);

    nextUser = secondUser;
    await auth!.login("kasir2", fixtureInput);
    expect(loadReturnIntents("USR-01").get("sale-1")).toBeUndefined();
    expect(keyedClientRequestId("createTransfer", payload)).not.toBe(key);
  });

  for (const meFailure of ["503", "network"] as const) {
    it(`clears intents for a different login after /me fails with ${meFailure}`, async () => {
      const { key } = seedIntents();
      stub = stubFetch((request) => {
        if (operation(request) === "Me") {
          return graphqlData({ me: apiUser });
        }
        throw new Error(`unexpected ${operation(request)}`);
      });
      mount();
      await waitUntilReady();
      expect(sessionStorage.getItem("tokojojo:intent-owner")).toBe("USR-01");

      dispose?.();
      dispose = undefined;
      auth = undefined;
      document.body.innerHTML = "";
      stub.restore();
      resetAuthSession();
      stub = stubFetch((request) => {
        if (operation(request) === "Me") {
          if (meFailure === "503") {
            return jsonResponse({ message: "boom" }, 503);
          }
          return Promise.reject(new TypeError("network"));
        }
        if (operation(request) === "Login") {
          return graphqlData({ login: { user: secondUser } });
        }
        throw new Error(`unexpected ${operation(request)}`);
      });
      mount();
      await waitUntilReady();

      expect(keyedClientRequestId("createTransfer", payload)).toBe(key);
      expect(loadReturnIntents("USR-01").get("sale-1")).toBeDefined();

      await auth!.login("kasir2", fixtureInput);
      expect(loadReturnIntents("USR-01").get("sale-1")).toBeUndefined();
      expect(keyedClientRequestId("createTransfer", payload)).not.toBe(key);
    });

    it(`keeps intents for the same login after /me fails with ${meFailure}`, async () => {
      const { key, returnIntent } = seedIntents();
      stub = stubFetch((request) => {
        if (operation(request) === "Me") {
          return graphqlData({ me: apiUser });
        }
        throw new Error(`unexpected ${operation(request)}`);
      });
      mount();
      await waitUntilReady();

      dispose?.();
      dispose = undefined;
      auth = undefined;
      document.body.innerHTML = "";
      stub.restore();
      resetAuthSession();
      stub = stubFetch((request) => {
        if (operation(request) === "Me") {
          if (meFailure === "503") {
            return jsonResponse({ message: "boom" }, 503);
          }
          return Promise.reject(new TypeError("network"));
        }
        if (operation(request) === "Login") {
          return graphqlData({ login: { user: apiUser } });
        }
        throw new Error(`unexpected ${operation(request)}`);
      });
      mount();
      await waitUntilReady();

      await auth!.login("owner", fixtureInput);
      expect(keyedClientRequestId("createTransfer", payload)).toBe(key);
      expect(loadReturnIntents("USR-01").get("sale-1")).toEqual(returnIntent);
    });
  }
});

describe("API login", () => {
  it("bootstraps the current user from me on mount", async () => {
    stub = stubFetch((request) =>
      operation(request) === "Me"
        ? graphqlData({ me: apiUser })
        : (() => {
            throw new Error(`unexpected ${operation(request)}`);
          })(),
    );
    mount();
    await waitUntilReady();

    expect(auth!.user()).toMatchObject({
      id: "USR-01",
      name: "Ko Jojo Halim",
      role: "OWNER",
    });
    expect(stub.calls.map(operation)).toEqual(["Me"]);
  });

  it("never shows one user's cached data after another user logs in", async () => {
    let logins = 0;
    stub = stubFetch((request) => {
      if (operation(request) === "Me") {
        return graphqlFailure("UNAUTHENTICATED");
      }
      if (operation(request) === "Login") {
        logins += 1;
        return graphqlData({
          login: { user: logins === 1 ? apiUser : secondUser },
        });
      }
      throw new Error(`unexpected ${operation(request)}`);
    });
    const { queryClient } = mount();
    await waitUntilReady();

    await auth!.login("owner", fixtureInput);
    queryClient.setQueryData(queryKeys.products("USR-01"), {
      secret: "first user",
    });

    await auth!.login("kasir2", fixtureInput);

    expect(auth!.user()?.id).toBe("USR-02");
    expect(queryClient.getQueryData(queryKeys.products("USR-01"))).toBe(
      undefined,
    );
    expect(queryKeys.products("USR-01")).not.toEqual(
      queryKeys.products("USR-02"),
    );
  });

  it("stores the intent owner and clears cached data", async () => {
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
    expect(sessionStorage.getItem("tokojojo:intent-owner")).toBe("USR-01");
    expect(sessionStorage.length).toBe(1);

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
  it("keeps the session until Logout settles, then clears it", async () => {
    let releaseLogout: (() => void) | undefined;
    stub = stubFetch((request) => {
      if (operation(request) === "Me") {
        return graphqlData({ me: apiUser });
      }
      if (operation(request) === "Login") {
        return graphqlData({ login: { user: apiUser } });
      }
      if (operation(request) === "Logout") {
        return new Promise<Response>((resolve) => {
          releaseLogout = () => resolve(graphqlData({ logout: true }));
        });
      }
      throw new Error("unexpected operation");
    });
    setCsrfCookie("csrf-one");
    const { queryClient } = mount();
    await waitUntilReady();
    await auth!.login("owner", fixtureInput);

    queryClient.setQueryData(["stale"], { value: 1 });
    const pending = auth!.logout();
    await wait();
    expect(stub.calls.some((request) => operation(request) === "Logout")).toBe(
      true,
    );
    expect(auth!.user()?.id).toBe("USR-01");
    expect(queryClient.getQueryData(["stale"])).toEqual({ value: 1 });

    releaseLogout?.();
    const result = await pending;

    expect(auth!.user()).toBeNull();
    expect(result).toEqual({ serverRevoked: true, superseded: false });
    expect(queryClient.getQueryData(["stale"])).toBeUndefined();
  });

  it("serializes a new login behind an in-flight logout", async () => {
    let releaseLogout: (() => void) | undefined;
    let logins = 0;
    stub = stubFetch((request) => {
      if (operation(request) === "Me") {
        return graphqlData({ me: apiUser });
      }
      if (operation(request) === "Login") {
        logins += 1;
        return graphqlData({
          login: { user: logins === 1 ? apiUser : secondUser },
        });
      }
      if (operation(request) === "Logout") {
        return new Promise<Response>((resolve) => {
          releaseLogout = () => resolve(graphqlData({ logout: true }));
        });
      }
      throw new Error("unexpected operation");
    });
    setCsrfCookie("csrf-one");
    mount();
    await waitUntilReady();
    await auth!.login("owner", fixtureInput);

    const logoutPromise = auth!.logout();
    const loginPromise = auth!.login("kasir2", fixtureInput);
    await wait();

    expect(
      stub.calls.filter((request) => operation(request) === "Login"),
    ).toHaveLength(1);

    releaseLogout?.();
    const [result] = await Promise.all([logoutPromise, loginPromise]);

    expect(result).toEqual({ serverRevoked: true, superseded: false });
    expect(auth!.user()?.id).toBe("USR-02");
    expect(stub.calls.map(operation)).toEqual([
      "Me",
      "Login",
      "Logout",
      "Login",
    ]);
  });

  it("shares one Logout request between concurrent logout calls", async () => {
    let releaseLogout: (() => void) | undefined;
    stub = stubFetch((request) => {
      if (operation(request) === "Me") {
        return graphqlData({ me: apiUser });
      }
      if (operation(request) === "Login") {
        return graphqlData({ login: { user: apiUser } });
      }
      if (operation(request) === "Logout") {
        return new Promise<Response>((resolve) => {
          releaseLogout = () => resolve(graphqlData({ logout: true }));
        });
      }
      throw new Error("unexpected operation");
    });
    setCsrfCookie("csrf-one");
    mount();
    await waitUntilReady();
    await auth!.login("owner", fixtureInput);

    const first = auth!.logout();
    const second = auth!.logout();
    await wait();
    expect(
      stub.calls.filter((request) => operation(request) === "Logout"),
    ).toHaveLength(1);

    releaseLogout?.();
    const [firstResult, secondResult] = await Promise.all([first, second]);

    expect(firstResult).toEqual({ serverRevoked: true, superseded: false });
    expect(secondResult).toEqual(firstResult);
    expect(auth!.user()).toBeNull();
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
    const result = await auth!.logout();

    expect(auth!.user()).toBeNull();
    expect(result).toEqual({ serverRevoked: false, superseded: false });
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
    const result = await auth!.logout();

    expect(auth!.user()).toBeNull();
    expect(result).toEqual({ serverRevoked: false, superseded: false });
    expect(queryClient.getQueryData(["stale"])).toBeUndefined();
    expect(stub.calls.some((request) => operation(request) === "Logout")).toBe(
      false,
    );
  });

  it("handles an expired session during logout once without looping", async () => {
    stub = stubFetch((request) => {
      if (operation(request) === "Me") {
        return graphqlData({ me: apiUser });
      }
      if (operation(request) === "Login") {
        return graphqlData({ login: { user: apiUser } });
      }
      if (operation(request) === "Logout") {
        return graphqlFailure("UNAUTHENTICATED");
      }
      throw new Error("unexpected operation");
    });
    setCsrfCookie("csrf-one");
    mount();
    await waitUntilReady();
    await auth!.login("owner", fixtureInput);

    const result = await auth!.logout();

    expect(result).toEqual({ serverRevoked: false, superseded: true });
    expect(auth!.user()).toBeNull();
    expect(auth!.notice()).toBe("Sesi berakhir. Silakan masuk kembali.");
    expect(
      stub.calls.filter((request) => operation(request) === "Logout"),
    ).toHaveLength(1);
    expect(window.location.pathname).toBe("/login");
  });

  it("resets keyed intents on logout", async () => {
    stub = stubFetch(() => graphqlFailure("UNAUTHENTICATED"));
    mount();
    await waitUntilReady();

    const payload = { items: [{ productId: "prd-1", qty: "1.000" }] };
    const before = keyedClientRequestId("createTransfer", payload);
    await auth!.logout();
    const after = keyedClientRequestId("createTransfer", payload);

    expect(after).not.toBe(before);
  });

  it("aborts Logout after the timeout, surfaces failure, and allows login", async () => {
    let logoutAborted = false;
    stub = stubFetch((request) => {
      if (operation(request) === "Me") {
        return graphqlData({ me: apiUser });
      }
      if (operation(request) === "Login") {
        return graphqlData({ login: { user: apiUser } });
      }
      if (operation(request) === "Logout") {
        return new Promise<Response>((_resolve, reject) => {
          const abort = () => {
            logoutAborted = true;
            reject(new DOMException("aborted", "AbortError"));
          };
          if (request.signal.aborted) abort();
          else request.signal.addEventListener("abort", abort, { once: true });
        });
      }
      throw new Error("unexpected operation");
    });
    setCsrfCookie("csrf-one");
    mount();
    await waitUntilReady();
    await auth!.login("owner", fixtureInput);

    vi.useFakeTimers();
    try {
      let settled = false;
      const logoutPromise = auth!.logout().then((result) => {
        settled = true;
        return result;
      });
      const loginPromise = auth!.login("owner", fixtureInput);

      await vi.advanceTimersByTimeAsync(10_000 - 1);
      expect(settled).toBe(false);
      expect(logoutAborted).toBe(false);

      await vi.advanceTimersByTimeAsync(2);
      expect(settled).toBe(true);
      expect(logoutAborted).toBe(true);

      const result = await logoutPromise;
      expect(result).toEqual({ serverRevoked: false, superseded: false });
      await loginPromise;
      expect(auth!.user()?.id).toBe("USR-01");
      expect(stub.calls.map(operation)).toEqual([
        "Me",
        "Login",
        "Logout",
        "Login",
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("marks logout superseded and keeps the expiry notice when the session expires", async () => {
    let releaseLogout: (() => void) | undefined;
    stub = stubFetch((request) => {
      if (operation(request) === "Me") {
        return graphqlData({ me: apiUser });
      }
      if (operation(request) === "Login") {
        return graphqlData({ login: { user: apiUser } });
      }
      if (operation(request) === "Logout") {
        return new Promise<Response>((resolve) => {
          releaseLogout = () => resolve(graphqlData({ logout: true }));
        });
      }
      throw new Error("unexpected operation");
    });
    setCsrfCookie("csrf-one");
    mount();
    await waitUntilReady();
    await auth!.login("owner", fixtureInput);

    const pending = auth!.logout();
    await wait();
    expireAuthSession("UNAUTHENTICATED");
    releaseLogout?.();
    const result = await pending;

    expect(result).toEqual({ serverRevoked: true, superseded: true });
    expect(auth!.user()).toBeNull();
    expect(auth!.notice()).toBe("Sesi berakhir. Silakan masuk kembali.");
    expect(window.location.pathname).toBe("/login");
  });

  it("does not let a stale logout clear a newer session after expiry", async () => {
    let releaseLogout: (() => void) | undefined;
    let logins = 0;
    stub = stubFetch((request) => {
      if (operation(request) === "Me") {
        return graphqlData({ me: apiUser });
      }
      if (operation(request) === "Login") {
        logins += 1;
        return graphqlData({
          login: { user: logins === 1 ? apiUser : secondUser },
        });
      }
      if (operation(request) === "Logout") {
        return new Promise<Response>((resolve) => {
          releaseLogout = () => resolve(graphqlData({ logout: true }));
        });
      }
      throw new Error("unexpected operation");
    });
    setCsrfCookie("csrf-one");
    mount();
    await waitUntilReady();
    await auth!.login("owner", fixtureInput);

    const pendingLogout = auth!.logout();
    await wait();
    expireAuthSession("UNAUTHENTICATED");
    const pendingLogin = auth!.login("kasir2", fixtureInput);
    releaseLogout?.();
    const [logoutResult] = await Promise.all([pendingLogout, pendingLogin]);

    expect(logoutResult.superseded).toBe(true);
    expect(auth!.user()?.id).toBe("USR-02");
  });
});
