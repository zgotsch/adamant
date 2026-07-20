import { canonicalStringify, cloneDurable, hashCanonical } from "./canonical.js";
import {
  BranchNotFoundError,
  IntegrityError,
  UnknownOperationVersionError,
} from "./errors.js";
import {
  decodePayload,
  operationKey,
  outputCodec,
  outputRefContains,
  outputRefKey,
  readPath,
} from "./internal.js";
import type { VersionedValueHandle } from "./engine.js";
import type {
  ExternalSourceRef,
  OperationId,
  OutputRef,
  ProvenanceTrace,
  ProvenanceTraceEdge,
  ProvenanceTraceNode,
  ResolvedProvenance,
  StoredOperation,
} from "./types.js";

export interface ProvenanceTraceOptions {
  readonly direction?: "ancestors" | "descendants";
  readonly depth?: number | "all";
}

function refsConnected(left: OutputRef, right: OutputRef): boolean {
  return outputRefContains(left, right) || outputRefContains(right, left);
}

function operationNodeId(valueId: string, operationId: OperationId): string {
  return `operation:${valueId}:${operationId}`;
}

function outputNodeId(ref: OutputRef): string {
  return `output:${outputRefKey(ref)}`;
}

function sourceNodeId(source: ExternalSourceRef): string {
  return `source:${hashCanonical(source)}`;
}

export class ProvenanceQueries<State, Region = unknown> {
  readonly #handle: VersionedValueHandle<State, Region>;

  /** @internal */
  constructor(handle: VersionedValueHandle<State, Region>) {
    this.#handle = handle;
  }

  async resolve(region: Region): Promise<readonly ResolvedProvenance<Region>[]> {
    const provenanceModel = this.#handle.engine.model.provenance;
    const keyFor = provenanceModel?.key ?? ((value: Region) => canonicalStringify(value));
    const durableRegion = cloneDurable(region);
    const queryKey = keyFor(cloneDurable(durableRegion));
    const matches = provenanceModel?.matches;
    const branch = await this.#handle.engine.storage.loadBranch(
      this.#handle.valueId,
      this.#handle.branch,
    );
    if (branch === null) {
      throw new BranchNotFoundError(this.#handle.valueId, this.#handle.branch);
    }
    if (branch.provenance.formatVersion !== 1) {
      throw new IntegrityError("Unsupported materialized provenance format", {
        branch: this.#handle.branch,
        formatVersion: branch.provenance.formatVersion,
      });
    }
    const indexed = this.#handle.engine.storage.queryProvenance === undefined
      ? null
      : await this.#handle.engine.storage.queryProvenance(
          this.#handle.valueId,
          this.#handle.branch,
          {
            key: queryKey,
            region: cloneDurable(durableRegion),
            revisionId: branch.headRevisionId,
          },
        );
    if (indexed !== null && indexed.revisionId !== branch.headRevisionId) {
      throw new IntegrityError("Indexed provenance does not match the requested branch revision", {
        branch: this.#handle.branch,
        expectedRevisionId: branch.headRevisionId,
        actualRevisionId: indexed.revisionId,
      });
    }
    if (indexed !== null && indexed.formatVersion !== 1) {
      throw new IntegrityError("Unsupported indexed provenance format", {
        branch: this.#handle.branch,
        formatVersion: indexed.formatVersion,
      });
    }
    const projection = indexed ?? branch.provenance;
    const entries = projection.entries.filter(
      (entry) => matches === undefined
        ? entry.key === queryKey
        : matches(cloneDurable(entry.region), cloneDurable(durableRegion)),
    );

