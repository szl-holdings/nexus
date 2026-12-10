import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import ts from "typescript";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
// CRLF-normalized so the line-anchored checks hold on a Windows checkout.
const CI = readFileSync(join(ROOT, ".github/workflows/ci.yml"), "utf8").replace(/\r\n/g, "\n");
const PACKAGE = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
const LOCK = JSON.parse(readFileSync(join(ROOT, "package-lock.json"), "utf8"));

// Reviewed immutable release commits; keep this independent of workflow values.
const APPROVED_PINS = {
  "actions/checkout": "3d3c42e5aac5ba805825da76410c181273ba90b1", // v7.0.1
  "actions/setup-node": "8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce", // v7.2.0
  "actions/setup-python": "6d4fd22b20465ccc0f7354476588e8df7c9ca0e0", // v7.1.0
  "step-security/harden-runner": "a0aec960f8e7f7f2a0335a089fb53d28a4bedeab", // v2.24.0
};

function onBlock() {
  const match = CI.match(/^on:\n([\s\S]*?)^(?=\S)/m);
  assert.ok(match, "missing on: block");
  return match[1];
}

function jobSteps(job) {
  const match = CI.match(
    new RegExp(String.raw`^  ${job}:\n([\s\S]*?)(?=^  [A-Za-z_][\w-]*:\n|(?![\s\S]))`, "m"),
  );
  assert.ok(match, `missing job ${job}`);
  return match[1];
}

test("CI runs on every pull request and every push to main, with no path filter", () => {
  const on = onBlock();
  assert.match(on, /^ {2}push:\n {4}branches: \[main\]$/m);
  assert.match(on, /^ {2}pull_request:$/m);
  assert.doesNotMatch(on, /paths(?:-ignore)?:/);
  assert.doesNotMatch(on, /branches-ignore:/);
});

test("CI is read-only", () => {
  assert.match(CI, /^permissions:\n {2}contents: read\n/m);
  assert.doesNotMatch(CI, /:\s*write\b/);
  assert.doesNotMatch(CI, /secrets\./);
  assert.doesNotMatch(CI, /persist-credentials: true/);
});

function assertReviewedActionPins(workflow) {
  const uses = [...workflow.matchAll(/^\s*uses:\s*(\S+)/gm)].map((match) => match[1]);
  assert.ok(uses.length >= 6);
  for (const value of uses) {
    const [action, ref] = value.split("@");
    assert.ok(action in APPROVED_PINS, `unapproved action: ${value}`);
    assert.equal(ref, APPROVED_PINS[action], `wrong pin for ${action}`);
  }
}

test("every action is pinned to its reviewed immutable release commit", () => {
  assertReviewedActionPins(CI);
});

test("action pin review rejects mutable, stale and unapproved replacements", () => {
  const action = "step-security/harden-runner";
  const current = `${action}@${APPROVED_PINS[action]}`;
  assert.ok(CI.includes(current), "the mutation must replace an existing action");
  for (const replacement of [
    `${action}@v2.22.4`,
    `${action}@46b06cea07f9e64621fdf066ba77ac6915163d43`,
    `${action}@dc2769abcc0fcfbadfc1df54081c1608579ef6b2`,
    `${action}@${"0".repeat(40)}`,
    `unreviewed/runner@${APPROVED_PINS[action]}`,
  ]) {
    const changed = CI.replace(current, replacement);
    assert.notEqual(changed, CI);
    assert.throws(() => assertReviewedActionPins(changed), /wrong pin|unapproved action/);
  }
});

test("each job hardens the runner before anything else runs", () => {
  for (const job of ["node", "python", "space"]) {
    const steps = jobSteps(job);
    const firstUses = steps.match(/^\s*uses:\s*(\S+)/m);
    assert.ok(firstUses, `${job}: no steps`);
    assert.match(firstUses[1], /^step-security\/harden-runner@/, `${job}: first step`);
  }
});

test("the node job runs the full npm gate", () => {
  const steps = jobSteps("node");
  const order = ["npm ci", "npm run typecheck", "npm run lint", "npm test", "npm run build"];
  let last = -1;
  for (const command of order) {
    const at = steps.indexOf(`run: ${command}\n`);
    assert.notEqual(at, -1, `node job does not run: ${command}`);
    assert.ok(at > last, `${command} is out of order`);
    last = at;
  }
  for (const script of ["typecheck", "lint", "test", "build"]) {
    assert.ok(PACKAGE.scripts[script], `package.json has no "${script}" script`);
  }
});

test("TypeScript stays on the supported 6.0 patch line with an exact matching lock", () => {
  // typescript-eslint 8.70.1 and 8.71.0 admit >=4.8.4 <6.1.0, not TS 7.
  // A future minor/major migration must qualify its lint peer contract too.
  assert.match(PACKAGE.devDependencies.typescript, /^~6\.0\.\d+$/);
  assert.equal(LOCK.packages[""].devDependencies.typescript, PACKAGE.devDependencies.typescript);
  assert.match(LOCK.packages["node_modules/typescript"].version, /^6\.0\.\d+$/);
  assert.equal(
    LOCK.packages["node_modules/typescript-eslint"].peerDependencies.typescript,
    ">=4.8.4 <6.1.0",
  );
});

test("CI never overrides incompatible dependency peers to pass installation", () => {
  assert.doesNotMatch(CI, /--legacy-peer-deps|--force\b|strict-peer-deps:\s*false/);
});

