import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { loadConfig } from "../skills/component-catalog/scripts/lib/config.mjs";
import { auditProject, auditResponse } from "../skills/component-catalog/scripts/lib/audit.mjs";
import { scan } from "../skills/component-catalog/scripts/lib/scan.mjs";

const cli = fileURLToPath(new URL("../bin/component-catalog.mjs", import.meta.url));
const manifest = JSON.parse(
  fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"),
);
const run = (args, cwd = os.tmpdir()) =>
  spawnSync(process.execPath, [cli, ...args], { cwd, encoding: "utf8" });
function json(result, status = 0) {
  assert.equal(result.status, status, result.stderr || result.stdout);
  assert.equal(result.stderr, "");
  return JSON.parse(result.stdout);
}
function fixture(t, enrollment = "public") {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "catalog-lifecycle-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const write = (file, value) => {
    const target = path.join(root, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, typeof value === "string" ? value : JSON.stringify(value));
    return target;
  };
  const raw = {
    configVersion: 2,
    projectRoot: ".",
    sourceRoot: "client",
    tsconfig: "tsconfig.json",
    catalog: "generated/catalog.json",
    componentRoots: [
      {
        path: "client/ui",
        idPrefix: "library",
        importPrefix: "@widgets",
        layer: "foundation",
        enrollment,
      },
    ],
    previewRoots: ["client/demo"],
    testRoots: [],
    exclude: [],
  };
  const configPath = write("component-catalog.config.json", raw);
  write("tsconfig.json", {
    compilerOptions: {
      strict: true,
      target: "ES2022",
      module: "ESNext",
      moduleResolution: "Bundler",
      paths: { "@widgets/*": ["./client/ui/*"] },
    },
    include: ["client"],
  });
  fs.mkdirSync(path.join(root, "client/ui"), { recursive: true });
  const component = (name, extra = "", status = "experimental") => `/**
 * Display ${name} data.
 * @componentCatalog
 * @catalogStatus ${status}
 * @catalogTask display
 * @catalogConstraint Caller supplies label text.
 * @catalogExample preview client/demo/${name}.ts | Existing use
 ${extra}
 */
export function ${name}({ label }: { label: string }) { return label; }
`;
  const add = (name, extra, status) => {
    write(`client/ui/${name}.ts`, component(name, extra, status));
    write(
      `client/demo/${name}.ts`,
      `import { ${name} } from '@widgets/${name}';\nexport const sample = ${name}({ label: 'Example' });\n`,
    );
  };
  return {
    root,
    write,
    raw,
    configPath,
    component,
    add,
    config: () => loadConfig(configPath),
    run: (args) => run(["--config", configPath, ...args]),
  };
}

test("removed baseUrl and non-relative paths fail with compiler configuration guidance", (t) => {
  const f = fixture(t);
  f.add("Button");
  const options = { module: "ESNext", moduleResolution: "Bundler" };
  for (const [compilerOptions, codes] of [
    [{ ...options, baseUrl: "." }, [5102]],
    [{ ...options, baseUrl: ".", paths: { "@widgets/*": ["client/ui/*"] } }, [5102, 5090]],
    [{ ...options, paths: { "@widgets/*": ["client/ui/*"] } }, [5090]],
  ]) {
    f.write("tsconfig.json", { compilerOptions, include: ["client"] });
    for (const command of ["generate", "audit", "check"]) {
      const result = f.run([command]);
      assert.notEqual(result.status, 0);
      assert.equal(result.stdout, "");
      for (const code of codes) assert.match(result.stderr, new RegExp(`tsconfig\\.json: TS${code}`));
      assert.match(result.stderr, /paths.*\.\//);
    }
    const doctor = json(f.run(["doctor"]), 1);
    assert.match(doctor.checks.find((check) => check.id === "project-dependencies").message, /TS(?:5102|5090)/);
  }
  f.write("tsconfig.json", {
    compilerOptions: { ...options, paths: { "@widgets/*": ["./client/ui/*"] } },
    include: ["client"],
  });
  assert.equal(json(f.run(["generate"])).components, 1);
  assert.equal(json(f.run(["check"])).status, "pass");
});

test("a valid empty source tree passes but a broken compiler config cannot pass audit", (t) => {
  const f = fixture(t);
  const tsconfig = { files: [], include: ["client"] };
  f.write("tsconfig.json", tsconfig);
  assert.equal(json(f.run(["generate"])).components, 0);
  assert.equal(json(f.run(["check"])).status, "pass");
  f.write("tsconfig.json", { ...tsconfig, extends: "./missing-base.json" });
  const result = f.run(["audit"]);
  assert.notEqual(result.status, 0);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /missing-base\.json/);
});

test("freshness follows JSONC compiler config inputs through nested extends", (t) => {
  const f = fixture(t);
  f.add("Button");
  f.raw.tsconfig = ".component-catalog.tsconfig.json";
  f.write("component-catalog.config.json", f.raw);
  f.write(f.raw.tsconfig, '{ /* project config */ "extends": "./policies/base.json", "include": ["client"], }');
  f.write("policies/base.json", '{ "extends": "../shared/compiler.json" }');
  const policy = f.write("shared/compiler.json", {
    compilerOptions: {
      strict: true,
      module: "ESNext",
      moduleResolution: "Bundler",
      paths: { "@widgets/*": ["../client/ui/*"] },
    },
  });
  json(f.run(["generate"]));
  assert.equal(json(f.run(["check"])).status, "pass");
  fs.appendFileSync(policy, "\n// inherited compiler policy\n");
  assert.ok(json(f.run(["check"]), 1).issues.some((issue) => issue.code === "CATALOG_STALE"));
  json(f.run(["generate"]));
  assert.equal(json(f.run(["check"])).status, "pass");
});

