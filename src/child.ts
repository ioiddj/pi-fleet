/**
 * Child session lifecycle: create an isolated in-memory Pi session, stream
 * bounded progress to the parent, and return one aggregated outcome.
 */
import type { Usage } from "@earendil-works/pi-ai";
import {
	createAgentSession,
	type CreateAgentSessionOptions,
	DefaultResourceLoader,
	getAgentDir,
	type ExtensionAPI,
	isToolCallEventType,
	type ModelRuntime,
	SessionManager,
} from "@earendil-works/pi-coding-agent";
import {
	TOOL_NAME,
	type FleetState,
	type FleetPlan,
	type FleetRole,
	childState,
	isOrchestratorGateCommand,
	systemPrompt,
	taskPrompt,
} from "./policy.ts";

const PROGRESS_THROTTLE_MS = 100;

interface MessageContent {
	readonly type: string;
	readonly text?: string;
	readonly thinking?: string;
	readonly redacted?: boolean;
}

/** Pi keeps reasoning in `thinking` blocks; keep it separate from the answer the parent sees. */
export function assistantContent(message: { content: readonly MessageContent[] }): { text: string; thinking: string } {
	let text = "";
	const thinking: string[] = [];
	for (const block of message.content) {
		if (block.type === "text") text += block.text ?? "";
		else if (block.type === "thinking" && !block.redacted && block.thinking?.trim()) thinking.push(block.thinking.trim());
	}
	return { text, thinking: thinking.join("\n\n") };
}

export interface ChildProgress {
	readonly output: string;
	readonly thinking: string;
	readonly activity: string;
}

export type FleetRegistrar = (pi: ExtensionAPI, getState: () => FleetState) => void;

export interface ChildRequest {
	readonly state: Readonly<FleetState>;
	readonly plan: Readonly<FleetPlan>;
	readonly role: FleetRole;
	readonly label: string | undefined;
	readonly task: string;
	readonly taskId: string;
	readonly tools: readonly string[];
	readonly cwd: string;
	readonly model: CreateAgentSessionOptions["model"];
	readonly modelRuntime: ModelRuntime;
	readonly thinking: CreateAgentSessionOptions["thinkingLevel"];
	readonly signal: AbortSignal | undefined;
	readonly register: FleetRegistrar;
	readonly onProgress?: (progress: ChildProgress) => void;
}

export interface ChildOutcome {
	id: string;
	label: string | undefined;
	role: FleetRole;
	task: string;
	status: "completed" | "failed" | "aborted";
	text: string;
	thinking: string;
	error: string;
	usage: Usage;
}

