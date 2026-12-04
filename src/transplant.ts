import { uuidv7 } from "uuidv7";
import type {
  GraphState,
  MemoryItem,
  Edge,
  MemoryLifecycleEvent,
} from "./types.js";
import type { IntentState, Intent, IntentLifecycleEvent } from "./intent.js";
import type { TaskState, Task, TaskLifecycleEvent } from "./task.js";
import { buildChildrenIndex, extractTimestamp } from "./query.js";
import {
  applyCommandInPlace,
  validateEdgeScores,
  validateItemScores,
} from "./reducer.js";
import { applyIntentCommand } from "./intent.js";
import { applyTaskCommand } from "./task.js";

const MAX_UUIDV7_MS = 2 ** 48 - 1;

/**
 * Build a uuidv7-shaped id from a given ms timestamp + random suffix.
 * The timestamp is floored and clamped to the 48 bits a UUIDv7 can hold, so a
 * fractional or out-of-range value never produces a malformed id.
 */
function uuidFromMs(ms: number): string {
  const clamped = Math.min(Math.max(Math.floor(ms), 0), MAX_UUIDV7_MS);
  const hex = clamped.toString(16).padStart(12, "0");
  const rand = uuidv7().replace(/-/g, "");
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    "7" + rand.slice(13, 16),
    rand.slice(16, 20),
    rand.slice(20, 32),
  ].join("-");
}

/**
 * Generate a new id 1ms after the original, incrementing until no collision.
 * Accepts an optional created_at timestamp to use when the id is not a valid
 * UUIDv7. Entities that have no timestamp field at all (edges, intents, tasks)
 * pass `fallbackToNow`, so a non-UUIDv7 id is re-id'd from the current time
 * instead of aborting the import.
 */
function reIdFor(
  originalId: string,
  existingIds: Set<string>,
  createdAt?: number,
  fallbackToNow = false,
): string {
  if (createdAt === undefined) {
    try {
      createdAt = extractTimestamp(originalId);
    } catch {
      if (!fallbackToNow) {
        throw new Error(
          `Cannot re-id "${originalId}": provide created_at or use a UUIDv7 id`,
        );
      }
      createdAt = Date.now();
    }
  }
  let ms = Math.floor(createdAt);
  ms += 1;
  let newId = uuidFromMs(ms);
  while (existingIds.has(newId)) {
    ms++;
    newId = uuidFromMs(ms);
  }
  return newId;
}

// ---------------------------------------------------------------------------
// Export
// ---------------------------------------------------------------------------

export interface ExportOptions {
  memory_ids?: string[];
  intent_ids?: string[];
  task_ids?: string[];

  include_parents?: boolean;
  include_children?: boolean;
  include_aliases?: boolean;
  include_related_tasks?: boolean;
  include_related_intents?: boolean;
}

export interface MemexExport {
  memories: MemoryItem[];
  edges: Edge[];
  intents: Intent[];
  tasks: Task[];
}