test("componentRoots resolves @types packages and diagnoses extensionless NodeNext ESM imports", (t) => {
  const f = fixture(t);
  f.raw.typeScope = "componentRoots";
  f.raw.componentRoots[0].importPrefix = null;
  f.write("component-catalog.config.json", f.raw);
  f.write("node_modules/@types/remote-lib/index.d.ts", "export type Remote = number;");
  const button = f.component("Button").replace("label: string", "label: string; remote?: Remote");
  f.write("client/ui/Button.ts", `import type { Remote } from "remote-lib";\n${button}`);
  f.write("client/demo/Button.ts", 'import { Button } from "../ui/Button"; Button({label: "demo"});');
  json(f.run(["generate"]));
  assert.equal(json(f.run(["get", "library.Button", "--prop", "remote"])).component.prop.displayType, "any");

  f.raw.componentRoots[0].importExtension = "js";
  f.write("package.json", { type: "module" });
  f.write("tsconfig.json", { compilerOptions: { module: "NodeNext", strict: true }, include: ["client"] });
  f.write("server.ts", "export type Remote = number; export type Extra = string;");
  f.write("client/demo/Button.ts", 'import { Button } from "../ui/Button.js"; Button({label: "demo"});');
  const imports = 'import type { Remote } from "../../server";\nimport type { Extra } from "../../server.js";\n';
  f.write("client/ui/Button.ts", imports + button);
  for (const typeCheck of ["strict", "partial"]) {
    f.write("component-catalog.config.json", { ...f.raw, typeCheck });
    const result = f.run(["generate"]);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /TS2835/);
  }
  f.write("client/ui/Button.ts", imports.replace('"../../server"', '"../../server.js"') + button);
  json(f.run(["generate"]));
  assert.equal(json(f.run(["get", "library.Button", "--prop", "remote"])).component.prop.displayType, "any");
});

test("reuse boundaries flow from root policy into all queries and changes invalidate snapshots", (t) => {
  const f = fixture(t);
  f.add("Selector");
  json(f.run(["generate"]));
  assert.deepEqual(json(f.run(["search", "Selector"])).items[0].reuse, { scope: "unspecified" });
  f.raw.componentRoots[0].reuse = { scope: "module", owner: "billing" };
  f.write("component-catalog.config.json", f.raw);
  assert.ok(json(f.run(["check"]), 1).issues.some((i) => i.code === "CATALOG_STALE"));
  json(f.run(["generate"]));
  assert.deepEqual(
    json(f.run(["search", "Selector"])).items[0].reuse,
    f.raw.componentRoots[0].reuse,
  );
  for (const args of [[], ["--include", "usage"], ["--prop", "label"]])
    assert.deepEqual(
      json(f.run(["get", "library.Selector", ...args])).component.reuse,
      f.raw.componentRoots[0].reuse,
    );
  f.raw.componentRoots[0].reuse = { scope: "project", owner: "billing" };
  f.write("component-catalog.config.json", f.raw);
  json(f.run(["generate"]));
  assert.equal(json(f.run(["get", "library.Selector"])).component.reuse.scope, "project");
  for (const reuse of [
    { scope: "module" },
    { scope: "global" },
    { scope: "module", owner: "../billing" },
    { scope: "project", owner: "" },
    { scope: "project", allowed: ["all"] },
  ]) {
    f.raw.componentRoots[0].reuse = reuse;
    f.write("component-catalog.config.json", f.raw);
    assert.throws(f.config, /reuse|owner/);
  }
});

test("component reuse metadata represents mixed ownership without splitting source directories", (t) => {
  const f = fixture(t);
  f.raw.componentRoots[0].reuse = { scope: "module", owner: "controls" };
  f.write("component-catalog.config.json", f.raw);
  f.add("Inherited");
  f.add("Public", "* @catalogReuse project");
  f.add("Internal", "* @catalogReuse module:controls.internal");
  f.add("Unknown", "* @catalogReuse unspecified");
  assert.deepEqual(auditProject(f.config()).issues, []);
  json(f.run(["generate"]));
  for (const [name, expected] of [
    ["Inherited", { scope: "module", owner: "controls" }],
    ["Public", { scope: "project" }],
    ["Internal", { scope: "module", owner: "controls.internal" }],
    ["Unknown", { scope: "unspecified" }],
  ]) {
    assert.deepEqual(json(f.run(["search", name])).items[0].reuse, expected);
    assert.deepEqual(json(f.run(["get", `library.${name}`, "--prop", "label"])).component.reuse, expected);
  }
  const snapshot = fs.readFileSync(path.join(f.root, f.raw.catalog));
  f.write("client/ui/Public.ts", f.component("Public", "* @catalogReuse module:controls.public"));
  assert.ok(auditProject(f.config(), { freshness: true }).issues.some((item) => item.code === "CATALOG_STALE"));
  assert.deepEqual(fs.readFileSync(path.join(f.root, f.raw.catalog)), snapshot);
  for (const value of ["", "global", "module", "module:", "module:../billing", "project:billing"]) {
    f.write("client/ui/Public.ts", f.component("Public", `* @catalogReuse ${value}`));
    assert.ok(auditProject(f.config()).issues.some((item) =>
      item.code === "METADATA_INVALID" && /catalogReuse/.test(item.message)));
  }
  f.write("client/ui/Public.ts", f.component("Public", "* @catalogReuse project\n * @catalogReuse unspecified"));
  assert.ok(auditProject(f.config()).issues.some((item) => /duplicate @catalogReuse/.test(item.message)));
});

test("public omissions fail independently of freshness; enrolling fixes the complete check", (t) => {
  const f = fixture(t);
  f.add("Button");
  json(f.run(["generate"]));
  json(f.run(["check"]));
  const output = path.join(f.root, f.raw.catalog);
  const before = fs.readFileSync(output);
  const mtime = fs.statSync(output).mtimeMs;
  json(f.run(["audit"]));
  json(f.run(["check"]));
  assert.deepEqual(fs.readFileSync(output), before);
  assert.equal(fs.statSync(output).mtimeMs, mtime);
  f.write("client/ui/Alert.ts", "export function Alert() { return null; }\n");
  const report = json(f.run(["audit"]), 1);
  assert.ok(report.issues.some((item) => item.code === "UNREGISTERED_COMPONENT"));
  assert.equal(report.counts.undecided, 1);
  assert.equal(f.run(["generate"]).status, 1); // refuses to hide a missing enrollment by regenerating
  assert.deepEqual(fs.readFileSync(output), before);
  assert.equal(fs.statSync(output).mtimeMs, mtime);
  f.add("Alert");
  json(f.run(["generate"]));
  const fixed = json(f.run(["check"]));
  assert.equal(fixed.counts.generated, 2);
  assert.equal(fixed.status, "pass");
  assert.equal(f.run(["get", "check"]).status, 1);
  assert.equal(f.run(["search", "check", "--bad"]).status, 1);
  assert.equal(fs.existsSync(path.join(f.root, ".git")), false);
});

