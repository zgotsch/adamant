# Examples

## String document

Run the example from the repository root:

```sh
bun run example:string-document
```

[`string-document.ts`](./string-document.ts) models the complete document state as
a plain JavaScript `string`. It demonstrates:

- insert and delete operations using half-open UTF-16 ranges;
- an atomic transition whose intermediate state is not fully valid;
- typed output composition between operations;
- range provenance that shifts and splits around string edits;
- external sources and internal derivation;
- planning, historical reads, branches, checkpoints, and verification.

The range projector is part of the example because middle insertions and deletions
change later string offsets. An append-only string model could use the default
projection behavior instead.
