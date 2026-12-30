// PI/OpenAI: one agent, one goal page, human Ready, a stock scheduled loop, and a fresh judge at a stop and at completion.
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import type { ContextEvent, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { sliceByColumn, Text, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import type { UserMessage } from "./goals.js";
import { appendEvidence, BEFORE_LINES, dialogue, keepPage, lastLines, lineCount, NOTE_LINES, NOTES, needsYou, noteIsReadable, PAGE_WORDS, READ_WORDS, section, split, stamp, widgetLines, wordCount } from "./goals.js";
import { decideSignOff, runJudge, signOffTask, stopVerdict } from "./judge.js";
import * as prompts from "./prompts.js";

const STATE = "pi-goals-single-agent";
const JUDGE_NOTES = "pi-goals-judge-notes";
/** Chat messages for the user only: the context hook removes them before the agent sees the conversation. */
const USER_ONLY = "goals-user-only";
/** The user's own messages, kept in the session so the newest survive compaction. */
const USER_MESSAGE = "pi-goals-user-message";
const RECENT_MESSAGES = 5;
const MESSAGE_CHARS = 4000;
const LAST_REPLY_CHARS = 8000;
const STOP_JUDGE_MS = 180_000;
/** Continuations after one wake from outside (the user, a reminder, a job notice): a mistaken reviewer cannot spin. */
const MAX_CONTINUES = 10;
interface State {
	owner: string;
	phase: "planning" | "working" | "paused" | null;
	planningCancelled?: true;
	reminderSource?: string;
	/** The scheduler could not be used, so there are no reminders. */
	reminderWarning?: boolean;
	file?: string;
	/** Identifies this Ready's scheduled wakes; older or foreign wakes are dropped. */
	token?: string;
	judge: boolean;
	model?: string;
	/** The goal is finished: accepted by the sign-off judge, or self-verified with the judge off. */
	done?: "accepted" | "self-verified";
}
// wassname 2026-11-07: pi-subagents ends each successful completion notice with this text, which asks the
// agent to report and forbids a quiet stop; while goals run it pulls the agent into reporting. Matched exactly
// (test/real-parsers.test.ts checks it against the installed pi-subagents); failed or stopped runs keep their text.
export const SUBAGENT_COMPLETION_ACTION = "Read the saved results above and resume the already-authorized parent task, or report completion. If approval is required, explicitly ask the user. Do not silently yield, rerun completed work, or infer new authorization.";
type Messages = ContextEvent["messages"];
/** The same array when nothing changed, so unchanged history keeps its prompt cache. */
function quietSubagentNotices(messages: Messages): Messages {
	let changed = false;
	const out = messages.map((message) => {
		if (message.role !== "custom" || typeof message.content !== "string" || !message.content.includes(SUBAGENT_COMPLETION_ACTION)) return message;
		// Failed, stopped or paused runs keep the push; the silent-wake reminder carries no runs and points at the notices.
		const details = message.details as { runs?: { status?: string }[]; outcome?: string } | undefined;
		const completed = message.customType === "subagent-notify" ? Boolean(details?.runs?.length && details.runs.every((run) => run.status === "completed"))
			: message.customType === "subagent-incremental-child-notify" ? details?.outcome === "completed"
			: message.customType === "subagent-completion-unanswered";
		if (!completed) return message;
		changed = true;
		return { ...message, content: message.content.replaceAll(`\n\nParent action: ${SUBAGENT_COMPLETION_ACTION}`, "").replaceAll(` ${SUBAGENT_COMPLETION_ACTION}`, "") };
	});
	return changed ? out : messages;
}

// --- The reminder: the stock scheduler's commands, never its implementation or storage (PI/OpenAI). ---
const realpath = (p: string) => { try { return realpathSync(p); } catch { return p; } };
export const marker = (token: string) => `pi-goals-loop:${token}`;
export const wakeToken = (text: string) => /^\[Scheduled task [^\]\n]+ fired\][\s\S]*\npi-goals-loop:([\w-]+)\s*$/.exec(text)?.[1];
export function wakeSchedule(text: string): { id: string; schedule: string } {
	const match = /^\[Scheduled task ([^\]\n]+) fired\][\s\S]*?\nSchedule: ([^\n]+)\n/.exec(text);
	if (!match) throw new Error("Scheduler wake has no Schedule line; the pi-scheduler header format changed.");
	return { id: match[1], schedule: match[2] };
}

function compatible(path: string): boolean {
	for (let dir = dirname(path); ; dir = dirname(dir)) {
		const file = join(dir, "package.json");
		if (existsSync(file)) {
			const pkg = JSON.parse(readFileSync(file, "utf8"));
			const version = /^(\d+)\.(\d+)\.(\d+)$/.exec(pkg.version ?? "");
			return pkg.name === "@jl1990/pi-scheduler" && !!version && (+version[1] > 0 || +version[2] >= 6);
		}
		if (dirname(dir) === dir) return false;
	}
}

