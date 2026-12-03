/**
 * Database configuration resolution — fail closed in production (gap G1).
 *
 * Before: no `DATABASE_URL` (or a blank one) silently selected the in-memory
 * PGLite fallback everywhere, including a production deploy, so data written in
 * production could vanish on restart. Same rule as lyte-services settings
 * ("production requires a PostgreSQL DATABASE_URL"):
 *
 *   strict production  (SZL_ENV=production, VERCEL_ENV=production, or
 *                       SZL_REQUIRE_DATABASE=1)
 *                      -> DATABASE_URL (postgres:// | postgresql://) required.
 *                         No override exists.
 *   NODE_ENV=production (any other production-mode server, e.g. a preview deploy)
 *                      -> DATABASE_URL required, unless the operator sets
 *                         SZL_ALLOW_EPHEMERAL_DB=1 to opt in to an in-memory
 *                         database on purpose (logged as a warning).
 *   anything else      -> PGLite fallback as before (local dev, live preview, tests).
 *
 * Whenever DATABASE_URL is set it must be a PostgreSQL URL.
 * Pure function of the environment so it can be unit tested.
 */
import { isNodeProduction, isStrictProduction, truthy } from "../../scripts/db-production.mjs";

export type DbSource = "neon" | "pglite";

const rawUrls = new WeakMap<DbConfig, string>();

/** libpq / pg also accept credentials in the query string. */
const SENSITIVE_QUERY_KEYS = new Set(["password", "sslpassword", "user"]);

function isSensitiveQueryKey(key: string): boolean {
  const k = key.toLowerCase();
  if (SENSITIVE_QUERY_KEYS.has(k)) return true;
  // *key / *secret / *token (api_key, access_token, client_secret, sslkey, …)
  return /(?:key|secret|token)$/.test(k);
}

/** Password and username replaced, including query-string credentials. Never returns the original URL. */
export function redactDatabaseUrl(url: string): string {
  try {
    const u = new URL(url);
    if (u.password) u.password = "REDACTED";
    if (u.username) u.username = "REDACTED";
    for (const key of [...u.searchParams.keys()]) {
      if (isSensitiveQueryKey(key)) {
        u.searchParams.set(key, "REDACTED");
      }
    }
    return u.toString();
  } catch {
    return "REDACTED";
  }
}

export function databaseUrlFor(config: DbConfig): string | undefined {
  return rawUrls.get(config);
}


export class DatabaseConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DatabaseConfigError";
  }
}

export interface DbConfig {
  source: DbSource;
  /** Redacted when set. Use databaseUrlFor() for the driver URL; never log that. */
  url?: string;
  /** Why this source was chosen; never contains the URL. */
  reason: string;
  /** Set when the configuration must not serve traffic. getSql() throws it. */
  error?: DatabaseConfigError;
  /** True when PGLite was explicitly allowed in a production-mode runtime. */
  ephemeralInProduction?: boolean;
}

type Env = Record<string, string | undefined>;

export { isNodeProduction, isStrictProduction, migrateGateWithoutUrl, truthy } from "../../scripts/db-production.mjs";

export function resolveDbConfig(env: Env): DbConfig {
  const raw = env.DATABASE_URL;
  // An empty/whitespace DATABASE_URL (an easy misconfig in deploy UIs) means "unset".
  const url = raw && raw.trim() ? raw.trim() : undefined;
  if (url) {
    if (!/^postgres(ql)?:\/\//i.test(url)) {
      return {
        source: "neon",
        reason: "DATABASE_URL set",
        error: new DatabaseConfigError("DATABASE_URL must be a postgres:// or postgresql:// URL"),
      };
    }
    const config: DbConfig = { source: "neon", url: redactDatabaseUrl(url), reason: "DATABASE_URL set" };
    rawUrls.set(config, url);
    return config;
  }
  if (isStrictProduction(env)) {
    return {
      source: "pglite",
      reason: "strict production without DATABASE_URL",
      error: new DatabaseConfigError(
        "production requires a PostgreSQL DATABASE_URL; refusing the in-memory PGLite fallback " +
          "(SZL_ENV/VERCEL_ENV=production or SZL_REQUIRE_DATABASE=1)",
      ),
    };
  }
  if (isNodeProduction(env)) {
    if (truthy(env.SZL_ALLOW_EPHEMERAL_DB)) {
      return { source: "pglite", reason: "SZL_ALLOW_EPHEMERAL_DB=1", ephemeralInProduction: true };
    }
    return {
      source: "pglite",
      reason: "NODE_ENV=production without DATABASE_URL",
      error: new DatabaseConfigError(
        "NODE_ENV=production requires a PostgreSQL DATABASE_URL; refusing the in-memory PGLite fallback. " +
          "Set DATABASE_URL, or SZL_ALLOW_EPHEMERAL_DB=1 for a deliberately throwaway preview.",
      ),
    };
  }
  return { source: "pglite", reason: "no DATABASE_URL outside production (local/preview)" };
}
