import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import register from "./index.ts";
import { savePrompt, setPrompt } from "./prompts.ts";

vi.mock("./prompts.ts", async (importOriginal) => {
	const actual = await importOriginal<typeof import("./prompts.ts")>();
	return { ...actual, savePrompt: vi.fn().mockResolvedValue(undefined) };
});

const savePromptMock = vi.mocked(savePrompt);

interface MockCommand {
	handler: (args: string, ctx: unknown) => Promise<void>;
}

interface MockCtx {
	isIdle?: () => boolean;
	mode?: string;
	ui: { notify: ReturnType<typeof vi.fn>; select?: unknown; editor?: unknown };
}

async function captureCommand(): Promise<{ command: MockCommand; commands: Record<string, MockCommand>; pi: ExtensionAPI; sendUserMessage: ReturnType<typeof vi.fn> }> {
	let command: MockCommand = { handler: async () => {} };
	const commands: Record<string, MockCommand> = {};
	const sendUserMessage = vi.fn().mockResolvedValue(undefined);
	// SAFETY: the mock only needs registerTool/registerCommand/sendUserMessage.
	const pi = {
		registerTool: vi.fn(),
		registerCommand: (name: string, definition: MockCommand) => {
			commands[name] = definition;
			if (name === "fleet") command = definition;
		},
		sendUserMessage,
	} as unknown as ExtensionAPI;
	await register(pi);
	setPrompt("fleetBrief", ""); // Ignore user overrides so the assertions test the built-in brief.
	return { command, commands, pi, sendUserMessage };
}

// SAFETY: the handler only reads isIdle and ui.notify.
const idleCtx: MockCtx = { isIdle: () => true, ui: { notify: vi.fn() } };

describe("/fleet command", () => {
	it("injects a parallel brief with the user's goal", async () => {
		const { command, sendUserMessage } = await captureCommand();
		await command.handler("review auth", idleCtx);
		const text = sendUserMessage.mock.calls[0][0] as string;
		expect(text).toContain("fleet_delegate");
		expect(text).toContain("4-12 independent tasks");
		expect(text).toContain("Goal: review auth");
	});

	it("warns instead of sending an empty goal", async () => {
		const { command, sendUserMessage } = await captureCommand();
		const ctx: MockCtx = { ...idleCtx, ui: { notify: vi.fn() } };
		await command.handler("   ", ctx);
		expect(ctx.ui.notify).toHaveBeenCalled();
		expect(sendUserMessage).not.toHaveBeenCalled();
	});

	it("re-registers fleet_delegate after a tool prompt edit", async () => {
		const { commands, pi } = await captureCommand();
		const ctx = {
			mode: "tui",
			ui: {
				select: vi.fn().mockResolvedValue("fleet_delegate description"),
				editor: vi.fn().mockResolvedValue("edited description"),
				notify: vi.fn(),
			},
		} as MockCtx;

		await commands["fleet-prompts"].handler("", ctx);

		expect(savePromptMock).toHaveBeenCalledWith("toolDescription", "edited description");
		expect(pi.registerTool).toHaveBeenCalledTimes(2);
	});
});