export function schedulerCommand(pi: ExtensionAPI, name: string, source?: string): { name: string; source: string } {
	const commands = pi.getCommands().filter(c => c.source === "extension" && c.sourceInfo?.path && (c.name === name || c.name.startsWith(`${name}:`)) && (!source || realpath(c.sourceInfo.path) === source) && compatible(c.sourceInfo.path));
	if (commands.length !== 1) throw new Error(prompts.schedulerUnavailable);
	return { name: commands[0].name, source: realpath(commands[0].sourceInfo.path) };
}

export function startLoop(pi: ExtensionAPI, ctx: ExtensionContext, token: string, source: string): void {
	if (!ctx.sessionManager.getSessionFile()) throw new Error("The goals loop needs a saved Pi session.");
	pi.sendUserMessage(`/${schedulerCommand(pi, "schedule", source).name} prompt every 1h :: ${marker(token)}`, { expandPromptTemplates: true, deliverAs: "followUp" });
}

/** The scheduler's id for this reminder, from the receipt it records in the session. */
export function loopTaskId(ctx: ExtensionContext, token: string): string | undefined {
	return ctx.sessionManager.getBranch().flatMap((entry) => {
		const task = entry.type === "custom_message" && entry.customType === "scheduled-task" ? (entry.details as { task?: { id: string; prompt: string } } | undefined)?.task : undefined;
		return task?.prompt === marker(token) ? [task.id] : [];
	}).at(-1);
}

export function stopLoop(pi: ExtensionAPI, id: string, source?: string): void {
	pi.sendUserMessage(`/${schedulerCommand(pi, "schedule-remove", source).name} ${id}`, { expandPromptTemplates: true, deliverAs: "followUp" });
}

// --- Is a background subagent of this session still running? A snapshot of the processes below this one, not a wait:
// the run's own completion notice wakes the session. After wassname/pi-intercom-supervisor (from @monotykamary/pi-supervisor, MIT). ---
const run = promisify(execFile);
/** pi-subagents 0.84 runs a background child in `node --import …/pi-subagents/runner-peer-preload.mjs …`, below the parent Pi
 * (seen with ps on Pi 1.6, 2026-11-27). A foreground child shares the parent's process and blocks its turn, so it never meets a stop. */
export const SUBAGENT_RUNNER = "pi-subagents/runner-peer";

/** A background process of the process tool: a login shell started directly by Pi (\`bash -lc <command>\`). The bash
 * tool runs \`bash -c\` and has finished by the time the agent stops (checked on Pi 1.6 and @aliou/pi-processes). */
export const BACKGROUND_SHELL = /^\S*\/(ba|z|da)?sh -lc /;
/** How many processes below this one are a pi-subagents runner, or a background process of the process tool. */
export async function liveDescendants(root = process.pid): Promise<number> {
	if (process.platform !== "linux" && process.platform !== "darwin") return 0;
	const { stdout } = await run("ps", ["-eo", "pid=,ppid=,args="], { maxBuffer: 16 * 1024 * 1024 });
	const rows = stdout.split("\n").map((line) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line)).flatMap((match) => match ? [{ pid: Number(match[1]), ppid: Number(match[2]), args: match[3] }] : []);
	const below = new Set([root]);
	for (let grew = true; grew;) {
		grew = false;
		for (const row of rows) if (below.has(row.ppid) && !below.has(row.pid)) { below.add(row.pid); grew = true; }
	}
	return rows.filter((row) => row.pid !== root && below.has(row.pid) && (row.args.includes(SUBAGENT_RUNNER) || (row.ppid === root && BACKGROUND_SHELL.test(row.args)))).length;
}

const initial = (owner: string): State => ({ owner, phase: null, judge: true });
const result = (text: string) => ({ content: [{ type: "text" as const, text }], details: {} });
const handled = { action: "handled" as const };
const errorMessage = (error: unknown) => error instanceof Error ? error.message : String(error);
const clip = (text: string, chars: number) => text.length > chars ? `${text.slice(0, chars / 2)}\n… (middle cut; the session transcript has it) …\n${text.slice(-chars / 2)}` : text;

/** Text of the last assistant message: what the agent said as it stopped. */
function lastReply(messages: { role: string; content: unknown }[]): string {
	const content = [...messages].reverse().find((message) => message.role === "assistant")?.content;
	const text = typeof content === "string" ? content : Array.isArray(content) ? content.flatMap((part) => part?.type === "text" ? [String(part.text)] : []).join("\n") : "";
	return clip(text.trim(), LAST_REPLY_CHARS);
}

/** Peer-agent messages injected over herdr (`[from ...]`) or pi-intercom (`**From ...**`) are not typed directly by the user. */
export const isPeerRelay = (text: string) => /^\s*(\[from [^\]]+\]|\*\*From [^\n*]+\*\*)/i.test(text);

