/**
 * Authoritative schema definition for each workspace's `unfinished-goals.yaml`.
 *
 * Design choices:
 * - Keep the structure strict enough that the agent does not need to guess.
 * - Keep the relationship model simple: every goal relationship is expressed only with `depends_on`.
 * - Keep the active target explicit with `current_goal_id`.
 * - Make completion auditable through `success_criteria` and `evidence`.
 *
 * Relationship model:
 * - If a large goal is decomposed into smaller goals, the large goal simply `depends_on` those smaller goals.
 * - There is no separate parent/child field.
 * - Dependencies are intended to form a DAG.
 *
 * Top-level shape:
 * {
 *   version: 2,
 *   current_goal_id: string | null,
 *   goals: Goal[],
 *   rules: {
 *     cleanup_completed_after_days: number,
 *     max_auto_continues_per_user_turn: number,
 *     stop_when_assistant_needs_user_input: boolean,
 *   }
 * }
 *
 * Goal rules:
 * - Every goal must contain: id, title, project_folder, summary, status,
 *   depends_on, success_criteria.
 * - `active` goals must include `next_step`.
 * - `blocked` goals must include `blocked_on`.
 * - `completed` goals must include `completed_at` and every success criterion
 *   must contain non-empty evidence.
 *
 * Success criterion rules:
 * - Every criterion must contain: id, description, evidence.
 * - For unfinished goals, evidence may be empty.
 * - For completed goals, evidence must be non-empty.
 *
 * current_goal_id rules:
 * - If any goal is unfinished, current_goal_id must be set.
 * - It must reference an existing goal.
 * - It may not point to a completed goal.
 *
 * Plugin consumption model:
 * - The plugin treats current_goal_id as the root goal.
 * - It follows unresolved depends_on chains to find the most actionable
 *   unresolved dependency-chain tip.
 * - That tip becomes the actionable goal.
 */

export type GoalStatus = "active" | "pending" | "blocked" | "completed";

export type SuccessCriterion = {
  id: string;
  description: string;
  evidence: string[];
};

export type Goal = {
  id: string;
  title: string;
  project_folder: string;
  summary: string;
  status: GoalStatus;
  next_step?: string;
  depends_on: string[];
  success_criteria: SuccessCriterion[];
  notes?: string;
  blocked_on?: string;
  completed_at?: string;
};

export type Rules = {
  cleanup_completed_after_days: number;
  max_auto_continues_per_user_turn: number;
  stop_when_assistant_needs_user_input: boolean;
};

export type TrackerDoc = {
  version: 2;
  current_goal_id: string | null;
  goals: Goal[];
  rules: Rules;
};

function asString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function asOptionalString(value: unknown): string | undefined {
  const text = asString(value);
  return text || undefined;
}

function normalizeGoalStatus(value: unknown, label: string): GoalStatus {
  const status = asString(value);
  if (status === "active" || status === "pending" || status === "blocked" || status === "completed") {
    return status;
  }
  throw new Error(`${label}.status must be one of: active, pending, blocked, completed`);
}

function normalizeSuccessCriterion(value: unknown, label: string): SuccessCriterion {
  if (!value || typeof value !== "object") throw new Error(`${label} must be an object`);
  const obj = value as Record<string, unknown>;
  const id = asString(obj.id);
  const description = asString(obj.description);
  if (!id) throw new Error(`${label}.id must be a non-empty string`);
  if (!description) throw new Error(`${label}.description must be a non-empty string`);
  if (!Array.isArray(obj.evidence)) throw new Error(`${label}.evidence must be an array`);
  const evidence = obj.evidence.map((item, index) => {
    const text = asString(item);
    if (!text) throw new Error(`${label}.evidence[${index}] must be a non-empty string`);
    return text;
  });
  return { id, description, evidence };
}

function normalizeGoal(value: unknown, label: string): Goal {
  if (!value || typeof value !== "object") throw new Error(`${label} must be an object`);
  const obj = value as Record<string, unknown>;
  const id = asString(obj.id);
  const title = asString(obj.title);
  const project_folder = asString(obj.project_folder);
  const summary = asString(obj.summary);
  const status = normalizeGoalStatus(obj.status, label);
  const next_step = asOptionalString(obj.next_step);
  const blocked_on = asOptionalString(obj.blocked_on);
  const completed_at = asOptionalString(obj.completed_at);

  if (!id) throw new Error(`${label}.id must be a non-empty string`);
  if (!title) throw new Error(`${label}.title must be a non-empty string`);
  if (!project_folder) throw new Error(`${label}.project_folder must be a non-empty string`);
  if (!summary) throw new Error(`${label}.summary must be a non-empty string`);
  if (!Array.isArray(obj.depends_on)) throw new Error(`${label}.depends_on must be an array`);
  const depends_on = obj.depends_on.map((item, index) => {
    const text = asString(item);
    if (!text) throw new Error(`${label}.depends_on[${index}] must be a non-empty string`);
    return text;
  });
  if (!Array.isArray(obj.success_criteria) || obj.success_criteria.length === 0) {
    throw new Error(`${label}.success_criteria must be a non-empty array`);
  }
  const success_criteria = obj.success_criteria.map((item, index) => normalizeSuccessCriterion(item, `${label}.success_criteria[${index}]`));

  if (status === "active" && !next_step) throw new Error(`${label}.next_step must be set when status=active`);
  if (status === "blocked" && !blocked_on) throw new Error(`${label}.blocked_on must be set when status=blocked`);
  if (status === "completed") {
    if (!completed_at) throw new Error(`${label}.completed_at must be set when status=completed`);
    for (const criterion of success_criteria) {
      if (criterion.evidence.length === 0) {
        throw new Error(`${label}.success_criteria must all contain evidence when status=completed`);
      }
    }
  }
  if (status !== "completed" && completed_at) {
    throw new Error(`${label}.completed_at must be absent unless status=completed`);
  }

  return {
    id,
    title,
    project_folder,
    summary,
    status,
    next_step,
    depends_on,
    success_criteria,
    notes: asOptionalString(obj.notes),
    blocked_on,
    completed_at,
  };
}

