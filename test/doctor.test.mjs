import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import test from "node:test";

const tool = fileURLToPath(new URL("../", import.meta.url));
const cli = path.join(tool, "bin/component-catalog.mjs");
function fixture(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "catalog-doctor-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  return cwd;
}
function run(cwd, args, entry = cli) {
  return spawnSync(process.execPath, [entry, ...args], { cwd, encoding: "utf8" });
}
function json(result, status = 0) {
  assert.equal(result.status, status, result.stderr || result.stdout);
  assert.equal(result.stderr, "");
  assert.ok(Buffer.byteLength(result.stdout) <= 8192);
  return JSON.parse(result.stdout);
}

test("doctor keeps stderr clean during compiler shutdown", (t) => {
  const cwd = fixture(t);
  const hook = path.join(cwd, "compiler-shutdown.mjs");
  fs.writeFileSync(hook, `import { ChildProcess } from "node:child_process";
const kill = ChildProcess.prototype.kill;
ChildProcess.prototype.kill = function (signal = "SIGTERM") {
  // Make the TypeScript 7 shutdown race deterministic at the process boundary.
  if (this.spawnargs[1] === "--api" && signal === "SIGTERM")
    process.stderr.write("context canceled\\n");
  return kill.call(this, signal);
};\n`);
  const result = spawnSync(process.execPath, ["--import", hook, cli, "doctor", "--installation"], {
    cwd, encoding: "utf8",
  });
  assert.ifError(result.error);
  assert.equal(json(result).status, "pass");
});

test("installation doctor works before configuration and rejects mismatched skill versions", (t) => {
  const cwd = fixture(t);
  const version = json(run(cwd, ["--version"]));
  // Compare against the manifest instead of a literal: a version bump used to
  // break this test instead of the release it belonged to.
  const manifest = JSON.parse(
    fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"),
  );
  assert.equal(version.version, manifest.version);
  assert.equal(version.configSchemaVersion, 2);
  assert.equal(version.catalogSchemaVersion, 7);
  const good = json(run(cwd, ["doctor", "--installation", "--expect-version", version.version]));
  assert.equal(good.status, "pass");
  assert.equal(good.config, null);
  assert.equal(good.runtime.typescript, manifest.dependencies.typescript);
  const bad = json(run(cwd, ["doctor", "--installation", "--expect-version", "0.1.0"]), 1);
  assert.equal(bad.checks.find((item) => item.id === "cli-version").status, "fail");
  assert.equal(
    json(run(cwd, ["doctor"]), 1).checks.find((item) => item.id === "config").status,
    "fail",
  );
  assert.deepEqual(fs.readdirSync(cwd), []);
  for (const args of [
    ["doctor", "--installation", "--config", "absent.json"],
    ["doctor", "--expect-version", ">=0.5.0"],
    ["doctor", "--expect-version", "1".repeat(100) + ".0.0"],
    ["doctor", "--bad"],
    ["doctor", "--limit", "1"],
    ["doctor", "--expect-version"],
    ["--config", "absent.json", "doctor", "--expect-version"],
  ]) {
    const result = run(cwd, args);
    assert.equal(result.status, 2);
    assert.equal(result.stdout, "");
  }
});

test("doctor diagnoses absent tool dependencies without failing at module startup", (t) => {
  const cwd = fixture(t);
  const scripts = path.join(cwd, "skill", "scripts");
  fs.mkdirSync(scripts, { recursive: true });
  for (const name of ["bin", "lib", "schema", "package.json"])
    fs.cpSync(path.join(tool, "skills/component-catalog/scripts", name), path.join(scripts, name), {
      recursive: true,
    });
  const result = json(
    run(cwd, ["doctor", "--installation"], path.join(scripts, "bin/component-catalog.mjs")),
    1,
  );
  assert.equal(result.checks.find((item) => item.id === "typescript").status, "fail");
  assert.equal(fs.existsSync(path.join(scripts, "node_modules")), false);
});

