import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import tsMeta from "typescript";
import { NodeBuilderFlags, SignatureKind, SymbolFlags, TypeFlags } from "typescript/unstable/sync";
import * as ts from "typescript/unstable/ast";
import { validateSchemaValue } from "./schema.mjs";
import {
  compare,
  canonicalSymbol,
  discoverEntries,
  referencedExports,
  resolvedDeclarations,
  usageKind,
} from "./source.mjs";
import { withCompilerCleanup } from "./compiler.mjs";
import { createProject, filesBelow, formatDiagnostics, projectGlobalDiagnostics } from "./project.mjs";
import { isSourceFile } from "./files.mjs";
import { importFile, relativeImport } from "./imports.mjs";
import { exampleImportTargets, matchesPublicExport } from "./import-validation.mjs";
import { unresolvedImports } from "./dependencies.mjs";

export function generateCatalog(config, options = {}) {
  const { projectRoot: workspace, sourceRoot, componentRoots } = config;
  const ownsProject = !options.project;
  const project = options.project ?? createProject(config);
  return withCompilerCleanup(() => ownsProject && project.close(), () => {
    const { relative, configInputs, parsed, program, checker, sources, resolveImport } = project;
    const schemaPath = new URL("../schema/catalog.schema.json", import.meta.url);
    const rootFor = (file) => componentRoots.find((root) => file.startsWith(root.path + path.sep));
    const barrelFor = (() => {
      if (config.importPathStyle !== "barrel") return null;
      const result = new Map();
      const indexName = /^index\.[jt]sx?$/;
      for (const root of componentRoots) {
        for (const file of filesBelow(root.path, config, (candidate) =>
          indexName.test(path.basename(candidate)),
        )) {
          const source = program.getSourceFile(file);
          if (!source) continue;
          const module = checker.getSymbolAtLocation(source);
          if (!module) continue;
          const depth = path
            .relative(root.path, path.dirname(file))
            .split(path.sep)
            .filter(Boolean).length;
          for (const exported of checker.getExportsOfModule(module)) {
            const symbol = canonicalSymbol(checker, exported);
            if (!symbol || !(symbol.flags & SymbolFlags.Value)) continue;
            const current = result.get(symbol.id);
            if (
              !current ||
              depth < current.depth ||
              (depth === current.depth && file < current.file)
            )
              result.set(symbol.id, { dir: path.dirname(file), depth, file });
          }
        }
      }
      return result;
    })();
    const allowedStatuses = new Set(["experimental", "stable", "deprecated"]);
    const allowedExamples = new Set(["production", "preview", "test", "story"]);
    const componentIdPattern = /^[A-Za-z][A-Za-z0-9_-]*(?:\.[A-Za-z][A-Za-z0-9_-]*)+$/;
    const typeFormat =
      NodeBuilderFlags.NoTruncation |
      NodeBuilderFlags.UseAliasDefinedOutsideCurrentScope |
      NodeBuilderFlags.UseFullyQualifiedType;

    function readJSON(file) {
      return JSON.parse(fs.readFileSync(file, "utf8"));
    }

    function tagText(tag) {
      return (ts.getTextOfJSDocComment(tag.comment) ?? "").trim();
    }

    function tagsFor(node) {
      const result = new Map();
      for (const tag of ts.getJSDocTags(node)) {
        const name = tag.tagName.text;
        const values = result.get(name) ?? [];
        values.push(tagText(tag));
        result.set(name, values);
      }
      return result;
    }

    function oneTag(tags, name, component, { optional = false } = {}) {
      const values = tags.get(name) ?? [];
      if (values.length > 1) throw new Error(`${component}: duplicate @${name}`);
      if (!values.length) {
        if (optional) return undefined;
        throw new Error(`${component}: missing @${name}`);
      }
      if (!values[0]) throw new Error(`${component}: empty @${name}`);
      return values[0];
    }

    function manyTags(tags, name, component) {
      const values = tags.get(name) ?? [];
      if (!values.length) throw new Error(`${component}: missing @${name}`);
      if (values.some((value) => !value)) throw new Error(`${component}: empty @${name}`);
      if (new Set(values).size !== values.length)
        throw new Error(`${component}: duplicate @${name}`);
      return values;
    }

    function componentId(sourceFile, exportName) {
      const folder = path
        .relative(rootFor(sourceFile.fileName).path, path.dirname(sourceFile.fileName))
        .split(path.sep)
        .filter(Boolean);
      return [rootFor(sourceFile.fileName).idPrefix, ...folder, exportName].join(".");
    }

    function importExtension(sourceFile) {
      const selected = rootFor(sourceFile.fileName).importExtension ?? "omit";
      const preserveJsx =
        parsed.options.jsx === "preserve" || parsed.options.jsx === 1;
      return selected === "js" && /\.[jt]sx$/.test(sourceFile.fileName) && preserveJsx
        ? "jsx"
        : selected;
    }

    function importTarget(sourceFile, symbol) {
      const root = rootFor(sourceFile.fileName);
      const extension = importExtension(sourceFile);
      if (root.importPrefix === null) return { importPath: null, importExtension: extension };
      const barrel = barrelFor?.get(symbol?.id);
      if (barrel) {
        const relativeDir = path.relative(root.path, barrel.dir).split(path.sep).join("/");
        return {
          importPath: relativeDir ? `${root.importPrefix}/${relativeDir}` : root.importPrefix,
          importExtension: "omit",
        };
      }
      return {
        importPath:
          root.importPrefix +
          "/" +
          importFile(
            path.relative(root.path, sourceFile.fileName).replaceAll(path.sep, "/"),
            extension,
          ),
        importExtension: extension,
      };
    }

    function declarationDefaultValues(parameter) {
      const values = new Map();
      if (!ts.isObjectBindingPattern(parameter.name)) return values;
      for (const element of parameter.name.elements) {
        if (!element.initializer || !ts.isIdentifier(element.name)) continue;
        values.set(
          element.propertyName?.getText() ?? element.name.text,
          element.initializer.getText(),
        );
      }
      return values;
    }

    function declaredProps(typeNode, checker, seen = new Set()) {
      if (!typeNode) return { names: undefined, inheritedTypes: [] };
      if (ts.isParenthesizedTypeNode(typeNode)) return declaredProps(typeNode.type, checker, seen);
      if (ts.isTypeLiteralNode(typeNode)) {
        return {
          names: new Set(
            typeNode.members
              .filter(ts.isPropertySignatureDeclaration)
              .map((member) => member.name?.getText())
              .filter(Boolean),
          ),
          inheritedTypes: [],
        };
      }
      if (ts.isIntersectionTypeNode(typeNode)) {
        const names = new Set();
        const inheritedTypes = [];
        for (const member of typeNode.types) {
          const declared = declaredProps(member, checker, seen);
          if (declared.names === undefined)
            inheritedTypes.push(member.getText().replace(/\s+/g, " "));
          else for (const name of declared.names) names.add(name);
          inheritedTypes.push(...declared.inheritedTypes);
        }
        return { names, inheritedTypes };
      }
      if (ts.isTypeReferenceNode(typeNode)) {
        const symbol = checker.getSymbolAtLocation(typeNode.typeName);
        const declaration = resolvedDeclarations(symbol).find(ts.isTypeAliasDeclaration);
        if (declaration && !seen.has(declaration)) {
          seen.add(declaration);
          return declaredProps(declaration.type, checker, seen);
        }
      }
      return { names: undefined, inheritedTypes: [] };
    }

    function schemaForType(type, checker) {
      if (type.flags & TypeFlags.String) return { status: "complete", schema: { type: "string" } };
      if (type.flags & TypeFlags.Number) return { status: "complete", schema: { type: "number" } };
      if (type.flags & TypeFlags.Boolean)
        return { status: "complete", schema: { type: "boolean" } };
      if (type.flags & TypeFlags.StringLiteral) {
        return { status: "complete", schema: { type: "string", const: type.value } };
      }
      if (type.flags & TypeFlags.NumberLiteral) {
        return { status: "complete", schema: { type: "number", const: type.value } };
      }
      if (type.flags & TypeFlags.BooleanLiteral) {
        return {
          status: "complete",
          schema: {
            type: "boolean",
            const: typeof type.value === "boolean" ? type.value : type.intrinsicName === "true",
          },
        };
      }
      if (type.flags & TypeFlags.Null) return { status: "complete", schema: { type: "null" } };
      if (type.isUnionType()) {
        const members = type.getTypes().filter((member) => !(member.flags & TypeFlags.Undefined));
        const schemas = members.map((member) => schemaForType(member, checker));
        if (schemas.every(({ status }) => status === "complete")) {
          const literals = schemas.map(({ schema }) => schema);
          const primitive = new Set(literals.map((schema) => schema.type));
          if (primitive.size === 1 && literals.every((schema) => Object.hasOwn(schema, "const"))) {
            return {
              status: "complete",
              schema: {
                type: literals[0].type,
                enum: literals.map((schema) => schema.const),
              },
            };
          }
          if (literals.length === 1) return { status: "complete", schema: literals[0] };
          return { status: "complete", schema: { anyOf: literals } };
        }
        return { status: "partial" };
      }
      if (checker.isTupleType(type)) return { status: "unsupported" };
      if (checker.isArrayType(type)) {
        const [element] = checker.getTypeArguments(type);
        if (!element) return { status: "partial" };
        const item = schemaForType(element, checker);
        return item.status === "complete"
          ? { status: "complete", schema: { type: "array", items: item.schema } }
          : { status: "partial" };
      }
      if (
        checker.getSignaturesOfType(type, SignatureKind.Call).length ||
        checker.getSignaturesOfType(type, SignatureKind.Construct).length
      ) {
        return { status: "unsupported" };
      }
      return { status: "unsupported" };
    }

    function genericParameters(signature, location, publicType) {
      const alias = resolvedDeclarations(publicType?.getAliasSymbol()).find(ts.isTypeAliasDeclaration);
      const aliasArguments = publicType?.getAliasTypeArguments();
      return (signature?.getTypeParameters() ?? []).map((parameter) => {
        const constraint = checker.getConstraintOfTypeParameter(parameter);
        const declaration = resolvedDeclarations(parameter.getSymbol()).find(
          ts.isTypeParameterDeclaration,
        );
        let defaultType = declaration?.defaultType && checker.getTypeFromTypeNode(declaration.defaultType);
        // TS 7 exposes the syntax of the default from the uninstantiated call
        // signature. Use the public alias argument when that syntax refers to
        // one of its parameters. An implementation can have a different default.
        const defaultSymbol = defaultType?.getSymbol();
        if (defaultSymbol && alias?.typeParameters) {
          const index = alias.typeParameters.findIndex(
            (candidate) => checker.getSymbolAtLocation(candidate.name)?.id === defaultSymbol.id,
          );
          defaultType = aliasArguments?.[index] ?? defaultType;
        }
        const isConst = declaration?.modifiers?.some(
          (modifier) => modifier.kind === ts.SyntaxKind.ConstKeyword,
        );
        const display = (type) => checker.typeToString(type, location, typeFormat);
        return (
          (isConst ? "const " : "") +
          display(parameter) +
          (constraint ? ` extends ${display(constraint)}` : "") +
          (defaultType ? ` = ${display(defaultType)}` : "")
        );
      });
    }

    function propsFor(node, checker, entry) {
      const parameter = node.parameters[0];
      let typeParameters = genericParameters(checker.getSignatureFromDeclaration(node), node);
      if (!parameter && !entry.wrapper)
        return { displayType: "{}", typeParameters, inheritedTypes: [], items: [] };
      let type;
      if (entry.wrapper) {
        const wrapperType = checker.getTypeAtLocation(
          entry.publicExpression ?? entry.declaration.name,
        );
        const signatures = wrapperType
          ? checker.getSignaturesOfType(wrapperType, SignatureKind.Call)
          : [];
        const props = signatures.length === 1 && signatures[0].getParameters()[0];
        if (!props && signatures.length === 1 && !parameter)
          return {
            displayType: "{}",
            typeParameters: genericParameters(signatures[0], entry.declaration, wrapperType),
            inheritedTypes: [],
            items: [],
          };
        if (!props)
          throw new Error(
            `${entry.declaration.name.text}: cannot resolve ${entry.wrapper} public Props`,
          );
        typeParameters = genericParameters(signatures[0], entry.declaration, wrapperType);
        type = checker.getTypeOfSymbolAtLocation(props, entry.declaration);
        const parameterlessMemo = entry.wrapper === "memo" && !parameter;
        if (
          type.flags & TypeFlags.Any ||
          (type.flags & TypeFlags.Unknown && !parameterlessMemo)
        )
          throw new Error(
            `${entry.declaration.name.text}: unresolved ${entry.wrapper} public Props`,
          );
      } else {
        type = checker.getTypeAtLocation(parameter);
      }
      const location = parameter ?? entry.declaration;
      const defaults = parameter ? declarationDefaultValues(parameter) : new Map();
      const declared = entry.wrapper
        ? { names: undefined, inheritedTypes: [] }
        : declaredProps(parameter.type, checker);
      const items = checker
        .getPropertiesOfType(type)
        .filter((property) => declared.names === undefined || declared.names.has(property.name))
        .map((property) => {
          const declaration =
            property.valueDeclaration?.resolve() ??
            resolvedDeclarations(property)[0] ??
            location;
          const propertyType = checker.getTypeOfSymbolAtLocation(property, declaration);
          const value = schemaForType(propertyType, checker);
          const description = property.getDocumentationComment(checker).trim();
          const propName = property.name;
          return {
            name: propName,
            displayType: checker.typeToString(propertyType, declaration, typeFormat),
            required: !(property.flags & SymbolFlags.Optional),
            ...(description ? { description } : {}),
            ...(defaults.has(propName) ? { defaultValue: defaults.get(propName) } : {}),
            schemaStatus: value.status,
            ...(value.schema ? { valueSchema: value.schema } : {}),
          };
        });
      return {
        displayType: checker.typeToString(type, location, typeFormat),
        typeParameters,
        inheritedTypes: declared.inheritedTypes,
        items,
      };
    }

    function parseExamples(tags, entry) {
      const component = entry.declaration.name.text;
      return manyTags(tags, "catalogExample", component).map((value) => {
        const match = /^(production|preview|test|story)\s+(\S+)\s+\|\s+(.+)$/.exec(value);
        if (!match)
          throw new Error(
            `${component}: @catalogExample must be KIND project/relative/path.tsx | purpose`,
          );
        const [, kind, sourcePath, purpose] = match;
        const resolved = path.resolve(workspace, sourcePath);
        if (
          !allowedExamples.has(kind) ||
          !resolved.startsWith(sourceRoot + path.sep) ||
          !references.has(resolved)
        ) {
          throw new Error(`${component}: invalid example path ${sourcePath}`);
        }
        if (usageKind(resolved, config) !== kind) {
          throw new Error(`${component}: example kind does not match its source: ${sourcePath}`);
        }
        if (!entry.symbol || !references.get(resolved).has(entry.symbol.id)) {
          throw new Error(`${component}: example does not use the exported entry: ${sourcePath}`);
        }
        return { kind, path: relative(resolved), purpose };
      });
    }

    function usageFor(entry) {
      const usage = { production: 0, preview: 0, test: 0 };
      for (const [file, symbols] of references) {
        const kind = usageKind(file, config);
        if (rootFor(file) && kind === "production") continue;
        if (Object.hasOwn(usage, kind) && entry.symbol && symbols.has(entry.symbol.id))
          usage[kind] += 1;
      }
      return usage;
    }

    function catalogEntry(entry, checker) {
      const { node, declaration, callable, members, source: sourceFile, exportKind } = entry;
      const exportName = declaration.name.text;
      const tags = tagsFor(node);
      const reuseTag = oneTag(tags, "catalogReuse", exportName, { optional: true });
      let reuse = rootFor(sourceFile.fileName).reuse ?? { scope: "unspecified" };
      if (reuseTag !== undefined) {
        if (["project", "unspecified"].includes(reuseTag)) reuse = { scope: reuseTag };
        else {
          const owner = /^module:([a-z][a-z0-9]*(?:[._-][a-z0-9]+)*)$/.exec(reuseTag)?.[1];
          if (!owner)
            throw new Error(
              `${exportName}: invalid @catalogReuse; use project, unspecified or module:<owner>`,
            );
          reuse = { scope: "module", owner };
        }
      }
      const status = oneTag(tags, "catalogStatus", exportName);
      if (!allowedStatuses.has(status))
        throw new Error(`${exportName}: invalid @catalogStatus ${status}`);
      const replacement = oneTag(tags, "catalogReplacement", exportName, { optional: true });
      const deprecationReason = oneTag(tags, "catalogDeprecatedReason", exportName, {
        optional: true,
      });
      if (status === "deprecated" && !replacement && !deprecationReason) {
        throw new Error(
          `${exportName}: deprecated component requires @catalogDeprecatedReason or @catalogReplacement`,
        );
      }
      if (deprecationReason && status !== "deprecated")
        throw new Error(`${exportName}: @catalogDeprecatedReason requires deprecated status`);
      if (replacement && !componentIdPattern.test(replacement)) {
        throw new Error(`${exportName}: invalid @catalogReplacement ${replacement}`);
      }
      const summary = entry.publicExpression
        ? (node.jsDoc ?? [])
            .map((doc) => ts.getTextOfJSDocComment(doc.comment) ?? "")
            .join("\n")
            .trim()
        : (checker.getSymbolAtLocation(declaration.name)?.getDocumentationComment(checker) ?? "")
            .trim();
      if (!summary) throw new Error(`${exportName}: missing component summary`);
      const tasks = manyTags(tags, "catalogTask", exportName);
      if (tasks.some((task) => !/^[a-z][a-z0-9-]*$/.test(task))) {
        throw new Error(`${exportName}: invalid @catalogTask`);
      }
      const target = importTarget(sourceFile, entry.symbol);
      const sourceImport = target.importPath;
      const examples = parseExamples(tags, entry);
      for (const example of examples) {
        if (sourceImport === null && example.path === relative(sourceFile.fileName)) continue;
        const specifier =
          sourceImport ??
          relativeImport(relative(sourceFile.fileName), example.path, target.importExtension)
            .specifier;
        if (
          /\.tsx?$/.test(specifier) &&
          !(
            parsed.options.allowImportingTsExtensions ||
            (parsed.options.rewriteRelativeImportExtensions && /^\.\.?\//.test(specifier))
          )
        )
          throw new Error(
            `${exportName}: preserved TypeScript import ${specifier} requires allowImportingTsExtensions or relative-import rewriting. Choose an importExtension supported by the project.`,
          );
        const from = path.resolve(workspace, example.path);
        const valid = exampleImportTargets(project, from, specifier, entry.symbol).some(
          (resolvedFile) => matchesPublicExport(
            project,
            resolvedFile,
            exportKind === "default" ? "default" : exportName,
            entry.symbol,
          ),
        );
        if (!valid)
          throw new Error(
            `${exportName}: catalog import ${specifier} does not resolve to ${relative(sourceFile.fileName)} from ${example.path}. Correct importPrefix/importExtension, or use importPrefix: null for caller-relative imports; do not invent a runtime alias.`,
          );
      }
      if (
        status === "stable" &&
        !examples.some(({ kind }) => ["production", "preview"].includes(kind))
      ) {
        throw new Error(`${exportName}: stable component requires a production or preview example`);
      }
      return {
        id: componentId(sourceFile, exportName),
        exportName,
        exportKind,
        kind: members ? "namespace" : "component",
        importPath: sourceImport,
        importExtension: target.importExtension,
        sourcePath: relative(sourceFile.fileName),
        layer: rootFor(sourceFile.fileName).layer,
        reuse,
        status,
        ...(replacement ? { replacement } : {}),
        ...(deprecationReason ? { deprecationReason } : {}),
        documentationStatus: "complete",
        summary,
        tasks,
        ...(members ? { members } : { props: propsFor(callable, checker, entry) }),
        constraints: manyTags(tags, "catalogConstraint", exportName),
        examples,
        usage: usageFor(entry),
      };
    }

    function sourceDigest(components) {
      const hash = crypto.createHash("sha256");
      const examples = components.flatMap((component) =>
        component.examples.map((example) => path.join(workspace, example.path)),
      );
      const inputs = [
        config.configPath,
        ...configInputs,
        ...componentRoots.flatMap((root) =>
          filesBelow(root.path, config, (file) => isSourceFile(file) || file.endsWith(".d.ts")),
        ),
        ...examples,
      ];
      for (const file of [...new Set(inputs)].sort()) {
        hash.update(relative(file));
        hash.update("\0");
        hash.update(fs.readFileSync(file));
        hash.update("\0");
      }
      hash.update(fs.readFileSync(schemaPath));
      hash.update(tsMeta.version);
      hash.update("\0");
      hash.update(JSON.stringify(components));
      return `sha256:${hash.digest("hex")}`;
    }

    const catalogSchema = readJSON(schemaPath);
    const entries = discoverEntries(sources, checker, workspace, componentRoots);
    if (!entries.length && config.configVersion !== 2)
      throw new Error(
        "No @componentCatalog declarations found in configured componentRoots. Run scan <component-directory>, review public candidates, and add metadata to selected supported declarations before generate.",
      );
    const composite = parsed.options.composite === true;
    const sourceNames = composite
      ? project.rootFiles
      : [...entries.map(({ source }) => source.fileName), ...parsed.fileNames.filter((file) => /\.d\.[cm]?ts$/.test(file))];
    const extractionSources = [...new Set(sourceNames)]
      .map((file) => program.getSourceFile(file))
      .filter(Boolean);
    const moduleSpecifiers = new Map();
    const visitedExtraction = new Set(extractionSources.map((source) => source.fileName));
    const extractionQueue = [...extractionSources];
    while (extractionQueue.length) {
      const current = extractionQueue.pop();
      const specifiers = [];
      const collectSpecifiers = (node) => {
        let spec;
        if (
          ts.isImportDeclaration(node) ||
          ts.isExportDeclaration(node) ||
          ts.isJSDocImportTag(node)
        ) {
          spec = node.moduleSpecifier;
        } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
          spec = node.argument.literal;
        } else if (
          ts.isCallExpression(node) &&
          node.expression.kind === ts.SyntaxKind.ImportKeyword
        ) {
          spec = node.arguments[0];
        }
        if (spec && ts.isStringLiteralLikeNode(spec)) specifiers.push(spec);
        node.forEachChild(collectSpecifiers);
        for (const doc of node.jsDoc ?? []) collectSpecifiers(doc);
      };
      collectSpecifiers(current);
      if (!specifiers.length) continue;
      moduleSpecifiers.set(current.fileName, specifiers);
      const symbols = checker.getSymbolAtLocation(specifiers);
      for (let i = 0; i < specifiers.length; i++) {
        const candidates = [];
        for (const decl of resolvedDeclarations(symbols[i])) {
          if (ts.isSourceFile(decl)) candidates.push(decl);
        }
        const resolvedPath = resolveImport(specifiers[i].text, current.fileName);
        if (resolvedPath) {
          const sf = program.getSourceFile(resolvedPath);
          if (sf) candidates.push(sf);
        }
        for (const sf of candidates) {
          if (
            !program.isSourceFileFromExternalLibrary(sf) &&
            !visitedExtraction.has(sf.fileName)
          ) {
            visitedExtraction.add(sf.fileName);
            extractionSources.push(sf);
            extractionQueue.push(sf);
          }
        }
      }
    }
    const diagnostics = [
      ...program.getProgramDiagnostics(),
      ...projectGlobalDiagnostics(program, config),
      ...(composite ? program.getSyntacticDiagnostics()
        : extractionSources.flatMap((source) => program.getSyntacticDiagnostics(source.fileName))),
    ];
    const suppressedTypeCodes = {};
    const byFile = new Map();
    let suppressedTypeDiagnostics = 0;
    const dependencyErrors = new Set([2307, 2688, 2792, 2834, 2835, 2882, 5097, 7016, 6053, 5083]);
    const semanticDiagnostics = composite ? program.getSemanticDiagnostics()
      : extractionSources.flatMap((source) => program.getSemanticDiagnostics(source.fileName));
    for (const diagnostic of semanticDiagnostics) {
      const partial =
        config.typeCheck !== "strict" && project.stubbedFiles.has(diagnostic.fileName);
      if (
        !partial ||
        (diagnostic.code >= 1000 && diagnostic.code < 2000) ||
        dependencyErrors.has(diagnostic.code) ||
        moduleSpecifiers
          .get(diagnostic.fileName)
          ?.some((spec) => diagnostic.pos >= spec.getStart() && diagnostic.pos < spec.end)
      ) {
        diagnostics.push(diagnostic);
        continue;
      }
      suppressedTypeDiagnostics++;
      suppressedTypeCodes[diagnostic.code] = (suppressedTypeCodes[diagnostic.code] ?? 0) + 1;
      const name = relative(diagnostic.fileName);
      byFile.set(name, (byFile.get(name) ?? 0) + 1);
    }
    if (diagnostics.length) throw new Error(formatDiagnostics(diagnostics, workspace));
    const missing = unresolvedImports(
      extractionSources.filter((source) => !source.isDeclarationFile), checker, resolveImport,
    )[0];
    if (missing)
      throw new Error(
        `${relative(missing.sourcePath)}:${missing.line}: Cannot resolve static import ${missing.module}; restore dependencies or correct the compiler config.`,
      );
    const references = new Map(
      sources.map((source) => [source.fileName, referencedExports(source, checker)]),
    );
    const components = entries
      .map((entry) => {
        try {
          return catalogEntry(entry, checker);
        } catch (error) {
          // TS 7's sync channel reports EOF without a code. A lost compiler
          // affects the entire project, even when first noticed fetching props.
          if (
            error.code === "EPIPE" ||
            error.code === "ECONNRESET" ||
            error.message?.startsWith("Unexpected EOF while reading from child process (")
          )
            throw error;
          const { line } = entry.source.getLineAndCharacterOfPosition(entry.node.getStart());
          if (options.issues) {
            options.issues.push({
              code: "METADATA_INVALID",
              sourcePath: relative(entry.source.fileName),
              line: line + 1,
              exportName: entry.declaration.name.text,
              message: error.message,
            });
            return null;
          }
          throw new Error(`${relative(entry.source.fileName)}:${line + 1}: ${error.message}`, {
            cause: error,
          });
        }
      })
      .filter(Boolean);
    components.sort((left, right) => compare(left.id, right.id));
    const ids = new Set();
    for (const component of components) {
      if (ids.has(component.id)) throw new Error(`Duplicate component catalog id: ${component.id}`);
      ids.add(component.id);
    }
    if (config.configVersion === 2) {
      const byId = new Map(components.map((item) => [item.id, item]));
      for (const component of components) {
        let current = component;
        const visited = new Set();
        let message;
        while (current?.replacement) {
          if (visited.has(current.id)) {
            message = `Replacement cycle involving ${current.id}`;
            break;
          }
          visited.add(current.id);
          if (!byId.has(current.replacement)) {
            message = `Replacement ${current.replacement} does not exist`;
            break;
          }
          current = byId.get(current.replacement);
        }
        if (message) {
          if (options.issues)
            options.issues.push({
              code: "REPLACEMENT_INVALID",
              sourcePath: component.sourcePath,
              exportName: component.exportName,
              message,
            });
          else throw new Error(message);
        }
      }
    }
    const catalog = {
      schemaVersion: 7,
      sourceDigest: sourceDigest(components),
      typescriptVersion: tsMeta.version,
      components,
    };
    validateSchemaValue(catalog, catalogSchema, catalogSchema);
    Object.defineProperty(catalog, "generation", {
      value: {
        typeScope: config.typeScope ?? "project",
        typeCheck:
          config.typeScope === "componentRoots"
            ? config.typeCheck === "strict"
              ? "strict"
              : "partial"
            : "full",
        suppressedTypeDiagnostics,
        ...(suppressedTypeDiagnostics
          ? {
              suppressedTypeCodes,
              suppressedTypeFileCount: byFile.size,
              suppressedTypeFiles: [...byFile]
                .sort(([a, x], [b, y]) => y - x || compare(a, b))
                .slice(0, 10)
                .map(([sourcePath, count]) => ({ sourcePath, count })),
            }
          : {}),
      },
      enumerable: false,
    });
    return catalog;
  });
}