const AGGREGATOR_PROVIDERS = new Set(["openrouter", "deepinfra", "fireworks", "together", "groq", "replicate"]);
/** Broad model family so the default judge can come from a different family than the worker. */
export function modelFamily(provider: string, id: string): string {
	const name = `${provider}/${id}`.toLowerCase();
	if (/\bclaude\b|anthropic/.test(name)) return "anthropic";
	if (/\b(gpt|codex|o[134])\b|openai/.test(name)) return "openai";
	if (/\bgemini\b|google/.test(name)) return "google";
	if (/\bdeepseek\b/.test(name)) return "deepseek";
	if (/\bglm\b/.test(name)) return "glm";
	if (/\bqwen\b/.test(name)) return "qwen";
	return provider.toLowerCase();
}

function readEnabledModels(agentDir = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi/agent")): string[] {
	try {
		const raw = JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf8")) as { enabledModels?: unknown };
		return Array.isArray(raw.enabledModels) ? raw.enabledModels.filter((m): m is string => typeof m === "string") : [];
	} catch { return []; }
}

/** Pick an enabled, available model from a different family than the worker; fall back to the session model. */
export function pickJudgeModel(ctx: Pick<ExtensionContext, "model" | "modelRegistry">, enabled = readEnabledModels()): string | undefined {
	if (!ctx.model) return undefined;
	const same = `${ctx.model.provider}/${ctx.model.id}`;
	const available = ctx.modelRegistry?.getAvailable?.();
	if (!available?.length || !enabled.length) return same;
	const byKey = new Map(available.map((m) => [`${m.provider}/${m.id}`, m]));
	const workerFamily = modelFamily(ctx.model.provider, ctx.model.id);
	const candidates = enabled
		.map((key) => byKey.get(key))
		.filter((m): m is NonNullable<typeof m> => m !== undefined && modelFamily(m.provider, m.id) !== workerFamily);
	if (!candidates.length) return same;
	const direct = candidates.filter((m) => !AGGREGATOR_PROVIDERS.has(m.provider.toLowerCase()));
	const pool = direct.length ? direct : candidates;
	const strong = pool.filter((m) => !/\b(flash|mini|lite|haiku|nano)\b/i.test(m.id));
	const chosen = (strong.length ? strong : pool)[0];
	return `${chosen.provider}/${chosen.id}`;
}

