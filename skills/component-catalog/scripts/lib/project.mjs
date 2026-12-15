import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { ResolverFactory } from "oxc-resolver";
import * as ts from "typescript/unstable/ast";
import { closeCompiler, createCompiler, withCompilerCleanup } from "./compiler.mjs";
import { inside } from "./config.mjs";
import { isJavaScript, isSourceFile } from "./files.mjs";
import { scopeImports } from "./scoped-project.mjs";
import { isCatalogMarked, resolvedDeclarations } from "./source.mjs";

export function filesBelow(directory, config, predicate = () => true, onSymlink = () => {}) {
  const result = [];
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name);
    if (config.exclude.some((excluded) => inside(excluded, file))) continue;
    if (entry.isSymbolicLink()) {
      onSymlink(file);
      continue;
    }
    if (entry.isDirectory()) {
      if (!["node_modules", ".git"].includes(entry.name))
        result.push(...filesBelow(file, config, predicate, onSymlink));
    } else if (entry.isFile() && predicate(file)) result.push(file);
  }
  return result.sort();
}

export function formatDiagnostics(diagnostics, workspace) {
  return diagnostics
    .map((diag) => {
      const prefix = diag.fileName ? `${path.relative(workspace, diag.fileName)}: ` : "";
      return `${prefix}TS${diag.code}: ${diag.text}`;
    })
    .join("\n");
}

export function projectGlobalDiagnostics(program, config) {
  return relevantConfigDiagnostics(program.getGlobalDiagnostics(), config);
}

function relevantConfigDiagnostics(diagnostics, config) {
  // A configured empty source tree is legitimate in v2.
  return diagnostics.filter(({ code }) => config.configVersion !== 2 || ![18002, 18003].includes(code));
}

function availableConfigPath(tsconfig, label) {
  const directory = path.dirname(tsconfig);
  let suffix = 0;
  let file;
  do {
    const name = suffix ? `${label}-${suffix}` : label;
    file = path.join(directory, `.component-catalog.${name}.json`);
    suffix++;
  } while (fs.existsSync(file));
  return file;
}

export function createModuleResolver(tsconfigPath) {
  const resolver = new ResolverFactory({
    tsconfig: { configFile: tsconfigPath, references: "auto" },
    conditionNames: ["types", "import", "browser", "default"],
    mainFields: ["types", "typings", "module", "main"],
    extensions: [".ts", ".tsx", ".d.ts", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".json"],
    extensionAlias: {
      ".js": [".ts", ".tsx", ".d.ts", ".js"],
      ".jsx": [".tsx", ".d.ts", ".jsx"],
      ".mjs": [".mts", ".d.mts", ".mjs"],
      ".cjs": [".cts", ".d.cts", ".cjs"],
    },
    symlinks: false,
    builtinModules: true,
  });
  return (specifier, fromFile) => {
    const clean = specifier.split("?")[0];
    if (!clean) return undefined;
    const res = resolver.sync(path.dirname(fromFile), clean);
    if (res.path) return res.path;
    if (res.builtin) return res.builtin.resolved;
    return undefined;
  };
}

// Parse excluded component candidates without loading their dependencies or
// letting their ambient declarations affect the application's diagnostics.
function markedEntries(api, overlay, configPath, files) {
  overlay.set(configPath, JSON.stringify({
    compilerOptions: { allowJs: true, noLib: true, noResolve: true, types: [] },
    files,
  }));
  const snapshot = api.updateSnapshot({ openProjects: [configPath] });
  return withCompilerCleanup(() => snapshot.dispose(), () => {
    const { program } = snapshot.getProject(configPath);
    return files.filter((file) => {
      const source = program.getSourceFile(file);
      if (!source) throw new Error(`Cannot read component source: ${file}`);
      return source.statements.some(isCatalogMarked);
    });
  });
}

