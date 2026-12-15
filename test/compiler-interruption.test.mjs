import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../bin/component-catalog.mjs", import.meta.url));
const combined = /.+ \(also failed to close the TypeScript project: .+\)/;
const transportFailure = /\(also failed to close the TypeScript project: [^\n]*(?:EOF|EPIPE|ECONNRESET)/;

function fixture(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "catalog-interrupt-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  fs.cpSync(new URL("../examples/basic/", import.meta.url), cwd, { recursive: true });
  // Observe the pinned TS 7 sync channel's MessagePack method name. Kill only
  // this CLI's compiler before the selected request. Forward all I/O unchanged.
  fs.writeFileSync(path.join(cwd, "interrupt.mjs"), `
import cp from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const { spawn } = cp;
const { writeSync } = fs;
let compiler;
cp.spawn = (exe, args, opts) => {
  const child = spawn(exe, args, opts);
  if (args?.[0] === "--api") compiler = child;
  return child;
};
fs.writeSync = (fd, data, ...args) => {
  if (compiler && Buffer.isBuffer(data) && data[0] === 0x93 && data[1] === 1 &&
      data[2] === 0xc4 && data.toString("ascii", 4, 4 + data[3]) === process.env.INTERRUPT_AT) {
    compiler.kill("SIGKILL");
    compiler = undefined;
  }
  return writeSync(fd, data, ...args);
};
syncBuiltinESMExports();
`);
  const baseline = spawnSync(process.execPath, [cli, "generate"], { cwd, encoding: "utf8" });
  assert.equal(baseline.status, 0, baseline.stderr);
  const catalog = path.join(cwd, "component-catalog.json");
  const before = fs.readFileSync(catalog, "utf8");
  function interrupt(command, method) {
    const args = ["--import", "./interrupt.mjs", cli, command];
    if (command === "scan") args.push("src");
    const result = spawnSync(process.execPath, args, {
      cwd, encoding: "utf8", env: { ...process.env, INTERRUPT_AT: method }, timeout: 30000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, command === "check" ? 2 : 1, result.stderr || result.stdout);
    assert.equal(fs.readFileSync(catalog, "utf8"), before);
    if (command === "doctor") {
      assert.equal(result.stderr, "");
      const { status, checks } = JSON.parse(result.stdout);
      assert.equal(status, "fail");
      const dependencies = checks.filter((item) => item.id === "project-dependencies");
      assert.deepEqual(dependencies.map((item) => item.status), ["fail"]);
      assert.ok(dependencies[0].message);
      return dependencies[0].message;
    }
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /component-catalog: .+/);
    return result.stderr;
  }
  const configPath = path.join(cwd, "component-catalog.config.json");
  const config = JSON.parse(fs.readFileSync(configPath, "utf8"));
  return { cwd, config, configPath, interrupt };
}

test("compiler shutdown preserves the first failure and leaves the catalog untouched", (t) => {
  const { cwd, config, configPath, interrupt } = fixture(t);
  assert.match(interrupt("generate", "getProgramDiagnostics"), combined);
  assert.match(interrupt("check", "getSymbolAtLocation"), combined);
  assert.match(interrupt("generate", "getGlobalDiagnostics"), combined);
  assert.match(interrupt("check", "getTypeAtLocation"), combined);
  assert.doesNotMatch(interrupt("check", "release"), combined);

  const errors = Array.from({ length: 200 }, (_, i) => `const invalid${i}: string = 123;`);
  fs.appendFileSync(path.join(cwd, "src/components/Button.ts"), errors.join("\n"));
  const report = interrupt("check", "release");
  assert.match(report, /TS2322[\s\S]+also failed to close the TypeScript project/);
  assert.match(report, transportFailure);
  assert.ok(Buffer.byteLength(report) <= 8192);

  config.configVersion = 1;
  for (const root of config.componentRoots) delete root.enrollment;
  fs.writeFileSync(configPath, JSON.stringify(config));
  assert.match(interrupt("generate", "getGlobalDiagnostics"), combined);
});

test("a release failure preserves the metadata finding from generation", (t) => {
  const { cwd, interrupt } = fixture(t);
  const file = path.join(cwd, "src/components/Button.ts");
  fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace("@catalogStatus stable", "@catalogStatus unknown"));
  const normal = spawnSync(process.execPath, [cli, "check"], { cwd, encoding: "utf8" });
  assert.equal(normal.status, 1, normal.stderr);
  const finding = JSON.parse(normal.stdout).issues.find((issue) => issue.code === "METADATA_INVALID");
  assert.match(finding.message, /Button: invalid @catalogStatus unknown/);
  const report = interrupt("generate", "release");
  assert.ok(report.includes(finding.message), report);
  assert.match(report, transportFailure);
});

test("doctor emits one failed dependency check when the compiler exits", (t) => {
  const { cwd, interrupt } = fixture(t);
  assert.match(interrupt("doctor", "getGlobalDiagnostics"), combined);
  assert.doesNotMatch(interrupt("doctor", "release"), combined);

  // A missing reference has a compiler diagnostic but no unresolved import.
  fs.writeFileSync(path.join(cwd, "src/main.ts"), '/// <reference path="./missing.d.ts" />\n');
  const normal = spawnSync(process.execPath, [cli, "doctor"], { cwd, encoding: "utf8" });
  assert.equal(normal.status, 1, normal.stderr);
  const check = JSON.parse(normal.stdout).checks.find((item) => item.id === "project-dependencies");
  assert.equal(check.status, "fail");
  assert.match(check.message, /missing\.d\.ts/);
  const report = interrupt("doctor", "release");
  assert.ok(report.includes(check.message), report);
  assert.match(report, transportFailure);
});

test("doctor retains compiler failures while inspecting excluded candidates", (t) => {
  const { cwd, interrupt } = fixture(t);
  const tsconfig = path.join(cwd, "tsconfig.json");
  const config = JSON.parse(fs.readFileSync(tsconfig, "utf8"));
  config.exclude = ["src/components/Extra.ts"];
  fs.writeFileSync(tsconfig, JSON.stringify(config));
  fs.writeFileSync(path.join(cwd, "src/components/Extra.ts"), "export {};");
  assert.match(interrupt("doctor", "getSourceFile"), combined);
});

test("componentRoots preserves lookup failures on compiler shutdown", (t) => {
  const { configPath, config, interrupt } = fixture(t);
  config.typeScope = "componentRoots";
  fs.writeFileSync(configPath, JSON.stringify(config));
  assert.match(interrupt("check", "getSourceFile"), combined);
});

test("scan preserves syntax request failures on compiler shutdown", (t) => {
  const { interrupt } = fixture(t);
  assert.match(interrupt("scan", "getSyntacticDiagnostics"), combined);
});
