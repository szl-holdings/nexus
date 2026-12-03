/**
 * Shared production-mode signals for runtime config and the deploy migrator.
 * Keep this module free of secrets and of any connection I/O.
 *
 * @typedef {Record<string, string | undefined>} Env
 */

/**
 * @param {string | undefined} v
 * @returns {boolean}
 */
export const truthy = (v) => /^(1|true|yes|on)$/i.test((v ?? "").trim());

/**
 * @param {Env} env
 * @returns {boolean}
 */
export function isStrictProduction(env) {
  return (
    (env.SZL_ENV ?? "").trim().toLowerCase() === "production" ||
    (env.VERCEL_ENV ?? "").trim().toLowerCase() === "production" ||
    truthy(env.SZL_REQUIRE_DATABASE)
  );
}

/**
 * NODE_ENV is compared case-insensitively (Node and Vercel set lowercase).
 *
 * @param {Env} env
 * @returns {boolean}
 */
export function isNodeProduction(env) {
  return (env.NODE_ENV ?? "").trim().toLowerCase() === "production";
}

/**
 * What scripts/migrate.mjs should do when DATABASE_URL is missing or blank.
 * Must stay aligned with resolveDbConfig(): a runtime that would refuse
 * database access must not skip migrations with exit 0.
 *
 * @param {Env} env
 * @returns {"fail" | "skip"}
 */
export function migrateGateWithoutUrl(env) {
  if (isStrictProduction(env)) return "fail";
  if (isNodeProduction(env) && !truthy(env.SZL_ALLOW_EPHEMERAL_DB)) return "fail";
  return "skip";
}
