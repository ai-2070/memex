import { describe, it, expect } from "vitest";
import {
  createTaskState,
  createTask,
  applyTaskCommand,
  InvalidTaskTransitionError,
} from "../src/task.js";
import type { TaskCommand, TaskState } from "../src/task.js";
import { createGraphState } from "../src/graph.js";
import { createEdge, createMemoryItem } from "../src/helpers.js";
import { applyCommand } from "../src/reducer.js";
import { markContradiction } from "../src/integrity.js";
import { extractTimestamp, getScoredItems } from "../src/query.js";
import { replayCommands } from "../src/replay.js";
import {
  applyIntentCommand,
  createIntent,
  createIntentState,
} from "../src/intent.js";
import { exportSlice, importSlice } from "../src/transplant.js";
import type { MemexExport } from "../src/transplant.js";
import { getAliasGroup, markAlias } from "../src/integrity.js";
import { UUID } from "uuidv7";
import {
  filterContradictions,
  getSupportTree,
  smartRetrieve,
} from "../src/retrieval.js";
import type {
  Edge,
  GraphState,
  MemoryCommand,
  MemoryItem,
  ScoredItem,
  SupportNode,
} from "../src/index.js";

const mkItem = (id: string, overrides: Partial<MemoryItem> = {}): MemoryItem =>
  createMemoryItem({
    id,
    scope: "test",
    kind: "observation",
    content: {},
    author: "agent:a",
    source_kind: "observed",
    authority: 0.5,
    ...overrides,
  });

const stateWith = (items: MemoryItem[]): GraphState => {
  let state = createGraphState();
  for (const item of items) {
    state = applyCommand(state, { type: "memory.create", item }).state;
  }
  return state;
};

const scoredOf = (items: MemoryItem[], scores: number[]): ScoredItem[] =>
  items.map((item, i) => ({ item, score: scores[i] }));

// ---------------------------------------------------------------------------
// Task lifecycle: retryable flag and stale error
// ---------------------------------------------------------------------------

