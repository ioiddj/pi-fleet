/**
 * Fleet delegation policy: bounded depth, agent budget, and tool attenuation.
 * State and plans are treated as immutable values passed down the tree.
 */
import { randomUUID } from "node:crypto";
import { getPrompt, renderPrompt } from "./prompts.ts";

export const TOOL_NAME = "fleet_delegate";
export const MAX_TASKS = 12;
export const DEFAULT_MAX_DEPTH = 1;
export const DEFAULT_MAX_AGENTS = 64;
export const DEFAULT_CONCURRENCY = 6;

export const FLEET_ROLES = ["worker", "scout", "reviewer"] as const;
export type FleetRole = (typeof FLEET_ROLES)[number];

const READ_ONLY_TOOLS: ReadonlySet<string> = new Set(["read", "grep", "find", "ls"]);
const INHERITABLE_TOOLS: ReadonlySet<string> = new Set([
	"read",
	"bash",
	"edit",
	"write",
	"grep",
	"find",
	"ls",
	TOOL_NAME,
]);

function intFrom(raw: string | undefined, fallback: number, min: number): number {
	const value = Number(raw);
	return raw !== undefined && Number.isInteger(value) && value >= min ? value : fallback;
}

export interface FleetState {
	readonly depth: number;
	readonly maxDepth: number;
	readonly budget: number;
	readonly traceId: string;
	readonly taskId: string;
	readonly tools: readonly string[];
	readonly concurrency: number;
}

export function rootState(env: NodeJS.ProcessEnv, activeTools: readonly string[]): FleetState {
	return {
		depth: 0,
		maxDepth: intFrom(env.PI_FLEET_MAX_DEPTH, DEFAULT_MAX_DEPTH, 0),
		budget: intFrom(env.PI_FLEET_MAX_AGENTS, DEFAULT_MAX_AGENTS, 0),
		traceId: randomUUID(),
		taskId: "root",
		tools: [...activeTools],
		concurrency: Math.min(MAX_TASKS, intFrom(env.PI_FLEET_CONCURRENCY, DEFAULT_CONCURRENCY, 1)),
	};
}

export interface FleetPlan {
	readonly canDelegate: boolean;
	readonly count: number;
	readonly skipped: number;
	readonly childDepth: number;
	readonly childBudget: number;
}

/** Budget is the whole subtree's spawn allowance; split it among this fan-out's children. */
export function planFleet(state: Readonly<FleetState>, requested: number): FleetPlan {
	const canDelegate = state.depth < state.maxDepth && state.budget > 0;
	const count = canDelegate ? Math.min(Math.max(0, requested), state.budget, MAX_TASKS) : 0;
	const childBudget = count > 0 ? Math.floor((state.budget - count) / count) : 0;
	return { canDelegate, count, skipped: Math.max(0, requested - count), childDepth: state.depth + 1, childBudget };
}

/** Privilege attenuation: a child can never receive a tool its parent did not have. */
export function narrowTools(state: Readonly<FleetState>, plan: Readonly<FleetPlan>, role: FleetRole): string[] {
	const inherited = state.tools.filter((tool) => tool !== TOOL_NAME && INHERITABLE_TOOLS.has(tool));
	const tools = role === "worker" ? inherited : inherited.filter((tool) => READ_ONLY_TOOLS.has(tool));
	const canRecurse = plan.childDepth < state.maxDepth && plan.childBudget > 0 && state.tools.includes(TOOL_NAME);
	if (canRecurse) tools.push(TOOL_NAME);
	return [...new Set(tools)];
}

export function childState(
	state: Readonly<FleetState>,
	plan: Readonly<FleetPlan>,
	taskId: string,
	tools: readonly string[],
): FleetState {
	return {
		...state,
		depth: plan.childDepth,
		budget: plan.childBudget,
		taskId,
		tools: [...tools],
	};
}

export function systemPrompt(role: FleetRole, traceId: string, taskId: string, depth: number, canDelegate: boolean): string {
	return renderPrompt(getPrompt("child"), {
		role,
		traceId,
		taskId,
		depth: String(depth),
		delegation: canDelegate
			? "If the brief splits into independent pieces, delegate them as a swarm in one call; never re-delegate the same brief."
			: "Do the work yourself; you have no delegation tool.",
	});
}

export function taskPrompt(taskId: string, label: string | undefined, role: FleetRole, task: string): string {
	return [`Task ${taskId} (${label ?? role}):`, "", task].join("\n");
}

/**
 * Fleet children code and self-review; deterministic quality gates belong to the
 * orchestrator. Concurrent gates on a low-RAM machine can force a logout.
 */
const ORCHESTRATOR_GATES: readonly RegExp[] = [
	/\bnpm(?:\s+\S+)*\s+run\s+(?:build|typecheck|check|lint(?::\S+)?|format(?::\S+)?|test(?:\S+)?)\b/i,
	/\b(?:pnpm|yarn)\s+(?:build|typecheck|check|lint|format|test)\b/i,
	/\bnpx\s+(?:tsc|oxlint|oxfmt|eslint|prettier)\b/i,
	/\btsc\s+--noEmit\b/i,
	/\b(?:oxlint|oxfmt|eslint|prettier|ruff)\b/i,
	/\bpython(?:3)?\s+-m\s+pytest\s+-q\b/i,
];

export function isOrchestratorGateCommand(command: string): boolean {
	return ORCHESTRATOR_GATES.some((pattern) => pattern.test(command));
}
