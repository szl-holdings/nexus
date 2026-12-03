import assert from "node:assert/strict";
import { test } from "node:test";
import { DatabaseConfigError, databaseUrlFor, migrateGateWithoutUrl, redactDatabaseUrl, resolveDbConfig } from "./db-config.ts";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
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
  const queryPg = "postgresql://app@db.example/app?password=secret";
  const sslPg = "postgresql://db.example/app?sslpassword=secret";
  const tokenPg = "postgresql://db.example:5432/app?api_key=secret&access_token=secret&sslmode=require";
  for (const raw of [queryPg, sslPg, tokenPg, PG]) {
    const c = resolveDbConfig({ DATABASE_URL: raw });
    const dumped = `${c.reason} ${c.error?.message ?? ""} ${c.url ?? ""} ${JSON.stringify(c)}`;
    assert.ok(!dumped.includes("secret"), "exported config leaked a secret");
    const redacted = redactDatabaseUrl(raw);
    assert.ok(!redacted.includes("secret"));
    assert.match(redacted, /REDACTED/);
    assert.equal(databaseUrlFor(c), raw);
    assert.equal(c.error, undefined);
  }
  assert.match(redactDatabaseUrl(tokenPg), /sslmode=require/);
});

test("getSql, getPglite and ensureDbReady fail closed without a production DATABASE_URL", () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
  const dbModule = pathToFileURL(join(root, "src/lib/db.ts")).href;
  const tmpHook = join(mkdtempSync(join(tmpdir(), "szl-db-alias-")), "ts-test-alias.mjs");
  writeFileSync(
    tmpHook,
    `import { existsSync, statSync } from "node:fs";
import { register } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isMainThread } from "node:worker_threads";
const SRC_PATH = process.env.SZL_TEST_SRC_ROOT;
const SRC_URL = pathToFileURL(SRC_PATH.endsWith("/") ? SRC_PATH : SRC_PATH + "/");
const PROBES = ["", ".ts", ".tsx", "/index.ts", "/index.tsx"];
function isFile(path) { return existsSync(path) && statSync(path).isFile(); }
function probe(baseUrl) {
  const basePath = fileURLToPath(baseUrl);
  for (const suffix of PROBES) {
    if (isFile(basePath + suffix)) return pathToFileURL(basePath + suffix).href;
  }
  return null;
}
export async function resolve(specifier, context, nextResolve) {
  if (specifier.startsWith("@/")) {
    const hit = probe(new URL(specifier.slice(2), SRC_URL));
    if (hit) return { url: hit, shortCircuit: true };
    return nextResolve(specifier, context);
  }
  const parentPath = context.parentURL?.startsWith("file:") ? fileURLToPath(context.parentURL) : null;
  const fromSrc = parentPath !== null && parentPath.startsWith(SRC_PATH);
  if (fromSrc && (specifier.startsWith("./") || specifier.startsWith("../"))) {
    const hit = probe(new URL(specifier, context.parentURL));
    if (hit) return { url: hit, shortCircuit: true };
  }
  return nextResolve(specifier, context);
}
if (isMainThread) register(import.meta.url);
`,
  );

  const run = (extra: Record<string, string>, source: string) =>
    spawnSync(
      process.execPath,
      ["--experimental-strip-types", "--import", tmpHook, "--input-type=module", "--eval", source],
      {
        env: {
          PATH: process.env.PATH,
          HOME: process.env.HOME,
          SZL_TEST_SRC_ROOT: join(root, "src"),
          ...extra,
        },
        encoding: "utf8",
        timeout: 15_000,
      },
    );

  const closed = run(
    { NODE_ENV: "production" },
    `import { getSql, getPglite, ensureDbReady, DatabaseConfigError } from ${JSON.stringify(dbModule)};
     for (const [name, p] of [["getSql", getSql()], ["getPglite", getPglite()], ["ensureDbReady", ensureDbReady()]]) {
       try { await p; console.error(name + " should have rejected"); process.exit(2); }
       catch (e) { if (!(e instanceof DatabaseConfigError)) { console.error(name, e); process.exit(3); } }
     }`,
  );
  assert.equal(closed.status, 0, closed.stderr + closed.stdout);

  const withUrl = run(
    { NODE_ENV: "production", DATABASE_URL: "postgresql://app:secret@db.example/app" },
    `import { getPglite, dbConfig, databaseUrlFor } from ${JSON.stringify(dbModule)};
     if (String(dbConfig.url ?? "").includes("secret") || JSON.stringify(dbConfig).includes("secret")) {
       console.error("exported dbConfig leaked a secret");
       process.exit(2);
     }
     if (databaseUrlFor(dbConfig) !== process.env.DATABASE_URL) {
       console.error("databaseUrlFor did not return the driver URL");
       process.exit(3);
     }
     try { await getPglite(); console.error("getPglite should have thrown"); process.exit(4); }
     catch (e) {
       if (!String(e && e.message).includes("only available on the PGLite")) { console.error(e); process.exit(5); }
     }`,
  );
  assert.equal(withUrl.status, 0, withUrl.stderr + withUrl.stdout);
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
