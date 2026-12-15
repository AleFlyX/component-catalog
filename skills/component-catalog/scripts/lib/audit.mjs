import fs from "node:fs";
import { closeCompiler } from "./compiler.mjs";
import { createProject } from "./project.mjs";
import { inventory } from "./inventory.mjs";
import { generateCatalog } from "./generate.mjs";
import { loadCatalog } from "./catalog.mjs";
import { compare } from "./source.mjs";
import { validateGenerationPaths } from "./config.mjs";

/**
 * Primary tasks no configured vocabulary term can reach.
 *
 * `verify --suggest` only builds vocabulary queries for terms that already
 * exist, so a component whose primary task has no term is never exercised and
 * every check still passes. Reporting the gap here keeps "all green" from
 * implying "reachable by an ordinary query". This is advisory: it does not add
 * an issue or change the exit code, because a new component is allowed to
 * land with its English task tag before an alias is chosen.
 */
export function unreachablePrimaryTasks(catalog, vocabulary = {}) {
  const targets = new Set();
  for (const concept of Object.values(vocabulary)) {
    if (!concept || typeof concept !== "object") continue;
    if (typeof concept.primary === "string") targets.add(concept.primary);
    for (const related of concept.related ?? [])
      if (typeof related === "string") targets.add(related);
  }
  const uncovered = [];
  for (const component of catalog?.components ?? []) {
    const [primary] = component.tasks ?? [];
    if (primary && !targets.has(primary))
      uncovered.push({ id: component.id, primary, sourcePath: component.sourcePath });
  }
  return uncovered;
}

export function auditProject(config, { stored = true, freshness = false } = {}) {
  if (config.configVersion !== 2)
    throw new Error(
      "audit/check require configVersion 2 with an explicit enrollment policy per root. Review and migrate the config; v1 search/get/generate remain supported.",
    );
  validateGenerationPaths(config);
  const project = createProject(config);
  let result;
  let catalog;
  let failure;
  try {
    result = inventory(config, project);
    catalog = generateCatalog(config, { project, issues: result.issues });
  } catch (error) {
    failure = error;
    if (!result) throw error;
    result.issues.push({ code: "GENERATION_INVALID", message: error.message });
  } finally {
    // Metadata validation records findings instead of throwing. Preserve the
    // first one if closing the project prevents returning the audit report.
    closeCompiler(() => project.close(), failure ?? result?.issues[0]);
  }
  const { issues, counts } = result;
  const expected = catalog ? JSON.stringify(catalog, null, 2) + "\n" : undefined;
  if (stored) {
    if (fs.existsSync(config.catalog)) {
      let existing;
      try {
        existing = loadCatalog(config.catalog);
      } catch (error) {
        issues.push({ code: "CATALOG_INVALID", message: error.message });
      }
      if (existing && catalog) {
        const ids = new Set(catalog.components.map((item) => item.id));
        for (const entry of existing.components) {
          if (!ids.has(entry.id))
            issues.push({
              code: "STALE_ENTRY",
              sourcePath: entry.sourcePath,
              exportName: entry.exportName,
              message: `Catalog entry ${entry.id} is no longer generated. Review removal/move/ignore changes and regenerate.`,
            });
        }
      }
      if (
        freshness &&
        expected !== undefined &&
        fs.readFileSync(config.catalog, "utf8") !== expected
      )
        issues.push({
          code: "CATALOG_STALE",
          message:
            "Catalog differs from current sources/config; run generate with this same --config, then check.",
        });
    } else if (freshness)
      issues.push({
        code: "CATALOG_MISSING",
        message: "Catalog missing; run generate with this same --config, then check.",
      });
  }
  const unique = [...new Map(issues.map((item) => [JSON.stringify(item), item])).values()].sort(
    (a, b) =>
      compare(a.sourcePath ?? "", b.sourcePath ?? "") ||
      (a.line ?? 0) - (b.line ?? 0) ||
      compare(a.code, b.code) ||
      compare(a.exportName ?? "", b.exportName ?? "") ||
      compare(a.message, b.message),
  );
  return {
    config: config.configPath,
    counts: { ...counts, generated: catalog?.components.length ?? 0, issues: unique.length },
    issues: unique,
    catalog,
    expected,
    generation: catalog?.generation ?? null,
    unreachable: catalog ? unreachablePrimaryTasks(catalog, config.vocabulary) : [],
  };
}

export function auditResponse(result, { command = "audit", offset = 0, limit = 20 } = {}) {
  const total = result.issues.length;
  if (offset > total) throw new Error(`--offset exceeds ${total} issues; restart at 0`);
  const issues = result.issues.slice(offset, offset + limit).map((item) => ({ ...item }));
  const response = {
    auditVersion: 1,
    command,
    config: result.config,
    status: total ? "fail" : "pass",
    ...(result.generation
      ? {
          typeScope: result.generation.typeScope,
          typeCheck: result.generation.typeCheck,
          suppressedTypeDiagnostics: result.generation.suppressedTypeDiagnostics,
          ...(result.generation.suppressedTypeCodes
            ? { suppressedTypeCodes: result.generation.suppressedTypeCodes }
            : {}),
          ...(result.generation.suppressedTypeFileCount
            ? {
                suppressedTypeFileCount: result.generation.suppressedTypeFileCount,
                suppressedTypeFiles: result.generation.suppressedTypeFiles,
              }
            : {}),
        }
      : {}),
    discovery: {
      status: total
        ? "needs-attention"
        : result.counts.ignoredUnsupported
          ? "partial"
          : result.counts.generated
            ? "available"
            : "empty",
      searchable: result.counts.generated,
      excludedUnsupported: result.counts.ignoredUnsupported,
      ...(result.unreachable?.length
        ? {
            unreachablePrimaryTasks: [
              ...new Set(result.unreachable.map((entry) => entry.primary)),
            ].sort(),
          }
        : {}),
      note:
        "Based on current-source generation, not the saved query snapshot. Audit pass validates decisions, not useful search coverage or routine-check integration. Verify representative tasks against the generated snapshot." +
        (result.unreachable?.length
          ? " Some primary tasks have no vocabulary term, so an ordinary-language query cannot reach them; add a vocabulary entry or accept English-only discovery."
          : ""),
    },
    counts: result.counts,
    issues,
    offset,
    nextOffset: null,
    truncated: false,
    omitted: { before: offset, after: 0, fields: [] },
    coverage:
      "Configured JS/JSX/TS/TSX PascalCase value/default exports and explicit decisions. Ignored entries are not enrolled; unsupported exclusions are counted separately.",
  };
  const size = () => Buffer.byteLength(JSON.stringify(response) + "\n");
  const update = () => {
    response.omitted.after = total - offset - issues.length;
    response.nextOffset = response.omitted.after ? offset + issues.length : null;
    response.truncated =
      offset > 0 || response.omitted.after > 0 || response.omitted.fields.length > 0;
  };
  update();
  while (size() > 8192 && issues.length > 1) {
    issues.pop();
    update();
  }
  if (size() > 8192 && issues.length) {
    delete issues[0].message;
    response.omitted.fields.push("issues[0].message");
    update();
  }
  if (size() > 8192)
    throw new Error(
      "Audit issue identity exceeds output limit; inspect configuration/source paths locally",
    );
  return response;
}