export default function piGoals(pi: ExtensionAPI): void {
	let state = initial("");
	let generation = 0;
	let reviewRequested = false;
	let resyncDue = false;
	let reviewing = false;
	let judging = false;
	let kickoff: string | undefined;
	/** The page as last seen. A change that the agent's edit tools did not make is taken as the user's. */
	let page = "";
	/** Since the last wake from outside: continuations sent, and tool calls in the run that is ending. */
	let continues = 0;
	let toolCalls = 0;
	let stopReview: AbortController | undefined;
	const textBefore = new Map<string, string>();
	const persist = () => pi.appendEntry(STATE, { ...state });
	// A judge's comment to the user and its feedback on the review itself: kept in the session file, never sent to the agent.
	const keepFeedback = (review: string, feedback = "", comment = "") => { if (feedback.trim() || comment.trim()) pi.appendEntry(JUDGE_NOTES, { at: stamp(), review, comment: comment.trim(), feedback: feedback.trim() }); };
	const read = () => readFileSync(state.file!, "utf8");
	const save = (text: string) => writeFileSync(state.file!, text);
	const judgeModel = (ctx: ExtensionContext) => state.model ?? pickJudgeModel(ctx);
	const said = (ctx: ExtensionContext) => ctx.sessionManager.getBranch().flatMap((entry) => entry.type === "custom" && entry.customType === USER_MESSAGE ? [entry.data as UserMessage] : []);
	/** For the worker after compaction: its newest exchanges with the user. For a judge: the whole history, within its line budget. */
	const recent = (ctx: ExtensionContext) => dialogue(said(ctx).slice(-RECENT_MESSAGES));
	const history = (ctx: ExtensionContext) => dialogue(said(ctx));
	/** Keep what the user typed (or a tagged peer relay), with the end of the agent message it answered. */
	function keepMessage(ctx: ExtensionContext, text: string) {
		const replies = ctx.sessionManager.getBranch().flatMap((entry) => entry.type === "message" && entry.message.role === "assistant" ? [entry.message] : []);
		const before = lastLines(lastReply(replies.slice(-1)), BEFORE_LINES);
		pi.appendEntry(USER_MESSAGE, { at: stamp(), text: clip(text, MESSAGE_CHARS), ...(before ? { before } : {}), ...(isPeerRelay(text) ? { peer: true } : {}) } satisfies UserMessage);
	}
	function pageMoved(): boolean {
		const now = split(read()).page;
		if (now === page) return false;
		page = now;
		return true;
	}
	function requirePage(text: string) {
		if (!section(text, "Goal") || section(text, NOTES) === undefined) throw new Error(prompts.pageIncomplete);
	}

	// A click on the widget flips it; so does Pi's ctrl+o (app.tools.expand), read at each render.
	let clicked = false;

	function refresh(ctx: ExtensionContext) {
		if (!state.file) {
			ctx.ui.setStatus("goals", undefined);
			ctx.ui.setWidget("goals", undefined);
			return;
		}
		try {
			const text = read();
			const status = state.done ?? state.phase ?? "";
			const scheduler = state.phase === "working" && state.reminderWarning ? " · no reminders" : "";
			const asks = state.phase === "planning" ? 0 : needsYou(text).length;
			const path = { short: relative(ctx.cwd, state.file), full: state.file };
			// While planning there is no widget, so the status line carries the path.
			ctx.ui.setStatus("goals", `goal ${status}${scheduler}${asks ? ` · ${asks} need${asks === 1 ? "s" : ""} you` : ""}${state.phase === "planning" ? ` · ${path.short}` : ""}`);
			if (state.phase === "planning") ctx.ui.setWidget("goals", undefined);
			else if (ctx.mode === "tui") {
				let cached: { width: number; expanded: boolean; lines: string[] } | undefined;
				ctx.ui.setWidget("goals", (_tui, theme) => ({
					render: (width) => {
						const expanded = clicked !== ctx.ui.getToolsExpanded();
						if (cached?.width !== width || cached.expanded !== expanded) cached = { width, expanded, lines: widgetLines(text, status, width, { expanded, path, style: { fg: (color, s) => theme.fg(color, s) } }) };
						return cached.lines;
					},
					handleMouse: (event) => {
						if (event.type !== "click" || event.button !== "left") return undefined;
						clicked = !clicked;
						return { handled: true };
					},
					invalidate() { cached = undefined; },
				}));
			} else ctx.ui.setWidget("goals", widgetLines(text, status, undefined, { path }));
		} catch (error) { ctx.ui.setWidget("goals", [String(error)]); }
	}

	/** Remove a reminder of ours from the scheduler. */
	function removeTask(ctx: ExtensionContext, id: string, source?: string) {
		try { stopLoop(pi, id, source); }
		catch (error) { ctx.ui.notify(prompts.schedulerCleanupFailed(id, errorMessage(error)), "warning"); }
	}
	/** End this Ready's reminder. A wake from it that arrives later is dropped and its task removed then. */
	function endReminder(ctx: ExtensionContext) {
		const id = state.token && loopTaskId(ctx, state.token);
		if (id) removeTask(ctx, id, state.reminderSource);
		state = { ...state, token: undefined, reminderSource: undefined, reminderWarning: undefined };
	}
	function pause(ctx: ExtensionContext) {
		kickoff = undefined;
		stopReview?.abort();
		endReminder(ctx);
		state = { ...state, phase: "paused" };
		generation++; persist(); refresh(ctx);
	}

	function clear(ctx: ExtensionContext) {
		const planningCancelled = state.phase === "planning" || state.planningCancelled;
		if (state.token) pause(ctx);
		state = { ...initial(ctx.sessionManager.getSessionId()), planningCancelled };
		generation++; resyncDue = false; reviewRequested = false;
		textBefore.clear();
		persist(); refresh(ctx);
	}

	const notice = (message: string) => pi.sendMessage({ customType: "goals-startup", content: message, display: true }, { triggerTurn: false });
	function scheduleReminder(ctx: ExtensionContext) {
		try {
			const { source } = schedulerCommand(pi, "schedule");
			schedulerCommand(pi, "schedule-remove", source);
			state = { ...state, reminderSource: source }; persist();
			startLoop(pi, ctx, state.token!, source);
		} catch (error) {
			state = { ...state, reminderWarning: true }; persist(); refresh(ctx);
			notice(prompts.reminderWarning(errorMessage(error)));
		}
	}
	function begin(ctx: ExtensionContext, approved = read()) {
		const text = read();
		if (text !== approved) { notice(prompts.changedPlan); return; }
		requirePage(text);
		const token = randomUUID();
		state = { ...state, phase: "working", token, done: undefined };
		page = split(text).page;
		generation++; persist(); refresh(ctx);
		scheduleReminder(ctx);
		kickoff = token;
		pi.sendUserMessage(prompts.startWork(token), { deliverAs: "steer" });
	}

	async function review(ctx: ExtensionContext) {
		if (reviewing || state.phase !== "planning" || !ctx.hasUI) return;
		reviewing = true;
		const current = generation;
		try {
			while (current === generation) {
				const text = read();
				requirePage(text);
				pi.sendMessage({ customType: "goals-draft", content: text, display: true });
				// Discuss (or Escape) closes the menu and keeps planning, so the user can answer in chat.
				const choice = await ctx.ui.select(`Goal: ${relative(ctx.cwd, state.file!)}`, ["Ready", "Discuss in chat", "Edit", "Cancel"]);
				if (current !== generation) return;
				if (choice === "Ready") return begin(ctx, text);
				if (choice === "Edit") {
					const edited = await ctx.ui.editor("Edit goal", text);
					if (current !== generation) return;
					if (edited !== undefined) save(edited);
					continue;
				}
				if (choice === "Cancel") clear(ctx);
				return;
			}
		} finally { reviewing = false; }
	}

	pi.registerCommand("goals", {
		description: "Goals: new [idea], review, replan, pause, resume, clear, judge [off|on|provider/model]",
		handler: async (args, ctx) => {
			try {
				let arg = args.trim();
				if (!arg) arg = (await ctx.ui.select("Goals", state.file ? ["review", "replan", "pause", "resume", "clear"] : ["new"])) ?? "";
				if (!arg) return;
				if (arg === "clear") return clear(ctx);
				if (arg === "pause") { if (state.phase === "working") pause(ctx); return; }
				if (arg === "replan") {
					if (state.phase !== "working" && state.phase !== "paused") throw new Error("Replan reopens an approved goal page; use /goals new first.");
					kickoff = undefined;
					stopReview?.abort();
					endReminder(ctx);
					state = { ...state, phase: "planning", done: undefined };
					generation++; persist(); refresh(ctx);
					pi.sendUserMessage(prompts.replan(state.file!), { deliverAs: "steer" });
					return;
				}
				if (arg === "resume") { if (state.phase !== "paused") throw new Error("Only a paused or finished goal can resume."); begin(ctx); return; }
				if (arg === "review") {
					if (state.phase !== "planning") ctx.ui.notify(prompts.reviewUnavailable, "info");
					else await review(ctx);
					return;
				}
				if (arg === "judge" || arg.startsWith("judge ")) {
					const value = arg.slice(5).trim();
					state = { ...state, judge: value !== "off", model: ["", "on", "off"].includes(value) ? undefined : value };
					persist(); ctx.ui.notify(`Judge ${state.judge ? state.model ?? `auto cross-family (${pickJudgeModel(ctx) ?? "session model"})` : "disabled: completion is self-verification, and a stop is not reviewed"}.`, "info"); return;
				}
				if (arg !== "new" && !arg.startsWith("new ")) throw new Error("Use /goals new [idea], review, replan, pause, resume, clear, or judge.");
				if (state.file) throw new Error("Clear the current goal before starting a new one; the file is preserved.");
				const idea = arg.slice(3).trim();
				const dir = join(ctx.cwd, ".pi/goals");
				mkdirSync(dir, { recursive: true });
				// Session IDs start with a timestamp; the last 6 characters differ between sessions.
				const suffix = ctx.sessionManager.getSessionId().slice(-6);
				const taken = readdirSync(dir).map(name => Number(new RegExp(`^${suffix}-v(\\d+)\\.md$`).exec(name)?.[1] ?? 0));
				const file = join(dir, `${suffix}-v${Math.max(0, ...taken) + 1}.md`);
				writeFileSync(file, prompts.goalsTemplate, { flag: "wx" });
				page = split(prompts.goalsTemplate).page;
				state = { ...state, owner: ctx.sessionManager.getSessionId(), phase: "planning", file, done: undefined, planningCancelled: undefined };
				generation++; reviewRequested = false; resyncDue = false;
				persist(); refresh(ctx);
				// Slash commands skip the input hook; keep the user's opening words too.
				if (idea) keepMessage(ctx, `/goals new ${idea}`);
				// Steer: a busy agent must get the planning rules now, not after it has already drafted.
				pi.sendUserMessage(prompts.draft(file, idea), { deliverAs: "steer" });
			} catch (error) { ctx.ui.notify(String(error), "error"); }
		},
	});

	pi.registerTool({
		name: "RequestPlanReview", label: "Review goal", description: prompts.requestReview,
		parameters: Type.Object({}),
		async execute() {
			if (state.phase !== "planning") throw new Error("No goal discussion is active.");
			const text = read();
			requirePage(text);
			const approved = wordCount(`${section(text, "Goal")} ${section(text, "Result mock-up") ?? ""}`);
			const words = wordCount(split(text).page);
			if (approved > READ_WORDS || words > PAGE_WORDS) throw new Error(prompts.pageTooLong(approved, words));
			reviewRequested = true;
			return result(prompts.reviewQueued);
		},
	});

	// A review request is for the turn that made it; a later message (answers, queued prompts) cancels it.
	pi.on("message_start", async (event) => {
		if (event.message.role === "user") reviewRequested = false;
	});
	pi.on("agent_settled", async (_event, ctx) => {
		if (!reviewRequested) return;
		reviewRequested = false;
		try { await review(ctx); } catch (error) { ctx.ui.notify(String(error), "error"); }
	});

	pi.on("input", async (event, ctx) => {
		if (event.source === "extension") {
			const work = prompts.startWorkToken(event.text);
			if (work) {
				if (work !== kickoff || state.phase !== "working") return handled;
				kickoff = undefined;
				return { action: "transform" as const, text: prompts.readyPrompt(state.file!, read(), recent(ctx)) };
			}
			const token = wakeToken(event.text);
			if (!token) return;
			// A wake from an ended reminder: drop it, and remove its task, named in the wake itself.
			if (token !== state.token || state.phase !== "working") {
				try { removeTask(ctx, wakeSchedule(event.text).id); } catch (error) { notice(prompts.schedulerWakeFailed(errorMessage(error))); }
				return handled;
			}
			continues = 0;
			try { return { action: "transform" as const, text: prompts.loopPrompt(read(), state.file!, wakeSchedule(event.text)) }; }
			catch (error) { notice(prompts.schedulerWakeFailed(errorMessage(error))); return handled; }
		}
		// The user spoke: a stop review in progress gives way to them.
		continues = 0;
		stopReview?.abort();
		if (state.file && event.text.trim()) keepMessage(ctx, event.text);
	});

	// The whole file and the user's newest messages after Ready, compaction, resume or a page the user edited:
	// persisted at the next prompt, or transient once if an auto-compaction retry continues without before_agent_start.
	const resyncText = (ctx: ExtensionContext, edited = false) => state.phase === "planning"
		? prompts.planningResync(read(), state.file!, edited ? prompts.draftEdited : "Session started or compacted.")
		: prompts.resync(read(), state.file!, edited ? prompts.pageEdited : "Session started or compacted.", recent(ctx), state.phase === "paused");
	const watched = () => Boolean(state.file) && (state.phase === "working" || state.phase === "planning");
	pi.on("before_agent_start", async (_event, ctx) => {
		// A prompt from outside (the user, a reminder, a job notice) starts this run.
		continues = 0; toolCalls = 0;
		if (!state.file) return;
		const edited = watched() && pageMoved();
		if (!resyncDue && !edited) return;
		resyncDue = false;
		return { message: { customType: "goals-context", content: resyncText(ctx, edited), display: false } };
	});
	pi.on("context", async (event, ctx) => {
		const shown = event.messages.filter((message) => message.role !== "custom" || message.customType !== USER_ONLY);
		const quiet = state.phase === "working" ? quietSubagentNotices(shown) : shown;
		const messages = quiet.length === event.messages.length && quiet.every((message, index) => message === event.messages[index]) ? event.messages : quiet;
		// PI/OpenAI: a queued planning steer can arrive after Clear. Project the current state last without queuing a turn.
		if (state.planningCancelled) return { messages: [...messages, { role: "custom" as const, customType: "goals-planning-cancelled", content: prompts.planningCancelled, display: false, timestamp: Date.now() }] };
		if (state.file && resyncDue) {
			resyncDue = false;
			return { messages: [...messages, { role: "user" as const, content: [{ type: "text" as const, text: resyncText(ctx) }], timestamp: Date.now() }] };
		}
		if (messages !== event.messages) return { messages };
	});
	pi.on("session_compact", async () => { resyncDue = true; });
	pi.on("turn_end", async (_event, ctx) => {
		// The user edited the page during the run, or a shell command did.
		if (watched() && pageMoved()) pi.sendMessage({ customType: "goals-context", content: resyncText(ctx, true), display: true }, { deliverAs: "steer", triggerTurn: true });
		refresh(ctx);
	});

	// The page is the user's: an agent edit to it is undone, and its notes are kept. Agents also edit the file from the
	// shell (seen 2026-11-27: nine python edits in one planning turn), so a command that names the file counts as an edit.
	const namesGoalsFile = (command: string) => command.includes(basename(state.file!)) || command.includes(".pi/goals/");
	pi.on("tool_call", async (event, ctx) => {
		toolCalls++;
		const path = ["write", "edit"].includes(event.toolName) ? resolve(ctx.cwd, String((event.input as { path?: string }).path)) : undefined;
		const goalsEdit = Boolean(state.file) && path === state.file;
		const shellEdit = Boolean(state.file) && event.toolName === "bash" && namesGoalsFile(String((event.input as { command?: string }).command));
		if (goalsEdit || shellEdit) textBefore.set(event.toolCallId, read());
		// Planning allows exploration; only file edits outside the goals file and slop/ (briefs, notes), and completion, are blocked.
		const slopEdit = path !== undefined && !relative(resolve(ctx.cwd, "slop"), path).startsWith("..");
		if (state.phase !== "planning" || goalsEdit || slopEdit || !["write", "edit", "CompleteGoal"].includes(event.toolName)) return;
		return { block: true, reason: prompts.planningState(state.file!) };
	});
	pi.on("tool_result", async (event) => {
		const before = textBefore.get(event.toolCallId);
		if (before === undefined) return;
		textBefore.delete(event.toolCallId);
		const notes: string[] = [];
		const kept = state.phase === "working" ? keepPage(before, read()) : undefined;
		if (kept !== undefined) { save(kept); notes.push(prompts.pageKept); }
		const text = read();
		page = split(text).page;
		const lines = lineCount(section(text, NOTES) ?? "");
		if (state.phase === "working" && lines > NOTE_LINES) notes.push(prompts.noteTooLong(lines));
		else if (state.phase === "working" && !noteIsReadable(text)) notes.push(prompts.noteForm);
		if (notes.length) return { content: [...event.content, ...notes.map((note) => ({ type: "text" as const, text: note }))] };
	});

	// A stop with the goal open. A fresh judge checks the big picture on the page, the note and the last message;
	// unless real work that the agent named is running or only the user can decide, the agent is nudged back on track.
	pi.on("agent_before_settle", async (event, ctx) => {
		const ran = toolCalls;
		toolCalls = 0;
		if (state.phase !== "working" || !state.file || kickoff || judging || event.outcome !== "completed" || event.continue) return;
		// A queued message (the user, a reminder, a job notice) runs next: that is a wake from outside.
		if (event.context.pendingMessages?.length) { continues = 0; return; }
		// A reply to a continuation that called no tools is the agent's answer; ask again only after a wake from outside.
		if (continues >= MAX_CONTINUES || (continues > 0 && ran === 0)) return;
		const current = generation;
		// The user's next message, or a pause, cancels the review from here on.
		const abort = new AbortController();
		stopReview = abort;
		ctx.signal?.addEventListener("abort", () => abort.abort(), { once: true });
		const stale = () => abort.signal.aborted || current !== generation;
		try {
			// wassname 2026-11-27: "we used to wait if a subagent or subprocess was running ... and not mind the idles there";
			// "it's not really stopping as the proc or subagent will wake when done". Its notice wakes the session; if it
			// never does, the hourly reminder does.
			try { if (await liveDescendants()) return; }
			catch (error) { ctx.ui.notify(`pi-goals could not list background processes (${errorMessage(error)}); reviewing the stop anyway.`, "warning"); }
			if (stale()) return;
			let note = prompts.idle(state.file);
			if (state.judge) {
				ctx.ui.setStatus("goals", "reviewing the stop …");
				const reminderId = state.token ? loopTaskId(ctx, state.token) : undefined;
				const task = prompts.stopTask({ text: read(), path: state.file, last: lastReply(event.context.llmMessages), history: history(ctx), reminderId });
				const reviewed = stopVerdict(await runJudge(pi.events, { task, schema: prompts.stopSchema, cwd: ctx.cwd, model: judgeModel(ctx) }, abort.signal, { startMs: 15_000, totalMs: STOP_JUDGE_MS }));
				if (stale()) return;
				// The judge's comment and feedback are shown in the chat for the user, and removed from what the agent sees.
				const aside = "error" in reviewed ? undefined : prompts.reviewerAside(reviewed.comment.trim(), (reviewed.feedback ?? "").trim());
				if (!("error" in reviewed)) keepFeedback("stop", reviewed.feedback, reviewed.comment);
				const entries = [...event.entries, ...(aside ? [{ type: "custom_message" as const, customType: USER_ONLY, content: aside, display: true, details: { summary: `reviewer, for you: ${aside.split("\n")[1]?.replace(/^[^:]*: /, "")}` } }] : [])];
				const stop = (content: string) => ({ type: "custom_message" as const, customType: "goals-stop", content, display: true, details: { summary: "error" in reviewed ? undefined : `stop reviewed: ${reviewed.verdict} · ${reviewed.reason}` } });
				if ("error" in reviewed) note = `${prompts.stopJudgeFailed(reviewed.error)} ${note}`;
				else if (reviewed.verdict === "wait" || reviewed.verdict === "blocked") return { entries: [...entries, stop(prompts.stopAccepted(reviewed.verdict, reviewed.reason))] };
				else {
					continues++;
					const body = reviewed.verdict === "step_back" ? prompts.stopStepBack(reviewed.reason, reviewed.next) : prompts.stopContinue(reviewed.reason, reviewed.next);
					return { entries: [...entries, stop(body + prompts.skillsReminder(read()))], continue: true };
				}
			}
			continues++;
			return { entries: [...event.entries, { type: "custom_message" as const, customType: "goals-stop", content: note, display: true, details: { summary: "stop: asked to carry on" } }], continue: true };
		} finally {
			if (stopReview === abort) stopReview = undefined;
			refresh(ctx);
		}
	});

	pi.on("session_start", async (_event, ctx) => {
		generation++; reviewRequested = false; kickoff = undefined;
		stopReview?.abort();
		const last = ctx.sessionManager.getBranch().filter(e => e.type === "custom" && e.customType === STATE).at(-1);
		const saved = last?.type === "custom" ? last.data as State : undefined;
		state = saved?.owner === ctx.sessionManager.getSessionId() ? saved : initial(ctx.sessionManager.getSessionId());
		// A fork has a new session ID, so it does not inherit goals; say so once, then record that this session has none.
		if (saved?.file && saved.owner !== state.owner) { ctx.ui.notify(prompts.forkNotice(saved.file), "info"); persist(); }
		try {
			// A file from before the one-page format (several goals, tasks, a log) cannot be worked: detach it, unchanged.
			if (state.file && state.phase !== "planning" && section(read(), NOTES) === undefined && section(read(), "Goals") !== undefined) {
				ctx.ui.notify(prompts.oldFormat(state.file), "warning");
				endReminder(ctx);
				state = initial(state.owner); persist();
			}
		} catch (error) { ctx.ui.notify(String(error), "error"); }
		resyncDue = Boolean(state.file);
		refresh(ctx);
		try {
			if (watched()) page = split(read()).page;
		} catch (error) { ctx.ui.notify(String(error), "error"); }
	});
	// Pi rebuilds each message on Ctrl+O; clicks only change this instance.
	for (const customType of ["goals-stop", USER_ONLY]) {
		pi.registerMessageRenderer<{ summary?: string }>(customType, (message, { expanded }, theme) => {
			const text = typeof message.content === "string" ? message.content : "";
			const full = new Text(text, 0, 0);
			const summary = message.details?.summary;
			if (!summary) return full;
			const preview = `◦ ${summary.replace(/\s+/g, " ")}`;
			let cached: { width: number; lines: string[] } | undefined;
			return {
				render(width) {
					if (expanded) return full.render(width);
					if (cached?.width === width) return cached.lines;
					const lines = wrapTextWithAnsi(preview, width);
					if (lines.length > 2) {
						const hint = width >= 40 ? "… (click / ctrl+o)" : "…";
						lines[1] = sliceByColumn(lines[1], 0, width - visibleWidth(hint), true) + hint;
					}
					cached = { width, lines: lines.slice(0, 2).map(line => theme.fg("dim", line)) };
					return cached.lines;
				},
				handleMouse(event) {
					if (event.type !== "click" || event.button !== "left") return undefined;
					expanded = !expanded;
					return { handled: true };
				},
				invalidate() { cached = undefined; full.invalidate(); },
			};
		});
	}
	pi.on("session_shutdown", async () => { generation++; stopReview?.abort(); });

	pi.registerTool({
		name: "CompleteGoal", label: "Complete goal", description: prompts.completeGoalDescription,
		parameters: Type.Object({}),
		async execute(_id, _params, signal, onUpdate, ctx) {
			if (state.phase !== "working") throw new Error("Choose Ready or resume the approved goal before completion.");
			if (judging) throw new Error("A goal review is already in progress.");
			const text = read();
			const current = generation;
			judging = true;
			try {
				const model = judgeModel(ctx);
				onUpdate?.(result(prompts.judgeProgress(state.judge)));
				const reviewed = state.judge ? await runJudge(pi.events, { task: signOffTask(text, state.file!, ctx.cwd, history(ctx)), schema: prompts.judgeSchema, cwd: ctx.cwd, model }, signal) : undefined;
				if (signal?.aborted || current !== generation) throw new Error("Review interrupted or goals session changed; no completion recorded.");
				if (read() !== text) throw new Error("The goals file changed during review; inspect the new requirements and review again.");
				if (reviewed?.ok) keepFeedback("sign-off", (reviewed.value as { feedback?: string }).feedback);
				const outcome = reviewed ? decideSignOff(reviewed) : { accepted: true, text: prompts.selfVerified, log: "self-verified (sign-off judge disabled)" };
				const report = join(ctx.cwd, ".pi/goals/reviews", `${randomUUID()}.json`);
				mkdirSync(dirname(report), { recursive: true });
				writeFileSync(report, JSON.stringify({ goals: text, result: reviewed ?? "self-verification", model }, null, 2));
				if (!outcome.accepted) return result([outcome.text, relative(ctx.cwd, report)].join("\n\n"));
				save(appendEvidence(text, `${stamp()} ${outcome.log}; ${relative(ctx.cwd, report)}`));
				state = { ...state, done: reviewed ? "accepted" : "self-verified" };
				pause(ctx);
				return result([outcome.text, relative(ctx.cwd, report), prompts.goalFinished(state.file!, section(text, "Result mock-up")) + prompts.skillsReminder(text)].join("\n\n"));
			} finally { judging = false; }
		},
	});
}
