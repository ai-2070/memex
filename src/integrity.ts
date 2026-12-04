import type {
  GraphState,
  MemoryItem,
  Edge,
  MemoryLifecycleEvent,
  ScoreWeights,
  ScoredItem,
} from "./types.js";
import { applyCommand, retractItemsInPlace } from "./reducer.js";
import {
  getEdges,
  getChildren,
  getScoredItems,
  buildChildrenIndex,
} from "./query.js";
import { uuidv7 } from "uuidv7";

// ---------------------------------------------------------------------------
// 1. Temporal forking — conflict detection & resolution
// ---------------------------------------------------------------------------

export interface Contradiction {
  a: MemoryItem;
  b: MemoryItem;
  edge?: Edge;
}

/**
 * Find all active CONTRADICTS edges and return the item pairs.
 */
export function getContradictions(state: GraphState): Contradiction[] {
  const contradictEdges = getEdges(state, {
    kind: "CONTRADICTS",
    active_only: true,
  });
  const results: Contradiction[] = [];
  for (const edge of contradictEdges) {
    const a = state.items.get(edge.from);
    const b = state.items.get(edge.to);
    if (a && b) results.push({ a, b, edge });
  }
  return results;
}

/**
 * Mark two items as contradicting each other.
 * Creates a CONTRADICTS edge between them.
 */
export function markContradiction(
  state: GraphState,
  itemIdA: string,
  itemIdB: string,
  author: string,
  meta?: Record<string, unknown>,
): { state: GraphState; events: MemoryLifecycleEvent[] } {
  // A self-CONTRADICTS edge is meaningful: it represents an internally
  // inconsistent/tainted item. Downstream (surfaceContradictions) already
  // skips self-edges during annotation, so the edge is safe to record.
  return applyCommand(state, {
    type: "edge.create",
    edge: {
      edge_id: uuidv7(),
      from: itemIdA,
      to: itemIdB,
      kind: "CONTRADICTS",
      author,
      source_kind: "derived_deterministic",
      authority: 1,
      active: true,
      meta,
    },
  });
}

/**
 * Resolve a contradiction by marking the winner as superseding the loser.
 * - Creates a SUPERSEDES edge (winner -> loser)
 * - Lowers the loser's authority
 * - Retracts the CONTRADICTS edge
 */
export function resolveContradiction(
  state: GraphState,
  winnerId: string,
  loserId: string,
  author: string,
  reason?: string,
): { state: GraphState; events: MemoryLifecycleEvent[] } {
  let current = state;
  const allEvents: MemoryLifecycleEvent[] = [];

  // find and retract the CONTRADICTS edge(s) between them
  // collect matching edges first to avoid iterating a map while mutating state
  const toRetract: string[] = [];
  for (const edge of current.edges.values()) {
    if (
      edge.kind === "CONTRADICTS" &&
      edge.active &&
      ((edge.from === winnerId && edge.to === loserId) ||
        (edge.from === loserId && edge.to === winnerId))
    ) {
      toRetract.push(edge.edge_id);
    }
  }

  for (const edgeId of toRetract) {
    const r = applyCommand(current, {
      type: "edge.retract",
      edge_id: edgeId,
      author,
      reason,
    });
    current = r.state;
    allEvents.push(...r.events);
  }

  if (toRetract.length === 0) {
    // Nothing to resolve — this is a stale or duplicate call, not a
    // structural violation. No-op rather than crash the fold.
    return { state: current, events: allEvents };
  }

  // create SUPERSEDES edge
  const r1 = applyCommand(current, {
    type: "edge.create",
    edge: {
      edge_id: uuidv7(),
      from: winnerId,
      to: loserId,
      kind: "SUPERSEDES",
      author,
      source_kind: "derived_deterministic",
      authority: 1,
      active: true,
      meta: reason ? { reason } : undefined,
    },
  });
  current = r1.state;
  allEvents.push(...r1.events);

  // lower loser's authority
  const loser = current.items.get(loserId);
  if (loser) {
    const r2 = applyCommand(current, {
      type: "memory.update",
      item_id: loserId,
      partial: { authority: loser.authority * 0.1 },
      author,
      reason,
    });
    current = r2.state;
    allEvents.push(...r2.events);
  }

  return { state: current, events: allEvents };
}

