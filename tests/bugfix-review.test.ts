import { describe, it, expect } from "vitest";
import {
  createTaskState,
  createTask,
  applyTaskCommand,
  InvalidTaskTransitionError,
} from "../src/task.js";
import type { TaskCommand, TaskState } from "../src/task.js";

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
