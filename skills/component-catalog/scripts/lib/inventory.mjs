import { SymbolFlags } from "typescript/unstable/sync";
import * as ts from "typescript/unstable/ast";
import {
  canonicalSymbol,
  catalogDecision,
  declarationShape,
  defaultReference,
  isTypeOnlyAlias,
  resolvedDeclarations,
} from "./source.mjs";
import { filesBelow } from "./project.mjs";
import { isJavaScript } from "./files.mjs";

function owner(node) {
  if (ts.isVariableDeclaration(node) && ts.isVariableDeclarationList(node.parent))
    return node.parent.parent;
  return node;
}
function typeOnly(node) {
  if (ts.isExportSpecifier(node)) return Boolean(node.isTypeOnly || node.parent.parent.isTypeOnly);
  return ts.isExportDeclaration(node) && Boolean(node.isTypeOnly);
}

function commonJsExport(source) {
  if (!isJavaScript(source.fileName) || (source.externalModuleIndicator && source.externalModuleIndicator !== true))
    return undefined;
  const isModuleExports = (node) =>
    ((ts.isPropertyAccessExpression(node) && node.name.text === "exports") ||
      (ts.isElementAccessExpression(node) && ts.isStringLiteralLikeNode(node.argumentExpression) &&
        node.argumentExpression.text === "exports")) &&
    ts.isIdentifier(node.expression) && node.expression.text === "module";
  const isExports = (node) =>
    (ts.isIdentifier(node) && node.text === "exports") || isModuleExports(node);
  return source.statements.find((statement) => {
    if (!ts.isExpressionStatement(statement)) return false;
    const expression = statement.expression;
    if (ts.isCallExpression(expression)) {
      const { expression: callee, arguments: args } = expression;
      return args.length === 3 && ts.isPropertyAccessExpression(callee) &&
        callee.name.text === "defineProperty" && ts.isIdentifier(callee.expression) &&
        callee.expression.text === "Object" && isExports(args[0]);
    }
    if (!ts.isBinaryExpression(expression) || !ts.isAssignmentOperator(expression.operatorToken.kind))
      return false;
    const target = expression.left;
    return isModuleExports(target) ||
      ((ts.isPropertyAccessExpression(target) || ts.isElementAccessExpression(target)) &&
        isExports(target.expression));
  });
}