export function zeroUsage(): Usage {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

export function addUsage(target: Usage, source: Usage): void {
	target.input += source.input;
	target.output += source.output;
	target.cacheRead += source.cacheRead;
	target.cacheWrite += source.cacheWrite;
	target.totalTokens += source.totalTokens;
	target.cost.input += source.cost.input;
	target.cost.output += source.cost.output;
	target.cost.cacheRead += source.cost.cacheRead;
	target.cost.cacheWrite += source.cost.cacheWrite;
	target.cost.total += source.cost.total;
}

export async function runChild(req: ChildRequest): Promise<ChildOutcome> {
	const outcome: ChildOutcome = {
		id: req.taskId,
		label: req.label,
		role: req.role,
		task: req.task,
		status: "failed",
		text: "",
		thinking: "",
		error: "",
		usage: zeroUsage(),
	};

	const combined = req.signal ?? new AbortController().signal;
	if (combined.aborted) {
		outcome.status = "aborted";
		outcome.error = "Fleet task aborted before starting";
		return outcome;
	}

	const state = childState(req.state, req.plan, req.taskId, req.tools);
	let session: Awaited<ReturnType<typeof createAgentSession>>["session"] | undefined;
	let unsubscribe: (() => void) | undefined;
	let resolveAbort: (() => void) | undefined;
	const onAbort = () => {
		if (session) void session.abort();
	};
	combined.addEventListener("abort", onAbort, { once: true });

	try {
		const loader = new DefaultResourceLoader({
			cwd: req.cwd,
			agentDir: getAgentDir(),
			noExtensions: true,
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
			appendSystemPrompt: [
				systemPrompt(req.role, state.traceId, req.taskId, state.depth, state.tools.includes(TOOL_NAME)),
			],
			extensionFactories: [
				(pi) => {
					if (state.depth < state.maxDepth && state.budget > 0) req.register(pi, () => state);
					pi.on("tool_call", async (event) => {
						if (isToolCallEventType("bash", event) && isOrchestratorGateCommand(event.input.command)) {
							return {
								block: true,
								reason: "Fleet children code and self-review; the orchestrator runs typecheck/lint/format/autofix/build/full-suite gates once over merged work.",
							};
						}
					});
				},
			],
		});
		await loader.reload();

		const created = await createAgentSession({
			cwd: req.cwd,
			model: req.model,
			modelRuntime: req.modelRuntime,
			thinkingLevel: req.thinking,
			tools: [...req.tools],
			resourceLoader: loader,
			sessionManager: SessionManager.inMemory(req.cwd),
		});
		session = created.session;
		if (combined.aborted) throw new Error("Fleet task aborted before starting");

		let progress: ChildProgress = { output: "", thinking: "", activity: "" };
		let lastProgress = "";
		let lastReportAt = 0;
		const report = (force = false) => {
			const now = Date.now();
			if (!force && now - lastReportAt < PROGRESS_THROTTLE_MS) return;
			const key = `${progress.output}\u0000${progress.thinking}\u0000${progress.activity}`;
			if (key === lastProgress) return;
			lastProgress = key;
			lastReportAt = now;
			req.onProgress?.({ ...progress });
		};
		unsubscribe = session.subscribe((event) => {
			if (event.type === "message_update" && event.message.role === "assistant") {
				const content = assistantContent(event.message);
				progress = { ...progress, output: content.text.trim(), thinking: content.thinking };
				report();
			} else if (event.type === "tool_execution_start") {
				progress = { ...progress, activity: `running ${event.toolName}` };
				report(true);
			} else if (event.type === "tool_execution_end") {
				progress = { ...progress, activity: "" };
				report(true);
			}
		});

		const run = session.prompt(taskPrompt(req.taskId, req.label, req.role, req.task));
		void run.catch(() => {});
		const aborted = new Promise<void>((resolve) => {
			const onRaceAbort = () => resolve();
			resolveAbort = onRaceAbort;
			combined.addEventListener("abort", onRaceAbort, { once: true });
		});
		await Promise.race([run, aborted]);

		for (const message of session.messages) {
			if (message.role === "assistant") {
				const content = assistantContent(message);
				addUsage(outcome.usage, message.usage);
				outcome.error ||= message.errorMessage ?? "";
				outcome.text += content.text;
				if (content.thinking) outcome.thinking += `${content.thinking}\n\n`;
			} else if (message.role === "toolResult" && message.toolName === TOOL_NAME && message.usage) {
				addUsage(outcome.usage, message.usage);
			}
		}
		outcome.text = outcome.text.trim();
		outcome.thinking = outcome.thinking.trim();
		if (combined.aborted) {
			outcome.status = "aborted";
			outcome.error ||= "Aborted";
		} else if (outcome.error) {
			outcome.status = "failed";
		} else {
			outcome.status = "completed";
		}
		return outcome;
	} catch (error) {
		outcome.status = combined.aborted ? "aborted" : "failed";
		outcome.error = error instanceof Error ? error.message : String(error);
		return outcome;
	} finally {
		combined.removeEventListener("abort", onAbort);
		if (resolveAbort) combined.removeEventListener("abort", resolveAbort);
		unsubscribe?.();
		session?.dispose();
	}
}
