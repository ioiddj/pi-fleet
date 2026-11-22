import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./child.ts", async (importOriginal) => {
	const actual = await importOriginal<typeof import("./child.ts")>();
	return { ...actual, runChild: vi.fn() };
});

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { runChild, zeroUsage } from "./child.ts";
import { TOOL_NAME, rootState } from "./policy.ts";
import { FLEET_RUN_EVENT, registerFleet } from "./tool.ts";

const runChildMock = vi.mocked(runChild);

interface ExecuteResult {
	content: Array<{ type: string; text: string }>;
	usage: { totalTokens: number };
	isError?: boolean;
}

interface MockTool {
	execute: (id: string, params: unknown, signal: unknown, onUpdate: unknown, ctx: unknown) => Promise<ExecuteResult>;
}

interface FleetRunPayload {
	depth: number;
	children: Array<{ id: string; role: string; status: string; task: string; output: string }>;
}

let lastPi: ExtensionAPI | undefined;

function toolUnderTest(): MockTool {
	let definition: Record<string, unknown> = {};
	// SAFETY: the mock only needs registerTool to capture the definition.
	const pi = {
		registerTool: (tool: Record<string, unknown>) => (definition = tool),
		getAllTools: () => ["read", "bash", "edit", "write", "grep", "find", "ls", TOOL_NAME].map((name) => ({ name })),
		events: { emit: vi.fn() },
	} as unknown as ExtensionAPI;
	lastPi = pi;
	registerFleet(pi, () => rootState({}, pi.getAllTools().map((tool) => tool.name)));
	return definition as unknown as MockTool;
}

// SAFETY: the tool only reads cwd, model, thinking and modelRegistry.runtime.
const ctx = { cwd: "/tmp", model: undefined, thinkingLevel: undefined, modelRegistry: { runtime: {} } } as Record<string, unknown>;

function usageWith(tokens: number) {
	const usage = zeroUsage();
	usage.totalTokens = tokens;
	usage.cost.total = 0.01;
	return usage;
}

beforeEach(() => vi.clearAllMocks());

describe("fleet execute", () => {
	it("emits a bounded fleet run for mnemonic mining", async () => {
		runChildMock.mockResolvedValue({
			id: "root.1",
			role: "scout",
			label: "probe",
			task: "find x",
			status: "completed",
			text: `Root cause: stale cache\n${"x".repeat(9000)}`,
			thinking: "",
			error: "",
			usage: zeroUsage(),
		});
		await toolUnderTest().execute("emit-1", { tasks: [{ role: "scout", task: "find x" }] }, undefined, undefined, ctx);

		const emitted = (lastPi!.events as unknown as { emit: { mock: { calls: Array<[string, FleetRunPayload]> } } }).emit.mock.calls;
		const call = emitted.find(([channel]) => channel === FLEET_RUN_EVENT);
		expect(call).toBeDefined();
		const payload = call![1];
		expect(payload.depth).toBe(0);
		expect(payload.children[0]).toMatchObject({ id: "root.1", role: "scout", status: "completed", task: "find x" });
		expect(payload.children[0].output).toContain("Root cause: stale cache");
		expect(Buffer.byteLength(payload.children[0].output)).toBeLessThanOrEqual(8192);
	});
	it("aggregates a successful child run and streams status", async () => {
		runChildMock.mockResolvedValue({
			id: "root.1",
			role: "worker",
			label: undefined,
			task: "say OK",
			status: "completed",
			text: "OK",
			thinking: "",
			error: "",
			usage: usageWith(42),
		});
		const onUpdate = vi.fn();
		const result = await toolUnderTest().execute(
			"call-1",
			{ tasks: [{ task: "say OK" }] },
			undefined,
			onUpdate,
			ctx,
		);

		expect(result.content[0].text).toContain("1/1 completed");
		expect(result.content[0].text).toContain("OK");
		expect(result.usage.totalTokens).toBe(42);
		expect(result.isError).toBe(false);
		expect(onUpdate).toHaveBeenCalled();
		expect(runChildMock).toHaveBeenCalledWith(
			expect.objectContaining({
				tools: expect.arrayContaining(["read", "bash", "grep", "find", "ls"]),
			}),
		);
		expect(runChildMock.mock.calls[0][0].tools).not.toContain(TOOL_NAME);
	});

	it("streams child progress into tool updates", async () => {
		runChildMock.mockImplementation(async (req) => {
			req.onProgress?.({ output: "working on it", thinking: "weighing options", activity: "running read" });
			await new Promise((resolve) => setTimeout(resolve, 120));
			return {
				id: "root.1",
				role: "worker",
				label: undefined,
				task: "say OK",
				status: "completed",
				text: "OK",
				thinking: "weighing options",
				error: "",
				usage: usageWith(42),
			};
		});
		const onUpdate = vi.fn();
		await toolUnderTest().execute("call-3", { tasks: [{ task: "say OK" }] }, undefined, onUpdate, ctx);

		const progress = onUpdate.mock.calls
			.map(([update]) => (update as { details: { children: { output: string; thinking: string; activity: string }[] } }).details.children[0])
			.find((child) => child?.activity === "running read");
		expect(progress?.output).toBe("working on it");
		expect(progress?.thinking).toBe("weighing options");
	});

	it("marks an all-failed fleet as an error", async () => {
		runChildMock.mockResolvedValue({
			id: "root.1",
			role: "scout",
			label: "probe",
			task: "find x",
			status: "failed",
			text: "",
			thinking: "",
			error: "boom",
			usage: zeroUsage(),
		});

		const result = await toolUnderTest().execute(
			"call-2",
			{ tasks: [{ role: "scout", label: "probe", task: "find x" }] },
			undefined,
			undefined,
			ctx,
		);

		expect(result.isError).toBe(true);
		expect(result.content[0].text).toContain("boom");
	});
});