test("local export lists and imported React forwardRef preserve public Props, defaults and examples", (t) => {
  const f = fixture(t);
  f.write(
    "client/react.d.ts",
    `declare module "react" {
    export function forwardRef<T, P = {}>(render: (props: P, ref: T | null) => unknown):
      (props: P & { ref?: T | null }) => unknown;
  }`,
  );
  const forms = [
    ['import * as React from "react";', "React.forwardRef"],
    ['import { forwardRef as withRef } from "react";', "withRef"],
  ];
  for (const [i, [imp, call]] of forms.entries()) {
    const name = `Control${i}`;
    f.add(name);
    const metadata = f.component(name).split("export function")[0];
    f.write(
      `client/ui/${name}.ts`,
      `${imp}\n${metadata}
const ${name} = ${call}<string, { label: string; disabled?: boolean }>(
  ({ label, disabled = false }, ref) => label);
export { ${name} };
`,
    );
  }
  f.add("Header");
  f.write(
    "client/ui/Header.ts",
    f.component("Header").replace("export function", "function") + "\nexport { Header };\n",
  );
  const before = scan(path.join(f.root, "client/ui"));
  assert.equal(before.counts.candidates, 3);
  assert.equal(before.counts.unsupported, 0);
  assert.equal(json(f.run(["generate"])).components, 3);
  const checked = json(f.run(["check"]));
  assert.equal(checked.discovery.status, "available");
  for (let i = 0; i < 2; i++) {
    const entry = json(f.run(["get", `library.Control${i}`])).component;
    assert.equal(entry.exportName, `Control${i}`);
    assert.equal(entry.props.items.find((p) => p.name === "label").required, true);
    assert.equal(entry.props.items.find((p) => p.name === "disabled").defaultValue, "false");
    assert.equal(entry.props.items.find((p) => p.name === "ref").required, false);
    assert.equal(entry.examples.length, 1);
  }
  f.write(
    "client/ui/Header.ts",
    "/** @componentCatalogIgnore unsupported: local export */\nfunction Header() {}\nexport { Header };\n",
  );
  assert.ok(auditProject(f.config()).issues.some((item) => item.code === "IGNORE_REVIEW_REQUIRED"));
});

test("React memo preserves public Props, defaults, ref and lifecycle review without runtime edits", (t) => {
  const f = fixture(t);
  f.write(
    "client/react.d.ts",
    `declare module "react" {
      interface Exotic<P> { (props: P): unknown; readonly marker: symbol }
      export function memo(component: () => unknown): (props: unknown) => unknown;
      export function memo<P extends object>(component: (props: P) => unknown,
        compare?: (previous: Readonly<P>, next: Readonly<P>) => boolean): Exotic<P>;
      type ComponentProps<T> = T extends (props: infer P) => unknown ? P : never;
      export function memo<T extends (props: any) => unknown>(component: T,
        compare?: (previous: Readonly<ComponentProps<T>>, next: Readonly<ComponentProps<T>>) => boolean): Exotic<ComponentProps<T>>;
      export function forwardRef<T, P = {}>(render: (props: P, ref: T | null) => unknown):
        (props: P & { ref?: T | null }) => unknown;
      const React: { memo: typeof memo; forwardRef: typeof forwardRef };
      export default React;
    }`,
  );
  const forms = [
    [
      'import { memo } from "react";',
      'memo(({ label, disabled = false }: { label: string; disabled?: boolean }) => label)',
    ],
    [
      'import { memo as cache } from "react";',
      'cache(function Control({ label, disabled = false }: { label: string; disabled?: boolean }) { return label; })',
    ],
    [
      'import * as React from "react";',
      'React.memo(({ label, disabled = false }: { label: string; disabled?: boolean }) => label, (a, b) => a.label === b.label && a.disabled === b.disabled)',
    ],
    [
      'import React from "react";',
      'React.memo(React.forwardRef<string, { label: string; disabled?: boolean }>(({ label, disabled = false }, ref) => label))',
    ],
    [
      'import { memo as cache, forwardRef as ref } from "react";',
      'cache(ref<string, { label: string; disabled?: boolean }>(({ label, disabled = false }, reference) => label), (a, b) => a.label === b.label && a.disabled === b.disabled && a.ref === b.ref)',
    ],
  ];
  const originals = [];
  for (const [i, [imp, expression]] of forms.entries()) {
    const name = `Memo${i}`;
    f.add(name);
    const content = `${imp}\n${f.component(name).split("export function")[0]}const ${name} = ${expression};\nexport { ${name} };\n`;
    const file = f.write(`client/ui/${name}.ts`, content);
    originals.push([file, content]);
  }
  f.write(
    "client/ui/Empty.ts",
    'import { memo } from "react";\n' + f.component("Empty").split("export function")[0] +
      'export const Empty = memo(() => null);',
  );
  f.write(
    "client/demo/Empty.ts",
    'import { Empty } from "@widgets/Empty"; export const example = Empty({});',
  );
  f.write(
    "client/ui/Generic.ts",
    'import { memo } from "react";\n' + f.component("Generic").split("export function")[0] +
      'export const Generic = memo(function Generic<T>({ value }: { value: T }) { return value; });',
  );
  f.write(
    "client/demo/Generic.ts",
    'import { Generic } from "@widgets/Generic"; export const example = Generic({ value: "Example" });',
  );
  assert.equal(scan(path.join(f.root, "client/ui")).counts.unsupported, 0);
  assert.deepEqual(auditProject(f.config()).issues, []);
  assert.equal(json(f.run(["generate"])).components, 7);
  assert.equal(json(f.run(["check"])).discovery.status, "available");
  for (let i = 0; i < forms.length; i++) {
    const name = `Memo${i}`;
    assert.equal(json(f.run(["search", name])).items[0].id, `library.${name}`);
    const entry = json(f.run(["get", `library.${name}`, "--include", "props,examples,usage"])).component;
    assert.equal(entry.props.items.find((p) => p.name === "label").required, true);
    assert.equal(entry.props.items.find((p) => p.name === "disabled").defaultValue, "false");
    assert.equal(entry.props.items.some((p) => p.name === "ref"), i >= 3);
    assert.equal(entry.examples.length, 1);
    assert.equal(entry.usage.preview, 1);
  }
  const emptyProps = json(f.run(["get", "library.Empty"])).component.props;
  assert.deepEqual(emptyProps.items, []);
  assert.equal(emptyProps.displayType, "unknown");
  const genericProps = json(f.run(["get", "library.Generic"])).component.props;
  assert.deepEqual(genericProps.typeParameters, []);
  assert.equal(genericProps.items.find((p) => p.name === "value").displayType, "unknown");
  for (const [file, content] of originals) assert.equal(fs.readFileSync(file, "utf8"), content);
  const [file, content] = originals[0];
  fs.writeFileSync(
    file,
    content.replace(
      /\/\*\*[\s\S]*?\*\//,
      "/** @componentCatalogIgnore unsupported: React memo could not be extracted previously */",
    ),
  );
  assert.ok(auditProject(f.config()).issues.some((item) => item.code === "IGNORE_REVIEW_REQUIRED"));
  const snapshot = fs.readFileSync(path.join(f.root, f.raw.catalog));
  assert.equal(f.run(["generate"]).status, 1);
  assert.deepEqual(fs.readFileSync(path.join(f.root, f.raw.catalog)), snapshot);
});

