---
title: Release preparation
description: Verify an isolated versioned artifact before an authorized registry release.
---

## 0.1.1 — documentation update

Package: [`@zgotsch/adamant`](https://www.npmjs.com/package/@zgotsch/adamant).
This patch replaces the preparation-time npm README with registry installation
instructions and current history, reader, storage-conformance, and runtime
documentation. Runtime files, declarations, dependencies, and storage contracts
are unchanged from `0.1.0`.

```sh
npm install --save-exact @zgotsch/adamant@0.1.1
```

Each release has two separate verification records: the candidate gate in
`release-artifacts/report.json`, and the subsequent anonymous registry
installation in `release-artifacts/publication.json`. Inspect the version and
timestamp in each record before using it as evidence for a release.

## 0.1.0 — first public release

Published publicly on npm on September 8, 2026, owned by `zgotsch`.
The registry tarball matched the approved artifact:

- SHA-256: `5540ec0e5a1306f69fbf04a3387e01f1895bb106144eb6c35b2f6f2c7abc930f`.
- Verified at `2026-09-08T05:21:23.110702+00:00`.
- Anonymous registry installation and declarations passed.
- The consumer fixture passed on Node 20.3.1, Node 22.22.0, and Bun 1.3.14.
- Archived evidence: `release-artifacts/0.1.0/publication.json` and
  `release-artifacts/0.1.0/report.json`.

The immutable `0.1.0` tarball contains the preparation-time README.
Updating an npm README requires a new package version; see
[npm's README documentation](https://docs.npmjs.com/about-package-readme-files/).

The validation workflow does not publish packages. Future releases require
separate publication authorization, with a verified artifact for their exact
version. There is no publish job or publishing credential in ordinary CI.

## Reproduce the candidate gate

Contributor tools: Bun 1.3.14, Node 20 and 22, Rust 1.94.0 with
`wasm32-unknown-unknown`, and wasm-pack 0.13.1 on PATH. Node 22 runs the docs
build and package tooling; Node 20 is additionally used to run the installed
consumer. Runtime consumers need none of the Rust tools.

```sh
bun install --frozen-lockfile
export RELEASE_NODE20=/absolute/path/to/node20
export RELEASE_NODE22=/absolute/path/to/node22
bun run release:check
```

The command:

1. runs the full `bun run check`, including WASM regeneration, TypeScript,
   Bun tests (including storage conformance and harness defect tests), Rust
   tests, formatting, linting, and a clean JavaScript/declaration build;
2. runs `bun run docs:build`;
3. packs with `npm pack --ignore-scripts --json` after the checks, avoiding a
   duplicate prepack rebuild;
4. verifies root/testing exports, declarations, and every runtime WASM file;
5. installs the exact tarball plus a pinned TypeScript compiler into an
   isolated temporary consumer, with lifecycle scripts disabled;
6. type-checks by package name with no workspace alias/link;
7. runs the compiled fixture on Node 20, Node 22, and Bun, with build tools
   unavailable on PATH. It tests creation, changes, historical batches,
   reload, reader/history, Unicode UTF-16 blame, metadata/group exchange,
   partial batch history, and all core adapter cases;
8. records a reproducible reader measurement; and
9. writes `release-artifacts/report.json` with version, tarball SHA-256 and
   npm integrity, included-file manifest, check results, runtime versions,
   measurement, and timestamp. A failure writes `failure.json`.

`RELEASE_OUTPUT` optionally changes the artifact output directory. Temporary
consumer files are removed after success or failure. The tarball and report
remain available. Each run removes previous report/failure files before checking; a failure
leaves no success report for that attempt. Inspect timestamps and `failure.json`. The default npm cache
is an isolated writable path under the OS temporary directory; it can be
overridden with `npm_config_cache`.

The GitHub validation workflow executes this same gate on Linux and uploads
the candidate/report. Local validation is independent of hosted CI; a checked-in
workflow is not evidence that a hosted run succeeded. Neither dry-run packing
nor isolated installation proves registry ownership or publication.

## Publish only an authorized, verified artifact

For each subsequent release, after its exact version, access, tag, and publication are authorized:

1. Check the final manifest and run the candidate gate again.
2. Record the SHA-256, inspect the included-file manifest, and verify all
   runtime results belong to that exact version.
3. Publish that tarball through the approved registry mechanism, rather than
   rebuilding from a mutable directory. A manual npm command has the shape
   `npm publish /absolute/path/to/verified.tgz --ignore-scripts --registry https://registry.npmjs.org --access public --tag latest`.
   Use the registry's approved provenance/credential mechanism; do not put a
   token in the repository or invent publishing infrastructure here.
4. Fetch the registry artifact metadata, compare its integrity to the verified
   artifact, install the registry version in a fresh consumer, and run the same
   TypeScript/runtime fixture after replacing `__PACKAGE_NAME__` with the final
   name. Record the registry result separately before calling it published and
   verified.

Pre-1.0 consumers should pin exact versions. Minor releases can change APIs;
patch releases should preserve them. Release notes must call out storage,
metadata codec, and Automerge compatibility changes. The JavaScript Automerge
3.3.2 and Rust Automerge 0.10.0 pins are independent version schemes and remain
unchanged. The internal Rust wrapper package version is not Adamant's npm
release version.
