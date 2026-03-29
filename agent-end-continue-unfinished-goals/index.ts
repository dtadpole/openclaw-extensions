import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { execFile as execFileCb } from "node:child_process";
import { promisify } from "node:util";

import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import { type Goal, type TrackerDoc, validateTrackerSchema, resolveActionableGoal } from "./schema.ts";

const PLUGIN_ID = "agent-end-continue-unfinished-goals";
const TRACKER_FILE = "unfinished-goals.yaml";
const RUNTIME_DIR_REL = ".openclaw/agent-end-continue-unfinished-goals";
const STATE_FILE = "state.json";
const LOG_FILE = "agent-end-continue.log";
const FOLLOWUP_TIMEOUT_MS = 5 * 60 * 1000;
const execFile = promisify(execFileCb);

type SessionState = {
  lastUserHash?: string;
  lastGoalId?: string;
  autoContinues?: number;
  updatedAt?: number;
};

type StateDoc = {
  sessions?: Record<string, SessionState>;
};

type TextBlock = { type?: string; text?: string };
type MessageLike = { role?: string; content?: string | TextBlock[] };

function sha(input: string): string {
  return crypto.createHash("sha256").update(input).digest("hex");
}

function textFromContent(content: unknown): string {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  return content
    .flatMap((item) => {
      if (!item || typeof item !== "object") return [];
      const block = item as TextBlock;
      return block.type === "text" && typeof block.text === "string" ? [block.text] : [];
    })
    .join("\n")
    .trim();
}

function lastRoleText(messages: unknown[], role: string): string {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (!msg || typeof msg !== "object") continue;
    const candidate = msg as MessageLike;
    if (candidate.role !== role) continue;
    const text = textFromContent(candidate.content);
    if (text) return text;
  }
  return "";
}

function assistantNeedsUserInput(text: string): boolean {
  const normalized = text.toLowerCase();
  if (!normalized) return false;
  return [
    /need your (approval|confirmation|input|decision)/,
    /please (confirm|approve|clarify|choose|decide)/,
    /waiting for (you|user)/,
    /i need (you|your)/,
    /what would you like/,
    /which .* should i/,
    /can you (confirm|approve|clarify|choose|decide)/,
  ].some((pattern) => pattern.test(normalized));
}

function runtimeDir(workspaceDir: string): string {
  return path.join(workspaceDir, RUNTIME_DIR_REL);
}

async function appendLog(workspaceDir: string, line: string): Promise<void> {
  const dir = runtimeDir(workspaceDir);
  await fs.mkdir(dir, { recursive: true });
  await fs.appendFile(path.join(dir, LOG_FILE), `[${new Date().toISOString()}] ${line}\n`);
}

async function loadState(workspaceDir: string): Promise<StateDoc> {
  try {
    const raw = await fs.readFile(path.join(runtimeDir(workspaceDir), STATE_FILE), "utf8");
    const parsed = JSON.parse(raw) as StateDoc;
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

async function saveState(workspaceDir: string, state: StateDoc): Promise<void> {
  const dir = runtimeDir(workspaceDir);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, STATE_FILE), `${JSON.stringify(state, null, 2)}\n`, "utf8");
}

async function loadTracker(workspaceDir: string): Promise<{ trackerPath: string; tracker: TrackerDoc }> {
  const trackerPath = path.join(workspaceDir, TRACKER_FILE);
  await fs.access(trackerPath);
  const script = [
    'import json, sys, yaml',
    'with open(sys.argv[1], "r", encoding="utf-8") as fh:',
    '    data = yaml.safe_load(fh) or {}',
    'print(json.dumps(data))',
  ].join('\n');
  const { stdout } = await execFile('python3', ['-c', script, trackerPath]);
  return { trackerPath, tracker: validateTrackerSchema(JSON.parse(stdout || '{}')) };
}

async function resolveSessionFile(sessionId: string, agentId?: string): Promise<string | null> {
  const effectiveAgentId = (agentId || "main").trim() || "main";
  for (const candidate of [
    path.join("/home/centos/.openclaw/agents", effectiveAgentId, "sessions", `${sessionId}.jsonl`),
    path.join("/home/centos/.openclaw/agents", effectiveAgentId, "sessions", `${sessionId}.json`),
  ]) {
    try {
      await fs.access(candidate);
      return candidate;
    } catch {
      // continue
    }
  }
  return null;
}

function buildPrompt(trackerPath: string, rootGoal: Goal, actionableGoal: Goal, unfinishedCount: number): string {
  const criteria = actionableGoal.success_criteria.map((item) => item.description).join(" | ");
  return [
    `Continue the unfinished work tracked in ${trackerPath}.`,
    `Root goal: ${rootGoal.title}`,
    `Actionable goal: ${actionableGoal.title}`,
    `Project folder: ${actionableGoal.project_folder}`,
    `Goal summary: ${actionableGoal.summary}`,
    actionableGoal.next_step ? `Current next step: ${actionableGoal.next_step}` : "",
    `Goal status: ${actionableGoal.status}`,
    `Success criteria: ${criteria}`,
    `There are ${unfinishedCount} unfinished goal(s) remaining in this workspace.`,
    "Do not repeat completed work.",
    "Stay focused on the actionable goal until it is completed or blocked.",
    "If you become blocked on required user input or approval, say so clearly and stop.",
  ].filter(Boolean).join("\n\n");
}