test("referenced React renders and wrapped defaults retain public identity, Props, defaults and lifecycle", (t) => {
  const f = fixture(t);
  f.write("client/react.d.ts", `declare module "react" {
    interface Exotic<P> { (props: P): unknown; readonly marker: symbol }
    export function memo<P>(component: (props: P) => unknown,
      compare?: (a: Readonly<P>, b: Readonly<P>) => boolean): Exotic<P>;
    export function forwardRef<R, P>(render: (props: P, ref: R | null) => unknown):
      Exotic<P & { ref?: R | null }>;
  }`);
  const forms = [
    ["Named", 'function Render({ label, disabled = false }: Props) { return label; }', 'export const Named = memo(Render);', "named"],
    ["Arrow", 'const Render = ({ label, disabled = false }: Props) => label;', 'export const Arrow = memo(Render, (a, b) => a.label === b.label);', "named"],
    ["Ref", 'function Render({ label, disabled = false }: Props, ref: string | null) { return label; }', 'export const Ref = forwardRef(Render);', "named"],
    ["MemoRef", 'function Render({ label, disabled = false }: Props, ref: string | null) { return label; }\nconst Inner = forwardRef(Render);', 'export const MemoRef = memo(Inner);', "named"],
    ["DefaultView", 'function DefaultView({ label, disabled = false }: Props) { return label; }', 'export default memo(DefaultView);', "default"],
    ["DefaultArrow", 'const DefaultArrow = ({ label, disabled = false }: Props) => label;', 'export default memo(DefaultArrow);', "default"],
    ["InlineDefault", '', 'export default memo(function InlineDefault({ label, disabled = false }: Props) { return label; });', "default"],
    ["GenericDefault", 'function GenericDefault<T extends string = string>({ label, disabled = false }: Props & { label: T }) { return label; }', 'export default memo(GenericDefault) as typeof GenericDefault;', "default"],
  ];
  const originals = new Map();
  for (const [name, implementation, exported, kind] of forms) {
    const metadata = f.component(name).split("export function")[0];
    const source = 'import { memo, forwardRef } from "react";\ntype Props = { label: string; disabled?: boolean };\n' +
      implementation + "\n" + metadata + exported;
    originals.set(f.write(`client/ui/${name}.ts`, source), source);
    f.write(`client/demo/${name}.ts`, `import ${kind === "default" ? name : `{ ${name} }`} from '@widgets/${name}'; export const sample = ${name}({ label: 'Example' });`);
  }
  assert.equal(scan(path.join(f.root, "client/ui")).counts.unsupported, 0);
  const audit = auditProject(f.config());
  assert.deepEqual(audit.issues, []);
  assert.equal(audit.counts.candidates, forms.length);
  json(f.run(["generate"]));
  json(f.run(["check"]));
  for (const [name, , , kind] of forms) {
    const component = json(f.run(["get", `library.${name}`])).component;
    assert.equal(component.exportKind, kind);
    assert.equal(component.importPath, `@widgets/${name}`);
    assert.ok(component.summary.startsWith(`Display ${name}`));
    assert.equal(component.props.items.find((item) => item.name === "disabled").defaultValue, "false");
    assert.equal(component.props.items.find((item) => item.name === "label").required, true);
    if (name.includes("Ref")) assert.ok(component.props.items.some((item) => item.name === "ref"));
    if (name === "GenericDefault") assert.deepEqual(component.props.typeParameters, ["T extends string = string"]);
  }
  for (const [file, source] of originals) assert.equal(fs.readFileSync(file, "utf8"), source);
  const file = path.join(f.root, "client/ui/DefaultView.ts");
  f.write("client/ui/DefaultView.ts", originals.get(file).replace("disabled = false", "disabled = true"));
  assert.ok(auditProject(f.config(), { freshness: true }).issues.some((item) => item.code === "CATALOG_STALE"));
  json(f.run(["generate"]));
  assert.equal(json(f.run(["get", "library.DefaultView", "--prop", "disabled"])).component.prop.defaultValue, "true");
  f.write("client/ui/DefaultView.ts", originals.get(file).replace(/\/\*\*[\s\S]*?\*\//,
    "/** @componentCatalogIgnore unsupported: wrapped default was not extractable */"));
  assert.ok(auditProject(f.config()).issues.some((item) => item.code === "IGNORE_REVIEW_REQUIRED"));
});

