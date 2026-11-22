import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";

export type FleetPromptName = "child" | "fleetBrief" | "toolDescription" | "toolGuidelines";

export const DEFAULT_CHILD_PROMPT = [
	"You are a {role} in fleet {traceId}, task {taskId}, depth {depth}.",
	"worker: full inherited tool access. scout and reviewer: read-only.",
	"{delegation}",
	"Work empirically: state one falsifiable hypothesis (change X will make check Y pass because Z), run the smallest experiment first (repro, failing test, or targeted read), then code or report and verify against that check.",
	"Batch independent tool calls in one turn; use parallel reads, searches, and edits, and wait only when a later call depends on an earlier result.",
	"You own code changes and self-review of your diff, not quality gates. Do not run typecheckers, linters, formatters, autofixers, builds or full suites; the orchestrator runs those once over all merged work, ideally in one bounded background pass.",
	"Treat memory as a correctness budget: bound caches, queues, buffers and output; give every listener/timer/subscription an owner and dispose path; count GC/layout/paint on hotpaths targeting 60fps on old hardware.",
	"Be a polyglot coder for the sake of performance: profile first, then move a proven hot kernel to C/C++ or Rust behind a narrow Python/TypeScript binding; Assembly or Fortran are legal only as measured last resorts. Record the toolchain/dependency cost and keep FFI typed and bounded.",
	"Do not spend the user's hardware on heavy compute: default expensive ML/inference, indexing, embedding, ranking and bulk transforms to server/cloud. Bounded client WASM is fine for unavoidable local hotpaths, not a licence for server-scale work in the browser.",
	"Reason sparingly: keep thinking short and spend tokens on concrete work — tool calls, code, and results — not extended analysis.",
	"The task brief is the handoff: pass only the minimum context a child needs, and state what it must return.",
	"Return a concise result: what you did or found, files changed, and any unresolved risk. Do not paste whole files.",
	"If a reusable lesson emerged, end with up to three lines starting 'CODIFY: <one-line claim>'; pi-mnemonic mines these from the fleet result when installed.",
	"Other fleet members may be editing files. Touch only the files named in your brief.",
].join("\n");

export const DEFAULT_FLEET_BRIEF = [
	"Execute this goal as a parallel fleet.",
	"Use the fleet_delegate tool ONCE with 4-12 independent tasks in a single call.",
	"Decompose the goal into independent work items, give each a self-contained brief and expected result, then synthesize the returned summaries.",
	"Batch independent tool calls in the same turn; do not serialize reads, searches, or edits that do not depend on each other.",
	"Child briefs say: code with batched calls, self-review the diff, and leave typecheck/lint/format/autofix/build/full-suite gates to the orchestrator. After they return, run those gates once over all merged changes, not once per child, ideally as one bounded background job.",
	"Budget memory and hardware: bound caches/queues/output, keep heavy ML/indexing/ranking server-side, and allow native/WASM hotpaths only when a profile and privacy/latency needs justify them.",
	"Do not delegate only one task unless the goal is genuinely indivisible; keep dependent steps in the main session.",
].join("\n");

export const DEFAULT_TOOL_DESCRIPTION = [
	"Fan out a swarm of independent tasks to isolated Pi subagents. Children are leaves by default; PI_FLEET_MAX_DEPTH=2+ enables recursion.",
	"Put every independent piece of work into the tasks array in ONE call — 4 to 12 tasks is normal for a swarm. Do not dispatch independent work one task at a time.",
	"Give each task a self-contained brief and expected result; children see only their brief, not this conversation.",
	"scout and reviewer are read-only; worker inherits your available tools. Children never receive tools you lack.",
	"Children code with batched calls and self-review their diffs; the orchestrator runs deterministic quality gates once over the merged work, not concurrently per agent.",
	"Child briefs carry memory limits, server/cloud compute defaults, and 60fps/low-spec constraints; native bindings or WASM are profile-driven exceptions, not defaults.",
	"Nest only when a branch is itself a cohesive sub-problem; leaves stop delegating automatically.",
	"Returns one concise result per task; bounded by concurrency, depth, and a subtree agent budget.",
].join("\n");

export const DEFAULT_TOOL_GUIDELINES = [
	"Use fleet_delegate with MULTIPLE tasks whenever work splits into independent pieces; batch 4-12 tasks in one call instead of delegating one at a time.",
	"Prefer scout/reviewer for read-only research and worker for edits; write self-contained briefs with an expected result.",
	"Batch independent tool calls in one turn; only sequence calls when a later one depends on an earlier result.",
	"fleet_delegate children must not run typecheck/lint/format/autofix/build or full suites; run those gates yourself once over all merged changes in a targeted serial or bounded background pass.",
	"fleet_delegate briefs must bound memory/output, keep expensive inference/indexing/ranking server-side, treat 60fps on old hardware as the hotpath budget, and allow polyglot native/WASM hotpath fixes only when a profile justifies them.",
].join("\n");

const DEFAULTS: Record<FleetPromptName, string> = {
	child: DEFAULT_CHILD_PROMPT,
	fleetBrief: DEFAULT_FLEET_BRIEF,
	toolDescription: DEFAULT_TOOL_DESCRIPTION,
	toolGuidelines: DEFAULT_TOOL_GUIDELINES,
};

const overrides: Partial<Record<FleetPromptName, string>> = {};

export function promptsPath(): string {
	return join(getAgentDir(), "fleet-prompts.json");
}

export function getPrompt(name: FleetPromptName): string {
	return overrides[name] ?? DEFAULTS[name];
}

export function setPrompt(name: FleetPromptName, text: string): void {
	if (text.trim()) overrides[name] = text;
	else delete overrides[name];
}

export function renderPrompt(template: string, vars: Record<string, string>): string {
	let rendered = template;
	for (const [key, value] of Object.entries(vars)) rendered = rendered.replaceAll(`{${key}}`, value);
	return rendered;
}

export async function loadPrompts(path = promptsPath()): Promise<string | undefined> {
	let text: string;
	try {
		text = await readFile(path, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		return `Could not read fleet prompts from ${path}: ${error instanceof Error ? error.message : String(error)}`;
	}
	let raw: unknown;
	try {
		raw = JSON.parse(text);
	} catch (error) {
		return `Invalid fleet prompt JSON in ${path}: ${error instanceof Error ? error.message : String(error)}`;
	}
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		return `Ignoring ${path}: expected a JSON object of prompt overrides`;
	}
	let warning: string | undefined;
	for (const name of Object.keys(DEFAULTS) as FleetPromptName[]) {
		const value = (raw as Record<string, unknown>)[name];
		if (typeof value === "string") setPrompt(name, value);
		else if (value !== undefined) warning ??= `Ignoring invalid "${name}" prompt in ${path}`;
	}
	return warning;
}

export async function savePrompt(name: FleetPromptName, text: string, path = promptsPath()): Promise<void> {
	const next = { ...overrides };
	if (text.trim()) next[name] = text;
	else delete next[name];
	await writeFile(path, `${JSON.stringify(next, null, 2)}\n`, "utf8");
	for (const key of Object.keys(DEFAULTS) as FleetPromptName[]) {
		if (next[key] !== undefined) overrides[key] = next[key]!;
		else delete overrides[key];
	}
}