export function exportSlice(
  memState: GraphState,
  intentState: IntentState,
  taskState: TaskState,
  opts: ExportOptions,
): MemexExport {
  const memoryIds = new Set<string>(opts.memory_ids ?? []);
  const intentIds = new Set<string>(opts.intent_ids ?? []);
  const taskIds = new Set<string>(opts.task_ids ?? []);
  const edgeIds = new Set<string>();

  // walk parents up-graph
  if (opts.include_parents) {
    const queue = [...memoryIds];
    while (queue.length > 0) {
      const id = queue.pop()!;
      const item = memState.items.get(id);
      if (item?.parents) {
        for (const pid of item.parents) {
          if (!memoryIds.has(pid)) {
            memoryIds.add(pid);
            queue.push(pid);
          }
        }
      }
    }
  }

  // walk children down-graph. Start from the requested anchors, not the set
  // the parent walk expanded: otherwise every descendant of every ancestor
  // (siblings, cousins, ...) would be pulled in. The children index is built
  // once so the walk is O(items + visited) rather than O(visited x items).
  if (opts.include_children) {
    const childrenIndex = buildChildrenIndex(memState);
    const queue = [...new Set(opts.memory_ids ?? [])];
    while (queue.length > 0) {
      const id = queue.pop()!;
      const children = childrenIndex.get(id) ?? [];
      for (const child of children) {
        if (!memoryIds.has(child.id)) {
          memoryIds.add(child.id);
          queue.push(child.id);
        }
      }
    }
  }

  // walk aliases (both directions). The endpoint -> active ALIAS edges index
  // is built once instead of rescanning every edge per visited node.
  if (opts.include_aliases) {
    const aliasEdgesByEndpoint = new Map<string, Edge[]>();
    for (const edge of memState.edges.values()) {
      if (edge.kind !== "ALIAS" || !edge.active) continue;
      for (const endpoint of edge.from === edge.to
        ? [edge.from]
        : [edge.from, edge.to]) {
        let list = aliasEdgesByEndpoint.get(endpoint);
        if (!list) aliasEdgesByEndpoint.set(endpoint, (list = []));
        list.push(edge);
      }
    }
    const queue = [...memoryIds];
    const visited = new Set<string>();
    while (queue.length > 0) {
      const id = queue.pop()!;
      if (visited.has(id)) continue;
      visited.add(id);
      for (const edge of aliasEdgesByEndpoint.get(id) ?? []) {
        edgeIds.add(edge.edge_id);
        const other = edge.from === id ? edge.to : edge.from;
        if (!memoryIds.has(other)) {
          memoryIds.add(other);
          queue.push(other);
        }
      }
    }
  }

  // collect edges between included memories
  for (const edge of memState.edges.values()) {
    if (memoryIds.has(edge.from) && memoryIds.has(edge.to)) {
      edgeIds.add(edge.edge_id);
    }
  }

  // walk related intents
  if (opts.include_related_intents) {
    for (const intent of intentState.intents.values()) {
      if (intent.root_memory_ids) {
        for (const mid of intent.root_memory_ids) {
          if (memoryIds.has(mid)) {
            intentIds.add(intent.id);
            break;
          }
        }
      }
    }
    // also check memory items for linked intent
    for (const mid of memoryIds) {
      const item = memState.items.get(mid);
      if (item?.intent_id) intentIds.add(item.intent_id);
    }
  }

  // walk related tasks
  if (opts.include_related_tasks) {
    for (const task of taskState.tasks.values()) {
      if (intentIds.has(task.intent_id)) {
        taskIds.add(task.id);
        continue;
      }
      const inputMatch = task.input_memory_ids?.some((id) => memoryIds.has(id));
      const outputMatch = task.output_memory_ids?.some((id) =>
        memoryIds.has(id),
      );
      if (inputMatch || outputMatch) {
        taskIds.add(task.id);
      }
    }
    // also check memory items for linked task
    for (const mid of memoryIds) {
      const item = memState.items.get(mid);
      if (item?.task_id) taskIds.add(item.task_id);
    }
  }

  // collect entities
  const memories: MemoryItem[] = [];
  for (const id of memoryIds) {
    const item = memState.items.get(id);
    if (item) memories.push(item);
  }

  const edges: Edge[] = [];
  for (const id of edgeIds) {
    const edge = memState.edges.get(id);
    if (edge) edges.push(edge);
  }

  const intents: Intent[] = [];
  for (const id of intentIds) {
    const intent = intentState.intents.get(id);
    if (intent) intents.push(intent);
  }

  const tasks: Task[] = [];
  for (const id of taskIds) {
    const task = taskState.tasks.get(id);
    if (task) tasks.push(task);
  }

  return { memories, edges, intents, tasks };
}

// ---------------------------------------------------------------------------
// Import
// ---------------------------------------------------------------------------

export interface ImportOptions {
  skipExistingIds?: boolean; // default true
  shallowCompareExisting?: boolean; // default false
  reIdOnDifference?: boolean; // default false
}

