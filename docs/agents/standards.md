# Coding and documentation standards — agent reference

Read this before writing code or docs. The surrounding file is always the style
reference.

## Code

- ES modules, two-space indent, no semicolons, single quotes, trailing commas in
  multi-line literals.
- JSDoc on exported functions and non-obvious state. Comments explain **why**; if a
  decision looks arbitrary, the reason goes in the comment — that is the only place
  the next reader will find it.
- Name after the domain (`hierarchy`, `recent`, `preflight`), not after the library.
  No abbreviations that are not already in the codebase.
- User-facing errors state what happened and what to do. Never dump a stack trace,
  and never show a path the user cannot act on.
- Log through the plugin logger with a stable prefix. Never log file contents,
  tokens, or full user paths.
- No dead code, no commented-out blocks, no `TODO` without an issue reference.
- Do not reformat unrelated code. The diff should read as the change, nothing else.

## Docs

- **Bilingual by default:** `README.md` and `README.zh.md` move together in the
  same commit with the same content. A one-sided change is incomplete.
- `CHANGELOG.md` gains a line under `## [Unreleased]` for anything a user can
  notice: new view, shortcut, route, behaviour change, cache rebuild.
- Mermaid: a bare `;` ends a statement even inside a label — use a comma or the
  full-width `；`. Run `npm run check:docs` after touching a diagram.
- A feature is not done until the layout, shortcut table and limitations sections
  mention it.

## Commits

Imperative subject scoped by area: `feat: recent files view (Ctrl+E)`,
`fix: let shortcuts reach a panel that mounts after the request`,
`docs: describe …`, `chore: …`. The body says what a user notices and how it was
verified.
