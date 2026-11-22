/**
 * Fleet delegation tool: fans out bounded, isolated child sessions and
 * renders their streamed progress as a single Pi tool result.
 */
import { StringEnum } from "@earendil-works/pi-ai";
import type { Usage } from "@earendil-works/pi-ai";
import {
	DEFAULT_MAX_BYTES,
	DEFAULT_MAX_LINES,
	type ExtensionAPI,
	getMarkdownTheme,
	type ModelRuntime,
	truncateHead,
	truncateLine,
	truncateTail,
} from "@earendil-works/pi-coding-agent";
import { Container, Markdown, Spacer, Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { addUsage, runChild, zeroUsage, type ChildOutcome } from "./child.ts";
import {
	FLEET_ROLES,
	MAX_TASKS,
	TOOL_NAME,
	narrowTools,
	planFleet,
	type FleetState,
	type FleetRole,
} from "./policy.ts";
import { getPrompt } from "./prompts.ts";

const PER_TASK_BYTES = 6 * 1024;
const PER_TASK_LINES = 40;
const PROGRESS_BYTES = 2 * 1024;
const PROGRESS_LINES = 12;
// One redraw stream for the whole fleet, even when many children emit at once.
const PROGRESS_EMIT_MS = 100;

/** Shared Pi event bus channel; pi-mnemonic subscribes when installed. */
export const FLEET_RUN_EVENT = "pi-fleet:run";

const TaskSchema = Type.Object({
	role: Type.Optional(StringEnum(FLEET_ROLES, { description: "worker (full tools), scout or reviewer (read-only)" })),
	label: Type.Optional(Type.String({ description: "Short name used in the trace and result" })),
	task: Type.String({ description: "Self-contained brief with the minimum context and the expected result" }),
});

const FleetParams = Type.Object({
	tasks: Type.Array(TaskSchema, {
		minItems: 1,
		maxItems: MAX_TASKS,
		description: "Independent tasks to run in parallel (bounded concurrency)",
	}),
});

interface FleetChildDetail {
	id: string;
	role: string;
	label: string | undefined;
	status: ChildOutcome["status"] | "running";
	error: string;
	output: string;
	thinking: string;
	activity: string;
	tokens: number;
	cost: number;
}

interface FleetDetails {
	traceId: string;
	depth: number;
	remaining: number;
	children: FleetChildDetail[];
	truncated: boolean;
}

function shortCount(value: number): string {
	if (value < 1000) return String(value);
	if (value < 1_000_000) return `${(value / 1000).toFixed(1)}k`;
	return `${(value / 1_000_000).toFixed(1)}M`;
}

function childDetail(outcome: ChildOutcome): FleetChildDetail {
	return {
		id: outcome.id,
		role: outcome.role,
		label: outcome.label,
		status: outcome.status,
		error: outcome.error,
		output: outcome.text,
		thinking: outcome.thinking,
		activity: "",
		tokens: outcome.usage.totalTokens,
		cost: outcome.usage.cost.total,
	};
}

function liveChunk(text: string): string {
	return truncateTail(text, { maxBytes: PROGRESS_BYTES, maxLines: PROGRESS_LINES }).content;
}

function statusIcon(status: FleetChildDetail["status"]): string {
	if (status === "running") return "○";
	if (status === "completed") return "●";
	return "×";
}

function parseRole(value: unknown): FleetRole | undefined {
	return value === "worker" || value === "scout" || value === "reviewer" ? value : undefined;
}

function roleName(role: FleetRole | undefined, missing = false): FleetRole {
	if (role === "scout" || role === "reviewer" || role === "worker") return role;
	return missing ? "worker" : "scout"; // explicit invalid values fail closed to read-only
}

async function mapWithConcurrency<T, R>(
	items: readonly T[],
	limit: number,
	fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
	const results: R[] = [];
	let next = 0;
	await Promise.all(
		Array.from({ length: Math.min(Math.max(1, limit), items.length) }, async () => {
			while (next < items.length) {
				const index = next++;
				results[index] = await fn(items[index], index);
			}
		}),
	);
	return results;
}

function formatChild(outcome: ChildOutcome): string {
	const clipped = truncateHead(outcome.text || "(no output)", { maxBytes: PER_TASK_BYTES, maxLines: PER_TASK_LINES });
	const name = outcome.label ? `"${outcome.label}"` : "";
	const notice = clipped.truncated ? "\n[child output truncated]" : "";
	return `### ${outcome.id} ${outcome.role} ${name} — ${outcome.status}${outcome.error ? `\n${outcome.error}` : ""}\n${clipped.content}${notice}`;
}

/** Registers the delegation tool. The state is resolved on first use, after tool discovery. */
export function registerFleet(pi: ExtensionAPI, getState: () => FleetState): void {
	pi.registerTool({
		name: TOOL_NAME,
		label: "Fleet",
		description: getPrompt("toolDescription"),
		promptSnippet: "Fan out a swarm of independent tasks to isolated subagents that can recurse",
		promptGuidelines: getPrompt("toolGuidelines").split("\n").filter(Boolean),
		parameters: FleetParams,

		renderCall(args, theme) {
			const tasks = args.tasks ?? [];
			let text =
				theme.fg("toolTitle", theme.bold("fleet ")) +
				theme.fg("accent", `${tasks.length} task${tasks.length === 1 ? "" : "s"}`);
			for (const task of tasks.slice(0, 3)) {
				text += `\n  ${theme.fg("muted", roleName(parseRole(task.role)))}${task.label ? theme.fg("accent", ` ${task.label}`) : ""} ${theme.fg("dim", truncateLine(task.task, 60).text)}`;
			}
			if (tasks.length > 3) text += `\n  ${theme.fg("dim", `+${tasks.length - 3} more`)}`;
			return new Text(text, 0, 0);
		},

		renderResult(result, { expanded }, theme, context) {
			const details = result.details as FleetDetails | undefined;
			if (!details) {
				const first = result.content[0];
				return new Text(first?.type === "text" ? first.text : "(no output)", 0, 0);
			}
			const children = details.children ?? [];
			const done = children.filter((child) => child.status !== "running").length;
			const running = children.some((child) => child.status === "running");
			const failed = children.filter((child) => child.status === "failed" || child.status === "aborted").length;
			const icon =
				running || context.isPartial
					? theme.fg("warning", "○")
					: failed === children.length && children.length > 0
						? theme.fg("error", "×")
						: failed > 0
							? theme.fg("warning", "◐")
							: theme.fg("success", "●");
			const tokens = children.reduce((sum, child) => sum + child.tokens, 0);
			const cost = children.reduce((sum, child) => sum + child.cost, 0);
			const usage = tokens > 0 ? theme.fg("dim", ` ${shortCount(tokens)}tok $${cost.toFixed(4)}`) : "";
			const header = `${icon} ${theme.fg("toolTitle", theme.bold("fleet "))}${theme.fg("accent", `${done}/${children.length}`)} ${theme.fg("muted", `d${details.depth} ${details.traceId.slice(0, 8)}`)}${usage}`;

			if (!expanded) {
				let text = header;
				for (const child of children.slice(0, 6)) {
					const thinkingOnly = !child.error && !child.activity && !child.output && !!child.thinking.trim();
					const source = child.error || child.activity || child.output || child.thinking || "(no output)";
					const preview = truncateLine(source.split("\n")[0], 72).text;
					const label = thinkingOnly
						? theme.italic(theme.fg("thinkingText", `thinking: ${preview}`))
						: theme.fg("dim", preview);
					text += `\n  ${theme.fg("muted", statusIcon(child.status))} ${theme.fg("accent", child.role)}${child.label ? theme.fg("accent", ` ${child.label}`) : ""} ${label}`;
				}
				if (children.length > 6) text += `\n  ${theme.fg("dim", `+${children.length - 6} more`)}`;
				if (!running && !context.isPartial) text += theme.fg("dim", `  ${context.keyHint("app.tools.expand", "to expand")}`);
				return new Text(text, 0, 0);
			}

			const container = new Container();
			container.addChild(new Text(header, 0, 0));
			for (const child of children) {
				container.addChild(new Spacer(1));
				const childIcon = theme.fg(
					child.status === "completed" ? "success" : child.status === "running" ? "warning" : "error",
					statusIcon(child.status),
				);
				const meta =
					child.tokens > 0 ? theme.fg("dim", ` ${shortCount(child.tokens)}tok $${child.cost.toFixed(4)}`) : "";
				container.addChild(
					new Text(
						`${childIcon} ${theme.fg("accent", child.role)}${child.label ? ` "${child.label}"` : ""} ${theme.fg("muted", child.id)} ${theme.fg("dim", child.status)}${meta}`,
						0,
						0,
					),
				);
				if (child.activity) container.addChild(new Text(theme.fg("dim", `  ${child.activity}`), 0, 0));
				if (child.thinking.trim()) {
					const thinking = truncateHead(child.thinking.trim(), { maxBytes: PER_TASK_BYTES, maxLines: PER_TASK_LINES });
					container.addChild(new Text(theme.fg("dim", "  thinking"), 0, 0));
					container.addChild(new Text(theme.italic(theme.fg("thinkingText", thinking.content)), 0, 0));
					if (thinking.truncated) container.addChild(new Text(theme.fg("dim", "  [thinking truncated]"), 0, 0));
				}
				if (child.error) container.addChild(new Text(theme.fg("error", child.error), 0, 0));
				if (child.output.trim()) container.addChild(new Markdown(child.output.trim(), 0, 0, getMarkdownTheme()));
				else if (!child.error) container.addChild(new Text(theme.fg("dim", "(no output)"), 0, 0));
			}
			return container;
		},

		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			const state = getState();
			const plan = planFleet(state, params.tasks.length);
			// SAFETY: ModelRegistry wraps one ModelRuntime in a private field; sharing it keeps provider auth from parent extensions.
			const modelRuntime = (ctx.modelRegistry as unknown as { runtime: ModelRuntime }).runtime;
			const details: FleetDetails = {
				traceId: state.traceId,
				depth: state.depth,
				remaining: state.budget,
				children: [],
				truncated: false,
			};

			if (!plan.canDelegate) {
				return {
					content: [
						{
							type: "text",
							text: `Cannot delegate: depth ${state.depth}/${state.maxDepth}, subtree budget ${state.budget}. Do the work in this session.`,
						},
					],
					details,
					isError: true,
				};
			}

			const selected = params.tasks.slice(0, plan.count);
			const children: FleetChildDetail[] = selected.map((task, index) => ({
				id: `${state.taskId}.${index + 1}`,
				role: roleName(parseRole(task.role), task.role === undefined),
				label: task.label,
				status: "running",
				error: "",
				output: "",
				thinking: "",
				activity: "",
				tokens: 0,
				cost: 0,
			}));
			let lastEmitAt = 0;
			let pendingEmit: ReturnType<typeof setTimeout> | undefined;
			const emitNow = () => {
				if (pendingEmit) clearTimeout(pendingEmit);
				pendingEmit = undefined;
				lastEmitAt = Date.now();
				const done = children.filter((child) => child.status !== "running").length;
				onUpdate?.({
					content: [{ type: "text", text: `Fleet ${state.traceId.slice(0, 8)} — ${done}/${children.length} done` }],
					details: { ...details, children: children.map((child) => ({ ...child })) },
				});
			};
			const emit = () => {
				const wait = PROGRESS_EMIT_MS - (Date.now() - lastEmitAt);
				if (wait <= 0) emitNow();
				else pendingEmit ??= setTimeout(emitNow, wait);
			};
			emitNow();

			const outcomes = await mapWithConcurrency(
				selected,
				state.concurrency,
				async (task, index) => {
					const taskId = children[index].id;
					const role = roleName(parseRole(task.role), task.role === undefined);
					const outcome = await runChild({
						state,
						plan,
						role,
						label: task.label,
						task: task.task,
						taskId,
						tools: narrowTools(state, plan, role),
						cwd: ctx.cwd,
						model: ctx.model,
						modelRuntime,
						thinking: ctx.thinkingLevel,
						signal,
						register: registerFleet,
						onProgress: (progress) => {
							children[index].output = liveChunk(progress.output);
							children[index].thinking = liveChunk(progress.thinking);
							children[index].activity = progress.activity;
							emit();
						},
					});
					children[index] = childDetail(outcome);
					emit();
					return outcome;
				},
			);

			details.children = outcomes.map(childDetail);
			pi.events.emit(FLEET_RUN_EVENT, {
				traceId: state.traceId,
				depth: state.depth,
				children: outcomes.map((outcome) => ({
					id: outcome.id,
					role: outcome.role,
					label: outcome.label,
					status: outcome.status,
					task: truncateHead(outcome.task, { maxBytes: 512, maxLines: 8 }).content,
					output: truncateHead(outcome.text, { maxBytes: 8192, maxLines: 120 }).content,
					error: truncateHead(outcome.error, { maxBytes: 1024, maxLines: 8 }).content,
				})),
			});
			emitNow();

			const succeeded = outcomes.filter((outcome) => outcome.status === "completed").length;
			const skipped = plan.skipped > 0 ? `, ${plan.skipped} skipped (budget)` : "";
			const clipped = truncateHead(outcomes.map(formatChild).join("\n\n---\n\n"), {
				maxBytes: DEFAULT_MAX_BYTES,
				maxLines: DEFAULT_MAX_LINES,
			});
			details.truncated = clipped.truncated;

			const usage: Usage = zeroUsage();
			for (const outcome of outcomes) addUsage(usage, outcome.usage);

			return {
				content: [
					{
						type: "text",
						text: [
							`Fleet ${state.traceId.slice(0, 8)} depth ${state.depth} — ${succeeded}/${outcomes.length} completed${skipped}`,
							clipped.content,
							clipped.truncated ? "[Output truncated; full per-task output is in tool details.]" : "",
						]
							.filter(Boolean)
							.join("\n\n"),
					},
				],
				details,
				usage,
				isError: outcomes.every((outcome) => outcome.status !== "completed"),
			};
		},
	});
}