test("typed default references retain declaration metadata and the actual public contract", (t) => {
  const f = fixture(t);
  f.write("client/react.d.ts", `declare module "react" {
    export function memo<P>(component: (props: P) => unknown): (props: P) => unknown;
  }`);
  const cases = [
    ["AsDefault", "memo(Render)", "as (props: Public) => unknown", false],
    ["SatisfiesDefault", "memo(Render)", "satisfies (props: Public) => unknown", true],
    ["ParensDefault", "memo(Render)", "", true],
    ["FunctionDefault", "Render", "as (props: Public) => unknown", false],
  ];
  for (const [name, value, suffix] of cases) {
    // FunctionDefault uses an actual named declaration, keeping metadata on that declaration.
    const implementation = value === "Render"
      ? `function ${name}({ label, disabled = false, debug = true }: Internal) { return label; }`
      : `const ${name} = ${value};`;
    f.write(`client/ui/${name}.ts`, 'import { memo } from "react";\n' +
      'type Internal = { label: string; disabled?: boolean; debug?: boolean };\n' +
      'type Public = Omit<Internal, "debug">;\n' +
      'function Render({ label, disabled = false, debug = true }: Internal) { return label; }\n' +
      f.component(name).split("export function")[0] + implementation + `\nexport default (${name} ${suffix});`);
    f.write(`client/demo/${name}.ts`, `import ${name} from '@widgets/${name}'; export const sample = ${name}({ label: 'Example' });`);
  }
  f.write("client/ui/EmptyDefault.ts", f.component("EmptyDefault").split("export function")[0] +
    'function EmptyDefault() { return null; }\nexport default (EmptyDefault as typeof EmptyDefault);');
  f.write("client/demo/EmptyDefault.ts", "import EmptyDefault from '@widgets/EmptyDefault'; export const sample = EmptyDefault();");
  const scanned = scan(path.join(f.root, "client/ui"));
  assert.equal(scanned.counts.candidates, 5);
  assert.equal(scanned.counts.marked, 5);
  assert.equal(scanned.counts.unsupported, 0);
  const audit = auditProject(f.config());
  assert.deepEqual(audit.issues, []);
  assert.equal(audit.counts.candidates, 5);
  for (const [name, , , debugIsPublic] of cases) {
    const entry = audit.catalog.components.find((item) => item.id === `library.${name}`);
    assert.equal(entry.exportKind, "default");
    assert.match(entry.summary, new RegExp(`Display ${name}`));
    assert.equal(entry.props.items.some((item) => item.name === "debug"), debugIsPublic);
    assert.equal(entry.props.items.find((item) => item.name === "disabled").defaultValue, "false");
    assert.equal(entry.usage.preview, 1);
  }
  assert.deepEqual(audit.catalog.components.find((item) => item.id === "library.EmptyDefault").props.items, []);
});

test("wrapped public generics retain substituted constraints, defaults and inferred parameters", (t) => {
  const f = fixture(t);
  f.write(
    "client/react.d.ts",
    `declare module "react" {
      export function memo<P>(render: (props: P) => unknown): (props: P) => unknown;
      export function forwardRef<R, P>(render: (props: P, ref: R | null) => unknown):
        (props: P & { ref?: R | null }) => unknown;
    }`,
  );
  const forms = [
    ["AliasMemo", ": PublicComponent<string>", "memo", ""],
    ["AliasRef", ": PublicComponent<string>", "forwardRef", ", ref: unknown"],
    ["InferredMemo", "", "memo", ""],
    ["InferredRef", "", "forwardRef", ", ref: unknown"],
    ["ConstAliasMemo", ": PublicConst<string>", "memo", ""],
    ["ConstAliasRef", ": PublicConst<string>", "forwardRef", ", ref: unknown"],
    ["ConstInferredMemo", "", "memo", ""],
    ["ConstInferredRef", "", "forwardRef", ", ref: unknown"],
  ];
  for (const [name, annotation, wrapper, ref] of forms) {
    f.write(
      `client/ui/${name}.ts`,
      'import { memo, forwardRef } from "react";\n' +
        'type PublicComponent<U> = <T extends U = U>(props: { value: T }) => unknown;\n' +
        'type PublicConst<U> = <const T extends U = U>(props: { value: T }) => unknown;\n' +
        f.component(name).split("export function")[0] +
        `export const ${name}${annotation} = ${wrapper}(<${name.startsWith("Const") ? "const " : ""}T extends string = string>(props: { value: T }${ref}) => props.value);`,
    );
    f.write(
      `client/demo/${name}.ts`,
      `import { ${name} } from '@widgets/${name}'; export const example = ${name}({ value: 'Example' });`,
    );
  }
  const report = auditProject(f.config());
  assert.deepEqual(report.issues, []);
  assert.equal(report.catalog.components.length, forms.length);
  for (const entry of report.catalog.components) {
    assert.deepEqual(entry.props.typeParameters, [
      `${entry.exportName.startsWith("Const") ? "const " : ""}T extends string = string`,
    ]);
    assert.equal(entry.props.items.find((p) => p.name === "value").displayType, "T");
  }
});

test("review policy, explicit ignores, conflicts and unsupported exclusions remain visible", (t) => {
  const f = fixture(t, "review");
  f.write("client/ui/Internal.ts", "export function Internal() {}\n");
  assert.ok(auditProject(f.config()).issues.some((item) => item.code === "UNREVIEWED_CANDIDATE"));
  f.write(
    "client/ui/Internal.ts",
    "/** @componentCatalogIgnore internal: private field adapter */\nexport function Internal() {}\n",
  );
  f.write(
    "client/ui/Wrapped.ts",
    "/** @componentCatalogIgnore unsupported: memo result needs extractor support */\nexport const Wrapped = memo(() => null);\n",
  );
  f.write(
    "client/ui/Settings.ts",
    "/** @componentCatalogIgnore non-component: numeric design constant */\nexport const Settings = 1;\n",
  );
  const accepted = auditProject(f.config());
  assert.deepEqual(accepted.issues, []);
  assert.equal(accepted.counts.ignored, 3);
  assert.equal(accepted.counts.ignoredUnsupported, 1);
  const coverage = auditResponse(accepted);
  assert.equal(coverage.status, "pass");
  assert.equal(coverage.discovery.status, "partial");
  assert.equal(coverage.discovery.excludedUnsupported, 1);
  assert.equal(coverage.discovery.searchable, 0);
  json(f.run(["generate"]));
  assert.equal(json(f.run(["check"])).counts.generated, 0);
  assert.deepEqual(json(f.run(["search", "anything"])).items, []);
  f.write(
    "client/ui/Internal.ts",
    "/**\n * @componentCatalog\n * @componentCatalogIgnore internal: hide it\n */\nexport function Internal() {}\n",
  );
  assert.ok(auditProject(f.config()).issues.some((item) => item.code === "DECISION_INVALID"));
  f.write(
    "client/ui/Internal.ts",
    "/** @componentCatalogIgnore */\nexport function Internal() {}\n",
  );
  assert.ok(auditProject(f.config()).issues.some((item) => item.code === "DECISION_INVALID"));
});

