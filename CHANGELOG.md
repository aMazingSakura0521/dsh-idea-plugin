# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project uses
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.0.0] — 2026-12-02

First public release. The package ships as `dsh-idea-falsh` (renamed from
`dsh-idea-plugin` before publication) with a code-search icon.

### Added

- Right-sidebar panel with three views: **Files**, **Class search**, and **Git**.
- Background Java declaration index built on enable, per-file incremental, and
  persisted between starts; `fs.watch` live updates with a polling fallback.
- IDEA-style matching across name, package, path, and camel-hump abbreviations,
  with ranking and a paging/`kinds` filter (`class` / `interface` / `enum` /
  `annotation`).
- Selection preview beside the result list; double-click or `Enter` opens the file
  in its own tab, scrolled to the declaration.
- Whole-project file search over any extension, with the same paging and preview.
- Source tab with an IDE find bar (`Ctrl+F`): all matches marked, current match
  emphasised, `Enter`/`Shift+Enter` to navigate.
- Read-only Git view: branch, upstream, ahead/behind, staged and unstaged changes,
  coloured diff, file-type tiles, and grouping by list, directory (IDEA-style path
  folding), or Maven/Gradle module, with expand/collapse all.
- `Ctrl+Shift+N` to open the panel from anywhere.
- Environment preflight (`POST /api/env/check`): the panel reports a missing
  parser, a `git` that is not on `PATH`, an unwritable cache directory, or a
  missing Host service, each with the command that fixes it. The same report is
  logged when the plugin is enabled. Nothing is installed automatically, and the
  plugin still loads (in regex mode) when `java-parser` is absent.

### Security

- All endpoints require the Host's authenticated connection and fail closed
  without it.
- File reads are confined to the workspace root, limited to text extensions, and
  size-capped.
- Git runs without a shell, with prompts and optional locks disabled.
