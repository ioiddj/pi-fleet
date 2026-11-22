import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { rootState, type FleetState } from "./policy.ts";
import { getPrompt, loadPrompts, promptsPath, savePrompt, type FleetPromptName } from "./prompts.ts";
import { registerFleet } from "./tool.ts";

const PROMPT_CHOICES: { label: string; name: FleetPromptName }[] = [
	{ label: "child system prompt", name: "child" },
	{ label: "/fleet brief", name: "fleetBrief" },
	{ label: "fleet_delegate description", name: "toolDescription" },
	{ label: "fleet_delegate guidelines", name: "toolGuidelines" },
];

export default async function (pi: ExtensionAPI): Promise<void> {
	const warning = await loadPrompts();
	if (warning) pi.on("session_start", (_event, ctx) => { ctx.ui.notify(warning, "warning"); });

	let state: FleetState | undefined;
	const getState = () => (state ??= rootState(process.env, pi.getAllTools().map((tool) => tool.name)));
	// getAllTools includes built-ins reachable through codemode; getActiveTools omits grep/find/ls.
	registerFleet(pi, getState);

	pi.registerCommand("fleet", {
		description: "Run a goal as a parallel fleet of subagents",
		async handler(args, ctx) {
			const goal = args.trim();
			if (!goal) {
				ctx.ui.notify("Usage: /fleet <goal>", "error");
				return;
			}
			pi.sendUserMessage(`${getPrompt("fleetBrief")}\n\nGoal: ${goal}`, ctx.isIdle() ? undefined : { deliverAs: "steer" });
		},
	});

	pi.registerCommand("fleet-prompts", {
		description: "Edit pi-fleet prompts in the TUI",
		async handler(_args, ctx) {
			if (ctx.mode !== "tui") {
				ctx.ui.notify("/fleet-prompts requires the TUI", "error");
				return;
			}
			const choice = await ctx.ui.select("Edit which fleet prompt?", PROMPT_CHOICES.map((entry) => entry.label));
			const selected = PROMPT_CHOICES.find((entry) => entry.label === choice);
			if (!selected) return;

			const edited = await ctx.ui.editor(`${selected.label} (empty resets to default)`, getPrompt(selected.name));
			if (edited === undefined) return;
			try {
				await savePrompt(selected.name, edited);
			} catch (error) {
				ctx.ui.notify(`Could not save prompt: ${error instanceof Error ? error.message : String(error)}`, "error");
				return;
			}
			if (selected.name.startsWith("tool")) registerFleet(pi, getState);
			ctx.ui.notify(`Saved ${selected.label} to ${promptsPath()}`, "info");
		},
	});
}