export default definePluginEntry({
  id: PLUGIN_ID,
  name: "Agent-End Continue Unfinished Goals",
  description: "Continue unfinished-goals.yaml work at agent_end for the current session",
  register(api) {
    api.on("agent_end", async (event, ctx) => {
      const workspaceDir = ctx.workspaceDir || api.config?.agents?.defaults?.workspace || process.cwd();
      const sessionId = ctx.sessionId?.trim();
      const sessionKey = ctx.sessionKey?.trim() || sessionId;

      await appendLog(workspaceDir, `agent_end invoked success=${String(event.success)} sessionId=${sessionId ?? ""}`);
      if (!event.success || !sessionId || !sessionKey) return;

      let trackerPath = "";
      let tracker: TrackerDoc;
      try {
        ({ trackerPath, tracker } = await loadTracker(workspaceDir));
      } catch (error) {
        await appendLog(workspaceDir, `skip: tracker unavailable or invalid: ${String(error)}`);
        return;
      }

      const goalMap = new Map(tracker.goals.map((goal) => [goal.id, goal]));
      const unfinishedCount = tracker.goals.filter((goal) => goal.status !== "completed").length;
      if (unfinishedCount === 0) {
        await appendLog(workspaceDir, `trackerPath=${trackerPath} unfinished=0`);
        return;
      }

      const rootGoal = goalMap.get(tracker.current_goal_id ?? "");
      if (!rootGoal) {
        await appendLog(workspaceDir, `skip: current_goal_id=${String(tracker.current_goal_id)} not found`);
        return;
      }

      let actionableGoal: Goal;
      try {
        actionableGoal = resolveActionableGoal(goalMap, rootGoal.id);
      } catch (error) {
        await appendLog(workspaceDir, `skip: could not resolve actionable goal: ${String(error)}`);
        return;
      }

      if (actionableGoal.status === "blocked") {
        await appendLog(workspaceDir, `skip: actionable goal is blocked (${actionableGoal.id})${actionableGoal.blocked_on ? ` blocked_on=${actionableGoal.blocked_on}` : ""}`);
        return;
      }
      if (actionableGoal.status !== "active") {
        await appendLog(workspaceDir, `skip: actionable goal is not active (${actionableGoal.id}, status=${actionableGoal.status})`);
        return;
      }

      const assistantText = lastRoleText(event.messages ?? [], "assistant");
      if (tracker.rules.stop_when_assistant_needs_user_input && assistantNeedsUserInput(assistantText)) {
        await appendLog(workspaceDir, "skip: assistant appears to need user input");
        return;
      }

      const userHash = sha(lastRoleText(event.messages ?? [], "user"));
      const state = await loadState(workspaceDir);
      const entry = state.sessions?.[sessionKey] ?? {};
      if (entry.lastUserHash !== userHash || entry.lastGoalId !== actionableGoal.id) {
        entry.autoContinues = 0;
      }
      if ((entry.autoContinues ?? 0) >= tracker.rules.max_auto_continues_per_user_turn) {
        await appendLog(workspaceDir, `skip: max auto-continues reached for key=${sessionKey} goal=${actionableGoal.id}`);
        return;
      }

      const sessionFile = await resolveSessionFile(sessionId, ctx.agentId);
      if (!sessionFile) {
        await appendLog(workspaceDir, `skip: no session transcript found for sessionId=${sessionId}`);
        return;
      }

      entry.lastUserHash = userHash;
      entry.lastGoalId = actionableGoal.id;
      entry.autoContinues = (entry.autoContinues ?? 0) + 1;
      entry.updatedAt = Date.now();
      state.sessions = { ...(state.sessions ?? {}), [sessionKey]: entry };
      await saveState(workspaceDir, state);

      const prompt = buildPrompt(trackerPath, rootGoal, actionableGoal, unfinishedCount);
      await appendLog(workspaceDir, `launching follow-up count=${entry.autoContinues} root=${rootGoal.id} actionable=${actionableGoal.id}`);

      void api.runtime.agent
        .runEmbeddedPiAgent({
          sessionId,
          sessionKey,
          agentId: ctx.agentId,
          messageChannel: ctx.channelId,
          messageProvider: ctx.messageProvider,
          trigger: "manual",
          sessionFile,
          workspaceDir,
          config: api.config,
          prompt,
          timeoutMs: FOLLOWUP_TIMEOUT_MS,
          runId: `${PLUGIN_ID}-${Date.now()}`,
        })
        .then(async () => {
          await appendLog(workspaceDir, `follow-up finished for key=${sessionKey} actionable=${actionableGoal.id}`);
        })
        .catch(async (error: unknown) => {
          await appendLog(workspaceDir, `follow-up failed for key=${sessionKey} actionable=${actionableGoal.id}: ${String(error)}`);
        });
    });
  },
});
