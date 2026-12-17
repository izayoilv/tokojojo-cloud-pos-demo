import { useQueryClient } from "@tanstack/solid-query";
import type { JSX } from "solid-js";
import {
  createContext,
  createSignal,
  onCleanup,
  onMount,
  useContext,
} from "solid-js";

import type { MeQuery } from "../data/gql/graphql";
import {
  readCsrfToken,
  requestLogin,
  requestLogout,
  requestMe,
  setSessionExpiredHandler,
} from "../data/graphql/client";
import {
  APP_ERROR_MESSAGES,
  AppError,
  isSessionError,
} from "../data/graphql/errors";
import { adoptIntentOwner, resetKeyedIntents } from "../data/mutations";
import { repository } from "../data/repository";
import type { User } from "../data/types";
import { isMockDataSource } from "./dataSource";

type SessionNoticeCode = "UNAUTHENTICATED" | "USER_DISABLED";

export type LogoutResult = {
  serverRevoked: boolean;
  superseded: boolean;
};

type AuthContextValue = {
  user: () => User | null;
  ready: () => boolean;
  notice: () => string | null;
  clearNotice: () => void;
  login: (username: string, password: string) => Promise<void>;
  logout: () => Promise<LogoutResult>;
};

const LOGOUT_TIMEOUT_MS = 10_000;

const [user, setUser] = createSignal<User | null>(null);
const [ready, setReady] = createSignal(false);
const [notice, setNotice] = createSignal<string | null>(null);
let sessionVersion = 0;

const AuthContext = createContext<AuthContextValue>();

function toUser(apiUser: MeQuery["me"]): User {
  return {
    id: apiUser.id,
    name: apiUser.name,
    username: apiUser.username,
    role: apiUser.role as User["role"],
    email: "",
    phone: "",
    active: apiUser.isActive,
    lastLogin: apiUser.lastLoginAt ?? "",
  };
}

function adoptLoginUser(nextUser: User): void {
  const previous = user();
  if (previous && previous.id !== nextUser.id) {
    resetKeyedIntents();
  }
  adoptIntentOwner(nextUser.id);
  setUser(nextUser);
}

export function redirectToLogin(): void {
  if (typeof window === "undefined") return;
  if (window.location.pathname === "/login") return;

  window.history.replaceState(null, "", "/login");
  window.dispatchEvent(new PopStateEvent("popstate"));
}

export function expireAuthSession(code: SessionNoticeCode): void {
  sessionVersion += 1;
  setUser(null);
  setReady(true);
  setNotice(APP_ERROR_MESSAGES[code]);
  resetKeyedIntents();
  redirectToLogin();
}

export function resetAuthSession(): void {
  sessionVersion += 1;
  setUser(null);
  setNotice(null);
  setReady(false);
}

export function AuthProvider(props: { children: JSX.Element }) {
  const queryClient = useQueryClient();
  let active = true;
  let logoutInFlight: Promise<LogoutResult> | null = null;

  resetAuthSession();
  const clearSessionExpiredHandler = setSessionExpiredHandler((code) => {
    queryClient.clear();
    expireAuthSession(code);
  });
  onCleanup(() => {
    active = false;
    clearSessionExpiredHandler();
  });

  onMount(() => {
    if (isMockDataSource()) {
      setReady(true);
      return;
    }

    void (async () => {
      try {
        const current = await requestMe();
        if (active) {
          adoptIntentOwner(current.id);
          setUser(toUser(current));
        }
      } catch (error) {
        if (active && isSessionError(error)) {
          resetKeyedIntents();
          if (error.code === "USER_DISABLED") {
            setNotice(APP_ERROR_MESSAGES.USER_DISABLED);
          }
        }
      } finally {
        if (active) setReady(true);
      }
    })();
  });

  const value: AuthContextValue = {
    user,
    ready,
    notice,
    clearNotice: () => setNotice(null),
    async login(username, password) {
      const pendingLogout = logoutInFlight;
      if (pendingLogout) await pendingLogout;

      if (isMockDataSource()) {
        const nextUser = await repository.login(username, password);
        sessionVersion += 1;
        adoptLoginUser(nextUser);
        setNotice(null);
        queryClient.clear();
        return;
      }

      try {
        const apiUser = await requestLogin({ username, password });
        sessionVersion += 1;
        adoptLoginUser(toUser(apiUser));
        setNotice(null);
        queryClient.clear();
      } catch (error) {
        if (error instanceof AppError && error.code === "UNAUTHENTICATED") {
          throw new AppError("INVALID_CREDENTIALS");
        }
        throw error;
      }
    },
    logout() {
      if (logoutInFlight) return logoutInFlight;

      const startVersion = sessionVersion;
      const run = async (): Promise<LogoutResult> => {
        let serverRevoked = false;
        if (isMockDataSource()) {
          serverRevoked = true;
        } else if (readCsrfToken()) {
          const controller = new AbortController();
          const timeout = setTimeout(
            () => controller.abort(),
            LOGOUT_TIMEOUT_MS,
          );
          try {
            await requestLogout(controller.signal);
            serverRevoked = true;
          } catch {
            serverRevoked = false;
          } finally {
            clearTimeout(timeout);
          }
        }

        const superseded = sessionVersion !== startVersion;
        if (!superseded) {
          sessionVersion += 1;
          setUser(null);
          setNotice(null);
          queryClient.clear();
          resetKeyedIntents();
        }
        return { serverRevoked, superseded };
      };

      logoutInFlight = run().finally(() => {
        logoutInFlight = null;
      });
      return logoutInFlight;
    },
  };

  return (
    <AuthContext.Provider value={value}>{props.children}</AuthContext.Provider>
  );
}

export function useAuth(): AuthContextValue {
  const context = useContext(AuthContext);

  if (!context) {
    throw new Error("useAuth must be used inside AuthProvider");
  }

  return context;
}