function assertCacheClosure(manifest, lock) {
  assert.equal(manifest.devDependencies["lru-cache"], "11.5.4");
  assert.equal(lock.packages[""].devDependencies["lru-cache"], "11.5.4");
  assert.equal(lock.packages["node_modules/lru-cache"].version, "11.5.4");
  assert.equal(
    lock.packages["node_modules/@babel/helper-compilation-targets/node_modules/lru-cache"].version,
    "5.1.1",
  );
}

test("Nitro's optional cache peer is explicit without overriding Babel's major", () => {
  assertCacheClosure(PACKAGE, LOCK);
});

test("cache closure rejects stale manifest, stale lock and incompatible Babel major", () => {
  const staleManifest = structuredClone(PACKAGE);
  staleManifest.devDependencies["lru-cache"] = "11.5.3";
  assert.throws(() => assertCacheClosure(staleManifest, LOCK));

  const staleRoot = structuredClone(LOCK);
  staleRoot.packages[""].devDependencies["lru-cache"] = "11.5.3";
  assert.throws(() => assertCacheClosure(PACKAGE, staleRoot));

  const staleResolution = structuredClone(LOCK);
  staleResolution.packages["node_modules/lru-cache"].version = "11.5.3";
  assert.throws(() => assertCacheClosure(PACKAGE, staleResolution));

  const wrongBabel = structuredClone(LOCK);
  wrongBabel.packages["node_modules/@babel/helper-compilation-targets/node_modules/lru-cache"].version = "11.5.4";
  assert.throws(() => assertCacheClosure(PACKAGE, wrongBabel));
});

test("the Space smoke retries health, root and source readback", () => {
  const steps = jobSteps("space");
  assert.match(steps, /fetch_with_retry\(\)/);
  assert.match(
    steps,
    /fetch_with_retry http:\/\/127\.0\.0\.1:7860\/healthz \/tmp\/nexus-health\.json/,
  );
  assert.match(steps, /fetch_with_retry http:\/\/127\.0\.0\.1:7860\/ \/tmp\/nexus-root\.html/);
  assert.match(
    steps,
    /fetch_with_retry http:\/\/127\.0\.0\.1:7860\/api\/build-info \/tmp\/nexus-build\.json/,
  );
  assert.match(steps, /--connect-timeout 2 --max-time 10/);
});

test("the Space smoke waits for Docker health instead of sampling once", () => {
  const steps = jobSteps("space");
  assert.match(steps, /wait_for_docker_health\(\)/);
  assert.match(steps, /for attempt in \$\(seq 1 60\)/);
  assert.match(steps, /if \[ "\$state" = healthy \]/);
  assert.match(steps, /if \[ "\$state" = unhealthy \]/);
  assert.match(steps, /container health did not stabilize/);
  assert.doesNotMatch(
    steps,
    /test "\$\(docker inspect --format '\{\{\.State\.Health\.Status\}\}' "\$name"\)" = healthy/,
  );
});

test("the source alias resolves without deprecated baseUrl or a suppression", () => {
  const { config, error } = ts.readConfigFile(join(ROOT, "tsconfig.json"), ts.sys.readFile);
  assert.equal(error, undefined);
  assert.equal(config.compilerOptions.baseUrl, undefined);
  assert.equal(config.compilerOptions.ignoreDeprecations, undefined);
  const parsed = ts.parseJsonConfigFileContent(config, ts.sys, ROOT);
  assert.equal(parsed.errors.length, 0);
  const resolved = ts.resolveModuleName(
    "@/lib/nexus/types",
    join(ROOT, "src/routes/index.tsx"),
    parsed.options,
    ts.sys,
  ).resolvedModule;
  assert.ok(resolved, "the compiler must retain the @/ source alias");
  assert.equal(
    resolved.resolvedFileName.replaceAll("\\", "/"),
    join(ROOT, "src/lib/nexus/types.ts").replaceAll("\\", "/"),
  );
});

test("the node job runs on every Node LTS line the repository uses", () => {
  const steps = jobSteps("node");
  assert.match(steps, /^ {8}node: \["22", "24", "26"\]$/m);
  assert.match(steps, /node-version: \$\{\{ matrix\.node \}\}/);
  assert.match(steps, /fail-fast: false/);
  // 26 is the line both Docker images build on; the gate must run there too.
  const nodeLine = (path) =>
    readFileSync(join(ROOT, path), "utf8").match(/^FROM \S*node:(\d+)-/m)?.[1];
  assert.equal(nodeLine("space/Dockerfile"), "26");
  assert.equal(nodeLine("Dockerfile"), "26");
});

test("the python job runs pytest on the Space runtime line and the current line", () => {
  const steps = jobSteps("python");
  assert.match(steps, /^ {8}python: \["3\.11", "3\.12", "3\.13"\]$/m);
  assert.match(steps, /python-version: \$\{\{ matrix\.python \}\}/);
  assert.match(steps, /fail-fast: false/);
  const runtime = readFileSync(join(ROOT, "space/Dockerfile"), "utf8").match(
    /^FROM python:(\d+\.\d+)-/m,
  )?.[1];
  assert.equal(runtime, "3.12");
});

test("npm test runs the cross-platform runner, not a shell glob", () => {
  assert.equal(PACKAGE.scripts.test, "node --experimental-strip-types scripts/run-tests.mjs");
  assert.doesNotMatch(PACKAGE.scripts.test, /[*']/);
});

test("the python job compiles, self-tests and runs pytest when tests exist", () => {
  const steps = jobSteps("python");
  assert.match(steps, /git ls-files -z -- '\*\.py' \| xargs -0 -r python -m py_compile/);
  assert.match(steps, /run: python server\.py --selftest\n/);
  assert.match(steps, /run: python source_bound_server\.py --selftest\n/);
  assert.match(steps, /python -m pytest -q/);
});
