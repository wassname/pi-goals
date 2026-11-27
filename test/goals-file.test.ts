import { visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, it } from "vitest";
import { appendEvidence, dialogue, keepPage, note, section, split, title, view, widgetLines, wordCount } from "../src/goals.js";
import { goalsTemplate } from "../src/prompts.js";
import { GOALS, LOOP, withNote } from "./harness.js";

describe("the page and the agent's notes", () => {
	it("splits at ## Resume here: the page above it, the notes from it to the end", () => {
		const text = withNote(GOALS, "Fitting the bars; rerun at 40 steps if it has not converged.");
		const { page, notes } = split(text);
		expect(page.endsWith(LOOP)).toBe(true);
		expect(notes.startsWith("## Resume here")).toBe(true);
		expect(notes).toContain("## Evidence");
		expect(split("# T\n\nAim.\n")).toEqual({ page: "# T\n\nAim.", notes: "" });
	});

	it("reads headings from the markdown tree, not from lines in code blocks or deeper headings", () => {
		const text = GOALS.replace("Make the plot.", "Make the plot.\n\n```md\n## Resume here\nnot a heading\n```\n\n### Resume here\n\nnot it either");
		expect(split(text).page).toContain("not it either");
		expect(section(text, "Goal")).toContain("not a heading");
		expect(section(text, "loop statement")).toBe(LOOP);
		expect(section(text, "Resume here")).toBe("");
		expect(section(text, "Missing")).toBeUndefined();
		expect(title(text)).toBe("Title");
	});

	it("keepPage undoes a change to the page and keeps the new notes", () => {
		const after = withNote(GOALS.replace("Make the plot.", "Make any plot; stop if none is found."), "new note");
		const kept = keepPage(GOALS, after)!;
		expect(split(kept).page).toBe(split(GOALS).page);
		expect(kept).toContain("new note");
		expect(keepPage(GOALS, withNote(GOALS, "new note"))).toBeUndefined();
		// An edit that also dropped the notes heading is undone whole.
		expect(keepPage(GOALS, "# Title\n\nSomething else.\n")).toBe(GOALS);
	});

	it("appendEvidence adds one list line under ## Evidence, creating it when missing", () => {
		const once = appendEvidence(GOALS, "accepted; reviews/a.json");
		const twice = appendEvidence(once, "second");
		expect(section(twice, "Evidence")).toBe("- accepted; reviews/a.json\n- second");
		expect(split(twice).page).toBe(split(GOALS).page);
		expect(section(appendEvidence("# T\n\nAim.\n", "x"), "Evidence")).toBe("- x");
	});

	it("the template is a valid page that fits the one-page limit", () => {
		expect(wordCount(split(goalsTemplate).page)).toBeLessThan(350);
		expect(section(goalsTemplate, "Loop statement")).toBeUndefined();
		// Every heading after the two the user approves is labelled as agent-written; lookups ignore the label.
		const headings = goalsTemplate.split("\n").filter((line) => line.startsWith("## "));
		expect(headings.slice(0, 2)).toEqual(["## Goal", "## Result mock-up"]);
		for (const heading of headings.slice(2)) expect(heading).toMatch(/^## Slop: /);
		expect(section("## Slop: Notes\n\n- x\n", "Notes")).toBe("- x");
		expect(title(goalsTemplate)).toBe("<short title>");
		for (const name of ["Goal", "Result mock-up", "Concepts", "Jargon", "Notes", "Resume here", "Evidence"]) expect(section(goalsTemplate, name)).toBeDefined();
		expect(goalsTemplate.indexOf("## Goal")).toBeLessThan(goalsTemplate.indexOf("## Result mock-up"));
		expect(goalsTemplate.indexOf("## Result mock-up")).toBeLessThan(goalsTemplate.indexOf("## Slop: Notes"));
	});

	it("re-sends the page, the first lines of the note and the newest evidence, and none of the rest of the appendix", () => {
		const lines = (n: number, word: string) => Array.from({ length: n }, (_, i) => `- ${word} ${i}`).join("\n");
		const text = `${withNote(GOALS, lines(18, "step")).trimEnd()}\n\n${lines(25, "result")}\n\n## OVERNIGHT\n\nNothing else runs until he picks.\n`;
		expect(note(text).split("\n")).toHaveLength(16);
		const sent = view(text);
		for (const kept of ["A plot. Make the plot.", "step 14", "3 more lines are not sent", "5 earlier lines are in the file", "result 24", "result 5"]) expect(sent).toContain(kept);
		expect(sent).not.toMatch(/step 15|result 4\n|OVERNIGHT|until he picks/);
		expect(view(GOALS)).toContain("## Slop: Resume here");
	});
});

describe("what the user typed, for a reader who was not there", () => {
	it("keeps each message whole and in order, quotes the end of the agent message before it once, without signature or path", () => {
		const before = "I wrote file.m.\n\nIt plots the curve in pink.\nShall I go on?\n-- PI/Claude\n/work/.pi/goals/x-v1.md";
		const out = dialogue([{ at: "10:00", text: "make a plot" }, { at: "10:05", text: "I don't like it in pink.\nBrown please.", before }, { at: "10:06", text: "or grey", before }]);
		const at = (s: string) => out.indexOf(s);
		for (const s of ["10:00", "make a plot", "Shall I go on?", "I don't like it in pink.\nBrown please.", "10:06", "or grey"]) expect(at(s)).toBeGreaterThan(-1);
		expect(at("make a plot")).toBeLessThan(at("Shall I go on?"));
		expect(at("Shall I go on?")).toBeLessThan(at("I don't like it in pink."));
		expect(out.split("Shall I go on?")).toHaveLength(2);
		expect(out).not.toMatch(/PI\/Claude|x-v1\.md/);
		expect(dialogue([])).toBe("");
	});

	it("keeps the two ends of a long history and of a long message", () => {
		const lines = dialogue(Array.from({ length: 1500 }, (_, n) => ({ at: "t", text: `message ${n}` }))).split("\n");
		expect(lines).toHaveLength(2000);
		expect(lines).toContain("message 0");
		expect(lines.at(-1)).toBe("message 1499");
		expect(lines).not.toContain("message 700");
		const paste = dialogue([{ at: "t", text: Array.from({ length: 100 }, (_, n) => `row ${n} ${"y".repeat(500)}`).join("\n") }]);
		expect(paste).toMatch(/row 0 y/);
		expect(paste).toMatch(/row 99 y/);
		expect(paste).not.toMatch(/row 50 y/);
		expect(Math.max(...paste.split("\n").map((line) => line.length))).toBeLessThan(400);
	});
});

describe("widget", () => {
	const note = "Saw: two candidate axes.\nNow: mapping at layer 16.\nIf it fails: rerun at 40 steps.\nNeeds you: layer 16 or 20? I use 16 until you say.\nYou should know: the first search did not converge.";
	const text = withNote(GOALS, note);
	const path = { short: ".pi/goals/abc-v1.md", full: "/work/project/.pi/goals/abc-v1.md" };

	it("collapsed: status, needs-you count and short path, the goal, what needs the user, and Now", () => {
		const [header, ...rest] = widgetLines(text, "working", 100, { path });
		for (const s of ["working", "1 needs you", path.short]) expect(header).toContain(s);
		expect(rest.join("\n")).toContain("A plot. Make the plot.");
		expect(rest.join("\n")).toContain("layer 16 or 20?");
		expect(rest.join("\n")).toContain("mapping at layer 16.");
		expect(rest).toHaveLength(3);
		expect(widgetLines(GOALS, "working")).toHaveLength(2);
	});

	it("expanded: the full path, the goal, and only the note lines meant for the user, coloured by kind", () => {
		const style = { fg: (color: string, s: string) => `<${color}>${s}</>` };
		const lines = widgetLines(text, "accepted", 100, { path, expanded: true, style }).join("\n");
		for (const s of [path.full, "A plot. Make the plot.", "<warning>Needs you:", "<accent>You should know:", "Now: mapping"]) expect(lines).toContain(s);
		expect(lines).not.toMatch(/Saw:|If it fails:/);
	});

	it("shows the goal's first paragraph only, ends a long one, and fits any width", () => {
		const long = GOALS.replace("A plot. Make the plot.", `"we want the plot,\nwith error bars." One goal:\n1. find the data\n2. draw it`);
		expect(widgetLines(long, "working")[1]).toContain('"we want the plot, with error bars." One goal:');
		expect(widgetLines(long, "working").join("\n")).not.toContain("find the data");
		const wide = withNote(GOALS.replace("A plot. Make the plot.", "概念 🧪 é ".repeat(100)), "Now: " + "history ".repeat(60));
		for (const expanded of [false, true]) for (const width of [20, 40, 160]) {
			const lines = widgetLines(wide, "paused", width, { path, expanded });
			for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(width);
		}
		// A long goal is cut to a few lines even when expanded.
		expect(widgetLines(GOALS.replace("A plot. Make the plot.", "word ".repeat(300)), "working", 60, { expanded: true }).length).toBeLessThan(8);
	});
});
