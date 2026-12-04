import { describe, it, expect } from "vitest";
import {
  createTaskState,
  createTask,
  applyTaskCommand,
  InvalidTaskTransitionError,
} from "../src/task.js";
import type { TaskCommand, TaskState } from "../src/task.js";
import { createGraphState } from "../src/graph.js";
import { createMemoryItem } from "../src/helpers.js";
import { applyCommand } from "../src/reducer.js";
import { markContradiction } from "../src/integrity.js";
import {
  filterContradictions,
  getSupportTree,
  smartRetrieve,
} from "../src/retrieval.js";
import type {
  GraphState,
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
