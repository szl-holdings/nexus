import assert from "node:assert/strict";
import { test } from "node:test";
import { DatabaseConfigError, databaseUrlFor, migrateGateWithoutUrl, redactDatabaseUrl, resolveDbConfig } from "./db-config.ts";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const PG = "postgresql://app:secret@db.example:5432/app?sslmode=require";

test("local dev / preview without DATABASE_URL keeps the PGLite fallback", () => {
  for (const env of [{}, { NODE_ENV: "development" }, { NODE_ENV: "test", DATABASE_URL: "   " }]) {
    const c = resolveDbConfig(env);
    assert.equal(c.source, "pglite");
    assert.equal(c.error, undefined);
  }
});

test("strict production without DATABASE_URL fails closed, with no override", () => {
  for (const env of [
    { SZL_ENV: "production" },
    { VERCEL_ENV: "production", NODE_ENV: "production" },
    { SZL_REQUIRE_DATABASE: "1", NODE_ENV: "development" },
    { SZL_ENV: "production", DATABASE_URL: " ", SZL_ALLOW_EPHEMERAL_DB: "1" },
  ]) {
    const c = resolveDbConfig(env);
    assert.ok(c.error instanceof DatabaseConfigError, JSON.stringify(env));
    assert.match(c.error.message, /requires a PostgreSQL DATABASE_URL/);
  }
});

test("NODE_ENV=production without DATABASE_URL fails closed unless explicitly made ephemeral", () => {
  assert.ok(resolveDbConfig({ NODE_ENV: "production" }).error instanceof DatabaseConfigError);
  const opted = resolveDbConfig({ NODE_ENV: "production", SZL_ALLOW_EPHEMERAL_DB: "1" });
  assert.equal(opted.error, undefined);
  assert.equal(opted.ephemeralInProduction, true);
});

test("a PostgreSQL DATABASE_URL selects Postgres; other schemes are refused", () => {
  const c = resolveDbConfig({ SZL_ENV: "production", DATABASE_URL: ` ${PG} ` });
  assert.equal(c.source, "neon");
  assert.equal(c.url, redactDatabaseUrl(PG));
  assert.ok(!c.url?.includes("secret"));
  assert.equal(databaseUrlFor(c), PG);
  assert.equal(c.error, undefined);
  const bad = resolveDbConfig({ DATABASE_URL: "sqlite:///tmp/x.db" });
  assert.ok(bad.error instanceof DatabaseConfigError);
});

test("error messages, reasons, exported url and JSON never contain the connection secret", () => {
  for (const env of [{ DATABASE_URL: "mysql://u:secret@h/db" }, { SZL_ENV: "production" }, { DATABASE_URL: PG }]) {
    const c = resolveDbConfig(env);
    const dumped = `${c.reason} ${c.error?.message ?? ""} ${c.url ?? ""} ${JSON.stringify(c)}`;
    assert.ok(!dumped.includes("secret"), dumped);
  }
  assert.match(redactDatabaseUrl(PG), /REDACTED/);
  assert.ok(!redactDatabaseUrl(PG).includes("secret"));
});

test("query-string credentials are redacted on the exported url", () => {
  const queryPg = "postgresql://db.example:5432/app?user=app&password=secret&sslmode=require";
  const sslPg = "postgresql://db.example/app?sslpassword=secret";
  for (const raw of [queryPg, sslPg, PG]) {
    const c = resolveDbConfig({ DATABASE_URL: raw });
    const dumped = `${c.reason} ${c.error?.message ?? ""} ${c.url ?? ""} ${JSON.stringify(c)}`;
    assert.ok(!dumped.includes("secret"), dumped);
    assert.ok(!redactDatabaseUrl(raw).includes("secret"));
    assert.match(redactDatabaseUrl(raw), /REDACTED/);
    assert.equal(databaseUrlFor(c), raw);
    assert.equal(c.error, undefined);
  }
});

test("NODE_ENV is compared case-insensitively", () => {
  for (const NODE_ENV of ["production", "Production", "PRODUCTION"]) {
    const c = resolveDbConfig({ NODE_ENV });
    assert.ok(c.error instanceof DatabaseConfigError, NODE_ENV);
    const opted = resolveDbConfig({ NODE_ENV, SZL_ALLOW_EPHEMERAL_DB: "1" });
    assert.equal(opted.error, undefined);
    assert.equal(opted.ephemeralInProduction, true);
  }
});

test("migrate gate matches runtime refusal when NODE_ENV is production", () => {
  assert.equal(migrateGateWithoutUrl({}), "skip");
  assert.equal(migrateGateWithoutUrl({ NODE_ENV: "development" }), "skip");
  assert.equal(migrateGateWithoutUrl({ VERCEL_ENV: "preview" }), "skip");
  assert.equal(migrateGateWithoutUrl({ NODE_ENV: "production" }), "fail");
  assert.equal(migrateGateWithoutUrl({ NODE_ENV: "Production" }), "fail");
  assert.equal(migrateGateWithoutUrl({ NODE_ENV: "production", SZL_ALLOW_EPHEMERAL_DB: "1" }), "skip");
  assert.equal(migrateGateWithoutUrl({ SZL_ENV: "production", SZL_ALLOW_EPHEMERAL_DB: "1" }), "fail");
  assert.equal(migrateGateWithoutUrl({ VERCEL_ENV: "production" }), "fail");
  assert.equal(migrateGateWithoutUrl({ VERCEL_ENV: "preview", NODE_ENV: "production" }), "fail");
});

test("migrate.mjs exits 1 for NODE_ENV-only production, 0 when ephemeral is allowed", () => {
  const script = join(dirname(fileURLToPath(import.meta.url)), "../../scripts/migrate.mjs");
  const base = { PATH: process.env.PATH, HOME: process.env.HOME };
  const run = (extra: Record<string, string>) =>
    spawnSync(process.execPath, [script], { env: { ...base, ...extra }, encoding: "utf8", timeout: 15_000 });

  const local = run({});
  assert.equal(local.status, 0, local.stderr);
  assert.match(local.stdout, /skipping/);

  const prod = run({ NODE_ENV: "production" });
  assert.equal(prod.status, 1, prod.stderr + prod.stdout);
  assert.match(`${prod.stderr}${prod.stdout}`, /refusing to skip/);

  const cased = run({ NODE_ENV: "Production" });
  assert.equal(cased.status, 1, cased.stderr);

  const opted = run({ NODE_ENV: "production", SZL_ALLOW_EPHEMERAL_DB: "1" });
  assert.equal(opted.status, 0, opted.stderr);
  assert.match(opted.stdout, /skipping/);

  const previewProd = run({ VERCEL_ENV: "preview", NODE_ENV: "production" });
  assert.equal(previewProd.status, 1, previewProd.stderr);
});