// Full, unpaginated inventory for policy enforcement. Scan stays a config-free heuristic.
export function inventory(config, project) {
  const { program, checker, sources, rootFor, relative } = project;
  const issues = [];
  const candidates = new Map();
  const loaded = new Set(sources.map((source) => source.fileName));
  const selected = sources.filter((source) => rootFor(source.fileName));
  const issue = (code, node, message, exportName) => {
    const source = node.getSourceFile();
    const line = source.getLineAndCharacterOfPosition(node.getStart()).line + 1;
    issues.push({
      code,
      sourcePath: relative(source.fileName),
      line,
      ...(exportName ? { exportName } : {}),
      message,
    });
  };
  // Type-only stars expose the original value symbol too. Follow actual value
  // export paths instead of mistaking that symbol for a runtime re-export.
  function hasValuePath(source, name, seen = new Set()) {
    const key = `${source.fileName}:${name}`;
    if (seen.has(key)) return false;
    seen.add(key);
    const module = checker.getSymbolAtLocation(source);
    if (!module) return false;
    const exported = checker.getExportsOfModule(module).find((item) => item.name === name);
    if (!exported) return false;
    if (
      !isTypeOnlyAlias(checker, exported) &&
      resolvedDeclarations(exported).some(
        (node) => node.getSourceFile().fileName === source.fileName && !typeOnly(node),
      )
    )
      return true;
    if (name === "default") return false;
    return source.statements.some((statement) => {
      if (
        !ts.isExportDeclaration(statement) ||
        statement.isTypeOnly ||
        statement.exportClause ||
        !statement.moduleSpecifier
      )
        return false;
      const target = checker.getSymbolAtLocation(statement.moduleSpecifier);
      return resolvedDeclarations(target).some(
        (node) => ts.isSourceFile(node) && hasValuePath(node, name, seen),
      );
    });
  }
  function add(node, declaration, exportName, root) {
    const key = `${declaration.getSourceFile().fileName}:${declaration.pos}`;
    if (candidates.has(key)) return;
    const decision = catalogDecision(node);
    let shape;
    let shapeError;
    try {
      shape = declarationShape(node);
      if (shape.publicExpression) exportName = shape.declaration.name.text;
    } catch (error) {
      shapeError = error.message;
    }
    const entry = { node, exportName, root, decision, supported: !!shape, shapeError };
    candidates.set(key, entry);
    if (decision.error) issue("DECISION_INVALID", node, decision.error, exportName);
    else if (decision.ignored) {
      if (shape && decision.reason.startsWith("unsupported:"))
        issue(
          "IGNORE_REVIEW_REQUIRED",
          node,
          "Declaration shape is now supported. Review the unsupported ignore reason: enroll with truthful metadata or document the actual internal/non-component ownership. Do not merely reword unsupported to suppress this finding.",
          exportName,
        );
      return;
    } else if (!shape)
      issue(
        "UNSUPPORTED_DECLARATION",
        node,
        `${shapeError} Enroll when supported or record a truthful @componentCatalogIgnore reason.`,
        exportName,
      );
    else if (!decision.marked)
      issue(
        root.enrollment === "public" ? "UNREGISTERED_COMPONENT" : "UNREVIEWED_CANDIDATE",
        node,
        root.enrollment === "public"
          ? "Public scope requires enrollment or an explicit ignore reason; the Agent should complete metadata."
          : "Review public ownership; enroll or record a justified ignore decision.",
        exportName,
      );
  }

  for (const root of config.componentRoots) {
    const files = filesBelow(
      root.path,
      config,
      () => true,
      (file) => {
        issues.push({
          code: "UNSCANNED_SYMLINK",
          sourcePath: relative(file),
          message:
            "Audit does not follow descendant symlinks; select the real source or explicitly exclude this path.",
        });
      },
    );
    for (const file of files) {
      if (/\.(vue|svelte|mts|cts|mjs|cjs|mdx)$/.test(file))
        issues.push({
          code: "UNSUPPORTED_SOURCE_FILE",
          sourcePath: relative(file),
          message:
            "Audit supports .js/.jsx/.ts/.tsx sources; assess other source formats without concealing reusable components through exclusions.",
        });
    }
  }

  for (const source of selected) {
    const root = rootFor(source.fileName);
    const commonJs = commonJsExport(source);
    if (commonJs) {
      issue(
        "UNSUPPORTED_COMMONJS",
        commonJs,
        "CommonJS exports are not extracted; inspect module.exports/exports and preserve this coverage limitation instead of treating the scope as empty.",
      );
    }
    for (const diagnostic of program.getSyntacticDiagnostics(source.fileName)) {
      const line = source.getLineAndCharacterOfPosition(diagnostic.pos ?? 0).line + 1;
      issues.push({
        code: "SOURCE_SYNTAX",
        sourcePath: relative(source.fileName),
        line,
        message: diagnostic.text,
      });
    }
    // Explicit decisions on non-exported/lowercase/unsupported declarations must also be validated.
    function visit(node) {
      const decision = catalogDecision(node);
      if (decision.marked || decision.ignored) {
        const declaration = ts.isVariableStatement(node)
          ? node.declarationList.declarations[0]
          : node;
        add(node, declaration, declaration.name?.getText() ?? "default", root);
      }
      node.forEachChild(visit);
    }
    visit(source);
    for (const statement of source.statements) {
      if (!ts.isExportDeclaration(statement) || statement.isTypeOnly) continue;
      const decision = catalogDecision(statement);
      if (decision.ignored && !decision.error) continue;
      if (statement.moduleSpecifier && !checker.getSymbolAtLocation(statement.moduleSpecifier))
        issue(
          "UNRESOLVED_EXPORT",
          statement,
          "Cannot resolve re-export module; audit coverage is incomplete.",
        );
    }
    // Ambiguous star exports must not silently select whichever symbol the checker returned first.
    for (const diagnostic of program
      .getSemanticDiagnostics(source.fileName)
      .filter((item) => item.code === 2308)) {
      issues.push({
        code: "AMBIGUOUS_EXPORT",
        sourcePath: relative(source.fileName),
        message: diagnostic.text,
      });
    }
    const module = checker.getSymbolAtLocation(source);
    if (!module) continue;
    // JS semantic diagnostics can be disabled; star collisions remain invalid exports.
    const explicit = new Set(
      checker
        .getExportsOfModule(module)
        .filter((symbol) =>
          resolvedDeclarations(symbol).some(
            (node) => node.getSourceFile().fileName === source.fileName && !typeOnly(node),
          ),
        )
        .map((symbol) => symbol.name),
    );
    const starSymbols = new Map();
    for (const statement of source.statements) {
      if (
        !ts.isExportDeclaration(statement) ||
        statement.isTypeOnly ||
        statement.exportClause ||
        !statement.moduleSpecifier
      )
        continue;
      const target = checker.getSymbolAtLocation(statement.moduleSpecifier);
      if (!target) continue;
      for (const exported of checker.getExportsOfModule(target)) {
        if (
          exported.name === "default" ||
          explicit.has(exported.name) ||
          isTypeOnlyAlias(checker, exported)
        )
          continue;
        if (
          !resolvedDeclarations(target).some(
            (node) => ts.isSourceFile(node) && hasValuePath(node, exported.name),
          )
        )
          continue;
        const symbol = canonicalSymbol(checker, exported);
        if (!symbol || !(symbol.flags & SymbolFlags.Value)) continue;
        const symbols = starSymbols.get(exported.name) ?? new Set();
        symbols.add(symbol.id);
        starSymbols.set(exported.name, symbols);
      }
    }
    for (const [name, symbols] of starSymbols) {
      if (symbols.size > 1)
        issue(
          "AMBIGUOUS_EXPORT",
          source,
          `Conflicting export-star bindings for ${name}; choose an explicit export.`,
          name,
        );
    }
    for (const exported of checker.getExportsOfModule(module)) {
      const exportedDecls = resolvedDeclarations(exported);
      if (exportedDecls.length && exportedDecls.every(typeOnly)) continue;
      if (!hasValuePath(source, exported.name)) continue;
      const exportSite = exportedDecls.find((node) => ts.isExportSpecifier(node));
      const exportOwner = exportSite ? exportSite.parent.parent : undefined;
      if (exportOwner && catalogDecision(exportOwner).ignored) continue;
      const symbol = canonicalSymbol(checker, exported);
      if (!symbol || !(symbol.flags & SymbolFlags.Value)) {
        if (exported.flags & SymbolFlags.Alias && !resolvedDeclarations(symbol).length)
          issue(
            "UNRESOLVED_EXPORT",
            exportOwner ?? source,
            "Cannot resolve exported value; audit coverage is incomplete.",
            exported.name,
          );
        continue;
      }
      let declaration = symbol.valueDeclaration?.resolve() ?? resolvedDeclarations(symbol)[0];
      if (
        declaration &&
        ts.isExportAssignment(declaration) &&
        defaultReference(declaration.expression)
      ) {
        const target = canonicalSymbol(
          checker,
          checker.getSymbolAtLocation(defaultReference(declaration.expression)),
        );
        declaration =
          target?.valueDeclaration?.resolve() ?? resolvedDeclarations(target)[0] ?? declaration;
      }
      if (!declaration) {
        issue(
          "UNRESOLVED_EXPORT",
          exportOwner ?? source,
          "Exported value has no inspectable declaration.",
          exported.name,
        );
        continue;
      }
      const node = owner(declaration);
      const decision = catalogDecision(node);
      if (
        !/^[A-Z]/.test(exported.name) &&
        exported.name !== "default" &&
        !decision.marked &&
        !decision.ignored
      )
        continue;
      const targetFile = declaration.getSourceFile().fileName;
      const targetRoot = rootFor(targetFile);
      if (!targetRoot || !loaded.has(targetFile)) {
        const ignoredStar = source.statements.some(
          (statement) =>
            ts.isExportDeclaration(statement) &&
            !statement.exportClause &&
            statement.moduleSpecifier &&
            catalogDecision(statement).ignored &&
            !catalogDecision(statement).error &&
            checker
              .getExportsOfModule(checker.getSymbolAtLocation(statement.moduleSpecifier) ?? module)
              .some((item) => canonicalSymbol(checker, item)?.id === symbol.id),
        );
        if (!ignoredStar)
          issue(
            "OUT_OF_SCOPE_EXPORT",
            exportOwner ?? source,
            "Value export resolves outside scanned component roots (or into excluded/declaration-only source). Review scope or justify ignoring the re-export.",
            exported.name,
          );
        continue;
      }
      add(node, declaration, declaration.name?.getText() ?? exported.name, targetRoot);
    }
  }
  const entries = [...candidates.values()];
  return {
    issues,
    counts: {
      candidates: entries.length,
      marked: entries.filter((entry) => entry.decision.marked).length,
      ignored: entries.filter((entry) => entry.decision.ignored && !entry.decision.error).length,
      ignoredUnsupported: entries.filter(
        (entry) =>
          entry.decision.ignored &&
          !entry.decision.error &&
          entry.decision.reason.startsWith("unsupported:"),
      ).length,
      undecided: entries.filter((entry) => !entry.decision.marked && !entry.decision.ignored)
        .length,
    },
  };
}