test("doctor distinguishes instruction revisions even when CLI versions match", (t) => {
  const cwd = fixture(t);
  const version = json(run(cwd, ["--version"]));
  assert.ok(Number.isInteger(version.skillRevision), "bundled SKILL.md must declare a numeric revision");
  const args = ["doctor", "--installation", "--expect-version", version.version, "--expect-skill-revision"];
  assert.equal(json(run(cwd, [...args, String(version.skillRevision)])).status, "pass");
  const mismatch = json(run(cwd, [...args, "1"]), 1);
  assert.equal(mismatch.checks.find((c) => c.id === "cli-version").status, "pass");
  assert.equal(mismatch.checks.find((c) => c.id === "skill-revision").status, "fail");
  for (const value of ["0", "-1", "1.0", "1000000", ""])
    assert.equal(run(cwd, [...args, value]).status, 2);
  const isolated = path.join(cwd, "skill");
  fs.cpSync(path.join(tool, "skills/component-catalog"), isolated, {
    recursive: true,
    filter: (file) => path.basename(file) !== "node_modules",
  });
  const entry = path.join(isolated, "scripts/bin/component-catalog.mjs");
  fs.writeFileSync(
    path.join(isolated, "SKILL.md"),
    "---\nname: component-catalog\ndescription: Older instructions\n---\n",
  );
  const old = json(run(cwd, [...args, "1"], entry), 1);
  assert.equal(old.runtime.skillRevision, null);
  assert.equal(old.checks.find((c) => c.id === "skill-revision").status, "fail");
  fs.unlinkSync(path.join(isolated, "SKILL.md"));
  assert.equal(json(run(cwd, ["--version"], entry)).skillRevision, null);
});

test("content digest separates checkouts that share a revision number", (t) => {
  const cwd = fixture(t);
  const version = json(run(cwd, ["--version"]));
  assert.match(version.skillContent, /^sha256:[a-f0-9]{16}$/);
  const args = ["doctor", "--installation", "--expect-skill-content"];
  assert.equal(json(run(cwd, [...args, version.skillContent])).status, "pass");
  const mismatch = json(run(cwd, [...args, "sha256:" + "0".repeat(16)]), 1);
  assert.equal(mismatch.checks.find((c) => c.id === "skill-content").status, "fail");
  assert.match(
    mismatch.checks.find((c) => c.id === "skill-content").message,
    /matching revision number does not prove matching instructions/,
  );
  // A fork can keep the revision number and change the prose; only the digest
  // notices. This is the regression the numeric check alone could not catch.
  const isolated = path.join(cwd, "fork");
  fs.cpSync(path.join(tool, "skills/component-catalog"), isolated, {
    recursive: true,
    filter: (file) => path.basename(file) !== "node_modules",
  });
  const entry = path.join(isolated, "scripts/bin/component-catalog.mjs");
  const revision = json(run(cwd, ["--version"], entry)).skillRevision;
  // The isolated copy carries no node_modules, so doctor always exits 1 here;
  // only the per-check status matters.
  const before = json(
    run(cwd, ["doctor", "--installation", "--expect-skill-revision", String(revision)], entry),
    1,
  );
  assert.equal(before.checks.find((c) => c.id === "skill-revision").status, "pass");
  assert.equal(before.checks.find((c) => c.id === "skill-content").status, "pass");
  fs.writeFileSync(path.join(isolated, "SKILL.md"), "---\nname: component-catalog\ndescription: Forked prose\n---\n");
  const forked = json(
    run(
      cwd,
      ["doctor", "--installation", "--expect-skill-content", version.skillContent],
      entry,
    ),
    1,
  );
  assert.equal(forked.checks.find((c) => c.id === "skill-revision").status, "fail");
  assert.equal(forked.checks.find((c) => c.id === "skill-content").status, "fail");
  // An omitted pin never fails; the digest is informational by default.
  assert.equal(json(run(cwd, ["doctor", "--installation"])).status, "pass");
  assert.equal(run(cwd, [...args, "not-a-digest"]).status, 2);
});

test("oversized configuration diagnostics stay bounded and preserve failure status", (t) => {
  const cwd = fixture(t);
  const config = path.join(cwd, "component-catalog.config.json");
  fs.writeFileSync(
    config,
    JSON.stringify({ configVersion: 2, projectRoot: ".", sourceRoot: "../" + "长".repeat(15000) }),
  );
  const result = json(run(cwd, ["doctor", "--config", config]), 1);
  assert.equal(result.status, "fail");
  // Also cover an OS path diagnostic whose full input cannot fit in one response.
  const huge = json(run(cwd, ["doctor", "--config", "长".repeat(15000)]), 1);
  assert.equal(huge.truncated, true);
  assert.ok(huge.omitted.fields.some((field) => field.endsWith(".message")));
  assert.equal(huge.checks.find((item) => item.id === "config").status, "fail");
});