export interface ImportReport {
  created: {
    memories: string[];
    intents: string[];
    tasks: string[];
    edges: string[];
  };
  updated: {
    memories: string[];
    intents: string[];
    tasks: string[];
    edges: string[];
  };
  skipped: {
    memories: string[];
    intents: string[];
    tasks: string[];
    edges: string[];
  };
  conflicts: {
    memories: string[];
    intents: string[];
    tasks: string[];
    edges: string[];
  };
}

function deepValueEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  const aIsArr = Array.isArray(a);
  const bIsArr = Array.isArray(b);
  if (aIsArr !== bIsArr) return false;
  if (aIsArr && bIsArr) {
    const arrA = a as unknown[];
    const arrB = b as unknown[];
    if (arrA.length !== arrB.length) return false;
    for (let i = 0; i < arrA.length; i++) {
      if (!deepValueEqual(arrA[i], arrB[i])) return false;
    }
    return true;
  }
  if (
    typeof a === "object" &&
    a !== null &&
    typeof b === "object" &&
    b !== null
  ) {
    return shallowEqual(
      a as Record<string, unknown>,
      b as Record<string, unknown>,
    );
  }
  return false;
}

function shallowEqual(
  a: Record<string, unknown>,
  b: Record<string, unknown>,
): boolean {
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    if (!deepValueEqual(a[key], b[key])) return false;
  }
  return true;
}

/**
 * A slice may list the same id more than once. Only the first copy is
 * imported; later copies are reported as skipped when identical to the first
 * and as conflicts when they differ. Returns true when `id` was already seen.
 */
function isRepeatInSlice<T>(
  seen: Map<string, T>,
  id: string,
  entity: T,
  skipped: string[],
  conflicts: string[],
): boolean {
  const first = seen.get(id);
  if (first === undefined) {
    seen.set(id, entity);
    return false;
  }
  if (shallowEqual(first as any, entity as any)) skipped.push(id);
  else conflicts.push(id);
  return true;
}

function rewriteId(id: string, idMap: Map<string, string>): string {
  return idMap.get(id) ?? id;
}

function rewriteIds(
  ids: string[] | undefined,
  idMap: Map<string, string>,
): string[] | undefined {
  if (!ids) return ids;
  return ids.map((id) => rewriteId(id, idMap));
}

