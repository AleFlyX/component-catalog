import * as ts from "typescript/unstable/ast";

// Semantic diagnostics may be suppressed by checkJs:false or @ts-nocheck.
// Module symbols still resolve static ESM imports, reexports and import() types.
export function unresolvedImports(sources, checker, resolveImport) {
  const issues = [];
  for (const source of sources) {
    const seen = new Set();
    const candidates = [];
    function visit(node) {
      let specifier;
      let acceptsScript = false;
      if (
        ts.isImportDeclaration(node) ||
        ts.isExportDeclaration(node) ||
        ts.isJSDocImportTag(node)
      ) {
        specifier = node.moduleSpecifier;
        acceptsScript = ts.isImportDeclaration(node) && !node.importClause;
      } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
        specifier = node.argument.literal;
      } else if (
        ts.isCallExpression(node) &&
        node.expression.kind === ts.SyntaxKind.ImportKeyword
      ) {
        specifier = node.arguments[0];
        acceptsScript = true;
      }
      if (specifier && ts.isStringLiteralLikeNode(specifier) && !seen.has(specifier.pos)) {
        seen.add(specifier.pos);
        candidates.push({ specifier, acceptsScript });
      }
      node.forEachChild(visit);
      for (const doc of node.jsDoc ?? []) visit(doc);
    }
    visit(source);
    if (!candidates.length) continue;
    const symbols = checker.getSymbolAtLocation(candidates.map((item) => item.specifier));
    for (let i = 0; i < candidates.length; i++) {
      const { specifier, acceptsScript } = candidates[i];
      const symbol = symbols[i];
      const resolvedScript =
        !symbol && acceptsScript && resolveImport?.(specifier.text, source.fileName);
      if (!symbol && !resolvedScript) {
        const { line } = source.getLineAndCharacterOfPosition(specifier.getStart());
        issues.push({ sourcePath: source.fileName, line: line + 1, module: specifier.text });
      }
    }
  }
  return issues;
}