test("rename, props changes and deletion of the last entry leave no stale identity", (t) => {
  const f = fixture(t);
  f.add("Old");
  json(f.run(["generate"]));
  f.write(
    "client/ui/Old.ts",
    f.component("Old").replace("label: string", "label: string; disabled?: boolean"),
  );
  assert.ok(json(f.run(["check"]), 1).issues.some((item) => item.code === "CATALOG_STALE"));
  json(f.run(["generate"]));
  assert.equal(
    json(f.run(["get", "library.Old", "--prop", "disabled"])).component.prop.required,
    false,
  );
  fs.unlinkSync(path.join(f.root, "client/ui/Old.ts"));
  fs.unlinkSync(path.join(f.root, "client/demo/Old.ts"));
  f.add("New");
  assert.ok(
    json(f.run(["audit"]), 1).issues.some(
      (item) => item.code === "STALE_ENTRY" && item.exportName === "Old",
    ),
  );
  json(f.run(["generate"]));
  json(f.run(["check"]));
  assert.notEqual(f.run(["get", "library.Old"]).status, 0);
  fs.unlinkSync(path.join(f.root, "client/ui/New.ts"));
  fs.unlinkSync(path.join(f.root, "client/demo/New.ts"));
  assert.ok(json(f.run(["check"]), 1).issues.some((item) => item.code === "STALE_ENTRY"));
  assert.equal(json(f.run(["generate"])).components, 0);
  assert.equal(json(f.run(["check"])).counts.generated, 0);
  assert.deepEqual(json(f.run(["search", "New"])).items, []);
});

test("audit canonicalizes aliases and stars and rejects unresolved/out-of-scope exports", (t) => {
  const f = fixture(t);
  f.add("Button");
  f.write(
    "client/ui/index.ts",
    "export { Button as PublicButton } from './Button';\nexport * from './Button';\nexport type { Button as ButtonType } from './Button';\n",
  );
  let report = auditProject(f.config());
  assert.deepEqual(report.issues, []);
  assert.equal(report.counts.candidates, 1);
  f.write("client/ui/missing.ts", "export * from './does-not-exist';\n");
  assert.ok(auditProject(f.config()).issues.some((item) => item.code === "UNRESOLVED_EXPORT"));
  fs.unlinkSync(path.join(f.root, "client/ui/missing.ts"));
  f.write("client/foreign/External.ts", "export function External() {}\n");
  f.write("client/ui/external.ts", "export * from '../foreign/External';\n");
  assert.ok(auditProject(f.config()).issues.some((item) => item.code === "OUT_OF_SCOPE_EXPORT"));
  f.write(
    "client/ui/external.ts",
    "/** @componentCatalogIgnore unsupported: foreign library is documented separately */\nexport * from '../foreign/External';\n",
  );
  assert.deepEqual(auditProject(f.config()).issues, []);
  f.write("client/ui/external.ts", "export type * from '../foreign/External';\n");
  assert.deepEqual(auditProject(f.config()).issues, []);
  f.write("client/ui/chain.ts", "export * from './external';\n");
  assert.deepEqual(auditProject(f.config()).issues, []);
  f.write(
    "client/ui/chain.ts",
    "export * from './external';\nexport * from '../foreign/External';\n",
  );
  assert.ok(auditProject(f.config()).issues.some((item) => item.code === "OUT_OF_SCOPE_EXPORT"));
});

test("metadata, missing examples and replacement graphs are audited", (t) => {
  const f = fixture(t);
  f.add("First", "* @catalogReplacement library.Absent", "deprecated");
  assert.ok(auditProject(f.config()).issues.some((item) => item.code === "REPLACEMENT_INVALID"));
  f.add("Second", "* @catalogReplacement library.First", "deprecated");
  f.add("First", "* @catalogReplacement library.Second", "deprecated");
  assert.ok(
    auditProject(f.config()).issues.some(
      (item) => item.code === "REPLACEMENT_INVALID" && /cycle/.test(item.message),
    ),
  );
  f.add("Second");
  assert.deepEqual(auditProject(f.config()).issues, []);
  f.write("client/demo/First.ts", "export const unrelated = 1;\n");
  assert.ok(
    auditProject(f.config()).issues.some(
      (item) => item.code === "METADATA_INVALID" && /does not use/.test(item.message),
    ),
  );
  f.write(
    "client/ui/Second.ts",
    f.component("Second").replace("@catalogTask display", "@catalogTask BAD"),
  );
  const bad = auditProject(f.config());
  assert.equal(bad.issues.filter((item) => item.code === "METADATA_INVALID").length, 2);
});

test("deprecation without a successor keeps its reason in all detail selections", (t) => {
  const f = fixture(t);
  f.add(
    "Old",
    "* @catalogDeprecatedReason This workflow is retired; use the native browser control.",
    "deprecated",
  );
  assert.deepEqual(auditProject(f.config()).issues, []);
  json(f.run(["generate"]));
  json(f.run(["check"]));
  for (const args of [[], ["--include", "usage"], ["--prop", "label"]]) {
    const result = json(f.run(["get", "library.Old", ...args]));
    assert.equal(result.schemaVersion, 7);
    assert.equal(
      result.component.deprecationReason,
      "This workflow is retired; use the native browser control.",
    );
    assert.equal(result.component.replacement, undefined);
  }
  f.add("Old", "", "deprecated");
  assert.ok(
    auditProject(f.config()).issues.some((item) => /catalogDeprecatedReason or/.test(item.message)),
  );
  f.add("Old", "* @catalogDeprecatedReason", "deprecated");
  assert.ok(
    auditProject(f.config()).issues.some((item) =>
      /empty @catalogDeprecatedReason/.test(item.message),
    ),
  );
  f.add(
    "Old",
    "* @catalogDeprecatedReason Retired.\n * @catalogDeprecatedReason Duplicate.",
    "deprecated",
  );
  assert.ok(
    auditProject(f.config()).issues.some((item) =>
      /duplicate @catalogDeprecatedReason/.test(item.message),
    ),
  );
  f.add("Old", "* @catalogDeprecatedReason Retired.");
  assert.ok(
    auditProject(f.config()).issues.some((item) => /requires deprecated status/.test(item.message)),
  );
  f.add(
    "Old",
    "* @catalogDeprecatedReason Retired.\n * @catalogReplacement library.Absent",
    "deprecated",
  );
  assert.ok(auditProject(f.config()).issues.some((item) => item.code === "REPLACEMENT_INVALID"));
});

