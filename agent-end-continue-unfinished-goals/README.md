# agent-end-continue-unfinished-goals

Global OpenClaw extension that continues work at `agent_end` based on each workspace's `unfinished-goals.yaml`.

## Source of truth

For the authoritative goal-tracker structure, read:

- `schema.ts`

That file is the authoritative schema and validation definition. This README stays intentionally short.

## Runtime layout

- **Global extension code:** `~/.openclaw/extensions/agent-end-continue-unfinished-goals/`
- **Per-workspace tracker:** `<workspace>/unfinished-goals.yaml`
- **Per-workspace runtime files:** `<workspace>/.openclaw/agent-end-continue-unfinished-goals/`

## Core behavior

At `agent_end`, the extension:

1. loads and validates `<workspace>/unfinished-goals.yaml`
2. resolves `current_goal_id` as the root goal
3. walks unresolved `depends_on` chains to find the most actionable unresolved goal
4. continues only if that actionable goal is `active`
5. stops if the actionable goal is `pending`, `blocked`, waiting on user input, or over the auto-continue limit

## Runtime files

The extension writes both log and state into one workspace-local directory:

- `<workspace>/.openclaw/agent-end-continue-unfinished-goals/agent-end-continue.log`
- `<workspace>/.openclaw/agent-end-continue-unfinished-goals/state.json`
