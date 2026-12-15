import fs from "node:fs";
import path from "node:path";
import * as ts from "typescript/unstable/ast";
import { createCompiler, withCompilerCleanup } from "./compiler.mjs";
import { inside } from "./config.mjs";
import { resolvedDeclarations } from "./source.mjs";

// Resolve the first import hop with the consumer's compiler options. The lookup
// project reads root sources normally but exposes transitive code as leaves, so
// TypeScript decides NodeNext, @types, paths and exports without loading the
// external graph. Only the final scoped program sees the substituted imports.
export function scopeImports(config, lookupConfig, files, overlay, stubbedFiles, { forDoctor = false } = {}) {
  if (!files.length) return;
  const indexed = new Set(files);
  const contents = JSON.stringify({
    extends: `./${path.basename(config.tsconfig)}`,
    compilerOptions: { noEmit: true },
    files,
    include: [],
    exclude: [],
  });
  const api = createCompiler({
    cwd: config.projectRoot,
    fs: {
      fileExists: (file) => (file === lookupConfig ? true : undefined),
      readFile(file) {
        if (file === lookupConfig) return contents;
        if (
          !indexed.has(file) &&
          /\.[cm]?[jt]sx?$/.test(file) &&
          fs.statSync(file, { throwIfNoEntry: false })?.isFile()
        )
          return "export {};";
        return undefined;
      },
    },
  });
  const componentFile = (file) => config.componentRoots.some((r) => inside(r.path, file));
  withCompilerCleanup(() => api.close(), () => {
    const { program, checker } = api
      .updateSnapshot({ openProjects: [lookupConfig] })
      .getProject(lookupConfig);
    for (const file of files) {
      const source = program.getSourceFile(file);
      if (!source) throw new Error(`Cannot read ${file} for componentRoots`);
      const memberNames = new Set();
      const stubs = new Map();
      const replacements = new Map();
      const imports = [];
      function visit(node) {
        let specifier;
        if (
          ts.isImportDeclaration(node) ||
          ts.isExportDeclaration(node) ||
          ts.isJSDocImportTag(node)
        ) {
          specifier = node.moduleSpecifier;
        } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
          specifier = node.argument.literal;
        } else if (ts.isExternalModuleReference(node)) {
          specifier = node.expression;
        } else if (
          ts.isCallExpression(node) &&
          node.expression.kind === ts.SyntaxKind.ImportKeyword
        ) {
          specifier = node.arguments[0];
        }
        if (
          specifier &&
          ts.isStringLiteralLikeNode(specifier) &&
          !/^(?:react|react-dom)(?:\/|$)/.test(specifier.text)
        ) {
          imports.push({ node, specifier });
        }
        // Namespace, import() and dynamic-import member names can appear away from the import.
        if (ts.isPropertyAccessExpression(node) || ts.isQualifiedName(node))
          memberNames.add((node.name ?? node.right).text);
        node.forEachChild(visit);
        for (const doc of node.jsDoc ?? []) visit(doc);
      }
      visit(source);
      if (!imports.length) continue;
      const symbols = checker.getSymbolAtLocation(imports.map(({ specifier }) => specifier));
      const semantic = program.getSemanticDiagnostics(file);
      for (const [i, { node, specifier }] of imports.entries()) {
        const target = resolvedDeclarations(symbols[i]).find(ts.isSourceFile)?.fileName;
        if (!target || componentFile(target)) continue;
        // Doctor relies on real imports to reach indexed files that aren't
        // application roots. Generation still stubs a component's external types.
        if (indexed.has(target) && (forDoctor || !componentFile(file))) continue;
        // A resolved module can still be invalid here (for example a .ts
        // extension without allowImportingTsExtensions). Keep it for diagnostics.
        if (semantic.some((d) => d.pos >= specifier.getStart() && d.pos < specifier.end)) continue;
        let stub = stubs.get(target);
        if (!stub) {
          const basename = `.component-catalog-${path.basename(file)}-${stubs.size}.stub`;
          stub = { basename, names: new Set() };
          stubs.set(target, stub);
        }
        replacements.set(specifier.getStart(), { end: specifier.end, name: stub.basename });
        if (ts.isImportDeclaration(node) || ts.isJSDocImportTag(node)) {
          const bindings = node.importClause?.namedBindings;
          if (bindings && ts.isNamedImports(bindings)) {
            for (const element of bindings.elements)
              stub.names.add((element.propertyName ?? element.name).text);
          }
        }
        if (ts.isImportTypeNode(node) && node.qualifier && ts.isIdentifier(node.qualifier))
          stub.names.add(node.qualifier.text);
        if (
          ts.isExportDeclaration(node) &&
          node.exportClause &&
          ts.isNamedExports(node.exportClause)
        ) {
          for (const element of node.exportClause.elements)
            stub.names.add((element.propertyName ?? element.name).text);
        }
      }
      if (!replacements.size) continue;
      stubbedFiles.add(file);
      for (const { basename, names } of stubs.values()) {
        const exports = new Set([...names, ...memberNames]);
        exports.delete("default");
        const declarations = [
          "declare const value: any; type value = any;",
          "export { value as default };",
          ...[...exports].map((name) => `export { value as ${JSON.stringify(name)} };`),
        ];
        overlay.set(path.join(path.dirname(file), `${basename}.d.ts`), declarations.join("\n"));
      }
      let text = source.text;
      for (const [start, { end, name }] of [...replacements].sort(([a], [b]) => b - a)) {
        text = text.slice(0, start) + JSON.stringify(`./${name}.js`) + text.slice(end);
      }
      overlay.set(file, text);
    }
  });
}
