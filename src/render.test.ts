import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { rootState } from "./policy.ts";
import { registerFleet } from "./tool.ts";

interface MockComponent { render(width: number): string[] }
interface MockTool {
	renderCall: (args: unknown, theme: unknown, context: unknown) => MockComponent;
	renderResult: (result: unknown, options: unknown, theme: unknown, context: unknown) => MockComponent;
}

function capturedTool(): MockTool {
	let definition: Record<string, unknown> = {};
	// SAFETY: the mock only needs registerTool to capture the definition.
	const pi = { registerTool: (tool: Record<string, unknown>) => (definition = tool) } as unknown as ExtensionAPI;
	registerFleet(pi, () => rootState({}, []));
	return definition as unknown as MockTool;
}

const theme = {
	fg: (_token: string, text: string) => text,
	bold: (text: string) => text,
	italic: (text: string) => text,
};

const context = {
	isPartial: false,
	keyHint: () => "expand",
};

const details = {
	traceId: "abcdef12-1234-5678-9abc-def012345678",
	depth: 0,
	remaining: 8,
	truncated: false,
	children: [
		{ id: "root.1", role: "worker", label: "fix", status: "completed", error: "", output: "done", thinking: "checked auth first", activity: "", tokens: 12, cost: 0.001 },
		{ id: "root.2", role: "scout", label: undefined, status: "running", error: "", output: "", thinking: "weighing options", activity: "", tokens: 0, cost: 0 },
	],
};

describe("fleet TUI renderers", () => {
	it("renders a compact call summary", () => {
		const tool = capturedTool();
		const component = tool.renderCall(
			{ tasks: [{ role: "worker", label: "fix", task: "short task" }] },
			theme,
			context,
		);
		expect(component.render(80).join("\n")).toContain("1 task");
	});

	it("uses text symbols and shows live child status in results", () => {
		const tool = capturedTool();
		const component = tool.renderResult(
			{ content: [{ type: "text", text: "fallback" }], details },
			{ expanded: false, isPartial: false },
			theme,
			context,
		);
		const rendered = component.render(80).join("\n");
		expect(rendered).toContain("1/2");
		expect(rendered).toContain("●");
		expect(rendered).toContain("○");
		expect(rendered).not.toMatch(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}]/u);
	});

	it("shows a child's thinking instead of a blank preview", () => {
		const tool = capturedTool();
		const component = tool.renderResult(
			{ content: [{ type: "text", text: "fallback" }], details },
			{ expanded: false, isPartial: true },
			theme,
			context,
		);
		const rendered = component.render(80).join("\n");
		expect(rendered).toContain("thinking: weighing options");
		expect(rendered).not.toContain("(no output)");
	});

	it("renders thinking separately from the final answer when expanded", () => {
		const tool = capturedTool();
		const component = tool.renderResult(
			{ content: [{ type: "text", text: "fallback" }], details },
			{ expanded: true, isPartial: false },
			theme,
			context,
		);
		const rendered = component.render(80).join("\n");
		expect(rendered).toContain("thinking");
		expect(rendered).toContain("checked auth first");
		expect(rendered).toContain("done");
	});
});
