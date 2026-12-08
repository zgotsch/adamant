# Adamant implementation and release report

Implemented in the Adamant workspace on 2026-09-07 Pacific, starting from
`c2bb8b2b354b56ec36b174c206e7d267f9510530`. Fetching origin confirmed that baseline.
Source changes remain available for local review; no merge or consumer
application changes were performed. The authorized npm release is now published. The pre-existing handoff document was
left untouched.

## Public API and compatibility

- `document.history(options?: ReadOptions): Promise<HistoryResult<Metadata>>`
  returns normalized selected `amHeads` and readonly `ChangeInfo` entries.
- `document.reader(options?: ReadOptions): Promise<AdamantReader<T, Metadata>>`
  captures one loaded document and exposes `read()`, `history()`, and
  `blameAll()` with that fixed selection.
- Root production exports: `cloneChangeGroup`, `assertChangeGroupMembership`,
  and `assertSidecarRecords`. Metadata equality is supplied by the adapter;
  the reference adapter retains structured cloning and deep strict equality.
- Optional `@zgotsch/adamant/testing` exports runner-neutral `storageConformanceCases`,
  `storageCodecCases`, factory/scope/case types, and portable core metadata.
- New errors: `INVALID_READ_HEADS` for unknown/malformed new-API selections;
  `EMPTY_VIEW` for reader `read()` at an explicit empty frontier. History and
  reader blame accept the empty frontier. Missing reachable sidecars raise
  `STORAGE_INTEGRITY` with the change hash; blame retains its explicit missing
  representation.
- Existing root exports (including Automerge), generic metadata, historical
  writes, batches, exchange, and fresh-load global-head CAS are preserved.
  JavaScript Automerge remains 3.3.2; Rust Automerge remains 0.10.0 with UTF-16.
  No browser, CommonJS-root, or Next.js build compatibility claim was added.

## Guarantees implemented

History follows the exact union of selected ancestor closures, including
invisible/deleted/superseded contributions. Parents precede descendants and
eligible unrelated changes use a deterministic hash tie-break. Duplicate heads
are normalized; redundant ancestor heads remain in the requested set. Partial
batch history retains the original group identity, index, and size. Traversal
is iterative, with linear graph work and O(V log V) worst-case heap overhead.
Only reachable sidecars are queried, and history performs no writes.

Storage helpers preserve partial groups and generic metadata while checking
shape, immutable sidecar replay, one size per document/batch, and one hash per
batch index. The reference adapter validates and clones before publishing any
state. External adapters must enforce these checks inside their own atomic
commit boundary, including same-head repairs; the pure helpers cannot make a
later write transactional. Import-time byte/hash/dependency and batch causal
predecessor checks remain in place.

Readers share lazy decoded changes and batched, overlapping in-flight sidecar
lookups. Each hash's first observation, including absence, remains stable. A
hash first looked up later can see a subsequent repair. Cached groups are also
validated when combined across queries. This pins document state, not an
atomic metadata snapshot at reader creation. Adapter lookup failures are
retained for that reader; create a new reader to retry. Read values follow
immutable Automerge view semantics, and metadata, group values, and head arrays
are detached. Writers continue to reload complete current state independently.

## Validation actually completed

- `bun run release:check` passed at the final implementation state. It includes
  the full `bun run check` and `bun run docs:build`.
- 75 Bun tests passed, including a 12,001-change chain, a wide DAG,
  selected branches, partial batches, empty/unknown/malformed heads, invisible
  changes, missing sidecars, actual exchange repairs, overlapping reader
  calls, decode/load counts, cached grouping, and original writer races.
- Six Rust tests passed; Rust formatting and Clippy passed; TypeScript passed.
- Fourteen portable core conformance cases and three optional codec cases
  (Date, Map, bigint) passed. Defective CAS and partial-commit wrappers were
  correctly rejected, with cleanup after both success and failure.
- Docs type-check had zero errors/warnings/hints; 14 static pages built.
  Existing build notices remain: the default 404 content lookup and an omitted
  sitemap because no site URL is configured. WASM packaging reports optional
  crate repository/license-file notices; the root package includes LICENSE.
- A freshly installed tarball passed declaration checking with TypeScript
  5.9.3 and ran on Node 20.3.1, Node 22.22.0, and Bun 1.3.14. Lifecycle scripts
  were disabled and runtime PATH excluded build tools. The fixture covered
  both package entry points, creation/change/historical batches/reload,
  reader/history, Unicode UTF-16 blame, metadata/group exchange, partial-batch
  history, and all core conformance cases.
