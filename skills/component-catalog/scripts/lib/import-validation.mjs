import { ModuleKind, SymbolFlags } from "typescript/unstable/sync";
import * as ts from "typescript/unstable/ast";
import { canonicalSymbol, isTypeOnlyAlias, resolvedDeclarations } from "./source.mjs";

function moduleTargets(checker, specifier, name, ancestors) {
  const module = checker.getSymbolAtLocation(specifier);
  const result = new Set();
  for (const source of resolvedDeclarations(module)) {
    if (!ts.isSourceFile(source)) continue;
    for (const symbol of publicExportSymbols(checker, source, name, ancestors)) result.add(symbol);
  }
  return result;
}

function bindingTargets(checker, symbol, ancestors) {
  if (!symbol || ancestors.has(symbol.id) || isTypeOnlyAlias(checker, symbol)) return new Set();
  const seen = new Set(ancestors).add(symbol.id);
  for (const node of resolvedDeclarations(symbol)) {
    if (ts.isExportSpecifier(node)) {
      const declaration = node.parent.parent;
      if (declaration.moduleSpecifier)
        return moduleTargets(
          checker,
          declaration.moduleSpecifier,
          (node.propertyName ?? node.name).text,
          seen,
        );
      return bindingTargets(checker, checker.getExportSpecifierLocalTargetSymbol(node), seen);
    }
    if (ts.isImportSpecifier(node))
      return moduleTargets(
        checker,
        node.parent.parent.parent.moduleSpecifier,
        (node.propertyName ?? node.name).text,
        seen,
      );
    if (ts.isImportClause(node))
      return moduleTargets(checker, node.parent.moduleSpecifier, "default", seen);
    if (ts.isExportAssignment(node) && ts.isIdentifier(node.expression))
      return bindingTargets(checker, checker.getSymbolAtLocation(node.expression), seen);
  }
  const target = canonicalSymbol(checker, symbol);
  return target && target.flags & SymbolFlags.Value ? new Set([target]) : new Set();
}

// Resolve the public value through barrels without accepting an ambiguous star winner.
export function publicExportSymbols(checker, source, name, ancestors = new Set()) {
  const key = `${source.fileName}:${name}`;
  if (ancestors.has(key)) return new Set();
  const seen = new Set(ancestors).add(key);
  const module = checker.getSymbolAtLocation(source);
  if (!module) return new Set();
  const exported = checker.getExportsOfModule(module).find((symbol) => symbol.name === name);
  if (!exported || isTypeOnlyAlias(checker, exported)) return new Set();
  const direct = resolvedDeclarations(exported).some((node) => node.getSourceFile() === source);
  if (direct) return bindingTargets(checker, exported, seen);
  const result = new Set();
  if (name === "default") return result;
  for (const statement of source.statements) {
    if (
      !ts.isExportDeclaration(statement) ||
      statement.isTypeOnly ||
      statement.exportClause ||
      !statement.moduleSpecifier
    )
      continue;
    for (const symbol of moduleTargets(checker, statement.moduleSpecifier, name, seen))
      result.add(symbol);
  }
  return result;
}

export function matchesPublicExport(project, file, name, expected) {
  const { source, checker } = project.ensureSourceWithChecker(file);
  if (!source) return false;
  const symbols = publicExportSymbols(checker, source, name);
  if (symbols.size !== 1) return false;
  const [symbol] = symbols;
  if (symbol === expected) return true;
  const actual = symbol.valueDeclaration?.resolve();
  const wanted = expected?.valueDeclaration?.resolve();
  return (
    !!actual &&
    !!wanted &&
    actual.kind === wanted.kind &&
    actual.pos === wanted.pos &&
    actual.end === wanted.end &&
    actual.getSourceFile().fileName === wanted.getSourceFile().fileName
  );
}

export function exampleImportTargets(project, from, specifier, expected) {
  const { program, checker } = project;
  const { module } = program.getCompilerOptions();
  const nodeModules = [ModuleKind.Node16, ModuleKind.Node18, ModuleKind.Node20, ModuleKind.NodeNext];
  if (!specifier.startsWith("#") && !nodeModules.includes(module))
    return [project.resolveImport(specifier, from)].filter(Boolean);

  const exact = new Set();
  const relatedModes = new Set();
  let hasExact = false;
  const source = program.getSourceFile(from);
  function visit(node) {
    const dynamic = ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword;
    const literal = dynamic ? node.arguments[0]
      : ts.isImportDeclaration(node) || ts.isExportDeclaration(node) ? node.moduleSpecifier
      : undefined;
    if (literal && ts.isStringLiteralLikeNode(literal)) {
      const symbol = checker.getSymbolAtLocation(literal);
      if (literal.text === specifier) {
        hasExact = true;
        for (const declaration of resolvedDeclarations(symbol))
          if (ts.isSourceFile(declaration)) exact.add(declaration.fileName);
      } else if (symbol && checker.getExportsOfModule(symbol).some(
        (item) => canonicalSymbol(checker, item)?.id === expected.id,
      )) relatedModes.add(dynamic);
    }
    node.forEachChild(visit);
  }
  if (source) visit(source);
  if (hasExact) return [...exact];
  if (!relatedModes.size) relatedModes.add(false);
  return [...relatedModes].map((dynamic) => project.resolveImportInCompiler(specifier, from, dynamic)).filter(Boolean);
}
