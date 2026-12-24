/**
 * @dougbots/poo-tools-opencode — poo's tools for OpenCode 2.
 *
 * Registers `job`, `jobs`, `scripts`, and `feeds` from
 * @dougbots/poo-tools-core: managed background jobs and session services,
 * unified job management, versioned session scripts, and the agent-feeds
 * bridge (configured, timer, and ad-hoc feeds) with coalesced event
 * delivery. This complements OpenCode's built-in `bash` tool rather than
 * replacing it: quick foreground commands stay on `bash`, while
 * long-running commands, background work, services, and saved scripts go
 * through `job`.
 *
 * Delivery (patterns proven live by agent-feeds' OpenCode adapter): job
 * completions and feed events flow through the per-session event bus and
 * land as session-inbox prompts — `steer` injects at the next step boundary
 * and wakes an idle session, `followUp` maps to `delivery: "queue"` for a
 * follow-up turn. Each session owns a session runtime (jobs, feeds,
 * scripts), created when the session prompts or calls a poo tool in this
 * plugin's reach, and torn down when the session is deleted or archived
 * and on plugin unload.
 */
import { tmpdir } from "node:os"
import { join, resolve as resolvePath, sep as pathSep } from "node:path"
import type { FeedEntry } from "@dougbots/agent-feeds-core"
import {
	buildScriptCommand,
	checkSleepOrNoop,
	classifyBashLaunch,
	createNodeProcessPort,
	EventBus,
	FeedsBridge,
	formatAutoPromotedText,
	formatDuplicateJobText,
	formatDurationBudgetWarning,
	formatFeedInspectText,
	formatFeedSummaryLine,
	formatSleepBlockedReason,
	formatStartedJobText,
	JobManager,
	resolveConfig,
	runBash,
	ScriptStore,
	summarizeCommand,
	TIMER_FEED_BACKLOG,
	type EventDeliverySink,
	type FeedQueueItem,
	type JobKind,
	type JobResultPayload,
	type PooToolsConfig,
	type ProcessPort,
	type ResolvedScript,
	type RunningBashHandle,
	type ScriptRecord,
} from "@dougbots/poo-tools-core"

const SCRIPTS_STORAGE_PREFIX = "poo-tools/scripts"
const OPENCODE_ENV_PREFIX = "POO_TOOLS_"

/** This plugin's own pushed events re-enter the inbox stream as user items;
 * formatted batches open with a job or feed element, and duration warnings
 * open with the coaching prefix. Each skipped echo must not re-enter the
 * lifecycle loop — a user turn resets the unattended-wake counter, so a
 * leaked echo would defeat maxUnattendedWakes. */
function isOwnDelivery(text: unknown): boolean {
	return (
		typeof text === "string" &&
		(text.startsWith("<job ") || text.startsWith("<feed ") || text.startsWith("[duration warning: "))
	)
}

function sleepGuardReason(rt: SessionRuntime, rawCommand: string): string | undefined {
	if (rawCommand.length === 0 || rt.jobManager.runningBlockingCount() === 0 || rt.config.sleepThresholdS <= 0) {
		return undefined
	}
	const check = checkSleepOrNoop(rawCommand, rt.config.sleepThresholdS)
	if (!check.blocked) return undefined
	return formatSleepBlockedReason(check.kind, check.detail, rt.jobManager.runningBlockingIds())
}

interface SessionRuntime {
	sessionID: string
	config: PooToolsConfig
	jobManager: JobManager
	scriptStore: ScriptStore
	feedsBridge: FeedsBridge
	eventBus: EventBus
	activeForeground: Set<RunningBashHandle>
	shuttingDown: boolean
}

export interface PooPluginDeps {
	/** Overrides config resolution entirely (tests). */
	config?: PooToolsConfig
	/** Env layer read instead of `process.env` (tests). */
	env?: Record<string, string | undefined>
	processPort?: ProcessPort
	graceMs?: number
	spillDir?: string
	now?: () => number
	/** Feed manifest entries for the bridge (tests); production discovers. */
	feedEntries?: FeedEntry[]
	manifestPaths?: string[]
}

