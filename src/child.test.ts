import { describe, expect, it } from "vitest";
import { assistantContent } from "./child.ts";

describe("assistantContent", () => {
	it("keeps thinking blocks out of the answer text", () => {
		const content = assistantContent({
			content: [
				{ type: "thinking", thinking: "check auth" },
				{ type: "thinking", thinking: "then tests" },
				{ type: "text", text: "done" },
			],
		});
		expect(content.text).toBe("done");
		expect(content.thinking).toBe("check auth\n\nthen tests");
	});

	it("ignores redacted and empty thinking", () => {
		const content = assistantContent({
			content: [
				{ type: "thinking", thinking: "opaque", redacted: true },
				{ type: "thinking", thinking: "  " },
				{ type: "text", text: "ok" },
			],
		});
		expect(content.thinking).toBe("");
		expect(content.text).toBe("ok");
	});
});
