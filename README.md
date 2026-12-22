# Prompt Coach

Prompt Coach is an AGH community plugin for prompt-method discovery, deterministic draft analysis, source-preserving rewrite checks and a personal snippet library. It is a native port of the host-independent half of the upstream prompt-editing panel.

## What it does

- **90 method cards** across `开工 / 设计 / 编程 / 排障 / 审查 / 研究写作 / 长任务 / 收尾`, with literal search over titles, explanations, snippets, usage boundaries and search terms.
- **Draft analysis** without a model call: intent and operation constraints (read-only, no write, no execute, no rewrite, no questions, no MVP, fixed scope), coverage of methods already expressed in the draft, the finite local preflight decision, suggestions, guidance rules and protected fragments.
- **Rewrite check** before adoption: missing protected phrases, changed strength or conditions, new permissions, new limits or output formats, reversed sequences, quote attribution and a bounded line diff.
- **Bundle preview** for the eight curated combinations (`build`, `debug`, `research`, `decision`, `ui`, `data`, `handoff`, `writing`).
- **Personal library** in `.prompt-coach/library.json` with schema validation, item/size caps and optimistic revision locking; writes are atomic (temp file plus rename) and a stale revision is rejected without touching the file.

The plugin performs no network access and reads no home directory, environment secrets or unrelated user files. Model calls and the upstream browser panel are intentionally not reimplemented: the bundled skill instructs the calling agent to do the rewrite and then verify it with `prompt_coach_rewrite_check`.

## Tools

| Tool | Purpose |
| --- | --- |
| `prompt_coach_status` | Catalog size, categories, bundles, limits, guidance hash |
| `prompt_coach_methods` | Search or fetch method cards |
| `prompt_coach_analyze` | Constraints, coverage, preflight, suggestions, protected fragments |
| `prompt_coach_rewrite_check` | Source-preserving verification of a candidate rewrite |
| `prompt_coach_bundle_preview` | Exact snippet preview for a curated bundle subset |
| `prompt_coach_library` | Read/export and revision-guarded writes to the personal library |

## Limits

The checks are finite literal and source-preserving checks, not a semantic correctness certificate. A passing check does not prove the rewritten prompt will produce a better task result.

## License

MIT. See `LICENSE`.
