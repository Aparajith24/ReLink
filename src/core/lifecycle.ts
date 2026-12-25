import type { RunState, StateTransition } from "./types.js";

const ALLOWED_TRANSITIONS: Record<RunState, readonly RunState[]> = {
  created: ["validating", "cancelled"],
  validating: ["preparing", "failed", "cancelled"],
  preparing: ["verifying", "failed", "cancelled"],
  verifying: ["analyzing", "failed", "cancelled"],
  analyzing: ["completed", "failed", "cancelled"],
  completed: [],
  failed: [],
  cancelled: [],
};

export class InvalidStateTransitionError extends Error {
  constructor(from: RunState, to: RunState) {
    super(`invalid run state transition: ${from} -> ${to}`);
    this.name = "InvalidStateTransitionError";
  }
}

export class RunStateMachine {
  private current: RunState = "created";
  private readonly history: StateTransition[] = [];

  get state(): RunState {
    return this.current;
  }

  get transitions(): StateTransition[] {
    return this.history.map((entry) => ({ ...entry }));
  }

  transition(to: RunState, note?: string): void {
    const allowed = ALLOWED_TRANSITIONS[this.current];
    if (!allowed.includes(to)) {
      throw new InvalidStateTransitionError(this.current, to);
    }
    this.history.push({
      from: this.current,
      to,
      at: new Date().toISOString(),
      ...(note ? { note } : {}),
    });
    this.current = to;
  }

  fail(error: unknown): void {
    if (this.current === "completed" || this.current === "failed" || this.current === "cancelled") {
      return;
    }
    this.transition("failed", error instanceof Error ? error.message : String(error));
  }
}
