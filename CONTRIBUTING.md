# Contributing

Thanks for considering a contribution. This project is a small ESM CLI with no build step; most changes need only `npm test`.

## Setup

```bash
npm ci
npm test
```

Node >= 22 is required. `package.json` pins TypeScript `7.0.2` and oxc-resolver `11.24.2`. npm installs their matching platform packages as optional dependencies. The CLI itself runs from source.

## Where things live

| Path | Purpose |
| --- | --- |
| `skills/component-catalog/scripts/bin/component-catalog.mjs` | The CLI: argument parsing, command dispatch, output assembly |
| `skills/component-catalog/scripts/lib/` | Library modules — config, scan, generate, query, audit, verify, doctor |
| `skills/component-catalog/scripts/schema/catalog.schema.json` | Catalog JSON Schema; `schemaVersion` is pinned here |
| `skills/component-catalog/` | The installable skill: `SKILL.md`, `references/`, and the CLI it ships |
| `bin/component-catalog.mjs` | Repository entry point and `npm` `bin` target; a two-line re-export of the skill's CLI |
| `test/` | Node test-runner suites plus fixtures |
| `examples/basic/` | Minimal project that proves extraction without a browser runtime |

There is exactly **one** runtime implementation, and it lives inside the skill: `skills/component-catalog/scripts/` is the only place that holds logic, so the installed skill never diverges from the tested code. The root `bin/component-catalog.mjs` re-exports that entry so `npm test` and `node bin/component-catalog.mjs` exercise the same source. Edit the skill's copy directly — there is nothing to sync back to a root `lib/` or `schema/`.

## Commands

```bash
npm test        # full suite
npm run check   # node --check on the CLI, then tests
npm run build   # npm pack --dry-run: validates the publish manifest
```

Run `npm test` before opening a pull request. If you touched docs, the doc-lint suite runs as part of it.

## Changing behavior

| Change | Also update |
| --- | --- |
| A query flag or output field | `search`/`get` usage strings in `scripts/bin/`, `SKILL.md`, `README.md` and `README.zh.md` |
| A config field | `scripts/lib/config.mjs` template, `scripts/schema/`, `references/setup.md`, both READMEs |
| A catalog field | `scripts/schema/catalog.schema.json`, `scripts/lib/query.mjs`, the README output samples |
| The skill revision | `SKILL.md` frontmatter, `README.md`, `README.zh.md`, `llms.txt`, `references/setup.md` |
| The package version | `package.json` and both lockfiles; `test/metadata.test.mjs` enforces the rest |

`scripts/` paths above are relative to `skills/component-catalog/`, the only implementation. `test/metadata.test.mjs` asserts that every surface agrees on the version and revision, and `test/docs.test.mjs` asserts there is exactly one owner per duplicated rule. Both fail loudly rather than letting a doc drift.

## Tests and fixtures

- `test/fixtures/multi-root/` covers multiple component roots, primitives and stub handling.
- `test/fixtures/airport-*/` are compressed catalogs for query-regression assertions.
- `test/baselines/` keeps the open-source baseline **compressed catalog** (`catalog.json.gz`) only. Within each baseline directory `.gitignore` drops the trial evidence — `trial-report.md`, `checks.json`, `config.json`, `queries.json`, `query-outputs.json`, `get-outputs.json`, `scan-pages.json`, `metrics.json` and any `*.patch` — so commit a baseline by adding its catalog, not by force-adding a report.
- `test/audits/`, `docs/` and `.trial/` are ignored as whole directories and are local evaluation material. Do not commit benchmark data, private trial artifacts or generated reports; `git check-ignore -v <path>` shows which rule covers a file when a commit seems to skip it.

Fixtures are minimal on purpose. Add the smallest project that reproduces a behavior; do not copy a real consumer repository.

## Skill changes

The skill is the implementation, so edits go into `skills/component-catalog/scripts/` directly; the root `bin/` entry re-exports it. Instruction changes are separate:

- Keep the frontmatter portable: `name`, `description`, and `metadata` only. Harnesses differ, and a non-standard key can make the skill unloadable.
- `description` states what the skill does, when to use it, and when not to. It is the only text most agents see before deciding to load the file.
- Keep each rule in one owner document and link instead of restating. `test/docs.test.mjs` enforces the `typeScope` and rule-conflict cases specifically.
- Bump `revision` when the instructions change meaningfully, then run `doctor --installation` and update every pinned `--expect-skill-revision`.

## Releasing

1. Update the version in `package.json` and both lockfiles.
2. Bump the skill revision if instructions changed, and update every surface listed above.
3. Run `npm test`, `npm run check`, `npm run build`.
4. Push the tag `v<version>`. CI verifies the tag matches the package version, runs the suite, creates the GitHub Release with the tarball, then publishes to npm from that same tag via OIDC trusted publishing (`npm publish --provenance`).

Do not run `npm publish` locally: the workflow is the only publisher, so a local publish would ship without provenance and could race the tag. If the `publish` job fails after the Release was created, re-run that job rather than publishing by hand, so the provenance record matches the tag.

The tarball and the npm package carry identical contents. Never publish the repository's `test/` or `docs/` directories.

## Reporting issues

Include the CLI version (`--version`), the skill revision and content digest, the command you ran, and the JSON output. Do not paste source contents from a private repository.
