# unfinished-goals schema (authoritative)

This document is the authoritative schema definition for each workspace's `unfinished-goals.yaml` file.

## Design goals

1. Keep the data structure strict enough that the agent does not need to guess.
2. Keep the relationship model simple: every goal relationship is expressed with only one concept, `depends_on`.
3. Keep the active target explicit with `current_goal_id`.
4. Make completion auditable through `success_criteria` and `evidence`.

## Relationship model

This schema intentionally uses **one relationship concept only**:

- `depends_on`

If a large goal is decomposed into smaller goals, the large goal simply `depends_on` those smaller goals.
There is no separate `parent-child` field.

## Top-level schema

```yaml
version: 2
current_goal_id: <goal-id-or-null>
goals: <array of goal objects>
rules:
  cleanup_completed_after_days: <number>
  max_auto_continues_per_user_turn: <number>
  stop_when_assistant_needs_user_input: <boolean>
```

## Goal schema

```yaml
- id: goal-id
  title: Human-readable goal title
  project_folder: /absolute/or/workspace-relevant/path
  summary: One-paragraph description of what done means
  status: active | pending | blocked | completed
  next_step: Required when status=active
  depends_on:
    - other-goal-id
  success_criteria:
    - id: sc-id
      description: What must be true
      evidence:
        - evidence item
  notes: Optional notes
  blocked_on: Required when status=blocked
  completed_at: Required when status=completed
```

## Required goal fields

Every goal must contain:

- `id`
- `title`
- `project_folder`
- `summary`
- `status`
- `depends_on`
- `success_criteria`

## Success criteria

Every success criterion must contain:

- `id`
- `description`
- `evidence`

### Rule for unfinished goals

For unfinished goals (`active`, `pending`, `blocked`), `evidence` may be empty.

### Rule for completed goals

For completed goals:

- every success criterion must have non-empty `evidence`
- `completed_at` must be present

## Status rules

### `active`
- `next_step` is required
- `completed_at` must be absent

### `pending`
- goal is not yet actionable
- `completed_at` must be absent

### `blocked`
- `blocked_on` is required
- `completed_at` must be absent

### `completed`
- `completed_at` is required
- every success criterion must contain evidence

## Dependency rules

- every `depends_on` entry must reference an existing goal id
- a goal may not depend on itself
- dependency cycles are invalid

The intended shape is a DAG.

## `current_goal_id` rules

- if any goal is not completed, `current_goal_id` must be set
- `current_goal_id` must point to an existing goal
- `current_goal_id` may not point to a completed goal

## How the plugin consumes this schema

The plugin treats `current_goal_id` as the **root goal**.
It then follows unresolved `depends_on` chains until it finds the most immediate unresolved dependency-chain tip.
That tip becomes the **actionable goal**.

The plugin only auto-continues when that actionable goal is:

- present
- `status: active`
- not blocked by user-input heuristics
- under the configured auto-continue limit

## Example

```yaml
version: 2
current_goal_id: goal-service-proof
goals:
  - id: goal-service-proof
    title: Prove cuda_exec service works
    project_folder: /home/centos/kernel_lab/cuda_exec
    summary: Demonstrate correct contract, tests, and runnable proof.
    status: active
    next_step: Review the current contract and proof points.
    depends_on:
      - goal-contract
      - goal-tests
      - goal-demo
    success_criteria:
      - id: sc-contract
        description: Contract is clearly documented.
        evidence: []
      - id: sc-tests
        description: Test coverage exists and passes.
        evidence: []
      - id: sc-demo
        description: Runnable proof exists.
        evidence: []

  - id: goal-contract
    title: Validate contract
    project_folder: /home/centos/kernel_lab/cuda_exec
    summary: Check that the public service contract is clear.
    status: pending
    depends_on: []
    success_criteria:
      - id: sc-contract-doc
        description: Contract matches code and docs.
        evidence: []

rules:
  cleanup_completed_after_days: 7
  max_auto_continues_per_user_turn: 5
  stop_when_assistant_needs_user_input: true
```