    return Promise.all(entries.map(async (entry): Promise<ResolvedProvenance<Region>> => {
      const operation = await this.#loadOperation(entry.output);
      this.#readOutput(operation, entry.output);
      return {
        region: cloneDurable(entry.region),
        output: cloneDurable(entry.output),
        operation: cloneDurable(operation),
        attribution: {
          transition: cloneDurable(operation.transitionMetadata),
          operation: cloneDurable(operation.metadata),
        },
        sources: operation.sources
          .filter((binding) => outputRefContains(binding.target, entry.output))
          .map((binding) => cloneDurable(binding)),
        derivations: operation.derivations
          .filter((derivation) => outputRefContains(derivation.target, entry.output))
          .map((derivation) => cloneDurable(derivation)),
      };
    }));
  }

  async trace(
    region: Region,
    options: ProvenanceTraceOptions = {},
  ): Promise<ProvenanceTrace> {
    const direction = options.direction ?? "ancestors";
    const maxDepth = options.depth === undefined || options.depth === "all"
      ? Number.POSITIVE_INFINITY
      : options.depth;
    if (maxDepth < 0 || !Number.isSafeInteger(maxDepth)) {
      if (maxDepth !== Number.POSITIVE_INFINITY) {
        throw new RangeError("Trace depth must be a non-negative integer or 'all'");
      }
    }

    const starting = await this.resolve(region);
    const nodes = new Map<string, ProvenanceTraceNode>();
    const edges = new Map<string, ProvenanceTraceEdge>();
    const queue = starting.map((entry) => ({ ref: entry.output, depth: 0 }));
    const visited = new Set<string>();
    const operationsByValue = new Map<string, readonly StoredOperation<Region>[]>();

    const addOutput = (ref: OutputRef): string => {
      const id = outputNodeId(ref);
      nodes.set(id, { kind: "output", id, ref: cloneDurable(ref) });
      return id;
    };
    const addOperation = (operation: StoredOperation<Region>): string => {
      const id = operationNodeId(operation.valueId, operation.id);
      nodes.set(id, {
        kind: "operation",
        id,
        operationId: operation.id,
        valueId: operation.valueId,
      });
      return id;
    };
    const addSource = (source: ExternalSourceRef): string => {
      const id = sourceNodeId(source);
      nodes.set(id, { kind: "external-source", id, source: cloneDurable(source) });
      return id;
    };
    const addEdge = (edge: ProvenanceTraceEdge): void => {
      edges.set(
        `${edge.from}\u0000${edge.to}\u0000${edge.relationship}\u0000${edge.confidence ?? ""}`,
        edge,
      );
    };

    while (queue.length > 0) {
      const item = queue.shift();
      if (item === undefined) break;
      const key = outputRefKey(item.ref);
      if (visited.has(`${direction}:${key}`)) continue;
      visited.add(`${direction}:${key}`);
      const currentNode = addOutput(item.ref);
      if (item.depth >= maxDepth) continue;

      if (direction === "ancestors") {
        const operation = await this.#loadOperation(item.ref);
        const operationNode = addOperation(operation);
        addEdge({ from: operationNode, to: currentNode, relationship: "produced" });

        for (const binding of operation.sources) {
          if (!outputRefContains(binding.target, item.ref)) continue;
          const sourceNode = addSource(binding.source);
          addEdge({
            from: sourceNode,
            to: currentNode,
            relationship: binding.relationship,
            ...(binding.confidence === undefined ? {} : { confidence: binding.confidence }),
          });
        }
        for (const derivation of operation.derivations) {
          if (!outputRefContains(derivation.target, item.ref)) continue;
          for (const input of derivation.inputs) {
            const inputNode = addOutput(input);
            addEdge({
              from: inputNode,
              to: operationNode,
              relationship: derivation.relationship,
              ...(derivation.confidence === undefined
                ? {}
                : { confidence: derivation.confidence }),
            });
            queue.push({ ref: input, depth: item.depth + 1 });
          }
        }
      } else {
        let operations = operationsByValue.get(item.ref.valueId);
        if (operations === undefined) {
          operations = await this.#handle.engine.storage.listOperations(item.ref.valueId);
          operationsByValue.set(item.ref.valueId, operations);
        }
        for (const operation of operations) {
          for (const derivation of operation.derivations) {
            const relevantInputs = derivation.inputs.filter((input) => refsConnected(input, item.ref));
            if (relevantInputs.length === 0) continue;
            const operationNode = addOperation(operation);
            for (const input of relevantInputs) {
              const inputNode = addOutput(input);
              addEdge({
                from: inputNode,
                to: operationNode,
                relationship: derivation.relationship,
                ...(derivation.confidence === undefined
                  ? {}
                  : { confidence: derivation.confidence }),
              });
            }
            const targetNode = addOutput(derivation.target);
            addEdge({ from: operationNode, to: targetNode, relationship: "produced" });
            queue.push({ ref: derivation.target, depth: item.depth + 1 });
          }
        }
      }
    }

    return {
      nodes: [...nodes.values()],
      edges: [...edges.values()],
    };
  }

  async #loadOperation(ref: OutputRef): Promise<StoredOperation<Region>> {
    const operation = await this.#handle.engine.storage.loadOperation(
      ref.valueId,
      ref.operationId,
    );
    if (operation === null) {
      throw new IntegrityError("Provenance references an operation that does not exist", {
        valueId: ref.valueId,
        operationId: ref.operationId,
      });
    }
    return operation;
  }

  #readOutput(operation: StoredOperation<Region>, ref: OutputRef): unknown {
    const definition = this.#handle.engine.registry.get(
      operationKey(operation.type, operation.schemaVersion),
    );
    if (definition === undefined) {
      throw new UnknownOperationVersionError(operation.type, operation.schemaVersion);
    }
    const output = decodePayload(outputCodec(definition), operation.encodedOutput);
    return readPath(output, ref.path);
  }
}
