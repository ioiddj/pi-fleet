import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	DEFAULT_CHILD_PROMPT,
	DEFAULT_FLEET_BRIEF,
	DEFAULT_TOOL_DESCRIPTION,
	DEFAULT_TOOL_GUIDELINES,
	getPrompt,
	loadPrompts,
	renderPrompt,
	savePrompt,
	setPrompt,
} from "./prompts.ts";

let dir: string | undefined;

afterEach(async () => {
	for (const name of ["child", "fleetBrief", "toolDescription", "toolGuidelines"] as const) setPrompt(name, "");
	if (dir) await rm(dir, { recursive: true, force: true });
	dir = undefined;
});

describe("fleet prompt overrides", () => {
	it("puts quality gates with the orchestrator and bounds child memory/work", () => {
		for (const prompt of [DEFAULT_CHILD_PROMPT, DEFAULT_FLEET_BRIEF, DEFAULT_TOOL_DESCRIPTION, DEFAULT_TOOL_GUIDELINES]) {
			expect(prompt).toMatch(/gates/);
			expect(prompt).toMatch(/memory|budget/);
		}
		expect(DEFAULT_CHILD_PROMPT).toContain("self-review of your diff");
		expect(DEFAULT_CHILD_PROMPT).toContain("polyglot coder");
		expect(DEFAULT_TOOL_GUIDELINES).toContain("fleet_delegate children must not run");
		expect(DEFAULT_TOOL_GUIDELINES).toContain("polyglot native/WASM hotpath fixes");
	});

	it("replaces known placeholders and leaves unknown ones alone", () => {
		expect(renderPrompt("{role} {unknown}", { role: "worker" })).toBe("worker {unknown}");
	});

	it("saves, reloads, and resets overrides", async () => {
		dir = await mkdtemp(join(tmpdir(), "fleet-prompts-"));
		const path = join(dir, "prompts.json");

		await savePrompt("child", "custom {role}", path);
		expect(JSON.parse(await readFile(path, "utf8"))).toEqual({ child: "custom {role}" });
		setPrompt("child", "");
		expect(await loadPrompts(path)).toBeUndefined();
		expect(getPrompt("child")).toBe("custom {role}");

		await savePrompt("child", "", path);
		expect(getPrompt("child")).toBe(DEFAULT_CHILD_PROMPT);
	});

	it("warns on malformed JSON and keeps the defaults", async () => {
		dir = await mkdtemp(join(tmpdir(), "fleet-prompts-"));
		const path = join(dir, "prompts.json");
		await writeFile(path, "{not json", "utf8");

		expect(await loadPrompts(path)).toContain("Invalid fleet prompt JSON");
		expect(getPrompt("child")).toBe(DEFAULT_CHILD_PROMPT);
	});

	it("warns on invalid values while keeping valid overrides", async () => {
		dir = await mkdtemp(join(tmpdir(), "fleet-prompts-"));
		const path = join(dir, "prompts.json");
		await writeFile(path, JSON.stringify({ child: 42, fleetBrief: "custom brief" }), "utf8");

		expect(await loadPrompts(path)).toContain("Ignoring invalid \"child\" prompt");
		expect(getPrompt("child")).toBe(DEFAULT_CHILD_PROMPT);
		expect(getPrompt("fleetBrief")).toBe("custom brief");
	});

	it("is silent when no override file exists", async () => {
		dir = await mkdtemp(join(tmpdir(), "fleet-prompts-"));
		expect(await loadPrompts(join(dir, "missing.json"))).toBeUndefined();
	});
});
