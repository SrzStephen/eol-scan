# eol-scan — UX Polish: CLI report, VS Code extension, marketplace listing

- **Date:** 2026-11-14
- **Status:** Design approved in brainstorming; awaiting written-spec review
- **Builds on:** `2026-10-19-eol-scanner-design.md`

## 1. Goal

Make the findings easier to read and act on in both surfaces, and make the marketplace listing
present the extension well.

### Success criteria

- On a repo with many repeated findings (this repo: `nodejs 24` appears 6 times), the CLI shows
  each product/cycle once with its locations listed beneath it.
- The VS Code status bar, tree and quick fixes use native VS Code theming and offer direct fixes
  where the edit is mechanical.
- The marketplace README, listing metadata and demo media reflect the new UX.
- `docs/demo/cli.svg` and `docs/demo/vscode.gif` are regenerated from the real, final build.

### Out of scope

- Webview dashboard, localisation, scanner/core changes.
- Any change to JSON or SARIF output, exit codes, CLI flags or `.eolrc.toml` keys.
- Applying upgrades in file types where the edit is not mechanical (those keep "Copy upgrade suggestion").

Note: the original spec listed "no bump quick fix" as out of scope for v1. This work deliberately
revisits that for a limited, safe set of files (section 3.3).

## 2. CLI report (`packages/cli/src/format/table.ts`, `run.ts`)

### 2.1 Layout

Tier headings and the summary footer are unchanged. Within each tier, findings are grouped by
`product` + `cycle` (falling back to `name` + `rawVersion` when the product is unknown):

```
Active support ended (11)
  nodejs 24 · active support ended 2026-10-20 · security fixes until 2028-04-30 · latest 26   6 locations
    .github/workflows/ci.yml:11             job "test" actions/setup-node 24.x
    .github/workflows/release.yml:17        job "verify" actions/setup-node 24.x
    ...
```

- A group with one location is rendered on one line: `file:line  product cycle · status · …`.
- The "latest supported" target appears once per group, not per finding.
- The bracketed context is derived from the existing finding message; if it cannot be derived the
  location line shows the source snippet only. `InventoryItem` is not changed.
- Group order within a tier: earliest EOL/support date first, then most locations, then name.
  Locations are sorted by path then line.
- "Ignored without a reason" and "Unrecognised" sections keep their current content, using the same
  group-by-product layout where it applies.

### 2.2 Colour and plain output

- Colour only on a TTY with `NO_COLOR` unset and no `--output` (as today). Tier headings keep the
  current colours; the product/cycle is bold and the dates are dim.
- Piped or `--output` text uses the identical layout with no escape codes and no non-ASCII symbols
  other than the existing `·` separator.

### 2.3 Footer hint and progress

- When any finding exists and output is a TTY, print one dim line after the summary:
  `Gate CI with --fail-on red · ignore inline with an eol-ignore comment`.
- When stderr is a TTY and the catalog must be fetched (cold or expired cache, not `--offline`),
  write `fetching endoflife.date data…` to stderr and clear the line when the fetch completes.
  Nothing is written when stderr is not a TTY.

### 2.4 Tests

`packages/cli/test/table.test.ts`: grouped, single-location, mixed tiers, ignored, unrecognised,
no-colour, and ordering. `run.test.ts`: progress line only on TTY stderr; exit codes unchanged.

## 3. VS Code extension (`packages/vscode/src`)

### 3.1 Status bar (`statusbar.ts`)

- Replace the 🔴🟡🟠 emoji with codicons: `$(error) 2  $(warning) 1  $(info) 11`; `✓` when clean.
- Set `backgroundColor` to `statusBarItem.errorBackground` when red findings exist and
  `statusBarItem.warningBackground` when only yellow exist; unset otherwise and for stale/error states
  (which keep their current text).
- Clicking opens the tree view (`workbench.view.extension.eol`) as today. The tooltip is a
  `MarkdownString` with the full breakdown and a Rescan command link.

### 3.2 Tree (`tree.ts`)

- Item icons become `ThemeIcon('circle-filled', new ThemeColor('eol.redColor' | …))`, replacing
  `media/dot-*.svg` (files removed if unused). The `eol.*Color` contribution points stay the single
  source of colour.
- Descriptions show the date and the days remaining or age (existing `milestone`/`ageString`).
- Group nodes show the count in the description.
- Item tooltip gains `Latest supported: <cycle> (until <date>)` using existing `InventoryItem.latest`.
- Welcome views (`viewsWelcome`): clean state (`✓ Nothing past end of life`) and catalog-unavailable
  state with a Retry button bound to `eol.refreshCache`.

### 3.3 Quick fixes (`quickfix.ts`)

- New code action `Upgrade <product> to <cycle>` offered when `item.latest` exists and the declaring
  file is one of: `.nvmrc`, `.node-version`, `.python-version`, `.ruby-version`, `.java-version`, or a
  Dockerfile/Containerfile `FROM image:tag` line. The edit is computed by a pure function
  `buildUpgradeEdit(item, lineText) → { range, newText } | undefined`; it returns `undefined` unless
  the version token on the anchor line matches the finding's `rawVersion` exactly.
- Other files keep "Copy upgrade suggestion". The ignore actions are unchanged.

### 3.4 Commands

- `eol.showProblems`: opens the Problems panel (`workbench.actions.view.problems`).
- `eol.showSummary`: information message with the current counts and a "Open tree" button.

### 3.5 Tests

Unit tests in `packages/vscode/test/unit` for `statusText` (including background selection),
`buildTree`/`itemLabel` changes and `buildUpgradeEdit` (match, mismatch, unsupported file). The
existing smoke test continues to pass.

## 4. Marketplace polish (`packages/vscode`)

- **Manifest:** tighten `displayName`/`description`; review `categories`, `keywords`; set
  `galleryBanner` colour to match `media/icon.png`; bump to `0.2.0`.
- **README:** one-sentence value proposition and the GIF first; a three-tier colour legend; a
  "Get started" section (install → open a repo → see findings); a supported-files table; updated
  feature list (status bar, upgrade quick fix, welcome states); settings table unchanged in content.
- **Changelog:** `0.2.0` entry covering CLI grouping, status bar, tree, upgrade quick fix.
- **Package check:** `vsce ls` shows only intended files; `npm run package` builds a `.vsix`.

## 5. Regenerating demo media

The final step, after all UI changes are merged in the branch:

1. `node packages/cli/build.mjs && node scripts/demo/cli-svg.mjs` regenerates `docs/demo/cli.svg`
   (the script pins `--today 2026-11-14` for reproducible output).
2. `bash scripts/demo/vscode/record.sh` regenerates `docs/demo/vscode.gif` (needs `code`, Xvfb,
   ffmpeg, network).
3. If the driver in `scripts/demo/vscode/driver/extension.js` should show the new status bar or the
   upgrade quick fix, update it first, then re-record.
4. Review both files visually before committing. If a recording prerequisite is missing, report it
   rather than leaving a stale asset.

## 6. Risks

- **Parsing CLI text:** the table layout is a visible change. Mitigated by leaving JSON/SARIF alone;
  noted in the changelog.
- **Quick-fix edits corrupting files:** guarded by the exact-match rule in 3.3 and unit tests.
- **Recording environment:** the GIF depends on local tools; a failure blocks only the last step.

## 7. Delivery

One branch, separate commits per work stream: CLI, extension, marketplace, regenerated media.