describe("bugfix-review: task retryable / error lifecycle", () => {
  const run = (cmds: TaskCommand[]): TaskState => {
    let state = applyTaskCommand(createTaskState(), {
      type: "task.create",
      task: createTask({
        id: "t1",
        intent_id: "i1",
        action: "a",
        priority: 0.5,
      }),
    }).state;
    for (const cmd of cmds) state = applyTaskCommand(state, cmd).state;
    return state;
  };

  it("refuses to restart a task failed with retryable: false", () => {
    const state = run([
      { type: "task.start", task_id: "t1" },
      { type: "task.fail", task_id: "t1", error: "fatal", retryable: false },
    ]);
    expect(state.tasks.get("t1")!.retryable).toBe(false);
    expect(() =>
      applyTaskCommand(state, { type: "task.start", task_id: "t1" }),
    ).toThrow(InvalidTaskTransitionError);
  });

  it("allows restarting a task failed with retryable: true or unset", () => {
    for (const retryable of [true, undefined]) {
      const state = run([
        { type: "task.start", task_id: "t1" },
        { type: "task.fail", task_id: "t1", error: "flaky", retryable },
        { type: "task.start", task_id: "t1" },
      ]);
      const t = state.tasks.get("t1")!;
      expect(t.status).toBe("running");
      expect(t.attempt).toBe(2);
    }
  });

  it("a later retryable failure replaces an earlier flag", () => {
    const state = run([
      { type: "task.start", task_id: "t1" },
      { type: "task.fail", task_id: "t1", error: "x", retryable: true },
      { type: "task.start", task_id: "t1" },
      { type: "task.fail", task_id: "t1", error: "y" },
    ]);
    expect("retryable" in state.tasks.get("t1")!).toBe(false);
  });

  it("clears the previous error when a failed task is retried and completes", () => {
    const afterRestart = run([
      { type: "task.start", task_id: "t1" },
      { type: "task.fail", task_id: "t1", error: "timeout" },
      { type: "task.start", task_id: "t1" },
    ]);
    expect(afterRestart.tasks.get("t1")!.error).toBeUndefined();

    const done = applyTaskCommand(afterRestart, {
      type: "task.complete",
      task_id: "t1",
    }).state.tasks.get("t1")!;
    expect(done.status).toBe("completed");
    expect("error" in done).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Contradiction filtering
// ---------------------------------------------------------------------------

describe("bugfix-review: filterContradictions edge cases", () => {
  it("keeps an item whose only contradiction is a self-edge", () => {
    let state = stateWith([mkItem("a"), mkItem("b")]);
    state = markContradiction(state, "a", "a", "sys").state;

    const opts = { budget: 100, costFn: () => 1, weights: { authority: 1 } };
    const filtered = smartRetrieve(state, {
      ...opts,
      contradictions: "filter",
    }).map((s) => s.item.id);
    const surfaced = smartRetrieve(state, {
      ...opts,
      contradictions: "surface",
    }).map((s) => s.item.id);

    expect(filtered.sort()).toEqual(["a", "b"]);
    expect(filtered.sort()).toEqual(surfaced.sort());
  });

  it("collapses contradictions between negatively scored items", () => {
    const a = mkItem("a");
    const b = mkItem("b");
    let state = stateWith([a, b]);
    state = markContradiction(state, "a", "b", "sys").state;

    const result = filterContradictions(state, scoredOf([a, b], [-0.2, -0.8]));
    expect(result.map((s) => s.item.id)).toEqual(["a"]);
  });

  it("collapses contradictions under negative weights via smartRetrieve", () => {
    let state = stateWith([
      mkItem("a", { authority: 0.2 }),
      mkItem("b", { authority: 0.8 }),
    ]);
    state = markContradiction(state, "a", "b", "sys").state;

    const result = smartRetrieve(state, {
      budget: 100,
      costFn: () => 1,
      weights: { authority: -1 },
      contradictions: "filter",
    });
    expect(result.map((s) => s.item.id)).toEqual(["a"]);
  });
});

// ---------------------------------------------------------------------------
// Support tree
// ---------------------------------------------------------------------------

describe("bugfix-review: getSupportTree shared ancestors", () => {
  const ids = (node: SupportNode): unknown => ({
    id: node.item.id,
    parents: node.parents.map(ids),
  });

  it("keeps the full subtree of a shared ancestor on every branch", () => {
    const state = stateWith([
      mkItem("g"),
      mkItem("r", { parents: ["g"] }),
      mkItem("a", { parents: ["r"] }),
      mkItem("b", { parents: ["r"] }),
      mkItem("c", { parents: ["a", "b"] }),
    ]);
    const rSubtree = { id: "r", parents: [{ id: "g", parents: [] }] };
    expect(ids(getSupportTree(state, "c")!)).toEqual({
      id: "c",
      parents: [
        { id: "a", parents: [rSubtree] },
        { id: "b", parents: [rSubtree] },
      ],
    });
  });

  it("still terminates on cycles", () => {
    const state = stateWith([
      mkItem("x", { parents: ["y"] }),
      mkItem("y", { parents: ["x"] }),
    ]);
    expect(ids(getSupportTree(state, "x")!)).toEqual({
      id: "x",
      parents: [{ id: "y", parents: [{ id: "x", parents: [] }] }],
    });
  });
});

// ---------------------------------------------------------------------------
// Score validation, unknown commands, decay rate
// ---------------------------------------------------------------------------

describe("bugfix-review: score validation", () => {
  const base = {
    scope: "test",
    kind: "observation" as const,
    content: {},
    author: "agent:a",
    source_kind: "observed" as const,
    authority: 0.5,
  };

  it("createMemoryItem and createEdge reject NaN scores", () => {
    expect(() => createMemoryItem({ ...base, authority: NaN })).toThrow(
      RangeError,
    );
    expect(() => createMemoryItem({ ...base, importance: NaN })).toThrow(
      RangeError,
    );
    expect(() =>
      createEdge({
        from: "a",
        to: "b",
        kind: "SUPPORTS",
        author: "x",
        source_kind: "observed",
        authority: 0.5,
        weight: NaN,
      }),
    ).toThrow(RangeError);
  });

  it("applyCommand rejects out-of-range scores without mutating state", () => {
    const state = stateWith([mkItem("a"), mkItem("b")]);
    const withEdge = applyCommand(state, {
      type: "edge.create",
      edge: createEdge({
        edge_id: "e1",
        from: "a",
        to: "b",
        kind: "SUPPORTS",
        author: "x",
        source_kind: "observed",
        authority: 0.5,
      }),
    }).state;

    const bad: MemoryCommand[] = [
      {
        type: "memory.create",
        item: { ...mkItem("c"), authority: 5 },
      },
      {
        type: "memory.update",
        item_id: "a",
        partial: { authority: 5 },
        author: "x",
      },
      {
        type: "memory.update",
        item_id: "a",
        partial: { conviction: NaN },
        author: "x",
      },
      {
        type: "edge.create",
        edge: { ...withEdge.edges.get("e1")!, edge_id: "e2", weight: -1 },
      },
      {
        type: "edge.update",
        edge_id: "e1",
        partial: { authority: 2 },
        author: "x",
      },
    ];
    for (const cmd of bad) {
      expect(() => applyCommand(withEdge, cmd)).toThrow(RangeError);
    }
    expect(withEdge.items.get("a")!.authority).toBe(0.5);
    expect(withEdge.items.has("c")).toBe(false);
    expect(withEdge.edges.has("e2")).toBe(false);
  });
});

describe("bugfix-review: unknown command types", () => {
  it("applyCommand throws a descriptive error", () => {
    expect(() =>
      applyCommand(createGraphState(), {
        type: "bogus",
      } as unknown as MemoryCommand),
    ).toThrow(/Unknown memory command type: "bogus"/);
  });

  it("replay reports the real reason for a foreign command", () => {
    const { skipped, state } = replayCommands([
      { type: "memory.create", item: mkItem("a") },
      { type: "intent.create" } as unknown as MemoryCommand,
    ]);
    expect(state.items.has("a")).toBe(true);
    expect(skipped).toHaveLength(1);
    expect(skipped[0].error.message).toMatch(/Unknown memory command type/);
  });

  it("intent and task reducers throw on unknown types", () => {
    expect(() =>
      applyIntentCommand(createIntentState(), {
        type: "bogus",
      } as never),
    ).toThrow(/Unknown intent command type/);
    expect(() =>
      applyTaskCommand(createTaskState(), { type: "bogus" } as never),
    ).toThrow(/Unknown task command type/);
  });
});

describe("bugfix-review: decay rate validation", () => {
  it("rejects a decay rate outside [0, 1] instead of producing NaN", () => {
    const old = Date.now() - 10 * 86_400_000;
    const state = stateWith([mkItem("a", { created_at: old })]);
    for (const rate of [1.5, -0.1, NaN]) {
      expect(() =>
        getScoredItems(state, {
          authority: 1,
          decay: { rate, interval: "day", type: "exponential" },
        }),
      ).toThrow(RangeError);
    }
  });
});

// ---------------------------------------------------------------------------
// Transplant: export / import
// ---------------------------------------------------------------------------

const mkEdge = (edge_id: string, from: string, to: string): Edge => ({
  edge_id,
  from,
  to,
  kind: "SUPPORTS",
  author: "sys",
  source_kind: "derived_deterministic",
  authority: 0.8,
  active: true,
});

const mkIntent = (id: string, parent_id?: string) =>
  createIntent({ id, label: id, priority: 0.5, owner: "user:a", parent_id });

const emptySlice = (): MemexExport => ({
  memories: [],
  edges: [],
  intents: [],
  tasks: [],
});

const reIdOpts = { shallowCompareExisting: true, reIdOnDifference: true };

describe("bugfix-review: exportSlice walks", () => {
  it("include_parents + include_children returns lineage, not siblings", () => {
    const state = stateWith([
      mkItem("root"),
      mkItem("x", { parents: ["root"] }),
      mkItem("y1", { parents: ["root"] }),
      mkItem("y2", { parents: ["root"] }),
      mkItem("xc", { parents: ["x"] }),
    ]);
    const slice = exportSlice(state, createIntentState(), createTaskState(), {
      memory_ids: ["x"],
      include_parents: true,
      include_children: true,
    });
    expect(slice.memories.map((m) => m.id).sort()).toEqual(["root", "x", "xc"]);
  });

  it("include_aliases still follows ALIAS edges in both directions", () => {
    let state = stateWith([mkItem("a"), mkItem("b"), mkItem("c")]);
    state = markAlias(state, "a", "b", "sys").state;
    state = applyCommand(state, {
      type: "edge.create",
      edge: { ...mkEdge("e-cb", "c", "b"), kind: "ALIAS" },
    }).state;
    const slice = exportSlice(state, createIntentState(), createTaskState(), {
      memory_ids: ["a"],
      include_aliases: true,
    });
    expect(slice.memories.map((m) => m.id).sort()).toEqual(["a", "b", "c"]);
    expect(
      getAliasGroup(state, "a")
        .map((m) => m.id)
        .sort(),
    ).toEqual(["a", "b"]);
  });
});

describe("bugfix-review: importSlice re-id", () => {
  it("re-ids intents and edges with non-UUIDv7 ids instead of throwing", () => {
    const mem = applyCommand(stateWith([mkItem("a"), mkItem("b")]), {
      type: "edge.create",
      edge: mkEdge("e1", "a", "b"),
    }).state;
    const intents = applyIntentCommand(createIntentState(), {
      type: "intent.create",
      intent: mkIntent("intent-1"),
    }).state;

    const slice = {
      ...emptySlice(),
      edges: [{ ...mkEdge("e1", "a", "b"), weight: 0.3 }],
      intents: [{ ...mkIntent("intent-1"), label: "different" }],
    };
    const { report, intentState, memState } = importSlice(
      mem,
      intents,
      createTaskState(),
      slice,
      reIdOpts,
    );
    expect(report.created.intents).toHaveLength(1);
    expect(report.created.edges).toHaveLength(1);
    expect(intentState.intents.get(report.created.intents[0])!.label).toBe(
      "different",
    );
    expect(memState.edges.get(report.created.edges[0])!.weight).toBe(0.3);
  });

  it("re-id produces a valid UUIDv7 from a fractional created_at", () => {
    const createdAt = 1700000000000.5;
    const mem = stateWith([mkItem("custom", { created_at: createdAt })]);
    const slice = {
      ...emptySlice(),
      memories: [mkItem("custom", { created_at: createdAt, authority: 0.1 })],
    };
    const { report } = importSlice(
      mem,
      createIntentState(),
      createTaskState(),
      slice,
      reIdOpts,
    );
    const newId = report.created.memories[0];
    expect(() => UUID.parse(newId)).not.toThrow();
    expect(extractTimestamp(newId)).toBe(1700000000001);
  });

  it("a repeated id inside one slice never creates an undefined key", () => {
    const slice = {
      ...emptySlice(),
      memories: [
        mkItem("m1", { content: { a: 1 } }),
        mkItem("m1", { content: { a: 2 } }),
      ],
      intents: [mkIntent("i1"), { ...mkIntent("i1"), label: "other" }],
      tasks: [
        createTask({ id: "t1", intent_id: "i1", action: "x", priority: 0.5 }),
        createTask({ id: "t1", intent_id: "i1", action: "y", priority: 0.5 }),
      ],
    };
    const { memState, intentState, taskState, report } = importSlice(
      createGraphState(),
      createIntentState(),
      createTaskState(),
      slice,
      reIdOpts,
    );
    expect([...memState.items.keys()]).toEqual(["m1"]);
    expect(memState.items.get("m1")!.content).toEqual({ a: 1 });
    expect([...intentState.intents.keys()]).toEqual(["i1"]);
    expect([...taskState.tasks.keys()]).toEqual(["t1"]);
    expect(report.created.memories).toEqual(["m1"]);
    expect(report.conflicts.memories).toEqual(["m1"]);
    expect(report.conflicts.intents).toEqual(["i1"]);
    expect(report.conflicts.tasks).toEqual(["t1"]);
  });

  it("a re-id'd memory keeps edges that already exist identically", () => {
    const m1 = mkItem("m1", { authority: 0.9 });
    const m2 = mkItem("m2");
    const e1 = mkEdge("e1", "m1", "m2");
    const mem = applyCommand(stateWith([m1, m2]), {
      type: "edge.create",
      edge: e1,
    }).state;

    const slice = {
      ...emptySlice(),
      memories: [{ ...m1, authority: 0.1 }, m2],
      edges: [e1],
    };
    const { memState, report } = importSlice(
      mem,
      createIntentState(),
      createTaskState(),
      slice,
      reIdOpts,
    );
    const newM1 = report.created.memories[0];
    expect(newM1).not.toBe("m1");
    const newEdges = [...memState.edges.values()].filter(
      (e) => e.from === newM1,
    );
    expect(newEdges).toHaveLength(1);
    expect(newEdges[0].to).toBe("m2");
    // the destination's own edge is untouched
    expect(memState.edges.get("e1")).toEqual(e1);
  });
});

describe("bugfix-review: importSlice overwrite replaces", () => {
  it("skipExistingIds: false replaces memories, edges, intents and tasks", () => {
    const mem = applyCommand(
      stateWith([
        mkItem("m1", { content: { a: 1, stale: true }, importance: 0.9 }),
        mkItem("m2"),
      ]),
      { type: "edge.create", edge: { ...mkEdge("e1", "m1", "m2"), weight: 1 } },
    ).state;
    let intents = createIntentState();
    for (const intent of [mkIntent("p"), mkIntent("i1", "p")]) {
      intents = applyIntentCommand(intents, {
        type: "intent.create",
        intent,
      }).state;
    }
    let tasks = createTaskState();
    for (const task of [
      createTask({ id: "tp", intent_id: "i1", action: "x", priority: 0.5 }),
      createTask({
        id: "t1",
        intent_id: "i1",
        action: "x",
        priority: 0.5,
        parent_id: "tp",
      }),
    ]) {
      tasks = applyTaskCommand(tasks, { type: "task.create", task }).state;
    }

    const slice = {
      memories: [mkItem("m1", { content: { a: 2 } })],
      edges: [mkEdge("e1", "m1", "m2")],
      intents: [mkIntent("i1")],
      tasks: [
        createTask({ id: "t1", intent_id: "i1", action: "x", priority: 0.5 }),
      ],
    };
    const result = importSlice(mem, intents, tasks, slice, {
      skipExistingIds: false,
    });

    const m1 = result.memState.items.get("m1")!;
    expect(m1.content).toEqual({ a: 2 });
    expect(m1.importance).toBeUndefined();
    expect(result.memState.edges.get("e1")!.weight).toBeUndefined();
    expect(result.intentState.intents.get("i1")!.parent_id).toBeUndefined();
    expect(result.taskState.tasks.get("t1")!.parent_id).toBeUndefined();
    expect(result.report.updated).toEqual({
      memories: ["m1"],
      edges: ["e1"],
      intents: ["i1"],
      tasks: ["t1"],
    });
  });

  it("skipExistingIds: false still rejects out-of-range scores", () => {
    const mem = stateWith([mkItem("m1")]);
    expect(() =>
      importSlice(
        mem,
        createIntentState(),
        createTaskState(),
        { ...emptySlice(), memories: [{ ...mkItem("m1"), authority: 3 }] },
        { skipExistingIds: false },
      ),
    ).toThrow(RangeError);
  });
});
