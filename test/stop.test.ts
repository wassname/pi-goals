// A stop with the goal open: the fresh judge decides whether the agent goes back to work.
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, it } from "vitest";
import { isPeerRelay, liveDescendants, pickJudgeModel, SUBAGENT_RUNNER } from "../src/index.js";
import { GOALS, type JudgeReply, setup, withNote } from "./harness.js";

const verdict = (value: unknown): JudgeReply => ({ status: "completed", value });
async function working(judge?: JudgeReply, options: Parameters<typeof setup>[0] = {}) {
	const h = setup({ choices: ["Ready"], judge, ...options });
	await h.ready();
	await h.hook("before_agent_start");
	return h;
}
const tool = (h: ReturnType<typeof setup>) => h.hook("tool_call", { toolName: "bash", toolCallId: "c", input: { command: "ls" } });

describe("stop review", () => {
	it("sends the agent back with the fresh judge's one finding, which saw the page, the note, the last message and the user's words", async () => {
		const h = await working(verdict({ verdict: "continue", reason: "The search ran 8 steps and did not converge; the page asks for a found state.", next: "Rerun with 40 steps.", comment: "" }));
		writeFileSync(h.state().file, withNote(GOALS, "Search found nothing; waiting for the user to pick."));
		h.branch.push({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "Drew view 100.\n\nOptions: (a) replicate, (b) larger scale, (c) write up.\nIt waits for your pick." }] } });
		await h.hook("input", { source: "interactive", text: "I'm afk, don't wait for me" });
		const out = await h.settle("No state found. The GPU is idle until you choose.", { entries: [{ type: "custom", customType: "other" }] });
		expect(out.continue).toBe(true);
		expect(out.entries[0]).toEqual({ type: "custom", customType: "other" });
		expect(out.entries[1]).toMatchObject({ type: "custom_message", customType: "goals-stop", display: true });
		for (const kept of ["did not converge", "Next: Rerun with 40 steps.", "not a message from the user", "can be wrong"]) expect(out.entries[1].content).toContain(kept);
		const request = h.requests[0];
		expect(request).toMatchObject({ agent: "pi-goals-judge", context: "fresh", model: "p/m" });
		expect(request.result.schema.properties.verdict.enum).toEqual(["continue", "step_back", "wait", "blocked"]);
		for (const seen of ["Make the plot.", "waiting for the user to pick", "The GPU is idle until you choose.", "(after the agent's message that ended: \"… Drew view 100. / Options: (a) replicate, (b) larger scale, (c) write up. / It waits for your pick.\")\nI'm afk, don't wait for me", "hourly reminder (t1)"]) expect(request.task).toContain(seen);
		expect(h.agents[0].definition.tools).toEqual(["read", "grep", "find", "ls"]);
	});

	it("treats step_back as a continuation that zooms back out to the user's real goal", async () => {
		const h = await working(verdict({ verdict: "step_back", reason: "Spending hours polishing mock tests instead of running the real pilot.", next: "Launch the 1-prompt pilot now.", comment: "" }));
		const out = await h.settle("27 mock tests pass; no run started.");
		expect(out.continue).toBe(true);
		const stop = out.entries.find((e: any) => e.customType === "goals-stop");
		expect(stop.details.summary).toBe("stop reviewed: step_back · Spending hours polishing mock tests instead of running the real pilot.");
		for (const kept of ["zoomed in too close", "Re-aim: Launch the 1-prompt pilot now.", "what you see now"]) expect(stop.content).toContain(kept);
	});

	it.each(["wait", "blocked"])("accepts a stop the judge calls %s: a visible note and no continuation", async (kind) => {
		const h = await working(verdict({ verdict: kind, reason: "Job 1623 is running and its notice wakes the agent.", next: "", comment: "The demo runs on a spectrum direction before the planted-state check." }));
		const out = await h.settle("Queued job 1623; its notice wakes me.");
		expect(out.continue).toBeUndefined();
		expect(out.entries.at(-1).content).toContain(`accepted this stop (${kind}): Job 1623`);
		// A smaller risk the judge noticed goes to the user and the session file, not to the agent.
		const stop = out.entries.find((e: any) => e.customType === "goals-stop");
		expect(stop.content).not.toMatch(/spectrum direction/);
		const aside = out.entries.find((e: any) => e.customType === "goals-user-only");
		expect(aside).toMatchObject({ display: true, content: expect.stringMatching(/comment: The demo runs on a spectrum direction/) });
		// Each shows one dim line, and the whole text when expanded.
		const theme = { fg: (_c: string, t: string) => t };
		const render = (m: any, expanded: boolean) => h.renderers.get(m.customType)({ ...m, role: "custom" }, { expanded, outputPad: 0 }, theme).render(200);
		expect(render(stop, false)).toEqual([expect.stringMatching(new RegExp(`^◦ stop reviewed: ${kind} · Job 1623`))]);
		expect(render(aside, false)).toEqual([expect.stringMatching(/^◦ reviewer, for you: The demo runs on a spectrum direction/)]);
		expect(render(stop, true).join("\n")).toContain("[pi-goals: stop]");
		// The context hook removes it before the agent sees the conversation.
		const context = await h.hook("context", { messages: [{ role: "user", content: "go" }, { role: "custom", customType: "goals-user-only", content: aside.content }] });
		expect(context.messages).toEqual([{ role: "user", content: "go" }]);
		expect(h.ctx.sessionManager.getEntries().filter((e: any) => e.customType === "pi-goals-judge-notes").map((e: any) => e.data.comment)).toEqual(["The demo runs on a spectrum direction before the planted-state check."]);
	});

	it("previews two terminal rows and toggles just the clicked review", () => {
		const h = setup();
		const theme = { fg: (_c: string, t: string) => t };
		const summary = "Review 測試 ".repeat(16) + "end";
		const reviews = ["goals-stop", "goals-user-only"].map(customType =>
			h.renderers.get(customType)({ customType, content: `Full ${customType}`, details: { summary } }, { expanded: false }, theme));
		for (const [index, review] of reviews.entries()) {
			const preview = review.render(51);
			expect(preview).toHaveLength(2);
			for (const line of preview) expect(visibleWidth(line)).toBeLessThanOrEqual(51);
			expect(preview[1]).toContain("…");
			expect(review.render(120)[1]).toContain("end");
			expect(review.handleMouse({ type: "wheel", button: "none" })).toBeUndefined();
			expect(review.handleMouse({ type: "click", button: "right" })).toBeUndefined();
			const click = { type: "click", button: "left" };
			expect(review.handleMouse(click)).toMatchObject({ handled: true });
			expect(review.render(51)[0]).toContain("Full");
			expect(reviews[1 - index].render(51)).toEqual(preview);
			review.handleMouse(click);
			expect(review.render(51)).toEqual(preview);
		}
	});

	it("keeps going while the agent acts, stops asking once it answers without tools, and starts again after a wake from outside", async () => {
		const h = await working(verdict({ verdict: "continue", reason: "r", next: "n", comment: "" }));
		expect((await h.settle()).continue).toBe(true);
		await tool(h);
		expect((await h.settle()).continue).toBe(true);
		expect(await h.settle("No: job 12 is running and wakes me.")).toBeUndefined();
		expect(h.requests).toHaveLength(2);
		await h.hook("before_agent_start");
		expect((await h.settle()).continue).toBe(true);
	});

	it("caps continuations between wakes from outside", async () => {
		const h = await working(verdict({ verdict: "continue", reason: "r", next: "n", comment: "" }));
		let sent = 0;
		for (let n = 0; n < 15; n++) { await tool(h); if ((await h.settle())?.continue) sent++; }
		expect(sent).toBe(10);
	});

	it.each<[string, JudgeReply]>([["fails", { status: "failed", error: "quota" }], ["returns no verdict", verdict({ verdict: "maybe" })]])("asks the agent directly, and says so, when the judge %s", async (_name, judge) => {
		const h = await working(judge);
		const out = await h.settle();
		expect(out.continue).toBe(true);
		expect(out.entries[0].content).toMatch(/stop reviewer could not run \(.+\).*You stopped with the goal open/s);
	});

	it("with the judge off, asks the agent directly once per wake", async () => {
		const h = await working();
		await h.commands.get("goals").handler("judge off", h.ctx);
		const out = await h.settle();
		expect(out.entries[0].content).toContain("If a job, subagent or scheduled check that you started will wake you");
		expect(h.requests).toHaveLength(0);
		expect(await h.settle()).toBeUndefined();
	});

	it("gives way when the user speaks during the review", async () => {
		const h = await working("silent");
		const pending = h.settle();
		await new Promise((resolve) => setTimeout(resolve, 5));
		await h.hook("input", { source: "interactive", text: "wait, one question" });
		expect(await pending).toBeUndefined();
		expect(h.ctx.status).toMatch(/^goal working/);
	});

	it.each([
		// A real child process whose command line carries the runner's path, as a background subagent's does.
		["subagent", () => spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)", "--", `/x/node_modules/${SUBAGENT_RUNNER}-preload.mjs`], { stdio: "ignore" })],
		// Keep the login shell alive: bash can exec an external command like sleep, replacing its own argv.
		["background process", () => spawn("/bin/bash", ["-lc", "read -t 30"], { detached: true })],
	])("leaves the agent idle while a %s of this session is running, and reviews the stop once it has exited", async (_kind, start) => {
		const h = await working(verdict({ verdict: "continue", reason: "r", next: "n", comment: "" }));
		const child = (start as () => ReturnType<typeof spawn>)();
		try {
			await expect.poll(() => liveDescendants()).toBe(1);
			expect(await h.settle("Helper is drawing the map.")).toBeUndefined();
			expect(h.requests).toHaveLength(0);
		} finally {
			child.kill();
			await new Promise((resolve) => child.once("exit", resolve));
		}
		await expect.poll(() => liveDescendants()).toBe(0);
		expect((await h.settle()).continue).toBe(true);
	});

	it("tags peer-agent relays separately from direct user messages in judge history", async () => {
		const h = await working(verdict({ verdict: "wait", reason: "ok", next: "", comment: "" }));
		await h.hook("input", { source: "interactive", text: "[from agy/Gemini 4 Neon (/repo) | reply via herdr] Proceed with 27B." });
		await h.hook("input", { source: "interactive", text: "**From supervisor**\nCheck the logs." });
		await h.hook("input", { source: "interactive", text: "yes go ahead" });
		await h.settle("Running 27B fit.");
		const task = h.requests[0].task as string;
		expect(isPeerRelay("[from agy/Gemini] hi")).toBe(true);
		expect(isPeerRelay("yes go ahead")).toBe(false);
		expect(task).toContain("### Peer agent (relayed, not typed directly by the user),");
		expect(task).toContain("### User,");
	});

	it("picks a cross-family enabled available model for the default judge, falling back to the session model", () => {
		const available = [
			{ provider: "openai-codex", id: "gpt-6.3-astra" },
			{ provider: "anthropic", id: "claude-opus-5-5" },
			{ provider: "openrouter", id: "deepseek/deepseek-v4" },
			{ provider: "fireworks", id: "glm-5p3-flash" },
		];
		const enabled = ["openrouter/deepseek/deepseek-v4", "fireworks/glm-5p3-flash", "anthropic/claude-opus-5-5", "openai-codex/gpt-6.3-astra"];
		const registry = { getAvailable: () => available } as any;
		expect(pickJudgeModel({ model: available[0] as any, modelRegistry: registry }, enabled)).toBe("anthropic/claude-opus-5-5");
		expect(pickJudgeModel({ model: available[1] as any, modelRegistry: registry }, enabled)).toBe("openai-codex/gpt-6.3-astra");
		expect(pickJudgeModel({ model: available[0] as any, modelRegistry: undefined as any }, enabled)).toBe("openai-codex/gpt-6.3-astra");
	});

	it("does not review a stop while planning or paused, after an error or abort, or when more work is already queued", async () => {
		const h = await working(verdict({ verdict: "continue", reason: "r", next: "n", comment: "" }));
		expect(await h.settle("x", { outcome: "aborted" })).toBeUndefined();
		expect(await h.settle("x", { outcome: "error" })).toBeUndefined();
		expect(await h.settle("x", { continue: true })).toBeUndefined();
		expect(await h.settle("x", { context: { llmMessages: [], pendingMessages: [{ role: "user" }] } })).toBeUndefined();
		await h.commands.get("goals").handler("pause", h.ctx);
		expect(await h.settle()).toBeUndefined();
		const planning = setup({ judge: verdict({ verdict: "continue", reason: "r", next: "n", comment: "" }) });
		await planning.commands.get("goals").handler("new", planning.ctx);
		expect(await planning.settle()).toBeUndefined();
		expect(h.requests).toHaveLength(0);
	});
});