function validateNoDependencyCycles(goalMap: Map<string, Goal>): void {
  const visiting = new Set<string>();
  const visited = new Set<string>();

  function visit(goalId: string): void {
    if (visited.has(goalId)) return;
    if (visiting.has(goalId)) throw new Error(`dependency cycle detected at goal ${goalId}`);
    visiting.add(goalId);
    const goal = goalMap.get(goalId);
    if (!goal) throw new Error(`missing goal ${goalId} during cycle check`);
    for (const depId of goal.depends_on) visit(depId);
    visiting.delete(goalId);
    visited.add(goalId);
  }

  for (const goalId of goalMap.keys()) visit(goalId);
}

export function validateTrackerSchema(raw: unknown): TrackerDoc {
  if (!raw || typeof raw !== "object") throw new Error("unfinished-goals.yaml must contain an object");
  const obj = raw as Record<string, unknown>;
  if (obj.version !== 2) throw new Error("unfinished-goals.yaml version must be 2");
  if (!Array.isArray(obj.goals)) throw new Error("goals must be an array");

  const current_goal_id = obj.current_goal_id == null ? null : asString(obj.current_goal_id);
  const goals = obj.goals.map((goal, index) => normalizeGoal(goal, `goals[${index}]`));
  const rulesObj = obj.rules && typeof obj.rules === "object" ? (obj.rules as Record<string, unknown>) : {};
  const cleanup_completed_after_days = Number(rulesObj.cleanup_completed_after_days ?? 7);
  const max_auto_continues_per_user_turn = Number(rulesObj.max_auto_continues_per_user_turn ?? 5);
  const stop_when_assistant_needs_user_input =
    typeof rulesObj.stop_when_assistant_needs_user_input === "boolean"
      ? rulesObj.stop_when_assistant_needs_user_input
      : true;

  if (!Number.isFinite(cleanup_completed_after_days) || cleanup_completed_after_days < 0) {
    throw new Error("rules.cleanup_completed_after_days must be a non-negative number");
  }
  if (!Number.isFinite(max_auto_continues_per_user_turn) || max_auto_continues_per_user_turn < 0) {
    throw new Error("rules.max_auto_continues_per_user_turn must be a non-negative number");
  }

  const goalMap = new Map<string, Goal>();
  for (const goal of goals) {
    if (goalMap.has(goal.id)) throw new Error(`duplicate goal id: ${goal.id}`);
    goalMap.set(goal.id, goal);
  }
  for (const goal of goals) {
    for (const depId of goal.depends_on) {
      if (depId === goal.id) throw new Error(`goal ${goal.id} cannot depend on itself`);
      if (!goalMap.has(depId)) throw new Error(`goal ${goal.id} depends on missing goal ${depId}`);
    }
  }
  validateNoDependencyCycles(goalMap);

  const unfinishedGoals = goals.filter((goal) => goal.status !== "completed");
  if (unfinishedGoals.length > 0 && !current_goal_id) {
    throw new Error("current_goal_id must be set when unfinished goals exist");
  }
  if (current_goal_id) {
    const currentGoal = goalMap.get(current_goal_id);
    if (!currentGoal) throw new Error("current_goal_id must reference an existing goal");
    if (currentGoal.status === "completed") throw new Error("current_goal_id cannot point to a completed goal");
  }

  return {
    version: 2,
    current_goal_id,
    goals,
    rules: {
      cleanup_completed_after_days,
      max_auto_continues_per_user_turn,
      stop_when_assistant_needs_user_input,
    },
  };
}

export function resolveActionableGoal(goalMap: Map<string, Goal>, goalId: string, stack = new Set<string>()): Goal {
  if (stack.has(goalId)) throw new Error(`dependency cycle detected while resolving actionable goal at ${goalId}`);
  const goal = goalMap.get(goalId);
  if (!goal) throw new Error(`missing goal ${goalId}`);
  stack.add(goalId);
  const unmetDeps = goal.depends_on
    .map((depId) => goalMap.get(depId))
    .filter((dep): dep is Goal => Boolean(dep && dep.status !== "completed"));
  if (unmetDeps.length === 0) {
    stack.delete(goalId);
    return goal;
  }
  const next = resolveActionableGoal(goalMap, unmetDeps[0].id, stack);
  stack.delete(goalId);
  return next;
}
