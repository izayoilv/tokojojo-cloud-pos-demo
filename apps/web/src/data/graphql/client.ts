import { type DocumentNode, Kind } from "graphql";
import { ClientError, GraphQLClient } from "graphql-request";

import {
  LoginDocument,
  type LoginMutation,
  type LoginMutationVariables,
  LogoutDocument,
  type LogoutMutation,
  MeDocument,
  type MeQuery,
} from "../gql/graphql";
import {
  API_ERROR_CODES,
  AppError,
  type AppErrorCode,
  isSessionError,
  NetworkError,
  RequestRejected,
  ServerError,
} from "./errors";

export const CSRF_COOKIE = "__Host-tokojojo_csrf";

const GRAPHQL_PATH = "/graphql";
const CLIENT_PLATFORM_HEADER = "X-Client-Platform";
const CSRF_HEADER = "X-CSRF-Token";

function graphqlEndpoint(): string {
  if (typeof window !== "undefined" && window.location.origin) {
    return new URL(GRAPHQL_PATH, window.location.origin).toString();
  }

  return new URL(GRAPHQL_PATH, "http://localhost").toString();
}

const client = new GraphQLClient(graphqlEndpoint(), {
  credentials: "include",
  headers: {
    [CLIENT_PLATFORM_HEADER]: "WEB",
  },
});

type OperationKind = "query" | "mutation" | "subscription" | "unknown";

function operationKind(document: DocumentNode): OperationKind {
  const definition = document.definitions.find(
    (entry) => entry.kind === Kind.OPERATION_DEFINITION,
  );

  return definition?.kind === Kind.OPERATION_DEFINITION
    ? definition.operation
    : "unknown";
}

/**
 * Read the CSRF cookie on every call. It is never cached, stored in a signal,
 * persisted, or logged.
 */
export function readCsrfToken(): string | null {
  if (typeof document === "undefined") return null;

  for (const part of document.cookie.split(";")) {
    const entry = part.trim();
    const separator = entry.indexOf("=");
    if (separator === -1) continue;

    const name = entry.slice(0, separator);
    if (name !== CSRF_COOKIE) continue;

    const value = entry.slice(separator + 1);
    try {
      return decodeURIComponent(value);
    } catch {
      return value;
    }
  }

  return null;
}

const API_ERROR_CODE_SET = new Set<string>(API_ERROR_CODES);

type SessionExpiredHandler = (
  code: "UNAUTHENTICATED" | "USER_DISABLED",
) => void;

let sessionExpiredHandler: SessionExpiredHandler | null = null;

export function setSessionExpiredHandler(
  handler: SessionExpiredHandler | null,
): () => void {
  sessionExpiredHandler = handler;
  return () => {
    if (sessionExpiredHandler === handler) sessionExpiredHandler = null;
  };
}

function mapErrorCode(code: unknown, detail?: string): AppError {
  if (typeof code !== "string") {
    return new AppError("UNKNOWN", undefined, undefined, detail);
  }

  if (API_ERROR_CODE_SET.has(code)) {
    return new AppError(code as AppErrorCode, undefined, undefined, detail);
  }

  return new AppError("UNKNOWN", undefined, undefined, detail);
}

type SendOptions = {
  csrf?: "required" | "skip";
  checkForbiddenSession?: boolean;
  notifySessionExpired?: boolean;
  signal?: AbortSignal;
};

async function recheckSession(): Promise<void> {
  try {
    await send<MeQuery>(MeDocument, undefined, {
      checkForbiddenSession: false,
      notifySessionExpired: false,
    });
  } catch (error) {
    if (isSessionError(error)) throw error;
  }
}

function notifySessionExpired(error: unknown, options: SendOptions): void {
  if (
    options.notifySessionExpired === false ||
    !isSessionError(error) ||
    !sessionExpiredHandler
  ) {
    return;
  }
  try {
    sessionExpiredHandler(error.code);
  } catch {
    // A UI handler failure must not replace the transport error.
  }
}

async function mapRequestError(
  error: unknown,
  kind: OperationKind,
  options: SendOptions,
): Promise<Error> {
  if (error instanceof ClientError) {
    const { response } = error;
    const first = response.errors?.[0];

    if (response.status === 403 && !first) {
      return new RequestRejected();
    }

    if (first) {
      const mapped = mapErrorCode(first.extensions?.code, first.message);

      if (
        kind === "mutation" &&
        mapped.code === "FORBIDDEN" &&
        options.checkForbiddenSession !== false
      ) {
        await recheckSession();
      }

      return mapped;
    }

    return new ServerError(response.status);
  }

  if (error instanceof AppError) return error;

  return new NetworkError();
}

async function send<T>(
  document: DocumentNode,
  variables?: Record<string, unknown>,
  options: SendOptions = {},
): Promise<T> {
  const kind = operationKind(document);
  const requestHeaders: Record<string, string> = {};

  if (kind === "mutation" && options.csrf !== "skip") {
    const csrf = readCsrfToken();
    if (!csrf) {
      const error = new AppError("UNAUTHENTICATED");
      notifySessionExpired(error, options);
      throw error;
    }
    requestHeaders[CSRF_HEADER] = csrf;
  }

  try {
    return await client.request<T>({
      document,
      variables,
      requestHeaders,
      signal: options.signal,
    });
  } catch (error) {
    let mapped: Error;
    try {
      mapped = await mapRequestError(error, kind, options);
    } catch (recheckError) {
      notifySessionExpired(recheckError, options);
      throw recheckError;
    }
    notifySessionExpired(mapped, options);
    throw mapped;
  }
}

export async function requestLogin(
  input: LoginMutationVariables["input"],
): Promise<LoginMutation["login"]["user"]> {
  const result = await send<LoginMutation>(
    LoginDocument,
    { input },
    { csrf: "skip", checkForbiddenSession: false, notifySessionExpired: false },
  );

  return result.login.user;
}

export async function requestMe(): Promise<MeQuery["me"]> {
  const result = await send<MeQuery>(MeDocument, undefined, {
    notifySessionExpired: false,
  });
  return result.me;
}

export async function requestLogout(signal?: AbortSignal): Promise<boolean> {
  const result = await send<LogoutMutation>(LogoutDocument, undefined, {
    signal,
  });
  return result.logout;
}

export async function requestGraphQL<T>(
  document: DocumentNode,
  variables?: Record<string, unknown>,
): Promise<T> {
  return send<T>(document, variables);
}