test("a resolved unsupported ignore blocks generation until ownership is reviewed", (t) => {
  const f = fixture(t);
  f.write(
    "client/ui/Wrapped.ts",
    "/** @componentCatalogIgnore unsupported: wrapper result */\nexport const Wrapped = memo(() => null);\n",
  );
  json(f.run(["generate"]));
  const before = fs.readFileSync(path.join(f.root, f.raw.catalog));
  f.write(
    "client/ui/Wrapped.ts",
    "/** @componentCatalogIgnore unsupported: wrapper result */\nexport function Wrapped() {}\n",
  );
  for (const command of ["audit", "check"]) {
    const report = json(f.run([command]), 1);
    assert.ok(
      report.issues.some(
        (item) => item.code === "IGNORE_REVIEW_REQUIRED" && item.exportName === "Wrapped",
      ),
    );
    assert.equal(report.counts.ignoredUnsupported, 1);
  }
  assert.equal(f.run(["generate"]).status, 1);
  assert.deepEqual(fs.readFileSync(path.join(f.root, f.raw.catalog)), before);
  f.add("Wrapped");
  json(f.run(["generate"]));
  assert.equal(json(f.run(["check"])).counts.generated, 1);
});

test("doctor diagnoses project readiness without requiring enrollment or changing files", (t) => {
  const f = fixture(t);
  f.write("client/ui/Card.ts", "export function Card() {}\n");
  const before = fs.readFileSync(f.configPath);
  const timestamp = fs.statSync(f.configPath).mtimeMs;
  const report = json(f.run(["doctor", "--expect-version", manifest.version]));
  assert.equal(report.scope, "project");
  assert.equal(report.checks.find((item) => item.id === "catalog").status, "not_run");
  assert.equal(fs.existsSync(path.join(f.root, f.raw.catalog)), false);
  assert.deepEqual(fs.readFileSync(f.configPath), before);
  assert.equal(fs.statSync(f.configPath).mtimeMs, timestamp);
  assert.equal(f.run(["audit"]).status, 1); // readiness must not claim enrollment coverage
  f.write("client/ui/Card.ts", "import { Card } from 'missing-ui-package';\nexport { Card };\n");
  const missing = json(f.run(["doctor"]), 1);
  assert.equal(missing.checks.find((item) => item.id === "project-dependencies").status, "fail");
  f.write("client/ui/Card.ts", "export function Card() {}\n");
  f.raw.componentRoots[0].path = "client/absent";
  f.write("component-catalog.config.json", f.raw);
  assert.equal(
    json(f.run(["doctor"]), 1).checks.find((item) => item.id === "paths").status,
    "fail",
  );
  f.raw.componentRoots[0].path = "client/ui";
  f.raw.configVersion = 1;
  delete f.raw.componentRoots[0].enrollment;
  f.write("component-catalog.config.json", f.raw);
  assert.equal(
    json(f.run(["doctor"]), 1).checks.find((item) => item.id === "enrollment-policy").status,
    "fail",
  );
  f.write("tsconfig.json", "{broken");
  assert.equal(
    json(f.run(["doctor"]), 1).checks.find((item) => item.id === "project-dependencies").status,
    "fail",
  );
});

test("export coverage includes named defaults, broken aliases and ambiguous barrels", (t) => {
  const f = fixture(t);
  f.add("Button");
  f.write("client/ui/Default.ts", "export default function Default() {}\n");
  assert.ok(
    auditProject(f.config()).issues.some(
      (item) => item.code === "UNREGISTERED_COMPONENT" && item.exportName === "Default",
    ),
  );
  fs.unlinkSync(path.join(f.root, "client/ui/Default.ts"));
  f.write("client/ui/aliases.ts", "export { Absent } from './Button';\n");
  assert.ok(auditProject(f.config()).issues.some((item) => item.code === "UNRESOLVED_EXPORT"));
  f.write("client/ui/aliases.ts", "import type { Button } from './Button';\nexport { Button };\n");
  assert.deepEqual(auditProject(f.config()).issues, []);
  f.write("client/foreign/Other.ts", "export function Button() {}\n");
  f.write("client/ui/aliases.ts", "export * from './Button';\nexport * from '../foreign/Other';\n");
  assert.ok(auditProject(f.config()).issues.some((item) => item.code === "AMBIGUOUS_EXPORT"));
  f.write("client/ui/aliases.ts", "export * from './cycle';\nexport * from './Button';\n");
  f.write("client/ui/cycle.ts", "export * from './aliases';\n");
  const report = auditProject(f.config());
  assert.deepEqual(report.issues, []);
  assert.equal(report.counts.candidates, 1);
});

test("check reports missing and corrupt snapshots and generation repairs them explicitly", (t) => {
  const f = fixture(t);
  f.add("Button");
  json(f.run(["audit"]));
  assert.ok(json(f.run(["check"]), 1).issues.some((item) => item.code === "CATALOG_MISSING"));
  f.write(f.raw.catalog, "{corrupt");
  assert.ok(json(f.run(["audit"]), 1).issues.some((item) => item.code === "CATALOG_INVALID"));
  assert.equal(fs.readFileSync(path.join(f.root, f.raw.catalog), "utf8"), "{corrupt");
  json(f.run(["generate"]));
  json(f.run(["check"]));
});