export interface PooPlugin {
	readonly config: PooToolsConfig
	readonly sessions: ReadonlyMap<string, SessionRuntime>
	getRuntime(sessionID: string): Promise<SessionRuntime>
	teardown(sessionID: string): Promise<void>
	stop(): Promise<void>
}

/**
 * Create and wire the poo-tools plugin onto an OpenCode 2 plugin `ctx`:
 * tool registrations, the repeat-poll reset hook, and the session-lifecycle
 * event loop. Exported separately from the default entry point so tests can
 * inject a mock ctx and a fake `ProcessPort`.
 */
export function createPooPlugin(ctx: any, deps?: PooPluginDeps): PooPlugin {
	const config: PooToolsConfig =
		deps?.config ??
		resolveConfig({
			env: deps?.env ?? process.env,
			envPrefix: OPENCODE_ENV_PREFIX,
			settings: ctx.options?.pooTools ?? ctx.options,
		})
	const port = deps?.processPort ?? createNodeProcessPort()
	const now = deps?.now ?? (() => Date.now())
	const spillDir = deps?.spillDir ?? join(tmpdir(), "poo-tools", `pid-${process.pid}`)

	const sessions = new Map<string, SessionRuntime>()
	const busy = new Set<string>()
	const sessionCwds = new Map<string, string>()
	const candidateCache = new Map<string, boolean>()
	const controller = new AbortController()
	let disposed = false

	// A server plugin has no UI channel; the server log is the one output
	// that outlives a session.
	const log = (level: "info" | "warn" | "error", message: string, meta?: Record<string, unknown>) => {
		console.error(`[poo-tools] ${level}: ${message}${meta ? ` ${JSON.stringify(meta)}` : ""}`)
	}

	const pluginDir: string = resolvePath(ctx.location?.directory ?? process.cwd())
	const projectDir: string = resolvePath(ctx.location?.project?.directory ?? pluginDir)
	const inReach = (dir: string | undefined): boolean => {
		if (dir === undefined) return false
		const resolved = resolvePath(dir)
		return resolved === pluginDir || resolved.startsWith(`${projectDir}${pathSep}`)
	}

	/** Only sessions this plugin serves own a session runtime: no child
	 * sessions (a finished subagent should not collect wakes) and a
	 * directory inside the plugin's project. */
	async function isCandidate(sessionID: string, eventDir: string | undefined): Promise<boolean> {
		const cached = candidateCache.get(sessionID)
		if (cached !== undefined) return cached
		if (eventDir !== undefined && !inReach(eventDir)) {
			candidateCache.set(sessionID, false)
			return false
		}
		try {
			const info = await ctx.session.get({ sessionID })
			const ours = info != null && info.parentID == null && inReach(info.location?.directory)
			candidateCache.set(sessionID, ours)
			return ours
		} catch (error) {
			// Session vanished mid-lookup; do not cache — a later event retries.
			log("warn", "session lookup failed during candidate check", { sessionID, error: String(error) })
			return false
		}
	}

	async function sessionCwd(sessionID: string): Promise<string> {
		const cached = sessionCwds.get(sessionID)
		if (cached !== undefined) return cached
		try {
			const info = await ctx.session.get({ sessionID })
			const dir = inReach(info?.location?.directory) ? info.location.directory : pluginDir
			sessionCwds.set(sessionID, dir)
			return dir
		} catch {
			return pluginDir
		}
	}

	/** OpenCode's inbox delivery, mapped onto poo's event-bus modes: `steer`
	 * injects at the next step boundary (and wakes an idle session),
	 * `followUp` queues a follow-up turn. Admission for a live session does
	 * not fail; a dead session tears the whole runtime down (matching pi's
	 * shutdown semantics, where queued events die with the session), so the
	 * claim is made optimistically. */
	function makeSink(rt: SessionRuntime): EventDeliverySink {
		return {
			isIdle: () => rt.shuttingDown || !busy.has(rt.sessionID),
			isSettling: () => !rt.shuttingDown && busy.has(rt.sessionID),
			sendMessage(content, options) {
				if (rt.shuttingDown || disposed) return false
				void ctx.session
					.prompt({
						sessionID: rt.sessionID,
						text: content,
						delivery: options.deliverAs === "steer" ? "steer" : "queue",
					})
					.catch((error: unknown) => {
						log("warn", "event delivery refused", { sessionID: rt.sessionID, error: String(error) })
					})
				return true
			},
		}
	}

	// Memoized in-flight construction: a tool call and an event handler can
	// both demand the same runtime concurrently. Without this, the loser's
	// full runtime (its own JobManager ID counter and started FeedsBridge)
	// would be overwritten in the map and never torn down — duplicate feed
	// subscriptions, colliding job IDs, orphaned processes.
	const runtimeCreations = new Map<string, Promise<SessionRuntime>>()

	async function getRuntime(sessionID: string): Promise<SessionRuntime> {
		const existing = sessions.get(sessionID)
		if (existing) return existing
		const inFlight = runtimeCreations.get(sessionID)
		if (inFlight) return inFlight
		const creation = buildRuntime(sessionID)
		runtimeCreations.set(sessionID, creation)
		try {
			return await creation
		} finally {
			if (runtimeCreations.get(sessionID) === creation) runtimeCreations.delete(sessionID)
		}
	}

	async function buildRuntime(sessionID: string): Promise<SessionRuntime> {
		const cwd = await sessionCwd(sessionID)

		// The sink needs the runtime, the runtime needs the bus: the bus's
		// constructor sink delegates to a holder that is filled once the
		// runtime shell exists.
		const sinkRef: { current: EventDeliverySink } = {
			current: { isIdle: () => true, sendMessage: () => false },
		}
		const eventBus = new EventBus(config, {
			isIdle: () => sinkRef.current.isIdle(),
			isSettling: () => sinkRef.current.isSettling?.() ?? false,
			sendMessage: (content, options) => sinkRef.current.sendMessage(content, options),
		})
		eventBus.setFeedMaxPending("timer", TIMER_FEED_BACKLOG)

		const rt: SessionRuntime = {
			sessionID,
			config,
			jobManager: undefined as never,
			scriptStore: new ScriptStore({ now }),
			feedsBridge: undefined as never,
			eventBus,
			activeForeground: new Set(),
			shuttingDown: false,
		}

		rt.jobManager = new JobManager({
			config,
			now,
			onJobCompleted(payload: JobResultPayload) {
				if (rt.shuttingDown) return
				rt.eventBus.enqueueJob(payload, {
					delivery: "steer",
					onIdle: config.onIdle,
					timestamp: now(),
				})
			},
			onDurationWarning({ id, elapsedMs, timeoutMs }) {
				if (rt.shuttingDown || disposed) return
				void ctx.session
					.prompt({
						sessionID: rt.sessionID,
						text: formatDurationBudgetWarning(id, elapsedMs, timeoutMs),
						delivery: busy.has(rt.sessionID) ? "steer" : "queue",
					})
					.catch((error: unknown) => {
						log("warn", "duration warning delivery refused", { sessionID: rt.sessionID, error: String(error) })
					})
			},
		})

		rt.feedsBridge = new FeedsBridge({
			processPort: port,
			now,
			maxFeeds: config.maxFeeds,
			onFeedItem(item) {
				if (rt.shuttingDown) return false
				rt.eventBus.enqueueFeed(item as FeedQueueItem)
				return true
			},
			onStatusChange() {},
		})
		rt.jobManager.setFeedProvider(rt.feedsBridge)
		sinkRef.current = makeSink(rt)

		// Restore persisted scripts (OpenCode keeps session IDs across
		// resume, and plugin storage is durable).
		try {
			const stored = await ctx.storage.get(`${SCRIPTS_STORAGE_PREFIX}/${sessionID}`)
			if (Array.isArray(stored)) rt.scriptStore.importState(stored as ScriptRecord[])
		} catch {
			// Storage unavailable: scripts simply do not survive this load.
		}

		await rt.feedsBridge.start({
			sessionId: sessionID,
			cwd,
			maxFeeds: config.maxFeeds,
			entries: deps?.feedEntries,
			manifestPaths: deps?.manifestPaths,
		})
		sessions.set(sessionID, rt)
		log("info", "session runtime started", { sessionID })
		return rt
	}

	async function persistScripts(rt: SessionRuntime): Promise<void> {
		try {
			await ctx.storage.set(`${SCRIPTS_STORAGE_PREFIX}/${rt.sessionID}`, rt.scriptStore.exportState())
		} catch {
			// Storage unavailable: the in-session store still works.
		}
	}

	async function teardown(sessionID: string): Promise<void> {
		const rt = sessions.get(sessionID)
		if (!rt) return
		rt.shuttingDown = true
		busy.delete(sessionID)
		const cancels = [...rt.activeForeground].map((handle) => handle.cancel("cancelled").catch(() => {}))
		if (cancels.length > 0) await Promise.allSettled(cancels)
		await rt.jobManager.shutdown({ keepRunning: false })
		await rt.feedsBridge.stop()
		rt.eventBus.clear()
		sessions.delete(sessionID)
		log("info", "session runtime stopped", { sessionID })
	}

	function resolveSaved(rt: SessionRuntime, saved: string): ResolvedScript | undefined {
		return rt.scriptStore.resolve(saved)
	}

	// The JobManager kills through this handle: without it, actionCancel and
	// shutdown(keepRunning:false) only mark the job cancelled while the
	// process runs on, and actionDetach is always rejected (pi does the same
	// wiring in its buildControlHandle).
	const buildControlHandle = (handle: RunningBashHandle) => ({
		cancel: (reason?: "cancelled" | "timed_out") => handle.cancel(reason),
		detach: () => handle.detach(),
		pid: handle.pid,
		timeoutMs: handle.timeoutMs,
	})

	function wireBackgroundCompletion(rt: SessionRuntime, jobId: string, handle: RunningBashHandle, summary: string) {
		void handle.completion
			.then((done) => {
				rt.jobManager.completeJob({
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
				})
			})
			.catch(() => {})
	}

	// --- Tools -----------------------------------------------------------

	async function executeJob(params: Record<string, unknown>, context: any) {
		const rt = await getRuntime(context.sessionID)
		const hasCommand = typeof params.command === "string" && params.command.length > 0
		const hasSaved = typeof params.saved === "string" && params.saved.length > 0
		if (hasCommand === hasSaved) {
			return { content: "Provide exactly one of `command` or `saved`.", isError: true }
		}

		let commandToRun: string
		let guardSource: string
		let callIdentity: string
		if (hasSaved) {
			const resolved = resolveSaved(rt, params.saved as string)
			if (!resolved) {
				const available = rt.scriptStore.list().map((s) => s.name)
				const hint = available.length > 0 ? ` Available: ${available.join(", ")}.` : ""
				return { content: `Unknown saved script "${params.saved}".${hint}`, isError: true }
			}
			const built = buildScriptCommand(resolved, (params.args as string[] | undefined) ?? [])
			commandToRun = built.command
			guardSource = resolved.source
			callIdentity = `saved:${resolved.name}@r${resolved.revision}:${JSON.stringify(params.args ?? [])}`
		} else {
			commandToRun = params.command as string
			guardSource = commandToRun
			callIdentity = `cmd:${commandToRun}`
		}

		const sleepBlocked = sleepGuardReason(rt, guardSource)
		if (sleepBlocked !== undefined) {
			return { content: sleepBlocked, isError: true }
		}

		const launch = classifyBashLaunch(commandToRun)
		const effectiveKind: JobKind = launch.kind === "service" ? "service" : "bounded"
		const startInBackground =
			params.background === true || launch.kind === "background" || launch.kind === "service"
		const summary = summarizeCommand(launch.originalCommand, params.description as string | undefined)
		const requestedTimeoutMs =
			typeof params.timeout === "number" && Number.isFinite(params.timeout) && params.timeout > 0
				? Math.min(rt.config.maxJobTimeoutMs, Math.round(params.timeout * 1000))
				: undefined
		const timeoutMs =
			effectiveKind === "service" ? (requestedTimeoutMs ?? 0) : (requestedTimeoutMs ?? rt.config.jobTimeoutMs)
		const callKey = `job:${effectiveKind}:${callIdentity}`

		let preRegisteredJobId: string | undefined
		if (startInBackground) {
			const reg = rt.jobManager.registerJob({
				tool: "job",
				kind: effectiveKind,
				command: launch.command,
				description: summary,
				timeoutMs,
				detachable: effectiveKind === "service",
				callKey,
			})
			if (!reg.ok) {
				const text =
					reg.reason === "duplicate" && reg.existingJobId
						? formatDuplicateJobText(reg.existingJobId, summary)
						: reg.message
				return { content: text, isError: true }
			}
			preRegisteredJobId = reg.record!.id
		}

		let runResult
		try {
			runResult = await runBash(
				{
					command: launch.command,
					cwd: await sessionCwd(context.sessionID),
					env: process.env,
					input: params.input as string | undefined,
					timeoutMs,
					maxJobTimeoutMs: rt.config.maxJobTimeoutMs,
					autoBgMs: rt.config.autoBgMs,
					kind: effectiveKind,
					background: startInBackground,
					signal: context.signal,
					spillDir,
					onUpdate:
						context.progress !== undefined
							? (partial: string) => {
									void context.progress({ status: partial.slice(0, 200) })
								}
							: undefined,
				},
				{
					port,
					graceMs: deps?.graceMs,
					registerActiveForeground(handle) {
						rt.activeForeground.add(handle)
						return () => {
							rt.activeForeground.delete(handle)
						}
					},
				},
			)
		} catch (err) {
			if (preRegisteredJobId !== undefined) {
				rt.jobManager.completeJob({
					id: preRegisteredJobId,
					outcome: "failed",
					stderr: err instanceof Error ? err.message : String(err),
					summary,
				})
			}
			throw err
		}

		if (runResult.mode === "foreground") {
			const done = runResult.result
			const ok = done.outcome === "completed"
			return {
				content: done.formatted.length > 0 ? done.formatted : ok ? "(no output)" : `Command ${done.outcome}.`,
				isError: !ok,
			}
		}

		const { handle, autoPromoted } = runResult
		if (rt.shuttingDown || disposed) {
			await handle.cancel("cancelled").catch(() => {})
			if (preRegisteredJobId !== undefined) {
				rt.jobManager.completeJob({ id: preRegisteredJobId, outcome: "cancelled", summary })
			}
			return { content: "Command cancelled during session teardown.", isError: true }
		}
		let jobId: string
		if (preRegisteredJobId !== undefined) {
			jobId = preRegisteredJobId
			rt.jobManager.updateJob(jobId, {
				pid: handle.pid,
				logPath: handle.logPath,
				stderrPath: handle.stderrPath,
				timeoutMs: handle.timeoutMs,
				detachable: effectiveKind === "service",
				handle: buildControlHandle(handle),
			})
		} else {
			const reg = rt.jobManager.registerJob({
				tool: "job",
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
			})
			if (!reg.ok) {
				await handle.cancel("cancelled")
				return { content: reg.message, isError: true }
			}
			jobId = reg.record!.id
		}

		wireBackgroundCompletion(rt, jobId, handle, summary)

		const text = autoPromoted
			? formatAutoPromotedText(jobId, summary, rt.config.autoBgMs)
			: formatStartedJobText(jobId, summary, effectiveKind)
		return { content: text }
	}

	async function executeJobs(params: Record<string, unknown>, context: any) {
		const rt = await getRuntime(context.sessionID)
		const result = await rt.jobManager.executeAction({
			action: params.action as string | undefined,
			job: params.job as string | undefined,
		})
		return { content: result.text, isError: result.isError === true }
	}

	async function executeScripts(params: Record<string, unknown>, context: any) {
		const rt = await getRuntime(context.sessionID)
		const action = (params.action as string | undefined) ?? "list"
		switch (action) {
			case "list": {
				const records = rt.scriptStore.list()
				if (records.length === 0) return { content: "No saved scripts in this session." }
				const lines = records.map(
					(r) => `${r.name} · r${r.revision} · ${r.sha256.slice(0, 8)}${r.description ? ` · ${r.description}` : ""}`,
				)
				return { content: lines.join("\n") }
			}
			case "save": {
				const res = rt.scriptStore.save({
					name: (params.name as string) ?? "",
					source: (params.source as string) ?? "",
					description: params.description as string | undefined,
				})
				if (!res.ok) return { content: res.message, isError: true }
				await persistScripts(rt)
				return {
					content: `${res.changed ? "Saved" : "Unchanged"} script ${res.record.name} (r${res.record.revision}, sha256:${res.record.sha256.slice(0, 8)}).`,
				}
			}
			case "inspect": {
				if (!params.name) return { content: '`name` is required for scripts(action="inspect").', isError: true }
				const rec = rt.scriptStore.inspect(params.name as string)
				if (!rec) return { content: `Unknown script "${params.name}".`, isError: true }
				const header = `${rec.name} · r${rec.revision} · sha256:${rec.sha256}${rec.description ? ` · ${rec.description}` : ""}`
				return { content: `${header}\n\n${rec.source}` }
			}
			case "remove": {
				if (!params.name) return { content: '`name` is required for scripts(action="remove").', isError: true }
				const res = rt.scriptStore.remove(params.name as string)
				if (!res.ok) return { content: res.message, isError: true }
				await persistScripts(rt)
				return { content: `Removed script ${res.record.name} (last revision r${res.record.revision}).` }
			}
			default:
				return { content: `scripts: unknown action ${JSON.stringify(action)}`, isError: true }
		}
	}

	async function executeFeeds(params: Record<string, unknown>, context: any) {
		const rt = await getRuntime(context.sessionID)
		const rawAction = (params.action as string | undefined) ?? "list"
		switch (rawAction) {
			case "list": {
				const activeFeeds = rt.feedsBridge.listActiveAndRecent()
				const available = rt.feedsBridge.availableSubscribableFeeds()
				const sections: string[] = []
				if (activeFeeds.length === 0) {
					sections.push("Active/recent feeds:\n(none)")
				} else {
					sections.push(
						`Active/recent feeds:\n${activeFeeds.map((f) => formatFeedSummaryLine(f, now())).join("\n")}`,
					)
				}
				const availableLines = available.map((entry) => {
					const scopePart =
						entry.scopeFields && entry.scopeFields.length > 0 ? ` (scope: ${entry.scopeFields.join(", ")})` : ""
					const descPart = entry.description ? ` — ${entry.description}` : ""
					return `${entry.name}${scopePart}${descPart}`
				})
				sections.push(`Available feeds to subscribe:\n${availableLines.join("\n")}`)
				return { content: sections.join("\n\n") }
			}
			case "inspect": {
				const id = (params.id as string | undefined)?.trim()
				if (!id) return { content: 'feeds: action "inspect" requires a non-empty "id".', isError: true }
				const info = rt.feedsBridge.inspect(id)
				if (!info) return { content: `feeds: unknown feed "${id}".`, isError: true }
				return { content: formatFeedInspectText(info, now()) }
			}
			case "cancel": {
				const id = (params.id as string | undefined)?.trim()
				if (!id) return { content: 'feeds: action "cancel" requires a non-empty "id".', isError: true }
				const res = await rt.feedsBridge.cancel(id)
				return { content: res.message, ...(res.ok ? {} : { isError: true }) }
			}
			case "subscribe": {
				const hasFeed = typeof params.feed === "string" && params.feed.trim().length > 0
				const hasCommand = typeof params.command === "string" && params.command.trim().length > 0
				const hasSaved = typeof params.saved === "string" && params.saved.trim().length > 0
				const sources = [hasFeed ? "feed" : null, hasCommand ? "command" : null, hasSaved ? "saved" : null].filter(
					(s) => s !== null,
				)
				if (sources.length !== 1) {
					return { content: "Provide exactly one of `feed`, `command`, or `saved`.", isError: true }
				}
				let command: string | undefined = params.command as string | undefined
				let label: string | undefined
				if (hasSaved) {
					const resolved = resolveSaved(rt, params.saved as string)
					if (!resolved) return { content: `Unknown saved script "${params.saved}".`, isError: true }
					command = buildScriptCommand(resolved, (params.args as string[] | undefined) ?? []).command
					label = `${resolved.name}@r${resolved.revision}`
				}
				const sub = rt.feedsBridge.subscribe({
					feed: params.feed as string | undefined,
					command,
					label,
					scope: params.scope as Record<string, string> | undefined,
					once: params.once as boolean | undefined,
					untilJob: params.until_job as string | undefined,
					input: params.input as string | undefined,
					cwd: await sessionCwd(context.sessionID),
					env: process.env,
				})
				if (!sub.ok) return { content: sub.message, isError: true }
				const extras: string[] = []
				if (params.once) extras.push("once: stops after first delivery")
				if (params.until_job) extras.push(`until_job: auto-stops when ${params.until_job} ends`)
				const suffix = extras.length > 0 ? ` (${extras.join("; ")})` : ""
				return { content: `Subscribed ${sub.scopeKind} feed ${sub.id}${suffix}.` }
			}
			default:
				return {
					content: `feeds: unknown action ${JSON.stringify(rawAction)}; expected one of list, inspect, subscribe, cancel.`,
					isError: true,
				}
		}
	}

	const toolHandlers: Record<string, (params: Record<string, unknown>, context: any) => Promise<unknown>> = {
		job: executeJob,
		jobs: executeJobs,
		scripts: executeScripts,
		feeds: executeFeeds,
	}

	// --- Registration and lifecycle ---------------------------------------

	async function register(): Promise<void> {
		await ctx.tool.transform((editor: any) => {
			editor.add({
				name: "job",
				description:
					"Run a bash command or saved script as a managed poo job. Foreground calls auto-promote to a background job after the configured threshold (default 120s). Pass `background: true` or a trailing `&` for async jobs; `nohup ... &` / `setsid ... &` start session services with file-backed stdio. Prefer the built-in bash tool for quick foreground commands; use this for long-running commands, background work, services, and saved scripts. Timeout is in seconds.",
				input: {
					type: "object",
					properties: {
						command: { type: "string", description: "Shell command to execute (mutually exclusive with saved)" },
						saved: { type: "string", description: "Name of a saved session script from `scripts`" },
						args: { type: "array", items: { type: "string" }, description: "Positional args passed to a saved script" },
						input: { type: "string", description: "Optional stdin data for foreground/bounded commands" },
						timeout: { type: "number", description: "Timeout in seconds (max 14400 / 4h)" },
						description: { type: "string", description: "Short human-readable summary of this command" },
						background: { type: "boolean", description: "Start detached immediately and return a job id" },
					},
					additionalProperties: false,
				},
				execute: async (input: Record<string, unknown>, context: any) => toolHandlers.job(input, context),
			})
			editor.add({
				name: "jobs",
				description:
					'List, inspect, cancel, or detach background jobs, services, and subscribed feeds. Defaults to action "list". Do not poll bounded jobs — end your turn to wait for results.',
				input: {
					type: "object",
					properties: {
						action: { type: "string", enum: ["list", "inspect", "cancel", "detach"] },
						job: { type: "string", description: "Job ID (e.g. j1) or feed ID for inspect/cancel/detach" },
					},
					additionalProperties: false,
				},
				execute: async (input: Record<string, unknown>, context: any) => toolHandlers.jobs(input, context),
			})
			editor.add({
				name: "scripts",
				description:
					"Manage named, versioned bash scripts saved in this session (list, save, inspect, remove). Launches from `job` or `feeds` pin the resolved revision. Persisted across session resume.",
				input: {
					type: "object",
					properties: {
						action: { type: "string", enum: ["list", "save", "inspect", "remove"] },
						name: { type: "string", description: "Script name (required for save/inspect/remove)" },
						source: { type: "string", description: "Bash script source (required for save)" },
						description: { type: "string", description: "Optional description" },
					},
					additionalProperties: false,
				},
				execute: async (input: Record<string, unknown>, context: any) => toolHandlers.scripts(input, context),
			})
			editor.add({
				name: "feeds",
				description:
					'List, inspect, subscribe to, or cancel event-driven feeds (configured manifest feeds, built-in `timer`, or ad-hoc JSON-lines bash feeds via `command`/`saved`). Defaults to action "list". Delivered events arrive as <feed> messages without polling.',
				input: {
					type: "object",
					properties: {
						action: { type: "string", enum: ["list", "inspect", "subscribe", "cancel"] },
						id: { type: "string", description: "Feed instance ID (required for inspect/cancel)" },
						feed: { type: "string", description: 'Configured feed name or built-in "timer" (for subscribe)' },
						scope: {
							type: "object",
							additionalProperties: { type: "string" },
							description: "Feed scope key/value pairs (for subscribe)",
						},
						once: { type: "boolean", description: "Auto-stop after the first delivered event (for subscribe)" },
						until_job: { type: "string", description: "Auto-stop when this job ID ends (for subscribe, e.g. j1)" },
						command: { type: "string", description: "Ad-hoc bash JSON-lines feed command (for subscribe)" },
						saved: { type: "string", description: "Saved session script name for an ad-hoc feed (for subscribe)" },
						args: { type: "array", items: { type: "string" }, description: "Positional args for saved script (for subscribe)" },
						input: { type: "string", description: "Stdin data for saved/command ad-hoc feed (for subscribe)" },
					},
					additionalProperties: false,
				},
				execute: async (input: Record<string, unknown>, context: any) => toolHandlers.feeds(input, context),
			})
		})

		// Repeat-poll guard: every non-jobs tool call resets that session's
		// unchanged-poll refusal. This hook sees built-in tools, other
		// plugins' tools, and Code Mode calls alike.
		await ctx.tool.hook("execute.before", (event: any) => {
			const rt = sessions.get(event.sessionID)
			if (rt && event.tool !== "jobs") rt.jobManager.noteOtherToolCall()
		})
	}

	// Session lifecycle, mapped onto the pi hook semantics the event bus was
	// designed around: user prompts coalesce held events and start the
	// runtime; execution start/end drive busy state, turn boundaries, and
	// the settle flush; deletion tears the runner world down.
	void (async () => {
		try {
			for await (const raw of ctx.event.subscribe({
				types: [
					"session.inbox.enqueued",
					"session.execution.started",
					"session.execution.succeeded",
					"session.execution.failed",
					"session.execution.interrupted",
					"session.deleted",
					"session.archived",
				],
				signal: controller.signal,
			})) {
				try {
					const event = raw as { type: string; data?: any; properties?: any; location?: { directory?: string } }
					const data = event.data ?? event.properties ?? {}
					const sessionID: unknown = data.sessionID
					if (typeof sessionID !== "string") continue
					const rt = sessions.get(sessionID)
					switch (event.type) {
						case "session.inbox.enqueued": {
							if (data.item?.type !== "user") continue
							if (isOwnDelivery(data.item?.payload?.text)) continue
							if (!(await isCandidate(sessionID, event.location?.directory))) continue
							const runtime = await getRuntime(sessionID)
							const bundle = runtime.eventBus.drainHeldForUserTurn()
							runtime.eventBus.onUserTurnStart()
							if (bundle) {
								void ctx.session
									.prompt({ sessionID, text: bundle.content, delivery: "steer" })
									.catch((error: unknown) => {
										log("warn", "held-bundle delivery refused", { sessionID, error: String(error) })
									})
							}
							break
						}
						case "session.execution.started": {
							busy.add(sessionID)
							break
						}
						case "session.execution.succeeded":
						case "session.execution.failed":
						case "session.execution.interrupted": {
							busy.delete(sessionID)
							if (rt) {
								rt.jobManager.noteTurnBoundary()
								rt.eventBus.onAgentSettled()
							}
							break
						}
						case "session.deleted":
						case "session.archived": {
							await teardown(sessionID)
							break
						}
					}
				} catch (error) {
					log("warn", "event handling failed; lifecycle tracking continues", { error: String(error) })
				}
			}
		} catch {
			// Aborted during plugin teardown.
		}
	})()

	const registration = register()

	async function stop(): Promise<void> {
		disposed = true
		controller.abort()
		await registration
		for (const sessionID of [...sessions.keys()]) {
			await teardown(sessionID)
		}
	}

	return {
		config,
		sessions,
		getRuntime,
		teardown,
		stop,
	}
}

export default {
	id: "poo-tools",

	async setup(ctx: any) {
		const poo = createPooPlugin(ctx)
		return () => {
			void poo.stop()
		}
	},
}
