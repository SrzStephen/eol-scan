# Spike: YAML scalar positions with yaml-rust2 (THROWAWAY, deleted in Task 14)

## Verdict

**Works. No custom scanner is needed**, but yaml-rust2 alone is not enough. Use `yaml-rust2 =0.13.0`
(`MarkedEventReceiver`) plus a small source re-scan helper (~100 lines, `scalar_span` +
`block_header` in `src/main.rs`) that recovers what the marker API does not give.

Evidence (`./run.sh`, exits 0 when only implicit-empty scalars differ):

```
{"files":14,"scalars":600,"start":596,"end":596,"both":596,"rawMarkStart":562,"implicitEmpty":4,"implicitEmptyOk":0}
```

- 14 files = every `fixtures/repos/**/*.y?(a)ml` (only `mixed/bad.yml`, a syntax error) + 6 spike corpus
  files (`corpus/`: GitHub Actions, GitLab CI with anchors/aliases/merge keys/tags, compose with BMP and
  astral non-ASCII, multi-document k8s stream with `%YAML`, `...`, top-level scalars, and an edge-case file
  covering escapes, multi-line plain/quoted, all block scalar styles and chomping, explicit keys, flow
  nesting and trailing tabs/spaces/comments, plus block scalars followed by blank lines/comments/EOF), **each also run as a CRLF copy**.
- 600 scalars compared pairwise in document order (keys and values, TS via `YAML.visit` +
  the real `parseYamlDoc`/`scalarRange`/`rangeAt` from `packages/core`). Style matched on all 600.
- **596/600 exact (start and end, line and UTF-16 column).** The 4 misses are 2 implicit empty scalars
  (`key:` with no value, `{a: , b: x}`) x LF/CRLF. Detectors never read null values, so these do
  not matter. Port rule: an implicit empty scalar has no range.
- `bad.yml` is rejected by both (LF and CRLF). Error messages differ. No golden file mentions `bad.yml`.

## What yaml-rust2 0.13 gives, precisely

- One start `Marker` per event: `index()` = **char** index (not bytes, despite the doc comment),
  `line()` 1-based, `col()` 0-based **chars**. **There is no end marker or span** for any event in 0.13.
- Raw `(line-1, col)` matched the TS start for 562/600. The 38 that differ (19 per line ending):
  - 5 per line ending: **astral chars** (emoji, `𝄞`) earlier on the line. `col` counts chars and LSP needs UTF-16.
    Fix: convert `index()` via a char->UTF-16 table and run TS's `positionAt` (count `\n` only).
    Never use `line()`/`col()`.
  - 12 per line ending: **block scalars** (`|`, `>`, any chomping/indent indicator). The marker is on the first
    *content* char. TS starts at the `|`/`>` header.
  - 2 per line ending: implicit empty scalars. The marker is the next token (TS: just after `:` / at the `,`).
- Quoted scalars: the marker is on the opening quote. TS excludes the quotes, so start = index+1.
- CRLF: fine, provided you go through `index()` (the `\r` is just a char before `\n`, same as TS).
- Anchors/tags (`&a !!str x`): the marker is on the scalar itself, not the property. Matches TS.
  Aliases are separate `Event::Alias` events with no scalar, the same as TS (a `YAML.Alias` node, not a scalar).
- Multi-doc: `load(&mut recv, true)` streams all documents. Positions are absolute in the stream, as in TS.

## The workaround (what Task 3/4 should port into eol-core's yaml util)

`scalar_span(src, value, style, marker_index) -> [start, end)` in chars:

| style | start | end |
|---|---|---|
| plain | marker | walk source and decoded value together. Plain scalars have no escapes, so chars match 1:1 except where folding turned whitespace/line-break runs into `' '`/`'\n'`. Skip a whitespace run on both sides. End = source index after the last value char (excludes trailing spaces/tabs/` # comment`, as TS does). |
| `"..."` | marker+1 | scan to the first `"` not escaped by `\` |
| `'...'` | marker+1 | scan to the first `'` not doubled (`''`) |
| `\|` / `>` | `block_header`: back up to the nearest preceding non-blank line and take its last `\|`/`>` followed only by `[0-9+-]*` then ws/comment/EOL | keep (`+`): start of the first later non-blank line indented less than the first content line, or EOF (trailing blank lines included). clip/strip: just after the last content line's line break (trailing blanks excluded). |

Then UTF-16 conversion: precompute `u16_offset[char_idx]` and the UTF-16 offsets of `\n`.
`line` = count of `\n` before the offset, `character` = offset - line start. This is a byte-for-byte
port of `position.ts`.

Known gaps (none hit by the corpus or the detectors; note for the port):
- Block scalars with an explicit indentation indicator whose first content line is *more* indented
  than the indicator implies: end detection uses the first content line's indent. This is right for
  the corpus case `|2` because the next key is at column 0.
- A `|`/`>` inside a quoted key on the header line, followed by whitespace, could fool `block_header`.
  Fix if needed: start the search after the key's end (known from the preceding key scalar's span).

## Behavioural divergences outside positions (`corpus-divergent/`, not in run.sh)

The port must handle these explicitly because the TS `yaml` lib behaves differently:

| input | TS (`yaml` lib) | yaml-rust2 | port action |
|---|---|---|---|
| duplicate keys `a: 1\na: 2` | **error** "Map keys must be unique" (whole file throws) | accepted | add a duplicate-key check in the MarkedEventReceiver to keep parity |
| UTF-8 BOM | skipped, first key `image` at col 1 | BOM kept **inside the first key's value** (`"\u{feff}image"`), position col 0 | strip a leading BOM from the text (offset +1) before parsing, or trim it from the first scalar |
| unknown alias `a: *nope` | accepted (alias resolves to nothing) | **error** | decide in Task 3 (likely: keep yaml-rust2's error. A real CI file never does this) |
| lone `\r` line break | error | accepted as a line break | negligible |
| other syntax errors (tabs, unclosed flow, `@`, unterminated quote, `a: b: c`) | error | error (different message) | messages are not in golden output |

## Files

- `run.sh`: builds the TS dumper (esbuild bundle of `ts-dump.ts`, `yaml` kept external), makes CRLF
  copies, runs both dumpers and `compare.mjs`.
- `src/main.rs`: Rust dumper + workaround. `Cargo.toml` has `[workspace]` so it stays out of the root workspace.
