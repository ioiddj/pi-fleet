import { beforeEach, describe, expect, it } from "vitest";
import {
	DEFAULT_MAX_AGENTS,
	MAX_TASKS,
	TOOL_NAME,
	childState,
	isOrchestratorGateCommand,
	narrowTools,
	planFleet,
	rootState,
	systemPrompt,
} from "./policy.ts";
import { setPrompt } from "./prompts.ts";

const ROOT_TOOLS = ["read", "bash", "edit", "write", "grep", TOOL_NAME];
const root = () => rootState({ PI_FLEET_MAX_AGENTS: "10", PI_FLEET_CONCURRENCY: "2" }, ROOT_TOOLS);

beforeEach(() => setPrompt("child", ""));

describe("rootState", () => {
	it("defaults to one level", () => {
		expect(rootState({}, ROOT_TOOLS).maxDepth).toBe(1);
	});

	it("uses defaults and honors limits from the environment", () => {
		expect(root().budget).toBe(10);
		expect(root().concurrency).toBe(2);
		expect(rootState({}, []).budget).toBe(DEFAULT_MAX_AGENTS);
		expect(rootState({ PI_FLEET_MAX_DEPTH: "1", PI_FLEET_CONCURRENCY: "99" }, []).concurrency).toBe(MAX_TASKS);
	});
});

describe("planFleet", () => {
	it("splits the subtree budget across children", () => {
		const plan = planFleet(root(), 4);
		expect(plan.count).toBe(4);
		expect(plan.childBudget).toBe(1); // (10 - 4) / 4
		expect(plan.skipped).toBe(0);
	});

	it("caps fan-out and skips tasks beyond the per-call limit", () => {
		const state = rootState({ PI_FLEET_MAX_AGENTS: "64" }, ROOT_TOOLS);
		const plan = planFleet(state, 20);
		expect(plan.count).toBe(MAX_TASKS);
		expect(plan.skipped).toBe(20 - MAX_TASKS);
		expect(plan.childBudget).toBe(4); // (64 - 12) / 12
	});

	it("stops delegation at the depth limit", () => {
		const state = { ...root(), depth: 3 };
		expect(planFleet(state, 2).canDelegate).toBe(false);
		expect(planFleet(state, 2).count).toBe(0);
	});

	it("allows depth 0 to disable delegation entirely", () => {
		const state = rootState({ PI_FLEET_MAX_DEPTH: "0" }, ROOT_TOOLS);
		expect(state.maxDepth).toBe(0);
		expect(planFleet(state, 2).canDelegate).toBe(false);
	});
});

describe("systemPrompt", () => {
	it("tells leaf children not to delegate", () => {
		expect(systemPrompt("scout", "t", "root.1", 1, false)).toContain("no delegation tool");
		expect(systemPrompt("worker", "t", "root.1", 0, true)).toContain("delegate them as a swarm");
	});

	it("gives children a hypothesis-driven workflow and tells them to reason sparingly", () => {
		const prompt = systemPrompt("worker", "t", "root.1", 0, true);
		expect(prompt).toContain("falsifiable hypothesis");
		expect(prompt).toContain("smallest experiment");
		expect(prompt).toContain("Batch independent tool calls");
		expect(prompt).toContain("Reason sparingly");
	});

	it("renders a user-edited child prompt template", () => {
		setPrompt("child", "{role}@{depth}: {delegation}");
		expect(systemPrompt("scout", "t", "root.1", 2, false)).toBe(
			"scout@2: Do the work yourself; you have no delegation tool.",
		);
	});
});

describe("isOrchestratorGateCommand", () => {
	it.each([
		"npm run typecheck",
		"npm run build",
		"npx oxlint src",
		"tsc --noEmit",
		"ruff check src",
		"python -m pytest -q",
	])("blocks %s in fleet children", (command) => {
		expect(isOrchestratorGateCommand(command)).toBe(true);
	});

	it.each(["npm run dev", "pytest tests/test_auth.py -q", "node scripts/check-policy.ts"])(
		"allows %s",
		(command) => {
			expect(isOrchestratorGateCommand(command)).toBe(false);
		},
	);
});

describe("narrowTools", () => {
	it("never grants a tool the parent lacks", () => {
		const state = rootState({ PI_FLEET_MAX_DEPTH: "2" }, ["read", TOOL_NAME]);
		const plan = planFleet(state, 1);
		expect(narrowTools(state, plan, "worker")).toEqual(["read", TOOL_NAME]);
	});

	it("makes scout and reviewer read-only but keeps legal delegation", () => {
		const state = rootState({ PI_FLEET_MAX_DEPTH: "2", PI_FLEET_MAX_AGENTS: "10", PI_FLEET_CONCURRENCY: "2" }, ROOT_TOOLS);
		const plan = planFleet(state, 2);
		const scout = narrowTools(state, plan, "scout");
		expect(scout).toContain("read");
		expect(scout).toContain(TOOL_NAME);
		for (const denied of ["bash", "edit", "write"]) expect(scout).not.toContain(denied);
	});

	it("keeps discovery tools for read-only children", () => {
		const state = rootState({}, [...ROOT_TOOLS, "find", "ls"]);
		const plan = planFleet(state, 1);
		expect(narrowTools(state, plan, "scout")).toEqual(["read", "grep", "find", "ls"]);
	});

	it("strips the delegation tool from leaves", () => {
		const state = { ...root(), depth: 2 };
		const plan = planFleet(state, 1);
		expect(plan.childDepth).toBe(3);
		expect(narrowTools(state, plan, "worker")).not.toContain(TOOL_NAME);
	});

	it("attenuates authority across two levels", () => {
		const state = root();
		const plan = planFleet(state, 2);
		const childTools = narrowTools(state, plan, "scout");
		const child = childState(state, plan, "root.1", childTools);
		const grandchildTools = narrowTools(child, planFleet(child, 1), "scout");
		expect(grandchildTools.every((tool) => childTools.includes(tool))).toBe(true);
		expect(child.traceId).toBe(state.traceId);
		expect(child.depth).toBe(1);
		expect(child.taskId).toBe("root.1");
	});
});
