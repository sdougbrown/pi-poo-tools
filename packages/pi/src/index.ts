import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FeedEntry, QuestionDecider } from "@dougbots/agent-feeds-core";
import {
	BASH_PROMPT_GUIDELINES,
	buildScriptCommand,
	checkSleepOrNoop,
	classifyBashLaunch,
	createNodeProcessPort,
	EventBus,
	FeedsBridge,
	FEEDS_PROMPT_GUIDELINES,
	formatAutoPromotedText,
	formatDurationBudgetWarning,
	formatDuplicateJobText,
	formatFeedInspectText,
	formatFeedSummaryLine,
	formatSleepBlockedReason,
	formatStartedJobText,
	JobManager,
	JOBS_PROMPT_GUIDELINES,
	resolveConfig,
	runBash,
	SCRIPTS_PROMPT_GUIDELINES,
	ScriptStore,
	TIMER_FEED_BACKLOG,
	type EventDeliveryDetails,
	type EventDeliveryOptions,
	type JobKind,
	type PooToolsConfig,
	type ProcessPort,
	type RunningBashHandle,
	type ScriptRecord,
	type TimerHandleLike,
} from "@dougbots/poo-tools-core";
import { isToolCallEventType, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { PI_ENV_PREFIX, readPooToolsSettings, resolvePiConfig } from "./settings.ts";
import { createEventMessageRenderer, isStaleContextError, setForegroundHint, updateStatusBar } from "./ui.ts";

const SCRIPTS_ENTRY_TYPE = "pi-poo-scripts";
/** The custom message type pi persists and renders delivered events under.
 * Kept stable for themes and restored sessions from earlier versions. */
export const EVENT_CUSTOM_TYPE = "pi-poo-tools";
const BASH_OUTPUT_SCHEMA = Type.Object({
	output: Type.String(),
	truncated: Type.Boolean(),
	exit_code: Type.Optional(Type.Number()),
	job_id: Type.Optional(Type.String()),
	kind: Type.Optional(Type.Union([Type.Literal("foreground"), Type.Literal("bounded"), Type.Literal("service")])),
	log_path: Type.Optional(Type.String()),
});

export interface PooExtensionDeps {
	config?: PooToolsConfig;
	processPort?: ProcessPort;
	graceMs?: number;
	shell?: string;
	feedEntries?: FeedEntry[];
	manifestPaths?: string[];
	spillDir?: string;
	now?: () => number;
	decider?: QuestionDecider;
	maxFeeds?: number;
	setTimer?: (fn: () => void, ms: number) => TimerHandleLike;
	clearTimer?: (handle: TimerHandleLike) => void;
}

export interface PooRuntime {
	readonly config: PooToolsConfig;
	readonly jobManager: JobManager;
	readonly scriptStore: ScriptStore;
	readonly feedsBridge: FeedsBridge;
	readonly eventBus: EventBus;
	promoteActiveForeground(ctx?: ExtensionContext): number;
	activeForegroundCount(): number;
}

function summarizeCommand(command: string, description?: string): string {
	const raw = description?.trim() || command.trim();
	const oneLine = raw.replace(/\s+/g, " ");
	return oneLine.length > 80 ? `${oneLine.slice(0, 77)}...` : oneLine;
}

function makeWarningDetails(): EventDeliveryDetails {
	return {
		items: [],
		count: 0,
		jobCount: 0,
		feedCount: 0,
		trigger: "job",
		delivery: "steer",
		coalesced: false,
		wokeIdle: false,
		unattendedWakeCount: 0,
		droppedCount: 0,
	};
}

function isScriptRecordArray(value: unknown): value is ScriptRecord[] {
	if (!Array.isArray(value)) return false;
	return value.every(
		(item) =>
			typeof item === "object" &&
			item !== null &&
			typeof (item as Record<string, unknown>).name === "string" &&
			typeof (item as Record<string, unknown>).source === "string" &&
			typeof (item as Record<string, unknown>).revision === "number" &&
			typeof (item as Record<string, unknown>).sha256 === "string",
	);
}

/**
 * Create and wire the `@dougbots/pi-poo-tools` runtime onto a Pi `ExtensionAPI`.
 * Exported separately from the default entry point so tests can inject a mock API and fake `ProcessPort`.
 */
export function createPooRuntime(pi: ExtensionAPI, deps?: PooExtensionDeps): PooRuntime {
	const explicitConfig = deps?.config !== undefined;
	// Construction reads settings files only: pi.getSettings() must not be
	// called during extension loading. session_start re-resolves and prefers
	// the API once the session is live.
	const config: PooToolsConfig =
		deps?.config ??
		resolveConfig({ env: process.env, settings: readPooToolsSettings({ env: process.env }), envPrefix: PI_ENV_PREFIX });
	const port = deps?.processPort ?? createNodeProcessPort();
	const now = deps?.now ?? (() => port.now());
	const spillDir = deps?.spillDir ?? join(tmpdir(), "pi-poo-tools", `pid-${process.pid}`);

	let lastCtx: ExtensionContext | undefined;
	let isSettling = false;
	let isStreaming = false;
	let isCompacting = false;
	let shuttingDown = false;
	let pendingCompactFlush: ReturnType<typeof setImmediate> | undefined;
	const activeForeground = new Set<RunningBashHandle>();

	const clearPendingCompactFlush = () => {
		if (pendingCompactFlush !== undefined) {
			clearImmediate(pendingCompactFlush);
			pendingCompactFlush = undefined;
		}
	};

	const scriptStore = new ScriptStore({ now });

	const markStaleIfError = (err: unknown): boolean => {
		if (!isStaleContextError(err)) return false;
		lastCtx = undefined;
		shuttingDown = true;
		return true;
	};

	const setLastCtx = (ctx: ExtensionContext | undefined) => {
		if (ctx && !shuttingDown) lastCtx = ctx;
	};

	const safeNotify = (ctx: ExtensionContext | undefined, message: string, type: "info" | "warning" | "error") => {
		if (shuttingDown || !ctx) return;
		try {
			if (ctx.hasUI) ctx.ui.notify(message, type);
		} catch (err) {
			if (isStaleContextError(err) && ctx === lastCtx) {
				lastCtx = undefined;
				shuttingDown = true;
			}
		}
	};

	const refreshStatus = () => {
		if (shuttingDown || !lastCtx) return;
		try {
			if (!updateStatusBar(lastCtx, jobManager.runningCounts())) {
				lastCtx = undefined;
				shuttingDown = true;
			}
		} catch {
			// Async feed/timer/job callbacks must never crash on UI errors.
		}
	};

	const updateForegroundHint = (active: boolean) => {
		if (shuttingDown || !lastCtx) return;
		try {
			if (!setForegroundHint(lastCtx, active, config.showHints)) {
				lastCtx = undefined;
				shuttingDown = true;
			}
		} catch {
			// Never let a hint widget error break command lifecycle.
		}
	};

	const eventBus = new EventBus(config, {
		isIdle: () => {
			if (shuttingDown || !lastCtx) return true;
			try {
				return lastCtx.isIdle();
			} catch (err) {
				markStaleIfError(err);
				throw err;
			}
		},
		isSettling: () => {
			if (isSettling || isCompacting) return true;
			if (shuttingDown || !lastCtx || isStreaming) return false;
			try {
				return !lastCtx.isIdle();
			} catch (err) {
				markStaleIfError(err);
				throw err;
			}
		},
		sendMessage(content: string, options: EventDeliveryOptions): boolean {
			if (shuttingDown) return false;
			try {
				pi.sendMessage(
					{
						customType: options.customType,
						content,
						display: options.display,
						details: options.details,
					},
					{
						deliverAs: options.deliverAs,
						triggerTurn: options.triggerTurn,
					},
				);
				return true;
			} catch (err) {
				markStaleIfError(err);
				return false;
			}
		},
	}, { customType: EVENT_CUSTOM_TYPE });
	eventBus.setFeedMaxPending("timer", TIMER_FEED_BACKLOG);

	const jobManager = new JobManager({
		config,
		now,
		setTimer: deps?.setTimer as ((fn: () => void, ms: number) => ReturnType<typeof setTimeout>) | undefined,
		clearTimer: deps?.clearTimer as ((handle: ReturnType<typeof setTimeout>) => void) | undefined,
		onJobCompleted(payload) {
			if (shuttingDown) return;
			eventBus.enqueueJob(payload, {
				delivery: "steer",
				onIdle: config.onIdle,
				timestamp: now(),
			});
			refreshStatus();
		},
		onDurationWarning({ id, elapsedMs, timeoutMs }) {
			if (shuttingDown) return;
			const content = formatDurationBudgetWarning(id, elapsedMs, timeoutMs);
			let busy = false;
			if (lastCtx !== undefined) {
				try {
					busy = !lastCtx.isIdle();
				} catch (err) {
					markStaleIfError(err);
					if (shuttingDown) return;
				}
			}
			if (shuttingDown) return;
			try {
				pi.sendMessage(
					{
						customType: EVENT_CUSTOM_TYPE,
						content,
						display: true,
						details: makeWarningDetails(),
					},
					{ deliverAs: "steer", triggerTurn: busy },
				);
			} catch (err) {
				markStaleIfError(err);
			}
		},
	});

	const feedsBridge = new FeedsBridge({
		processPort: port,
		decider: deps?.decider,
		now,
		maxFeeds: deps?.maxFeeds ?? config.maxFeeds,
		setTimer: deps?.setTimer,
		clearTimer: deps?.clearTimer,
		onFeedItem(item) {
			if (shuttingDown) return false;
			eventBus.enqueueFeed(item);
			if (shuttingDown) return false;
			refreshStatus();
			return true;
		},
		onStatusChange() {
			refreshStatus();
		},
	});
	jobManager.setFeedProvider(feedsBridge);

	const promoteActiveForeground = (ctx?: ExtensionContext): number => {
		setLastCtx(ctx);
		let count = 0;
		for (const handle of [...activeForeground]) {
			const res = handle.promoteToBackground();
			if (res.promoted) count++;
		}
		updateForegroundHint(activeForeground.size > 0);
		return count;
	};

	const wireBackgroundCompletion = (jobId: string, handle: RunningBashHandle, summary: string) => {
		void handle.completion
			.then((done) => {
				jobManager.completeJob({
					id: jobId,
					outcome: done.outcome,
					exitCode: done.exitCode,
					signal: done.signal,
					stdout: done.stdout,
					stderr: done.stderr,
					summary,
					truncated: done.truncated,
					logPath: done.logPath,
					stderrPath: done.stderrPath,
				});
				refreshStatus();
			})
			.catch((err) => {
				markStaleIfError(err);
			});
	};

	const buildControlHandle = (handle: RunningBashHandle) => ({
		cancel: (reason?: "cancelled" | "timed_out") => handle.cancel(reason),
		detach: () => handle.detach(),
		pid: handle.pid,
		timeoutMs: handle.timeoutMs,
	});

	const checkBashSleepGuard = (rawCommand: string): string | undefined => {
		if (rawCommand.length === 0 || jobManager.runningBlockingCount() === 0 || config.sleepThresholdS <= 0) {
			return undefined;
		}
		const check = checkSleepOrNoop(rawCommand, config.sleepThresholdS);
		if (!check.blocked) return undefined;
		return formatSleepBlockedReason(check.kind, check.detail, jobManager.runningBlockingIds());
	};

	// Register custom TUI renderer for job/feed event deliveries.
	pi.registerMessageRenderer(EVENT_CUSTOM_TYPE, createEventMessageRenderer());

	// 1. bash (replaces Pi's built-in bash tool)
	pi.registerTool({
		name: "bash",
		label: "bash",
		description:
			"Execute a bash command (or a saved script via `saved`). Foreground calls auto-promote to a background job after the configured threshold (default 120s). Pass `background: true` or trailing `&` for async jobs; `nohup ... &` / `setsid ... &` launch session services with file-backed stdio. Timeout is in seconds.",
		promptSnippet: "Run bash commands or saved scripts with auto-backgrounding and service jobs",
		promptGuidelines: BASH_PROMPT_GUIDELINES,
		parameters: Type.Object(
			{
				command: Type.Optional(Type.String({ description: "Shell command to execute (mutually exclusive with saved)" })),
				saved: Type.Optional(Type.String({ description: "Name of a saved session script from `scripts`" })),
				args: Type.Optional(Type.Array(Type.String(), { description: "Positional args passed to a saved script" })),
				input: Type.Optional(Type.String({ description: "Optional stdin data for foreground/bounded commands" })),
				timeout: Type.Optional(Type.Number({ description: "Timeout in seconds (max 14400 / 4h)" })),
				description: Type.Optional(Type.String({ description: "Short human-readable summary of this command" })),
				background: Type.Optional(Type.Boolean({ description: "Start detached immediately and return a job id" })),
			},
			{ additionalProperties: false },
		),
		outputSchema: BASH_OUTPUT_SCHEMA,
		annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			setLastCtx(ctx);
			const hasCommand = params.command !== undefined && params.command.length > 0;
			const hasSaved = params.saved !== undefined && params.saved.length > 0;
			if (hasCommand === hasSaved) {
				return {
					content: [{ type: "text", text: "Provide exactly one of `command` or `saved`." }],
					isError: true,
					details: undefined,
				};
			}

			let commandToRun: string;
			let guardSource: string;
			let callIdentity: string;
			if (hasSaved) {
				const resolved = scriptStore.resolve(params.saved!);
				if (!resolved) {
					const available = scriptStore.list().map((s) => s.name);
					const hint = available.length > 0 ? ` Available: ${available.join(", ")}.` : "";
					return {
						content: [{ type: "text", text: `Unknown saved script "${params.saved}".${hint}` }],
						isError: true,
						details: undefined,
					};
				}
				const built = buildScriptCommand(resolved, params.args);
				commandToRun = built.command;
				guardSource = resolved.source;
				callIdentity = `saved:${resolved.name}@r${resolved.revision}:${JSON.stringify(params.args ?? [])}`;
			} else {
				commandToRun = params.command!;
				guardSource = commandToRun;
				callIdentity = `cmd:${commandToRun}`;
			}

			// Enforce the sleep/no-op guard inside execute too so saved scripts and
			// callers that bypass the tool_call hook cannot slip past it.
			const sleepBlockedReason = checkBashSleepGuard(guardSource);
			if (sleepBlockedReason !== undefined) {
				return {
					content: [{ type: "text", text: sleepBlockedReason }],
					isError: true,
					details: undefined,
				};
			}

			const launch = classifyBashLaunch(commandToRun);
			const effectiveKind: JobKind = launch.kind === "service" ? "service" : "bounded";
			const startInBackground = params.background === true || launch.kind === "background" || launch.kind === "service";
			const summary = summarizeCommand(launch.originalCommand, params.description);
			const requestedTimeoutMs =
				params.timeout !== undefined && Number.isFinite(params.timeout) && params.timeout > 0
					? Math.min(config.maxJobTimeoutMs, Math.round(params.timeout * 1000))
					: undefined;
			const timeoutMs = effectiveKind === "service" ? (requestedTimeoutMs ?? 0) : (requestedTimeoutMs ?? config.jobTimeoutMs);
			const callKey = `bash:${effectiveKind}:${callIdentity}`;

			let preRegisteredJobId: string | undefined;
			if (startInBackground) {
				const reg = jobManager.registerJob({
					tool: "bash",
					kind: effectiveKind,
					command: launch.command,
					description: summary,
					timeoutMs,
					detachable: effectiveKind === "service",
					callKey,
				});
				if (!reg.ok) {
					const text =
						reg.reason === "duplicate" && reg.existingJobId
							? formatDuplicateJobText(reg.existingJobId, summary)
							: reg.message;
					return {
						content: [{ type: "text", text }],
						isError: true,
						details: undefined,
					};
				}
				preRegisteredJobId = reg.record.id;
			}

			let runResult;
			try {
				runResult = await runBash(
					{
						command: launch.command,
						cwd: ctx.cwd,
						env: process.env,
						input: params.input,
						timeoutMs,
						maxJobTimeoutMs: config.maxJobTimeoutMs,
						autoBgMs: config.autoBgMs,
						kind: effectiveKind,
						background: startInBackground,
						signal,
						spillDir,
						onUpdate:
							onUpdate !== undefined
								? (partial) => {
										onUpdate({
											content: [{ type: "text", text: partial }],
											details: undefined,
										});
									}
								: undefined,
					},
					{
						port,
						graceMs: deps?.graceMs,
						shell: deps?.shell,
						registerActiveForeground(handle) {
							activeForeground.add(handle);
							updateForegroundHint(true);
							return () => {
								activeForeground.delete(handle);
								updateForegroundHint(activeForeground.size > 0);
							};
						},
					},
				);
			} catch (err) {
				if (preRegisteredJobId !== undefined) {
					jobManager.completeJob({
						id: preRegisteredJobId,
						outcome: "failed",
						stderr: err instanceof Error ? err.message : String(err),
						summary,
					});
					refreshStatus();
				}
				throw err;
			}

			if (runResult.mode === "foreground") {
				const done = runResult.result;
				const ok = done.outcome === "completed";
				const structuredContent: Record<string, string | number | boolean> = {
					output: done.formatted,
					truncated: done.truncated,
					kind: "foreground",
					log_path: done.logPath,
				};
				if (done.exitCode !== null) structuredContent.exit_code = done.exitCode;
				return {
					structuredContent,
					content: [
						{
							type: "text",
							text: done.formatted.length > 0 ? done.formatted : ok ? "(no output)" : `Command ${done.outcome}.`,
						},
					],
					isError: !ok,
					details: undefined,
				};
			}

			const { handle, autoPromoted } = runResult;
			if (shuttingDown) {
				await handle.cancel("cancelled").catch(() => {});
				if (preRegisteredJobId !== undefined) {
					jobManager.completeJob({
						id: preRegisteredJobId,
						outcome: "cancelled",
						summary,
					});
				}
				return {
					content: [{ type: "text", text: "Command cancelled during session shutdown." }],
					isError: true,
					details: undefined,
				};
			}
			let jobId: string;
			if (preRegisteredJobId !== undefined) {
				jobId = preRegisteredJobId;
				jobManager.updateJob(jobId, {
					pid: handle.pid,
					logPath: handle.logPath,
					stderrPath: handle.stderrPath,
					timeoutMs: handle.timeoutMs,
					detachable: effectiveKind === "service",
					handle: buildControlHandle(handle),
				});
			} else {
				const reg = jobManager.registerJob({
					tool: "bash",
					kind: effectiveKind,
					command: launch.command,
					description: summary,
					timeoutMs: handle.timeoutMs,
					pid: handle.pid,
					logPath: handle.logPath,
					stderrPath: handle.stderrPath,
					detachable: false,
					autoPromoted,
					callKey,
					handle: buildControlHandle(handle),
				});
				if (!reg.ok) {
					await handle.cancel("cancelled");
					return {
						content: [{ type: "text", text: reg.message }],
						isError: true,
						details: undefined,
					};
				}
				jobId = reg.record.id;
			}

			wireBackgroundCompletion(jobId, handle, summary);
			refreshStatus();

			const text = autoPromoted
				? formatAutoPromotedText(jobId, summary, config.autoBgMs)
				: formatStartedJobText(jobId, summary, effectiveKind);

			const structuredContent: Record<string, string | number | boolean> = {
				output: text,
				truncated: false,
				job_id: jobId,
				kind: effectiveKind,
				log_path: handle.logPath,
			};
			return {
				structuredContent,
				content: [{ type: "text", text }],
				details: undefined,
			};
		},
	});

	// 2. jobs (unified list/inspect/cancel/detach across jobs, services, and feeds)
	pi.registerTool({
		name: "jobs",
		label: "jobs",
		description:
			"List, inspect, cancel, or detach background jobs, services, and subscribed feeds. Defaults to `action: \"list\"`. Do not poll bounded jobs — end your turn to wait for results.",
		promptSnippet: "List, inspect, cancel, or detach background jobs, services, and feeds",
		promptGuidelines: JOBS_PROMPT_GUIDELINES,
		parameters: Type.Object(
			{
				action: Type.Optional(
					Type.Union([
						Type.Literal("list"),
						Type.Literal("inspect"),
						Type.Literal("cancel"),
						Type.Literal("detach"),
					]),
				),
				job: Type.Optional(Type.String({ description: "Job ID (e.g. j1) or feed ID for inspect/cancel/detach" })),
			},
			{ additionalProperties: false },
		),
		annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			setLastCtx(ctx);
			const result = await jobManager.executeAction({
				action: params.action,
				job: params.job,
			});
			refreshStatus();
			return {
				content: [{ type: "text", text: result.text }],
				isError: result.isError,
				details: result.details,
			};
		},
	});

	// 3. feeds (list/inspect/subscribe/cancel configured agent-feeds, built-in timer, ad-hoc bash JSON-lines)
	pi.registerTool({
		name: "feeds",
		label: "feeds",
		description:
			"List, inspect, subscribe to, or cancel event-driven feeds (configured manifest feeds, built-in `timer`, or ad-hoc JSON-lines bash feeds via `command`/`saved`). Defaults to `action: \"list\"`, which shows active/recent feeds plus available optional feeds and their scope fields.",
		promptSnippet: "List, inspect, subscribe to, or cancel feeds, timers, and ad-hoc JSON-lines bash feeds",
		promptGuidelines: FEEDS_PROMPT_GUIDELINES,
		parameters: Type.Object(
			{
				action: Type.Optional(
					Type.Union([
						Type.Literal("list"),
						Type.Literal("inspect"),
						Type.Literal("subscribe"),
						Type.Literal("cancel"),
					]),
				),
				id: Type.Optional(Type.String({ description: "Feed instance ID (required for inspect/cancel)" })),
				feed: Type.Optional(Type.String({ description: "Configured feed name or built-in \"timer\" (for subscribe)" })),
				scope: Type.Optional(Type.Record(Type.String(), Type.String(), { description: "Feed scope key/value pairs (for subscribe)" })),
				once: Type.Optional(Type.Boolean({ description: "Auto-stop after the first delivered event (for subscribe)" })),
				until_job: Type.Optional(Type.String({ description: "Auto-stop when this job ID ends (for subscribe, e.g. j1)" })),
				command: Type.Optional(Type.String({ description: "Ad-hoc bash JSON-lines feed command (for subscribe)" })),
				saved: Type.Optional(Type.String({ description: "Saved session script name for an ad-hoc feed (for subscribe)" })),
				args: Type.Optional(Type.Array(Type.String(), { description: "Positional args for saved script (for subscribe)" })),
				input: Type.Optional(Type.String({ description: "Stdin data for saved/command ad-hoc feed (for subscribe)" })),
			},
			{ additionalProperties: false },
		),
		annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			setLastCtx(ctx);
			const rawAction = (params.action as string | undefined) ?? "list";
			const hasSubscribeArgs =
				params.feed !== undefined ||
				params.scope !== undefined ||
				params.once !== undefined ||
				params.until_job !== undefined ||
				params.command !== undefined ||
				params.saved !== undefined ||
				params.args !== undefined ||
				params.input !== undefined;

			switch (rawAction) {
				case "list": {
					if (params.id !== undefined) {
						return {
							content: [{ type: "text", text: 'feeds: action "list" does not accept "id".' }],
							isError: true,
							details: undefined,
						};
					}
					if (hasSubscribeArgs) {
						return {
							content: [
								{
									type: "text",
									text: 'feeds: action "list" does not accept subscribe parameters (feed, scope, once, until_job, command, saved, args, input).',
								},
							],
							isError: true,
							details: undefined,
						};
					}
					const nowMs = now();
					const activeFeeds = feedsBridge.listActiveAndRecent();
					const available = feedsBridge.availableSubscribableFeeds();
					const sections: string[] = [];
					if (activeFeeds.length === 0) {
						sections.push("Active/recent feeds:\n(none)");
					} else {
						sections.push(`Active/recent feeds:\n${activeFeeds.map((f) => formatFeedSummaryLine(f, nowMs)).join("\n")}`);
					}
					const availableLines = available.map((entry) => {
						const scopePart = entry.scopeFields && entry.scopeFields.length > 0 ? ` (scope: ${entry.scopeFields.join(", ")})` : "";
						const descPart = entry.description ? ` — ${entry.description}` : "";
						return `${entry.name}${scopePart}${descPart}`;
					});
					sections.push(`Available feeds to subscribe:\n${availableLines.join("\n")}`);
					return {
						content: [{ type: "text", text: sections.join("\n\n") }],
						details: { action: "list", feeds: activeFeeds, available },
					};
				}
				case "inspect": {
					if (hasSubscribeArgs) {
						return {
							content: [
								{
									type: "text",
									text: 'feeds: action "inspect" only accepts "id".',
								},
							],
							isError: true,
							details: undefined,
						};
					}
					const id = params.id?.trim();
					if (!id) {
						return {
							content: [{ type: "text", text: 'feeds: action "inspect" requires a non-empty "id".' }],
							isError: true,
							details: undefined,
						};
					}
					const info = feedsBridge.inspect(id);
					if (!info) {
						return {
							content: [{ type: "text", text: `feeds: unknown feed "${id}".` }],
							isError: true,
							details: undefined,
						};
					}
					return {
						content: [{ type: "text", text: formatFeedInspectText(info, now()) }],
						details: { action: "inspect", feed: info },
					};
				}
				case "cancel": {
					if (hasSubscribeArgs) {
						return {
							content: [
								{
									type: "text",
									text: 'feeds: action "cancel" only accepts "id".',
								},
							],
							isError: true,
							details: undefined,
						};
					}
					const id = params.id?.trim();
					if (!id) {
						return {
							content: [{ type: "text", text: 'feeds: action "cancel" requires a non-empty "id".' }],
							isError: true,
							details: undefined,
						};
					}
					const res = await feedsBridge.cancel(id);
					refreshStatus();
					return {
						content: [{ type: "text", text: res.message }],
						...(res.ok ? {} : { isError: true }),
						details: { action: "cancel", id, ok: res.ok },
					};
				}
				case "subscribe": {
					if (params.id !== undefined) {
						return {
							content: [
								{
									type: "text",
									text: 'feeds: action "subscribe" does not accept "id" (use "feed" to name a configured/built-in feed, or "command"/"saved" for an ad-hoc feed).',
								},
							],
							isError: true,
							details: undefined,
						};
					}
					const hasFeed = params.feed !== undefined && params.feed.trim().length > 0;
					const hasCommand = params.command !== undefined && params.command.trim().length > 0;
					const hasSaved = params.saved !== undefined && params.saved.trim().length > 0;
					const sources = [hasFeed ? "feed" : null, hasCommand ? "command" : null, hasSaved ? "saved" : null].filter(
						(s) => s !== null,
					);
					if (sources.length !== 1) {
						return {
							content: [{ type: "text", text: "Provide exactly one of `feed`, `command`, or `saved`." }],
							isError: true,
							details: undefined,
						};
					}
					if (params.args !== undefined && !hasSaved) {
						return {
							content: [{ type: "text", text: 'feeds: "args" is only valid with "saved".' }],
							isError: true,
							details: undefined,
						};
					}
					if (params.input !== undefined && hasFeed) {
						return {
							content: [{ type: "text", text: 'feeds: "input" is only valid with "command" or "saved".' }],
							isError: true,
							details: undefined,
						};
					}
					if (params.scope !== undefined && !hasFeed) {
						return {
							content: [{ type: "text", text: 'feeds: "scope" is only valid with "feed".' }],
							isError: true,
							details: undefined,
						};
					}

					let command: string | undefined = params.command;
					let label: string | undefined;
					if (hasSaved) {
						const resolved = scriptStore.resolve(params.saved!);
						if (!resolved) {
							return {
								content: [{ type: "text", text: `Unknown saved script "${params.saved}".` }],
								isError: true,
								details: undefined,
							};
						}
						command = buildScriptCommand(resolved, params.args).command;
						label = `${resolved.name}@r${resolved.revision}`;
					}

					const sub = feedsBridge.subscribe({
						feed: params.feed,
						command,
						label,
						scope: params.scope,
						once: params.once,
						untilJob: params.until_job,
						input: params.input,
						cwd: ctx.cwd,
						env: process.env,
					});
					refreshStatus();

					if (!sub.ok) {
						return {
							content: [{ type: "text", text: sub.message }],
							isError: true,
							details: undefined,
						};
					}

					const extras: string[] = [];
					if (params.once) extras.push("once: stops after first delivery");
					if (params.until_job) extras.push(`until_job: auto-stops when ${params.until_job} ends`);
					const suffix = extras.length > 0 ? ` (${extras.join("; ")})` : "";
					return {
						content: [{ type: "text", text: `Subscribed ${sub.scopeKind} feed ${sub.id}${suffix}.` }],
						details: { action: "subscribe", id: sub.id, scopeKind: sub.scopeKind, existing: sub.existing === true },
					};
				}
				default:
					return {
						content: [
							{
								type: "text",
								text: `feeds: unknown action ${JSON.stringify(rawAction)}; expected one of list, inspect, subscribe, cancel.`,
							},
						],
						isError: true,
						details: undefined,
					};
			}
		},
	});

	// 4. scripts (session-saved versioned bash scripts)
	pi.registerTool({
		name: "scripts",
		label: "scripts",
		description: "Manage named, versioned bash scripts saved in this session (`list`, `save`, `inspect`, `remove`).",
		promptSnippet: "Save, list, inspect, or remove reusable session bash scripts",
		promptGuidelines: SCRIPTS_PROMPT_GUIDELINES,
		parameters: Type.Object(
			{
				action: Type.Optional(
					Type.Union([
						Type.Literal("list"),
						Type.Literal("save"),
						Type.Literal("inspect"),
						Type.Literal("remove"),
					]),
				),
				name: Type.Optional(Type.String({ description: "Script name (required for save/inspect/remove)" })),
				source: Type.Optional(Type.String({ description: "Bash script source (required for save)" })),
				description: Type.Optional(Type.String({ description: "Optional description" })),
			},
			{ additionalProperties: false },
		),
		annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			setLastCtx(ctx);
			const action = params.action ?? "list";
			switch (action) {
				case "list": {
					const records = scriptStore.list();
					if (records.length === 0) {
						return { content: [{ type: "text", text: "No saved scripts in this session." }], details: { scripts: [] } };
					}
					const lines = records.map(
						(r) => `${r.name} · r${r.revision} · ${r.sha256.slice(0, 8)}${r.description ? ` · ${r.description}` : ""}`,
					);
					return { content: [{ type: "text", text: lines.join("\n") }], details: { scripts: records } };
				}
				case "save": {
					const res = scriptStore.save({
						name: params.name ?? "",
						source: params.source ?? "",
						description: params.description,
					});
					if (!res.ok) {
						return { content: [{ type: "text", text: res.message }], isError: true, details: undefined };
					}
					pi.appendEntry(SCRIPTS_ENTRY_TYPE, scriptStore.exportState());
					return {
						content: [
							{
								type: "text",
								text: `${res.changed ? "Saved" : "Unchanged"} script ${res.record.name} (r${res.record.revision}, sha256:${res.record.sha256.slice(0, 8)}).`,
							},
						],
						details: { record: res.record, changed: res.changed },
					};
				}
				case "inspect": {
					if (!params.name) {
						return { content: [{ type: "text", text: "`name` is required for scripts(action=\"inspect\")." }], isError: true, details: undefined };
					}
					const rec = scriptStore.inspect(params.name);
					if (!rec) {
						return { content: [{ type: "text", text: `Unknown script "${params.name}".` }], isError: true, details: undefined };
					}
					const header = `${rec.name} · r${rec.revision} · sha256:${rec.sha256}${rec.description ? ` · ${rec.description}` : ""}`;
					return { content: [{ type: "text", text: `${header}\n\n${rec.source}` }], details: { record: rec } };
				}
				case "remove": {
					if (!params.name) {
						return { content: [{ type: "text", text: "`name` is required for scripts(action=\"remove\")." }], isError: true, details: undefined };
					}
					const res = scriptStore.remove(params.name);
					if (!res.ok) {
						return { content: [{ type: "text", text: res.message }], isError: true, details: undefined };
					}
					pi.appendEntry(SCRIPTS_ENTRY_TYPE, scriptStore.exportState());
					return {
						content: [{ type: "text", text: `Removed script ${res.record.name} (last revision r${res.record.revision}).` }],
						details: { record: res.record },
					};
				}
			}
		},
	});

	// /bg command and ctrl+shift+b shortcut for manual foreground -> background promotion
	pi.registerCommand("bg", {
		description: "Move running foreground bash command(s) to the background",
		handler: async (_args, ctx) => {
			const moved = promoteActiveForeground(ctx);
			safeNotify(
				ctx,
				moved > 0 ? `Moved ${moved} command(s) to the background.` : "No foreground bash command is running.",
				"info",
			);
		},
	});

	pi.registerShortcut("ctrl+shift+b", {
		description: "Move running foreground bash command(s) to the background",
		handler: (ctx) => {
			const moved = promoteActiveForeground(ctx);
			if (moved > 0) {
				safeNotify(ctx, `Moved ${moved} command(s) to the background.`, "info");
			}
		},
	});

	// Lifecycle hooks
	pi.on("session_start", async (event, ctx) => {
		clearPendingCompactFlush();
		shuttingDown = false;
		isSettling = false;
		isStreaming = false;
		isCompacting = false;
		lastCtx = ctx;
		if (!explicitConfig) {
			const nextConfig = resolvePiConfig(pi, { env: process.env, cwd: ctx.cwd });
			Object.assign(config, nextConfig);
		}
		if (event.reason !== "reload") {
			let restored: ScriptRecord[] = [];
			const branch = ctx.sessionManager.getBranch();
			for (let i = branch.length - 1; i >= 0; i--) {
				const entry = branch[i];
				if (entry && entry.type === "custom" && entry.customType === SCRIPTS_ENTRY_TYPE && isScriptRecordArray(entry.data)) {
					restored = entry.data;
					break;
				}
			}
			scriptStore.importState(restored);
		}
		try {
			await feedsBridge.start({
				sessionId: ctx.sessionManager.getSessionId(),
				cwd: ctx.cwd,
				entries: deps?.feedEntries,
				manifestPaths: deps?.manifestPaths,
				maxFeeds: deps?.maxFeeds ?? config.maxFeeds,
			});
		} catch (err) {
			safeNotify(ctx, `agent-feeds failed to start: ${err instanceof Error ? err.message : String(err)}`, "warning");
		}
		refreshStatus();
	});

	pi.on("session_shutdown", async (event) => {
		// Pi 1.10.0 invalidates ctx/pi immediately after session_shutdown resolves for
		// reload, new, fork, resume, and quit. Clear UI while ctx is still active, then
		// detach lastCtx and set shuttingDown synchronously before any await so async
		// callbacks can never touch a stale ctx or pi.
		const ctxAtShutdown = lastCtx;
		clearPendingCompactFlush();
		shuttingDown = true;
		isSettling = false;
		isStreaming = false;
		isCompacting = false;
		lastCtx = undefined;
		try {
			setForegroundHint(ctxAtShutdown, false, config.showHints);
		} catch {
			// Always complete job/feed teardown even if the UI throws.
		}
		try {
			updateStatusBar(ctxAtShutdown, { bounded: 0, service: 0, feeds: 0 });
		} catch {
			// Always complete job/feed teardown even if the UI throws.
		}
		try {
			if (event.reason === "reload") {
				await jobManager.shutdown({ keepRunning: true });
				return;
			}
			const cancels = [...activeForeground].map((handle) => handle.cancel("cancelled").catch(() => {}));
			if (cancels.length > 0) {
				await Promise.allSettled(cancels);
			}
			await jobManager.shutdown({ keepRunning: false });
		} finally {
			await feedsBridge.stop();
			eventBus.clear();
		}
	});

	pi.on("tool_call", (event, ctx) => {
		setLastCtx(ctx);
		if (event.toolName !== "jobs") {
			jobManager.noteOtherToolCall();
		}
		if (isToolCallEventType("bash", event)) {
			const rawCommand = event.input.command;
			if (typeof rawCommand === "string") {
				const reason = checkBashSleepGuard(rawCommand);
				if (reason !== undefined) {
					return { block: true, reason };
				}
			}
		}
		return undefined;
	});

	pi.on("before_agent_start", (event, ctx) => {
		setLastCtx(ctx);
		if (event.messageType !== "user") return undefined;
		const bundle = eventBus.drainHeldForUserTurn();
		eventBus.onUserTurnStart();
		if (bundle === null) return undefined;
		return {
			message: {
				customType: EVENT_CUSTOM_TYPE,
				content: bundle.content,
				display: true,
				details: bundle.details,
			},
		};
	});

	pi.on("agent_start", (_event, ctx) => {
		setLastCtx(ctx);
		clearPendingCompactFlush();
		isStreaming = true;
		isSettling = false;
	});

	pi.on("agent_end", (_event, ctx) => {
		setLastCtx(ctx);
		isStreaming = false;
	});

	pi.on("session_before_compact", (_event, ctx) => {
		setLastCtx(ctx);
		clearPendingCompactFlush();
		isCompacting = true;
	});

	pi.on("session_compact", (event, ctx) => {
		setLastCtx(ctx);
		clearPendingCompactFlush();
		isCompacting = false;
		if (event.willRetry || isStreaming) return;
		const flushed = eventBus.onAgentSettled();
		refreshStatus();
		if (!flushed && event.reason === "manual" && eventBus.pendingCount() > 0) {
			// Pi clears manual compaction's isCompacting flag right after this hook returns.
			pendingCompactFlush = setImmediate(() => {
				pendingCompactFlush = undefined;
				if (shuttingDown || isCompacting || isSettling || isStreaming) return;
				eventBus.onAgentSettled();
				refreshStatus();
			});
		}
	});

	pi.on("session_compact_failed", (_event, ctx) => {
		setLastCtx(ctx);
		clearPendingCompactFlush();
		isCompacting = false;
		if (!isStreaming) {
			eventBus.onAgentSettled();
			refreshStatus();
		}
	});

	pi.on("turn_start", (_event, ctx) => {
		setLastCtx(ctx);
		clearPendingCompactFlush();
		isCompacting = false;
		isStreaming = true;
		if (isSettling) {
			isSettling = false;
			eventBus.onAgentSettled();
			refreshStatus();
		}
	});

	pi.on("turn_end", (_event, ctx) => {
		setLastCtx(ctx);
		jobManager.noteTurnBoundary();
	});

	pi.on("agent_before_settle", (_event, ctx) => {
		setLastCtx(ctx);
		isSettling = true;
	});

	pi.on("agent_settled", (_event, ctx) => {
		setLastCtx(ctx);
		clearPendingCompactFlush();
		isSettling = false;
		isStreaming = false;
		isCompacting = false;
		eventBus.onAgentSettled();
		refreshStatus();
	});

	return {
		config,
		jobManager,
		scriptStore,
		feedsBridge,
		eventBus,
		promoteActiveForeground,
		activeForegroundCount: () => activeForeground.size,
	};
}

export default function piPooTools(pi: ExtensionAPI): void {
	createPooRuntime(pi);
}
