import { purgeExpiredWriteRequests } from "../idempotency/write-requests.ts";
import { purgeExpiredStockRequests } from "../stock/idempotency.ts";
import { getSqlClient } from "./repository.ts";

export interface AuthCleanupOptions {
  now?: Date;
  nonceRetentionMs?: number;
  sessionRetentionMs?: number;
  refreshRetentionMs?: number;
  offlineRetentionMs?: number;
}

export interface AuthCleanupResult {
  nonces: number;
  sessions: number;
  refreshTokens: number;
  offlineTokens: number;
}

export interface ScheduledCleanupResult extends AuthCleanupResult {
  stockRequests: number;
  writeRequests: number;
}

export interface ScheduledCleanupHooks {
  auth?: () => Promise<AuthCleanupResult>;
  stockRequests?: () => Promise<number>;
  writeRequests?: () => Promise<number>;
  reportError?: (
    step: "auth" | "stockRequests" | "writeRequests",
    error: unknown,
  ) => void;
}

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

function envDuration(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: number,
): number {
  const value = Number(env[name]);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
}

export function authCleanupOptionsFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): Required<Omit<AuthCleanupOptions, "now">> {
  return {
    nonceRetentionMs: envDuration(
      env,
      "AUTH_CLEANUP_NONCE_RETENTION_MS",
      HOUR_MS,
    ),
    sessionRetentionMs: envDuration(
      env,
      "AUTH_CLEANUP_SESSION_RETENTION_MS",
      7 * DAY_MS,
    ),
    refreshRetentionMs: envDuration(
      env,
      "AUTH_CLEANUP_REFRESH_RETENTION_MS",
      7 * DAY_MS,
    ),
    offlineRetentionMs: envDuration(
      env,
      "AUTH_CLEANUP_OFFLINE_RETENTION_MS",
      7 * DAY_MS,
    ),
  };
}

function resolveOptions(options: AuthCleanupOptions): {
  now: Date;
  nonceRetentionMs: number;
  sessionRetentionMs: number;
  refreshRetentionMs: number;
  offlineRetentionMs: number;
} {
  const defaults = authCleanupOptionsFromEnv();
  return {
    now: options.now ?? new Date(),
    nonceRetentionMs: options.nonceRetentionMs ?? defaults.nonceRetentionMs,
    sessionRetentionMs:
      options.sessionRetentionMs ?? defaults.sessionRetentionMs,
    refreshRetentionMs:
      options.refreshRetentionMs ?? defaults.refreshRetentionMs,
    offlineRetentionMs:
      options.offlineRetentionMs ?? defaults.offlineRetentionMs,
  };
}

/**
 * Deletes auth artifacts after their retention window. Refresh-token families
 * stay intact while any member is still inside the reuse-detection window;
 * offline tokens are retained through grace plus the configured grace period.
 */
export async function purgeExpiredAuthArtifacts(
  options: AuthCleanupOptions = {},
): Promise<AuthCleanupResult> {
  const resolved = resolveOptions(options);
  const now = resolved.now;
  const client = await getSqlClient();

  return client.begin(async (transaction) => {
    const nonceCutoff = new Date(
      now.getTime() - resolved.nonceRetentionMs,
    ).toISOString();
    const sessionCutoff = new Date(
      now.getTime() - resolved.sessionRetentionMs,
    ).toISOString();
    const refreshCutoff = new Date(
      now.getTime() - resolved.refreshRetentionMs,
    ).toISOString();
    const offlineCutoff = new Date(
      now.getTime() - resolved.offlineRetentionMs,
    ).toISOString();

    const nonces = await transaction`
      delete from auth_nonces
      where expires_at <= ${nonceCutoff}::timestamptz
         or (used_at is not null and used_at <= ${nonceCutoff}::timestamptz)
      returning id`;
    const sessions = await transaction`
      delete from sessions
      where expires_at <= ${sessionCutoff}::timestamptz
         or (revoked_at is not null and revoked_at <= ${sessionCutoff}::timestamptz)
      returning id`;
    const refreshTokens = await transaction`
      delete from refresh_tokens rt
      where (
        rt.expires_at <= ${refreshCutoff}::timestamptz
        or (rt.revoked_at is not null and rt.revoked_at <= ${refreshCutoff}::timestamptz)
      )
      and not exists (
        select 1 from refresh_tokens family
        where family.family_id = rt.family_id
          and family.expires_at > ${refreshCutoff}::timestamptz
      )
      returning rt.id`;
    const offlineTokens = await transaction`
      delete from offline_tokens
      where grace_until <= ${offlineCutoff}::timestamptz
      returning jti`;

    return {
      nonces: nonces.length,
      sessions: sessions.length,
      refreshTokens: refreshTokens.length,
      offlineTokens: offlineTokens.length,
    };
  });
}

const EMPTY_AUTH_CLEANUP: AuthCleanupResult = {
  nonces: 0,
  sessions: 0,
  refreshTokens: 0,
  offlineTokens: 0,
};

function reportScheduledCleanupError(
  step: "auth" | "stockRequests" | "writeRequests",
  error: unknown,
): void {
  console.error(
    JSON.stringify({
      level: "error",
      message: "scheduled_cleanup_failed",
      step,
      errorName: error instanceof Error ? error.name : typeof error,
    }),
  );
}

export async function runScheduledCleanup(
  options: AuthCleanupOptions = {},
  hooks: ScheduledCleanupHooks = {},
): Promise<ScheduledCleanupResult> {
  const reportError = hooks.reportError ?? reportScheduledCleanupError;
  let auth = EMPTY_AUTH_CLEANUP;
  let stockRequests = 0;
  let writeRequests = 0;

  try {
    auth = await (hooks.auth ?? (() => purgeExpiredAuthArtifacts(options)))();
  } catch (error) {
    reportError("auth", error);
  }
  try {
    stockRequests = await (hooks.stockRequests ?? purgeExpiredStockRequests)();
  } catch (error) {
    reportError("stockRequests", error);
  }
  try {
    writeRequests = await (hooks.writeRequests ?? purgeExpiredWriteRequests)();
  } catch (error) {
    reportError("writeRequests", error);
  }

  return { ...auth, stockRequests, writeRequests };
}

export function startAuthCleanupJob(
  options: AuthCleanupOptions & {
    intervalMs?: number;
    hooks?: ScheduledCleanupHooks;
  } = {},
): () => void {
  const { intervalMs: configuredIntervalMs, hooks, ...authOptions } = options;
  const intervalMs =
    configuredIntervalMs ??
    envDuration(process.env, "AUTH_CLEANUP_INTERVAL_MS", 24 * HOUR_MS);
  const run = (): void => {
    void runScheduledCleanup(authOptions, hooks).catch((error: unknown) => {
      console.error(
        JSON.stringify({
          level: "error",
          message: "scheduled_cleanup_failed",
          errorName: error instanceof Error ? error.name : typeof error,
        }),
      );
    });
  };

  run();
  const timer = setInterval(run, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