export function createProject(config, { forDoctor = false } = {}) {
  const workspace = config.projectRoot;
  const realTsconfig = path.resolve(config.tsconfig);
  const configInputs = new Set();
  let collectingConfigs = true;
  const overlay = new Map();
  const stubbedFiles = new Set();
  const virtualConfigPath = availableConfigPath(realTsconfig, "tsconfig");
  const api = createCompiler({
    cwd: workspace,
    fs: {
      fileExists: (file) => (overlay.has(file) ? true : undefined),
      readFile(file) {
        if (
          collectingConfigs &&
          inside(workspace, file) &&
          file.endsWith(".json") &&
          fs.statSync(file, { throwIfNoEntry: false })?.isFile()
        )
          configInputs.add(file);
        return overlay.get(file);
      },
    },
  });

  try {
    let parsed;
    try {
      parsed = api.parseConfigFile(realTsconfig);
    } catch (error) {
      throw new Error(
        `Cannot parse TypeScript config ${path.relative(workspace, realTsconfig)}: ${error.message}`,
      );
    }
    collectingConfigs = false;
    if (!parsed.fileNames.length) {
      // ConfigResponse omits project references. Ask the same pinned compiler
      // for its effective JSON only for empty configs (including solutions).
      const tsc = fileURLToPath(new URL("bin/tsc", import.meta.resolve("typescript/package.json")));
      const effective = JSON.parse(
        execFileSync(process.execPath, [tsc, "--showConfig", "-p", realTsconfig], {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        }),
      );
      if (effective.references?.length)
        throw new Error(
          `Solution-style compiler config ${path.relative(workspace, realTsconfig)} contains references but no source files. Set the catalog's tsconfig to the owning application config (referenced: ${effective.references.map((ref) => ref.path).join(", ")}); references do not inherit compiler options or aliases.`,
        );
    }

    const discovered = filesBelow(config.sourceRoot, config, isSourceFile);
    const rootFor = (file) => config.componentRoots.find((root) => inside(root.path, file));
    const allowJs = Boolean(parsed.options.allowJs ?? parsed.options.checkJs ?? false);
    const disabled = !allowJs && discovered.find((file) => isJavaScript(file) && rootFor(file));
    if (disabled) {
      throw new Error(
        `${path.relative(workspace, disabled)}: JavaScript component sources require allowJs. Point tsconfig at the project's jsconfig.json or a catalog-specific config with allowJs: true; preserve the application's compiler policy.`,
      );
    }
    const files = discovered.filter((file) => allowJs || !isJavaScript(file));
    parsed.options = { ...parsed.options, noEmit: true };

    const resolveImport = createModuleResolver(realTsconfig);
    const scoped = config.typeScope === "componentRoots";
    // Doctor must follow every application entry, even when the entry itself
    // is outside sourceRoot. Generation keeps its narrower component graph.
    const configuredFiles = scoped && !forDoctor
      ? parsed.fileNames.filter(
          (f) => /\.d\.[cm]?ts$/.test(f) || config.componentRoots.some((r) => inside(r.path, f)),
        )
      : parsed.fileNames;
    // Scoped import lookup needs every local candidate so it can distinguish
    // a reachable, excluded source from a dependency that needs a stub.
    const roots = new Set([...configuredFiles, ...files]);
    if (scoped) scopeImports(config, availableConfigPath(realTsconfig, "lookup"), [...roots], overlay, stubbedFiles, { forDoctor });
    const closeProjects = [];
    if (forDoctor) {
      const app = new Set(parsed.fileNames);
      const extra = [];
      for (const file of files) {
        if (app.has(file)) continue;
        roots.delete(file);
        if (rootFor(file)) extra.push(file);
      }
      if (extra.length) {
        const entries = availableConfigPath(realTsconfig, "entries");
        for (const file of markedEntries(api, overlay, entries, extra)) roots.add(file);
        closeProjects.push(entries);
      }
    }
    const allRootFiles = [...roots];
    function setVirtualConfig() {
      overlay.set(
        virtualConfigPath,
        JSON.stringify({
          extends: `./${path.basename(realTsconfig)}`,
          compilerOptions: { noEmit: true },
          files: allRootFiles,
          include: [],
          exclude: [],
        }),
      );
    }
    setVirtualConfig();

    const initialSnapshot = api.updateSnapshot({
      openProjects: allRootFiles.length ? [virtualConfigPath] : [realTsconfig],
      closeProjects,
    });
    const initialProject = initialSnapshot.getProject(allRootFiles.length ? virtualConfigPath : realTsconfig);
    if (!initialProject) {
      throw new Error(
        `TypeScript could not open project ${path.relative(workspace, realTsconfig)}`,
      );
    }

    const configErrors = relevantConfigDiagnostics(initialProject.program.getConfigFileParsingDiagnostics(), config);
    if (configErrors.length) {
      throw new Error(formatDiagnostics(configErrors, workspace));
    }
    const migrationErrors = initialProject.program.getProgramDiagnostics()
      .filter(({ code }) => code === 5102 || code === 5090);
    if (migrationErrors.length) {
      const diagnostics = migrationErrors.map((diagnostic) => ({ ...diagnostic, fileName: realTsconfig }));
      throw new Error(
        `${formatDiagnostics(diagnostics, workspace)}\nRemove baseUrl and make paths targets relative to their declaring tsconfig (for example, start with './'). Replace bare imports that relied on baseUrl with explicit aliases or relative imports.`,
      );
    }

    const { program, checker } = initialProject;
    // An excluded file can still enter the program through a transitive import.
    // Include configured entries in the static import check even when the
    // compiler suppresses semantic diagnostics (for example checkJs: false).
    const candidates = forDoctor ? new Set([...files, ...configuredFiles.filter(isSourceFile)]) : files;
    const sources = [];
    for (const file of candidates) {
      const source = program.getSourceFile(file);
      if (source) sources.push(source);
      else if (roots.has(file)) throw new Error("TypeScript could not load every configured source file");
    }

    const relative = (file) => path.relative(workspace, file).split(path.sep).join("/");

    let snapshot = initialSnapshot;
    let tsProject = initialProject;
    function ensureSourceWithChecker(file, created = false) {
      const existing = tsProject.program.getSourceFile(file);
      if (existing) return { source: existing, checker: tsProject.checker };
      allRootFiles.push(file);
      setVirtualConfig();
      const previous = snapshot;
      snapshot = api.updateSnapshot({
        ...(tsProject === initialProject && initialProject.configFileName !== virtualConfigPath
          ? { openProjects: [virtualConfigPath] } : {}),
        fileChanges: { changed: [virtualConfigPath], ...(created ? { created: [file] } : {}) },
      });
      if (previous !== initialSnapshot) previous.dispose();
      tsProject = snapshot.getProject(virtualConfigPath);
      if (!tsProject) throw new Error(`TypeScript could not update project ${relative(realTsconfig)}`);
      return {
        source: tsProject.program.getSourceFile(file),
        checker: tsProject.checker,
      };
    }

    // Probe proposed imports with the same compiler rules as an actual example.
    // A sibling virtual file preserves package scope and never enters enrollment.
    const probes = new Map();
    function resolveImportInCompiler(specifier, fromFile, dynamic) {
      const directory = path.dirname(fromFile);
      const extension = path.extname(fromFile);
      const key = JSON.stringify([directory, extension, specifier, dynamic]);
      if (!probes.has(key)) {
        let file;
        let suffix = probes.size;
        do {
          file = path.join(directory, `.component-catalog-import-${suffix++}${extension}`);
        } while (overlay.has(file) || fs.existsSync(file));
        const literal = JSON.stringify(specifier);
        overlay.set(file, dynamic ? `void import(${literal});` : `import ${literal};`);
        const probe = ensureSourceWithChecker(file, true);
        const statement = probe.source?.statements[0];
        const moduleSpecifier = statement && (dynamic
          ? statement.expression.expression.arguments[0]
          : statement.moduleSpecifier);
        const symbol = moduleSpecifier && probe.checker.getSymbolAtLocation(moduleSpecifier);
        probes.set(key, resolvedDeclarations(symbol).find(ts.isSourceFile)?.fileName);
      }
      return probes.get(key);
    }

    return {
      program,
      checker,
      rootFiles: initialProject.rootFiles,
      sources,
      parsed,
      configInputs,
      stubbedFiles,
      resolveImport,
      resolveImportInCompiler,
      ensureSourceWithChecker,
      rootFor,
      relative,
      close() {
        api.close();
      },
    };
  } catch (error) {
    closeCompiler(() => api.close(), error);
    throw error;
  }
}