- `bun examples/history-reader.ts` completed successfully.
- `git diff --check` passed.

Initial validation found and resolved missing local wasm-pack/Cargo cache
access, macOS temporary-path canonicalization in the artifact isolation check,
and an overly broad Unicode fixture assertion that included title text.
Regression tests also exposed and verified fixes for malformed-head errors
and grouping across separate cached sidecar observations. There is no remaining
local validation failure. Hosted CI is configured but has not been run by this
local task; no external durable database adapter was exercised.

## Measurement

The final gate measured 1,000 changes, 1,763 serialized bytes, on Darwin 24.5.0
arm64 with Bun 1.3.14 after warming the WASM module:

| Query path | Document loads | Sidecar queries | One-run time |
| --- | ---: | ---: | ---: |
| Separate read/history/blame | 3 | 2 | 46.29 ms |
| One reader | 1 | 1 | 24.00 ms |

Reproduce with `bun run measure:reader -- 1000`. Timings are descriptive for an
in-memory adapter, not a speedup target. WASM still deserializes for each blame
call. The reader retains its loaded document, decoded index, and observed
sidecars until it becomes unreachable.

## Published scoped release

- Package: **@zgotsch/adamant@0.1.0**, with public npm publish configuration.
- Owner: `zgotsch`, verified by `npm whoami` after login.
- Registry: `https://registry.npmjs.org`; release tag: `latest`.
- Status: **published publicly and registry artifact verified**.
- Tarball: `release-artifacts/zgotsch-adamant-0.1.0.tgz`.
- SHA-256: `5540ec0e5a1306f69fbf04a3387e01f1895bb106144eb6c35b2f6f2c7abc930f`.
- Manifest and complete machine-readable evidence: `release-artifacts/0.1.0/report.json`
  (55 packed files, runtime versions, commands, integrity, and measurement).
- Verified at `2026-09-08T03:02:04.069Z`.

The package manifest, lockfile, TypeScript self-import aliases, all examples,
and current API/install documentation now use `@zgotsch/adamant` and its
`/testing` subpath. The complete source/docs/artifact gate passed again for this
scoped package on Node 20.3.1, Node 22.22.0, and Bun 1.3.14. The runtime APIs and
Automerge dependency pins are unchanged by the rename.

The root and testing declarations/exports and explicit nested CommonJS WASM
boundary are present. The build removes stale dist output and embeds source
content in JavaScript maps rather than shipping unusable declaration maps.
CI checks the same isolated artifact on Linux without publishing permissions.
See [release procedure](releasing.md) for the repeatable gate and publishing a
verified tarball instead of an untested rebuild.

The owner authorized public publication of the exact `@zgotsch/adamant@0.1.0`
tarball with tag `latest`. After enabling npm 2FA and completing the browser
challenge, publication succeeded. Anonymous registry metadata/download/install
checks confirmed the exact SHA-256 and integrity match, and the installed
consumer passed declaration checking plus the full Node 20, Node 22, and Bun
fixture. Registry verification completed at `2026-09-08T05:21:23.110702+00:00`.
See `release-artifacts/0.1.0/publication.json` for the separate publication evidence.

Local source documentation now uses the registry installation command and
published status. These post-publication documentation updates do not change
the immutable approved tarball or its recorded checksum.


## Documentation patch 0.1.1

The public npm README update requires a new version. The `0.1.1` candidate
updates only `README.md`, `docs/releasing.md`, and the package version; every
other packed file is byte-for-byte identical to `0.1.0`. The full source, docs,
and isolated consumer gate passed on Node 20, Node 22, and Bun.

- Candidate: `release-artifacts/zgotsch-adamant-0.1.1.tgz`.
- SHA-256: `4c1c2057a1f2a3affcf835cfd6e825d391519078bce900e299514d58b9a96289`.
- Candidate evidence: `release-artifacts/report.json`.
- Comparison evidence: `release-artifacts/documentation-diff.json`.
- Published publicly with the `latest` tag after renewed npm authentication.
  The registry README matches the updated source exactly. Anonymous download
  and installation verified the tarball SHA-256 and integrity; declarations and
  the consumer fixture passed on Node 20, Node 22, and Bun.
- Registry verification evidence: `release-artifacts/publication.json`.

The local quick start, release guide, compatibility reference, and limits now
cover `0.1.1`. No documentation hosting target is configured in the repository,
GitHub Pages, or GitHub deployment history, so these site updates have not been
deployed.