test("audit is bounded but hidden findings and pagination still fail", (t) => {
  const f = fixture(t);
  for (let i = 0; i < 65; i++)
    f.write(`client/ui/Entry${i}.ts`, `export function Entry${i}() {}\n`);
  const full = auditProject(f.config());
  assert.equal(full.counts.undecided, 65);
  let offset = 0;
  const found = [];
  do {
    const report = auditResponse(full, { offset, limit: 50 });
    assert.ok(Buffer.byteLength(JSON.stringify(report) + "\n") <= 8192);
    assert.equal(report.status, "fail");
    assert.equal(report.counts.issues, 65);
    found.push(...report.issues.map((item) => item.sourcePath));
    offset = report.nextOffset;
  } while (offset !== null);
  assert.equal(new Set(found).size, 65);
  const last = json(f.run(["audit", "--offset", "65"]), 1);
  assert.deepEqual(last.issues, []);
  assert.equal(last.status, "fail");
  const oversized = auditResponse({
    ...full,
    issues: [{ code: "GENERATION_INVALID", message: "大".repeat(10000) }],
    counts: { ...full.counts, issues: 1 },
  });
  assert.ok(Buffer.byteLength(JSON.stringify(oversized) + "\n") <= 8192);
  assert.deepEqual(oversized.omitted.fields, ["issues[0].message"]);
});

test("audit reports primary tasks no vocabulary term can reach without failing", (t) => {
  const f = fixture(t);
  f.add("Selector");
  f.add("Pager");
  // Every component uses the same primary task, which has no vocabulary entry.
  json(f.run(["generate"]));
  const bare = json(f.run(["audit"]));
  assert.equal(bare.status, "pass");
  assert.deepEqual(bare.discovery.unreachablePrimaryTasks, ["display"]);
  assert.match(bare.discovery.note, /no vocabulary term/);
  // Adding a term that reaches the task clears the advisory without an issue.
  f.raw.vocabulary = { 展示: { primary: "display", related: [] } };
  f.write("component-catalog.config.json", f.raw);
  const covered = json(f.run(["audit"]));
  assert.equal(covered.status, "pass");
  assert.equal(covered.discovery.unreachablePrimaryTasks, undefined);
  assert.doesNotMatch(covered.discovery.note, /no vocabulary term/);
  // A related-only mapping also reaches the task.
  f.raw.vocabulary = { 展示: { primary: "something-else", related: ["display"] } };
  f.write("component-catalog.config.json", f.raw);
  assert.equal(json(f.run(["audit"])).discovery.unreachablePrimaryTasks, undefined);
  // The advisory never becomes an issue, so it cannot change the exit code.
  assert.deepEqual(json(f.run(["audit"], 0)).issues, []);
});

test("v1 remains usable and cannot silently claim enrollment coverage", (t) => {
  const f = fixture(t);
  f.raw.configVersion = 1;
  delete f.raw.componentRoots[0].enrollment;
  f.write("component-catalog.config.json", f.raw);
  assert.equal(f.config().configVersion, 1);
  assert.throws(() => auditProject(f.config()), /require configVersion 2/);
  const result = f.run(["check"]);
  assert.equal(result.status, 2);
  assert.equal(result.stdout, "");
  f.add("Button");
  f.write("client/ui/Unmarked.ts", "export function Unmarked() {}\n");
  assert.equal(json(f.run(["generate"])).components, 1);
  json(f.run(["generate", "--check"]));
  assert.equal(json(f.run(["search", "Button"])).items.length, 1);
  assert.equal(json(f.run(["get", "library.Button"])).component.exportName, "Button");
  f.raw.configVersion = 2;
  f.write("component-catalog.config.json", f.raw);
  assert.equal(f.run(["audit"]).status, 2); // policy choice is required, not inferred from folder names
});

test("solution configs point to the owning app and composite analysis retains declared file membership", (t) => {
  const f = fixture(t);
  const original = JSON.parse(fs.readFileSync(path.join(f.root, "tsconfig.json"), "utf8"));
  original.compilerOptions.composite = true;
  f.write("tsconfig.app.json", original);
  f.write("tsconfig.json", { files: [], references: [{ path: "./tsconfig.app.json" }] });
  f.add("Button");
  f.write("client/model/Props.ts", "export interface Props { label: string }\n");
  f.write("client/ui/Button.ts", 'import type { Props } from "../model/Props";\n' +
    f.component("Button").replace("{ label: string }", "Props"));
  assert.throws(() => auditProject(f.config()), /Solution-style.*tsconfig.app.json/);
  const diagnostic = json(f.run(["doctor"]), 1);
  assert.match(diagnostic.checks.find((c) => c.id === "project-dependencies").message, /Solution-style/);
  f.raw.tsconfig = "tsconfig.app.json";
  f.write("component-catalog.config.json", f.raw);
  const before = fs.readFileSync(path.join(f.root, "tsconfig.app.json"));
  assert.deepEqual(auditProject(f.config()).issues, []);
  assert.equal(json(f.run(["generate"])).components, 1);
  json(f.run(["check"]));
  assert.deepEqual(fs.readFileSync(path.join(f.root, "tsconfig.app.json")), before);
  assert.equal(fs.existsSync(path.join(f.root, "tsconfig.app.tsbuildinfo")), false);
  assert.equal(fs.existsSync(path.join(f.root, "client/model/Props.js")), false);
  f.write("client/model/Unreferenced.ts", 'export const broken: number = "not a number";');
  assert.match(f.run(["generate"]).stderr, /Unreferenced\.ts: TS2322/);
});

test("unsupported files, symlinks and syntax failures cannot become an empty pass", (t) => {
  const f = fixture(t);
  f.write("client/ui/Card.vue", "<template><div /></template>\n");
  assert.ok(
    auditProject(f.config()).issues.some((item) => item.code === "UNSUPPORTED_SOURCE_FILE"),
  );
  f.raw.exclude = ["client/ui/Card.vue"];
  f.write("component-catalog.config.json", f.raw);
  assert.deepEqual(auditProject(f.config()).issues, []);
  fs.symlinkSync(path.join(f.root, "client/ui/Card.vue"), path.join(f.root, "client/ui/Link.ts"));
  assert.ok(auditProject(f.config()).issues.some((item) => item.code === "UNSCANNED_SYMLINK"));
  fs.unlinkSync(path.join(f.root, "client/ui/Link.ts"));
  f.write("client/ui/Broken.ts", "export function Broken( {\n");
  assert.ok(auditProject(f.config()).issues.some((item) => item.code === "SOURCE_SYNTAX"));
  f.write("tsconfig.json", "{bad");
  const unable = f.run(["audit"]);
  assert.equal(unable.status, 2);
  assert.equal(unable.stdout, "");
  assert.equal(f.run(["audit", "--bad"]).status, 2);
});