// ---------------------------------------------------------------------------
// 2. Observational continuity — stale detection & cascade
// ---------------------------------------------------------------------------

export interface StaleItem {
  item: MemoryItem;
  missing_parents: string[];
}

/**
 * Find items whose parents have been retracted (missing from state).
 */
export function getStaleItems(state: GraphState): StaleItem[] {
  const results: StaleItem[] = [];
  for (const item of state.items.values()) {
    if (!item.parents || item.parents.length === 0) continue;
    const missing = item.parents.filter((pid) => !state.items.has(pid));
    if (missing.length > 0) {
      results.push({ item, missing_parents: missing });
    }
  }
  return results;
}

/**
 * Find items that depend on a specific item (directly or transitively).
 */
export function getDependents(
  state: GraphState,
  itemId: string,
  transitive = false,
): MemoryItem[] {
  if (!transitive) return getChildren(state, itemId);

  // Walk the dependency tree off a single children index instead of re-scanning
  // the whole graph at every node (which made the transitive walk O(nodes x
  // items)).
  const childrenIndex = buildChildrenIndex(state);
  const visited = new Set<string>();
  const result: MemoryItem[] = [];
  const queue = [...(childrenIndex.get(itemId) ?? [])];

  while (queue.length > 0) {
    const item = queue.pop()!;
    if (visited.has(item.id)) continue;
    visited.add(item.id);
    result.push(item);
    const children = childrenIndex.get(item.id);
    if (children) for (const child of children) queue.push(child);
  }

  return result;
}

/**
 * Cascade retraction: retract an item and all its transitive dependents.
 */
export function cascadeRetract(
  state: GraphState,
  itemId: string,
  author: string,
  reason?: string,
): { state: GraphState; events: MemoryLifecycleEvent[]; retracted: string[] } {
  // Iterative DFS post-order traversal: a valid topological sort (leaves
  // before roots) for DAGs with shared children, cycle-safe, and does not
  // consume JS call stack on deep dependency chains.
  //
  // Pre-mark the root as visited so any cycle that points back to it is
  // ignored — the root is retracted separately at the end of this function,
  // never prematurely as part of the descendants list.
  // Children index built once: getChildren is O(items), and walking it per node
  // made the traversal O(nodes x items) on top of the per-retract clone below.
  const childrenIndex = buildChildrenIndex(state);
  const childrenOf = (id: string): MemoryItem[] => childrenIndex.get(id) ?? [];

  const visited = new Set<string>([itemId]);
  const order: string[] = [];

  type Frame = { id: string; phase: "enter" | "exit" };
  const stack: Frame[] = [];
  for (const child of childrenOf(itemId)) {
    stack.push({ id: child.id, phase: "enter" });
  }

  while (stack.length > 0) {
    const frame = stack.pop()!;
    if (frame.phase === "exit") {
      order.push(frame.id);
      continue;
    }
    if (visited.has(frame.id)) continue;
    visited.add(frame.id);
    // Push exit first so it's processed after all children (post-order).
    stack.push({ id: frame.id, phase: "exit" });
    for (const child of childrenOf(frame.id)) {
      if (!visited.has(child.id)) {
        stack.push({ id: child.id, phase: "enter" });
      }
    }
  }

  // Retract descendants (post-order) then the root, in a single clone with one
  // edge index, instead of cloning the whole graph once per retracted item.
  const items = new Map(state.items);
  const edges = new Map(state.edges);
  if (state.items.has(itemId)) order.push(itemId); // root retracted last
  const { events, retracted } = retractItemsInPlace(
    items,
    edges,
    order,
    "memory.retract",
  );

  return { state: { items, edges }, events, retracted };
}

// ---------------------------------------------------------------------------
// 3. Recognition vs discovery — identity / aliasing
// ---------------------------------------------------------------------------

