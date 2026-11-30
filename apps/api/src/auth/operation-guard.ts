import { defaultFieldResolver, type GraphQLSchema } from "graphql";

import type { RequestContext } from "../graphql/context.ts";
import {
  apiError,
  forbidden,
  unauthenticated,
  validationFailed,
} from "../graphql/errors.ts";
import {
  hasPermission,
  isOperationAllowedOnPlatform,
  isWebSessionOnly,
  policyForOperation,
  resolveRequestPlatform,
  TAURI_DEVICE_LEVEL_OPERATIONS,
  TAURI_TERMINAL_OPERATIONS,
} from "./permissions.ts";
import { tokenHashMatches } from "./tokens.ts";

export type OperationKind = "query" | "mutation";

const TAURI_BOOTSTRAP_OPERATIONS = new Set(["me", "openShift", "currentShift"]);

function isTauriTerminalOperation(
  operation: string,
  context: RequestContext,
  args: Record<string, unknown>,
): boolean {
  if (!TAURI_TERMINAL_OPERATIONS.has(operation)) return false;
  if (operation !== "device") return true;
  return (
    typeof args.deviceId === "string" && args.deviceId === context.device?.id
  );
}

function bootstrapOperationMatches(
  operation: string,
  context: RequestContext,
  args: Record<string, unknown>,
): boolean {
  if (operation === "me") return true;

  const input =
    typeof args.input === "object" && args.input !== null
      ? (args.input as { userId?: unknown })
      : null;
  const target =
    operation === "openShift"
      ? input?.userId
      : operation === "currentShift"
        ? args.userId
        : undefined;
  if (operation !== "openShift" && operation !== "currentShift") return false;
  return target === undefined || target === null || target === context.user?.id;
}

function requireTauriActingUser(
  operation: string,
  context: RequestContext,
  args: Record<string, unknown>,
): void {
  if (
    context.authKind !== "native" ||
    context.device?.platform !== "TAURI" ||
    TAURI_DEVICE_LEVEL_OPERATIONS.has(operation) ||
    isTauriTerminalOperation(operation, context, args)
  ) {
    return;
  }

  if (!context.actingUserId) {
    throw forbidden("TAURI memerlukan X-Acting-User-Id.");
  }

  if (
    !context.actingUserBound &&
    !(
      TAURI_BOOTSTRAP_OPERATIONS.has(operation) &&
      bootstrapOperationMatches(operation, context, args)
    )
  ) {
    throw forbidden("Pengguna aktif belum memiliki shift pada perangkat ini.");
  }
}

function requireCsrf(context: RequestContext): void {
  if (!context.session) return;

  const token = context.csrfToken;
  if (!token || !tokenHashMatches(token, context.session.csrfTokenHash)) {
    throw forbidden("CSRF token tidak valid.");
  }
}

/**
 * Applies the static operation policy before a resolver runs. Every root field
 * is wrapped, including future slices, so forgetting a guard fails closed.
 */
export function authorizeOperation(
  operation: string,
  kind: OperationKind,
  context: RequestContext,
  args: Record<string, unknown> = {},
): void {
  const policy = policyForOperation(operation);
  if (!policy) {
    throw forbidden("Operasi tidak dikenal.");
  }

  if (
    !isOperationAllowedOnPlatform(
      resolveRequestPlatform(context.device?.platform, context.clientPlatform),
      operation,
    )
  ) {
    throw forbidden("Operasi ini tidak tersedia untuk perangkat Android.");
  }

  if (kind === "mutation") {
    if (context.origin && !context.originAllowed) {
      throw forbidden("Origin is not allowed to access this API.");
    }

    if (operation === "login") {
      const platform = context.clientPlatform?.toUpperCase();
      if (
        platform !== "WEB" &&
        platform !== "ANDROID" &&
        platform !== "TAURI"
      ) {
        throw validationFailed(
          "X-Client-Platform harus WEB, ANDROID, atau TAURI.",
        );
      }
    }
  }

  if (policy.kind === "public") return;

  // These operations prove the device themselves and may not carry a bearer.
  if (
    operation === "refresh" ||
    operation === "upgradeOfflineSession" ||
    operation === "syncOfflineBatch"
  ) {
    return;
  }

  if (context.authFailure) {
    throw apiError(context.authFailure);
  }

  if (!context.user || !context.role) {
    throw unauthenticated();
  }

  requireTauriActingUser(operation, context, args);

  if (kind === "mutation" && operation !== "login" && context.session) {
    requireCsrf(context);
  }

  if (isWebSessionOnly(operation) && !context.session) {
    throw forbidden("Operasi ini memerlukan sesi web.");
  }

  switch (policy.kind) {
    case "authenticated":
      return;
    case "permission":
      if (!hasPermission(context.role, policy.permission)) {
        throw forbidden();
      }
      return;
    case "device":
    case "deviceSelf":
      if (!context.device) throw unauthenticated();
      return;
    case "selfOrAdmin":
      return;
    default:
      throw forbidden("Operasi tidak diizinkan.");
  }
}

export function applyOperationPolicies(schema: GraphQLSchema): void {
  const queryType = schema.getQueryType();
  const mutationType = schema.getMutationType();
  const roots: Array<[string, OperationKind, typeof queryType]> = [
    ["query", "query", queryType],
    ["mutation", "mutation", mutationType],
  ];

  for (const [, kind, root] of roots) {
    if (!root) continue;

    for (const [operation, field] of Object.entries(root.getFields())) {
      const originalResolve = field.resolve ?? defaultFieldResolver;

      field.resolve = (source, args, context, info) => {
        authorizeOperation(
          operation,
          kind,
          context as RequestContext,
          args as Record<string, unknown>,
        );
        return originalResolve(source, args, context, info);
      };
    }
  }
}