export function importSlice(
  memState: GraphState,
  intentState: IntentState,
  taskState: TaskState,
  slice: MemexExport,
  opts?: ImportOptions,
): {
  memState: GraphState;
  intentState: IntentState;
  taskState: TaskState;
  report: ImportReport;
} {
  const skipExisting = opts?.skipExistingIds ?? true;
  const shallowCompare = opts?.shallowCompareExisting ?? false;
  const doReId = opts?.reIdOnDifference ?? false;

  const report: ImportReport = {
    created: { memories: [], intents: [], tasks: [], edges: [] },
    updated: { memories: [], intents: [], tasks: [], edges: [] },
    skipped: { memories: [], intents: [], tasks: [], edges: [] },
    conflicts: { memories: [], intents: [], tasks: [], edges: [] },
  };

  // id remapping (only used when reIdOnDifference = true)
  const memIdMap = new Map<string, string>();
  const intentIdMap = new Map<string, string>();
  const taskIdMap = new Map<string, string>();

  // track all known ids for collision-free re-id generation
  const allMemIds = new Set(memState.items.keys());
  const allIntentIds = new Set(intentState.intents.keys());
  const allTaskIds = new Set(taskState.tasks.keys());

  // Memory items/edges are imported into one pair of working maps, mutated in
  // place. Cloning the whole graph per created/updated entity (as the immutable
  // applyCommand does) would make importing M entities O(M^2). Intents and
  // tasks stay on the immutable reducers — a slice carries far fewer of them,
  // so their per-command clone is not a hot path.
  const items = new Map(memState.items);
  const edges = new Map(memState.edges);
  let currentIntent = intentState;
  let currentTask = taskState;

  // --- memory re-id pre-pass ---
  // Populate memIdMap BEFORE any memory is processed so that cross-references
  // (e.g. parents) see the final ids regardless of slice ordering. Otherwise
  // a child listed before its parent would keep the original (colliding)
  // parent id because the map isn't yet populated when the child is processed.
  if (skipExisting && shallowCompare && doReId) {
    for (const item of slice.memories) {
      if (memIdMap.has(item.id)) continue; // repeated id: first copy wins
      const existing = memState.items.get(item.id);
      if (existing && !shallowEqual(existing as any, item as any)) {
        const newId = reIdFor(item.id, allMemIds, item.created_at);
        allMemIds.add(newId);
        memIdMap.set(item.id, newId);
      }
    }
  }

  // --- import memories ---
  const seenMems = new Map<string, MemoryItem>();
  for (const item of slice.memories) {
    if (
      isRepeatInSlice(
        seenMems,
        item.id,
        item,
        report.skipped.memories,
        report.conflicts.memories,
      )
    )
      continue;
    const existing = items.get(item.id);
    if (existing) {
      if (skipExisting) {
        if (shallowCompare && !shallowEqual(existing as any, item as any)) {
          if (doReId) {
            const newId = memIdMap.get(item.id)!;
            const remapped: MemoryItem = {
              ...item,
              id: newId,
              parents: rewriteIds(item.parents, memIdMap),
            };
            applyCommandInPlace(items, edges, {
              type: "memory.create",
              item: remapped,
            });
            report.created.memories.push(newId);
          } else {
            report.conflicts.memories.push(item.id);
          }
        } else {
          report.skipped.memories.push(item.id);
        }
        continue;
      }
      // skipExisting is false — the incoming copy replaces the existing item.
      // A memory.update would merge, keeping content/meta keys and optional
      // fields the incoming copy no longer has.
      const replacement: MemoryItem = {
        ...item,
        parents: rewriteIds(item.parents, memIdMap),
      };
      validateItemScores(replacement);
      items.set(item.id, replacement);
      report.updated.memories.push(item.id);
      continue;
    }
    // no collision — create
    const remapped: MemoryItem = {
      ...item,
      parents: rewriteIds(item.parents, memIdMap),
    };
    applyCommandInPlace(items, edges, {
      type: "memory.create",
      item: remapped,
    });
    report.created.memories.push(item.id);
  }

  // track all known edge ids for collision-free re-id generation
  const allEdgeIds = new Set(edges.keys());

  // --- import edges ---
  const seenEdges = new Map<string, Edge>();
  for (const edge of slice.edges) {
    if (
      isRepeatInSlice(
        seenEdges,
        edge.edge_id,
        edge,
        report.skipped.edges,
        report.conflicts.edges,
      )
    )
      continue;
    const existing = edges.get(edge.edge_id);
    if (existing) {
      if (skipExisting) {
        if (shallowCompare && !shallowEqual(existing as any, edge as any)) {
          if (doReId) {
            const newId = reIdFor(edge.edge_id, allEdgeIds, undefined, true);
            allEdgeIds.add(newId);
            const remapped: Edge = {
              ...edge,
              edge_id: newId,
              from: rewriteId(edge.from, memIdMap),
              to: rewriteId(edge.to, memIdMap),
            };
            applyCommandInPlace(items, edges, {
              type: "edge.create",
              edge: remapped,
            });
            report.created.edges.push(newId);
          } else {
            report.conflicts.edges.push(edge.edge_id);
          }
        } else if (memIdMap.has(edge.from) || memIdMap.has(edge.to)) {
          // The destination already holds this exact edge, but it connects
          // the destination's items. An endpoint of the slice's copy was
          // re-id'd, so the re-id'd item needs its own copy of the edge.
          const newId = reIdFor(edge.edge_id, allEdgeIds, undefined, true);
          allEdgeIds.add(newId);
          applyCommandInPlace(items, edges, {
            type: "edge.create",
            edge: {
              ...edge,
              edge_id: newId,
              from: rewriteId(edge.from, memIdMap),
              to: rewriteId(edge.to, memIdMap),
            },
          });
          report.created.edges.push(newId);
        } else {
          report.skipped.edges.push(edge.edge_id);
        }
        continue;
      }
      // skipExisting is false — the incoming copy replaces the existing edge.
      const replacement: Edge = {
        ...edge,
        from: rewriteId(edge.from, memIdMap),
        to: rewriteId(edge.to, memIdMap),
      };
      validateEdgeScores(replacement);
      edges.set(edge.edge_id, replacement);
      report.updated.edges.push(edge.edge_id);
      continue;
    }
    // no collision — create
    const remapped: Edge = {
      ...edge,
      from: rewriteId(edge.from, memIdMap),
      to: rewriteId(edge.to, memIdMap),
    };
    applyCommandInPlace(items, edges, {
      type: "edge.create",
      edge: remapped,
    });
    report.created.edges.push(edge.edge_id);
  }

  // --- intent re-id pre-pass ---
  // Same rationale as the memory pre-pass: populate intentIdMap so that
  // intent.parent_id references remap correctly regardless of slice ordering.
  if (skipExisting && shallowCompare && doReId) {
    for (const intent of slice.intents) {
      if (intentIdMap.has(intent.id)) continue; // repeated id: first copy wins
      const existing = currentIntent.intents.get(intent.id);
      if (existing && !shallowEqual(existing as any, intent as any)) {
        const newId = reIdFor(intent.id, allIntentIds, undefined, true);
        allIntentIds.add(newId);
        intentIdMap.set(intent.id, newId);
      }
    }
  }

  // --- import intents ---
  const seenIntents = new Map<string, Intent>();
  for (const intent of slice.intents) {
    if (
      isRepeatInSlice(
        seenIntents,
        intent.id,
        intent,
        report.skipped.intents,
        report.conflicts.intents,
      )
    )
      continue;
    const existing = currentIntent.intents.get(intent.id);
    if (existing) {
      if (skipExisting) {
        if (shallowCompare && !shallowEqual(existing as any, intent as any)) {
          if (doReId) {
            const newId = intentIdMap.get(intent.id)!;
            const remapped: Intent = {
              ...intent,
              id: newId,
              parent_id: intent.parent_id
                ? rewriteId(intent.parent_id, intentIdMap)
                : undefined,
              root_memory_ids: rewriteIds(intent.root_memory_ids, memIdMap),
            };
            const result = applyIntentCommand(currentIntent, {
              type: "intent.create",
              intent: remapped,
            });
            currentIntent = result.state;
            report.created.intents.push(newId);
          } else {
            report.conflicts.intents.push(intent.id);
          }
        } else {
          report.skipped.intents.push(intent.id);
        }
        continue;
      }
      // skipExisting is false — the incoming copy replaces the existing
      // intent. intent.update would merge and could never clear parent_id.
      const replacement: Intent = { ...intent };
      if (intent.parent_id) {
        replacement.parent_id = rewriteId(intent.parent_id, intentIdMap);
      }
      if (intent.root_memory_ids) {
        replacement.root_memory_ids = rewriteIds(
          intent.root_memory_ids,
          memIdMap,
        );
      }
      const intents = new Map(currentIntent.intents);
      intents.set(intent.id, replacement);
      currentIntent = { ...currentIntent, intents };
      report.updated.intents.push(intent.id);
      continue;
    }
    const remapped: Intent = {
      ...intent,
      parent_id: intent.parent_id
        ? rewriteId(intent.parent_id, intentIdMap)
        : undefined,
      root_memory_ids: rewriteIds(intent.root_memory_ids, memIdMap),
    };
    const result = applyIntentCommand(currentIntent, {
      type: "intent.create",
      intent: remapped,
    });
    currentIntent = result.state;
    report.created.intents.push(intent.id);
  }

  // --- task re-id pre-pass ---
  // Same rationale as above: populate taskIdMap so task.parent_id references
  // remap correctly regardless of slice ordering.
  if (skipExisting && shallowCompare && doReId) {
    for (const task of slice.tasks) {
      if (taskIdMap.has(task.id)) continue; // repeated id: first copy wins
      const existing = currentTask.tasks.get(task.id);
      if (existing && !shallowEqual(existing as any, task as any)) {
        const newId = reIdFor(task.id, allTaskIds, undefined, true);
        allTaskIds.add(newId);
        taskIdMap.set(task.id, newId);
      }
    }
  }

  // --- import tasks ---
  const seenTasks = new Map<string, Task>();
  for (const task of slice.tasks) {
    if (
      isRepeatInSlice(
        seenTasks,
        task.id,
        task,
        report.skipped.tasks,
        report.conflicts.tasks,
      )
    )
      continue;
    const existing = currentTask.tasks.get(task.id);
    if (existing) {
      if (skipExisting) {
        if (shallowCompare && !shallowEqual(existing as any, task as any)) {
          if (doReId) {
            const newId = taskIdMap.get(task.id)!;
            const remapped: Task = {
              ...task,
              id: newId,
              intent_id: rewriteId(task.intent_id, intentIdMap),
              parent_id: task.parent_id
                ? rewriteId(task.parent_id, taskIdMap)
                : undefined,
              input_memory_ids: rewriteIds(task.input_memory_ids, memIdMap),
              output_memory_ids: rewriteIds(task.output_memory_ids, memIdMap),
            };
            const result = applyTaskCommand(currentTask, {
              type: "task.create",
              task: remapped,
            });
            currentTask = result.state;
            report.created.tasks.push(newId);
          } else {
            report.conflicts.tasks.push(task.id);
          }
        } else {
          report.skipped.tasks.push(task.id);
        }
        continue;
      }
      // skipExisting is false — the incoming copy replaces the existing
      // task. task.update would merge and could never clear parent_id.
      const replacement: Task = {
        ...task,
        intent_id: rewriteId(task.intent_id, intentIdMap),
      };
      if (task.parent_id) {
        replacement.parent_id = rewriteId(task.parent_id, taskIdMap);
      }
      if (task.input_memory_ids) {
        replacement.input_memory_ids = rewriteIds(
          task.input_memory_ids,
          memIdMap,
        );
      }
      if (task.output_memory_ids) {
        replacement.output_memory_ids = rewriteIds(
          task.output_memory_ids,
          memIdMap,
        );
      }
      const tasks = new Map(currentTask.tasks);
      tasks.set(task.id, replacement);
      currentTask = { ...currentTask, tasks };
      report.updated.tasks.push(task.id);
      continue;
    }
    const remapped: Task = {
      ...task,
      intent_id: rewriteId(task.intent_id, intentIdMap),
      parent_id: task.parent_id
        ? rewriteId(task.parent_id, taskIdMap)
        : undefined,
      input_memory_ids: rewriteIds(task.input_memory_ids, memIdMap),
      output_memory_ids: rewriteIds(task.output_memory_ids, memIdMap),
    };
    const result = applyTaskCommand(currentTask, {
      type: "task.create",
      task: remapped,
    });
    currentTask = result.state;
    report.created.tasks.push(task.id);
  }

  // --- second pass: remap intent_id / task_id on imported memories ---
  if (intentIdMap.size > 0 || taskIdMap.size > 0) {
    const importedMemIds = [
      ...report.created.memories,
      ...report.updated.memories,
    ];
    for (const memId of importedMemIds) {
      const item = items.get(memId);
      if (!item) continue;
      const newIntentId = item.intent_id
        ? intentIdMap.get(item.intent_id)
        : undefined;
      const newTaskId = item.task_id ? taskIdMap.get(item.task_id) : undefined;
      if (newIntentId || newTaskId) {
        const partial: Partial<MemoryItem> = {};
        if (newIntentId) partial.intent_id = newIntentId;
        if (newTaskId) partial.task_id = newTaskId;
        applyCommandInPlace(items, edges, {
          type: "memory.update",
          item_id: memId,
          partial,
          author: "system:import",
        });
      }
    }
  }

  return {
    memState: { items, edges },
    intentState: currentIntent,
    taskState: currentTask,
    report,
  };
}