/**
 * Mark two items as referring to the same entity.
 * Creates bidirectional ALIAS edges.
 */
export function markAlias(
  state: GraphState,
  itemIdA: string,
  itemIdB: string,
  author: string,
  meta?: Record<string, unknown>,
): { state: GraphState; events: MemoryLifecycleEvent[] } {
  if (itemIdA === itemIdB) {
    // Self-alias is redundant (an item is trivially aliased to itself)
    // and would only pollute `getAliases` output. No-op rather than throw.
    return { state, events: [] };
  }
  let current = state;
  const allEvents: MemoryLifecycleEvent[] = [];

  const r1 = applyCommand(current, {
    type: "edge.create",
    edge: {
      edge_id: uuidv7(),
      from: itemIdA,
      to: itemIdB,
      kind: "ALIAS",
      author,
      source_kind: "derived_deterministic",
      authority: 1,
      active: true,
      meta,
    },
  });
  current = r1.state;
  allEvents.push(...r1.events);

  const r2 = applyCommand(current, {
    type: "edge.create",
    edge: {
      edge_id: uuidv7(),
      from: itemIdB,
      to: itemIdA,
      kind: "ALIAS",
      author,
      source_kind: "derived_deterministic",
      authority: 1,
      active: true,
      meta,
    },
  });
  current = r2.state;
  allEvents.push(...r2.events);

  return { state: current, events: allEvents };
}

/**
 * Get all items that are aliased to a given item (directly).
 */
export function getAliases(state: GraphState, itemId: string): MemoryItem[] {
  const aliasEdges = getEdges(state, {
    from: itemId,
    kind: "ALIAS",
    active_only: true,
  });
  const results: MemoryItem[] = [];
  for (const edge of aliasEdges) {
    const item = state.items.get(edge.to);
    if (item) results.push(item);
  }
  return results;
}

/**
 * Get the full alias group for an item (transitive closure).
 */
export function getAliasGroup(state: GraphState, itemId: string): MemoryItem[] {
  // Index active ALIAS edges by source once, instead of rescanning every edge
  // for each node visited.
  const aliasTargets = new Map<string, string[]>();
  for (const edge of state.edges.values()) {
    if (edge.kind !== "ALIAS" || !edge.active) continue;
    let list = aliasTargets.get(edge.from);
    if (!list) aliasTargets.set(edge.from, (list = []));
    list.push(edge.to);
  }

  const visited = new Set<string>();
  const result: MemoryItem[] = [];
  const queue = [itemId];

  while (queue.length > 0) {
    const id = queue.pop()!;
    if (visited.has(id)) continue;
    visited.add(id);
    const item = state.items.get(id);
    if (item) result.push(item);
    for (const to of aliasTargets.get(id) ?? []) {
      queue.push(to);
    }
  }

  return result;
}

// ---------------------------------------------------------------------------
// 4. Budget-aware probabilistic retrieval
// ---------------------------------------------------------------------------

export interface BudgetOptions {
  budget: number; // total budget (e.g. token count, cost units)
  costFn: (item: MemoryItem) => number; // cost per item
  weights: ScoreWeights; // scoring weights
  filter?: import("./types.js").MemoryFilter;
}

/**
 * Retrieve the highest-scoring items that fit within a budget.
 * Items are ranked by weighted score, then greedily packed.
 */
export function getItemsByBudget(
  state: GraphState,
  options: BudgetOptions,
): ScoredItem[] {
  const scored = getScoredItems(state, options.weights, {
    pre: options.filter,
  });

  const results: ScoredItem[] = [];
  let remaining = options.budget;

  for (const entry of scored) {
    const cost = options.costFn(entry.item);
    if (cost < 0 || !Number.isFinite(cost)) {
      throw new RangeError(
        `costFn must return a finite non-negative number, got ${cost}`,
      );
    }
    if (cost <= remaining) {
      results.push(entry);
      remaining -= cost;
    }
  }

  return results;
}
