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
} from "../data/graphql/client";
import {
  APP_ERROR_MESSAGES,
  AppError,
  isSessionError,
} from "../data/graphql/errors";
import { resetKeyedIntents } from "../data/mutations";
import { repository } from "../data/repository";
import type { User } from "../data/types";
import { isMockDataSource } from "./dataSource";

type SessionNoticeCode = "UNAUTHENTICATED" | "USER_DISABLED";

type AuthContextValue = {
  user: () => User | null;
  ready: () => boolean;
  notice: () => string | null;
  clearNotice: () => void;
  login: (username: string, password: string) => Promise<void>;
  logout: () => Promise<{ serverRevoked: boolean }>;
};

const [user, setUser] = createSignal<User | null>(null);
const [ready, setReady] = createSignal(false);
const [notice, setNotice] = createSignal<string | null>(null);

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

export function redirectToLogin(): void {
  if (typeof window === "undefined") return;
  if (window.location.pathname === "/login") return;

  window.history.replaceState(null, "", "/login");
  window.dispatchEvent(new PopStateEvent("popstate"));
}

export function expireAuthSession(code: SessionNoticeCode): void {
  setUser(null);
  setReady(true);
  setNotice(APP_ERROR_MESSAGES[code]);
  resetKeyedIntents();
  redirectToLogin();
}

export function resetAuthSession(): void {
  setUser(null);
  setNotice(null);
  setReady(false);
}

export function AuthProvider(props: { children: JSX.Element }) {
  const queryClient = useQueryClient();
  let active = true;

  resetAuthSession();
  onCleanup(() => {
    active = false;
  });

  onMount(() => {
    if (isMockDataSource()) {
      setReady(true);
      return;
    }

    void (async () => {
      try {
        const current = await requestMe();
        if (active) setUser(toUser(current));
      } catch (error) {
        if (active && isSessionError(error) && error.code === "USER_DISABLED") {
          setNotice(APP_ERROR_MESSAGES.USER_DISABLED);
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
      if (isMockDataSource()) {
        const nextUser = await repository.login(username, password);
        setUser(nextUser);
        setNotice(null);
        queryClient.clear();
        return;
      }

      try {
        const apiUser = await requestLogin({ username, password });
        setUser(toUser(apiUser));
        setNotice(null);
        queryClient.clear();
      } catch (error) {
        if (error instanceof AppError && error.code === "UNAUTHENTICATED") {
          throw new AppError("INVALID_CREDENTIALS");
        }
        throw error;
      }
    },
    async logout() {
      setUser(null);
      setNotice(null);
      queryClient.clear();
      resetKeyedIntents();

      if (isMockDataSource()) {
        return { serverRevoked: true };
      }
      if (!readCsrfToken()) {
        return { serverRevoked: false };
      }

      try {
        await requestLogout();
        return { serverRevoked: true };
      } catch {
        return { serverRevoked: false };
      }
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
