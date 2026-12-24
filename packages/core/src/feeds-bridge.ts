import { StringDecoder } from "node:string_decoder";
import { formatDuration } from "./output.ts";
import {
	discoverManifestPaths,
	FeedRunner,
	instanceId,
	loadManifests,
	MAX_LINE_BYTES,
	parseMessageLine,
	ProtocolError,
	renderFeedElement,
	type FeedEntry,
	type FeedEvent,
	type FeedStatusRow,
	type QuestionDecider,
	type RunnerLogger,
} from "@dougbots/agent-feeds-core";
import { createTimerFeed, type TimerFeedInstance, type TimerHandleLike } from "./timer-feed.ts";
import {
	createNodeProcessPort,
	DEFAULT_AD_HOC_MAX_DELIVERIES,
	MAX_FEED_INSTANCES,
	type DeliveryMode,
	type FeedInspectInfo,
	type FeedProvider,
	type FeedQueueItem,
	type FeedSummary,
	type OnIdleMode,
	type ProcessPort,
	type SpawnedProcess,
} from "./types.ts";

const STDERR_CAP_BYTES = 4096;
const SIGKILL_ESCALATION_MS = 500;
const POST_EXIT_DRAIN_MS = 500;

export interface FeedsBridgeOptions {
	onFeedItem: (item: FeedQueueItem) => boolean | void;
	onStatusChange?: (status: { active: number; configured: number; lastError?: string }) => void;
	processPort?: ProcessPort;
	decider?: QuestionDecider;
	logger?: RunnerLogger;
	nextSeq?: () => number;
	now?: () => number;
	maxFeeds?: number;
	setTimer?: (fn: () => void, delayMs: number) => TimerHandleLike;
	clearTimer?: (handle: TimerHandleLike) => void;
}

export interface FeedsBridgeStartOptions {
	sessionId?: string;
	cwd?: string;
	env?: Record<string, string | undefined>;
	/** Pre-loaded manifest entries (skips filesystem discovery; useful for tests). */
	entries?: FeedEntry[];
	/** Explicit manifest files/directories overriding discovery. */
	manifestPaths?: string[];
	/** Optionally update the shared active feed instance cap before starting. */
	maxFeeds?: number;
}

export interface SubscribeFeedParams {
	feed?: string;
	command?: string;
	label?: string;
	scope?: Record<string, string>;
	once?: boolean;
	untilJob?: string;
	/** Stdin data passed to ad-hoc `command` / `saved` feeds. */
	input?: string;
	maxDeliveries?: number;
	cwd?: string;
	env?: NodeJS.ProcessEnv;
	delivery?: DeliveryMode;
}

export type SubscribeFeedResult =
	| { ok: true; id: string; scopeKind: "configured" | "timer" | "ad-hoc"; existing?: boolean }
	| { ok: false; message: string };

export interface AvailableConfiguredFeed {
	name: string;
	optional: boolean;
	description?: string;
	scopeFields?: string[];
}

// formatDuration lives in output.ts — one implementation for coaching
// prose, job listings, and feed status lines.

/** The feeds tool's model-facing list text: one section for active/recent
 * feeds, one for the subscribable catalog. Shared by both adapters so the
 * two hosts present the same tool contract. */
export function formatFeedsListText(options: { activeFeeds: FeedSummary[]; available: AvailableConfiguredFeed[]; nowMs: number }): string {
	const sections: string[] = [];
	if (options.activeFeeds.length === 0) {
		sections.push("Active/recent feeds:\n(none)");
	} else {
		sections.push(
			`Active/recent feeds:\n${options.activeFeeds.map((f) => formatFeedSummaryLine(f, options.nowMs)).join("\n")}`,
		);
	}
	const availableLines = options.available.map((entry) => {
		const scopePart =
			entry.scopeFields && entry.scopeFields.length > 0 ? ` (scope: ${entry.scopeFields.join(", ")})` : "";
		const descPart = entry.description ? ` — ${entry.description}` : "";
		return `${entry.name}${scopePart}${descPart}`;
	});
	sections.push(`Available feeds to subscribe:\n${availableLines.join("\n")}`);
	return sections.join("\n\n");
}

/** The subscribe confirmation, including the once/until_job extras suffix. */
export function formatSubscribedText(
	sub: { scopeKind: string; id: string },
	options: { once?: boolean; untilJob?: string } = {},
): string {
	const extras: string[] = [];
	if (options.once) extras.push("once: stops after first delivery");
	if (options.untilJob) extras.push(`until_job: auto-stops when ${options.untilJob} ends`);
	const suffix = extras.length > 0 ? ` (${extras.join("; ")})` : "";
	return `Subscribed ${sub.scopeKind} feed ${sub.id}${suffix}.`;
}

/** The unknown-action refusal, shared by both adapters. */
export function formatUnknownFeedsActionText(action: string): string {
	return `feeds: unknown action ${JSON.stringify(action)}; expected one of list, inspect, subscribe, cancel.`;
}

export function formatFeedSummaryLine(feed: FeedSummary, nowMs: number): string {
	const elapsed = feed.elapsedMs ?? (feed.startedAt !== undefined ? Math.max(0, nowMs - feed.startedAt) : undefined);
	const parts = [feed.id, `feed(${feed.name})`, feed.scopeKind, feed.status];
	if (feed.once) parts.push("once");
	if (feed.untilJob) parts.push(`until_job=${feed.untilJob}`);
	if (feed.summary) parts.push(feed.summary);
	if (elapsed !== undefined) parts.push(formatDuration(elapsed));
	return parts.join(" · ");
}

export function formatFeedInspectText(feed: FeedInspectInfo, nowMs: number): string {
	const lines = [
		`feed: ${feed.id}`,
		`name: ${feed.name}`,
		`scope: ${feed.scopeKind}`,
		`status: ${feed.status}`,
	];
	const elapsed = feed.elapsedMs ?? (feed.startedAt !== undefined ? Math.max(0, nowMs - feed.startedAt) : undefined);
	if (elapsed !== undefined) lines.push(`elapsed: ${formatDuration(elapsed)}`);
	if (feed.once) lines.push("once: true");
	if (feed.untilJob) lines.push(`until_job: ${feed.untilJob}`);
	if (feed.deliveries !== undefined) {
		const cap = feed.maxDeliveries !== undefined ? `/${feed.maxDeliveries}` : "";
		lines.push(`deliveries: ${feed.deliveries}${cap}`);
	}
	if (feed.wakes !== undefined) {
		const cap = feed.maxWakes !== undefined && feed.maxWakes > 0 ? `/${feed.maxWakes}` : "";
		lines.push(`wakes: ${feed.wakes}${cap}`);
	}
	if (feed.pending !== undefined) lines.push(`pending: ${feed.pending}`);
	if (feed.lastError) lines.push(`last error: ${feed.lastError}`);
	if (feed.detail) lines.push(`detail: ${feed.detail}`);
	return lines.join("\n");
}

interface ConfiguredMeta {
	startedAt?: number;
	once?: boolean;
	untilJob?: string;
	deliveries: number;
	wakes: number;
	lastError?: string;
}

interface AdHocInstance {
	id: string;
	name: string;
	command: string;
	once: boolean;
	untilJob?: string;
	maxDeliveries: number;
	delivery: DeliveryMode;
	startedAt: number;
	status: "running" | "ended" | "faulted" | "stopped";
	child: SpawnedProcess | null;
	buffer: string;
	bufferBytes: number;
	stderrChunks: Buffer[];
	stderrBytes: number;
	deliveries: number;
	wakes: number;
	pending: number;
	lastError?: string;
	stopRequested: boolean;
	escalateTimer: ReturnType<typeof setTimeout> | null;
	postExitTimer: ReturnType<typeof setTimeout> | null;
	armPostExitDrain: (code: number | null, signal: NodeJS.Signals | null) => void;
	exitPromise: Promise<void>;
	resolveExit: () => void;
}

function isActiveStatus(status: string): boolean {
	return status === "starting" || status === "running" || status === "restarting" || status === "suspended";
}

function formatTimerInstanceId(schedule: string, once: boolean, untilJob: string | undefined): string {
	const parts = [`schedule=${encodeURIComponent(schedule.trim())}`];
	if (once) parts.push("once");
	if (untilJob !== undefined && untilJob !== "") {
		parts.push(`until=${encodeURIComponent(untilJob)}`);
	}
	return `feed:timer[${parts.join(";")}]`;
}

/**
 * Shared parameter validation for the feeds tool contract. Both adapters (pi,
 * OpenCode) call this before dispatching so the two hosts reject the same
 * invalid inputs with the same messages. Returns the error text, or undefined
 * when the parameters are valid for the action.
 */
export function validateFeedsParams(params: Record<string, unknown>): string | undefined {
	const action = (params.action as string | undefined) ?? "list";
	const hasSubscribeArgs =
		params.feed !== undefined ||
		params.scope !== undefined ||
		params.once !== undefined ||
		params.until_job !== undefined ||
		params.command !== undefined ||
		params.saved !== undefined ||
		params.args !== undefined ||
		params.input !== undefined;
	switch (action) {
		case "list":
			if (params.id !== undefined) return 'feeds: action "list" does not accept "id".';
			if (hasSubscribeArgs) {
				return 'feeds: action "list" does not accept subscribe parameters (feed, scope, once, until_job, command, saved, args, input).';
			}
			return undefined;
		case "inspect":
			if (hasSubscribeArgs) return 'feeds: action "inspect" only accepts "id".';
			return undefined;
		case "cancel":
			if (hasSubscribeArgs) return 'feeds: action "cancel" only accepts "id".';
			return undefined;
		case "subscribe":
			if (params.id !== undefined) {
				return 'feeds: action "subscribe" does not accept "id" (use "feed" to name a configured/built-in feed, or "command"/"saved" for an ad-hoc feed).';
			}
			const hasFeed = typeof params.feed === "string" && params.feed.trim().length > 0;
			const hasCommand = typeof params.command === "string" && params.command.trim().length > 0;
			const hasSaved = typeof params.saved === "string" && params.saved.trim().length > 0;
			const sources = [hasFeed ? "feed" : null, hasCommand ? "command" : null, hasSaved ? "saved" : null].filter(
				(s) => s !== null,
			);
			if (sources.length !== 1) return "Provide exactly one of `feed`, `command`, or `saved`.";
			if (params.args !== undefined && !hasSaved) return 'feeds: "args" is only valid with "saved".';
			if (params.input !== undefined && hasFeed) return 'feeds: "input" is only valid with "command" or "saved".';
			if (params.scope !== undefined && !hasFeed) return 'feeds: "scope" is only valid with "feed".';
			return undefined;
		default:
			// Unknown actions are each host's error path; nothing to validate.
			return undefined;
	}
}

/**
 * Unified feeds manager implementing `FeedProvider` on top of `@dougbots/agent-feeds-core`.
 *
 * Manages three feed kinds under one shared instance cap (defaults to `MAX_FEED_INSTANCES = 32`, configurable via `maxFeeds`):
 * - Configured manifest feeds via `FeedRunner` (preserving per-feed `onIdle` & `delivery`,
 *   tracking `lastError` via `logger`, and cleanly shutting down on `stop()`).
 * - Built-in `timer` feeds (`scope: { schedule }`).
 * - Ad-hoc bash JSON-lines feeds (`command`).
 */
export class FeedsBridge implements FeedProvider {
	private readonly onFeedItem: (item: FeedQueueItem) => boolean | void;
	private readonly onStatusChange?: (status: { active: number; configured: number; lastError?: string }) => void;
	private readonly processPort: ProcessPort;
	private readonly decider?: QuestionDecider;
	private readonly logger?: RunnerLogger;
	private readonly nextSeq: () => number;
	private readonly now: () => number;
	private maxFeeds: number;
	private readonly setTimer?: (fn: () => void, delayMs: number) => TimerHandleLike;
	private readonly clearTimer?: (handle: TimerHandleLike) => void;

	private runner: FeedRunner | null = null;
	private entriesByName = new Map<string, FeedEntry>();
	private configuredMeta = new Map<string, ConfiguredMeta>();
	private timers = new Map<string, TimerFeedInstance>();
	private adHoc = new Map<string, AdHocInstance>();
	private defaultCwd?: string;
	private defaultEnv?: NodeJS.ProcessEnv;
	private adHocCounter = 0;
	private seqCounter = 0;
	private lifecycleGen = 0;
	private stoppingCount = 0;
	private lastError?: string;

	constructor(options: FeedsBridgeOptions) {
		this.onFeedItem = options.onFeedItem;
		this.onStatusChange = options.onStatusChange;
		this.processPort = options.processPort ?? createNodeProcessPort();
		this.decider = options.decider;
		this.logger = options.logger;
		this.now = options.now ?? (() => this.processPort.now());
		this.nextSeq = options.nextSeq ?? (() => ++this.seqCounter);
		const maxFeeds = options.maxFeeds ?? MAX_FEED_INSTANCES;
		if (!Number.isInteger(maxFeeds) || maxFeeds < 1) {
			throw new RangeError(`maxFeeds must be a positive integer, got ${String(maxFeeds)}`);
		}
		this.maxFeeds = maxFeeds;
		this.setTimer = options.setTimer;
		this.clearTimer = options.clearTimer;
	}

	async start(options: FeedsBridgeStartOptions = {}): Promise<void> {
		if (options.maxFeeds !== undefined) {
			if (!Number.isInteger(options.maxFeeds) || options.maxFeeds < 1) {
				throw new RangeError(`maxFeeds must be a positive integer, got ${String(options.maxFeeds)}`);
			}
		}
		const gen = ++this.lifecycleGen;
		await this.stopInternal();
		if (gen !== this.lifecycleGen) return;

		if (options.maxFeeds !== undefined) {
			this.maxFeeds = options.maxFeeds;
		}
		const cwd = options.cwd ?? process.cwd();
		this.defaultCwd = cwd;
		this.defaultEnv = options.env;

		let entries: FeedEntry[];
		if (options.entries !== undefined) {
			entries = options.entries;
		} else if (options.manifestPaths !== undefined) {
			entries = await loadManifests(options.manifestPaths, { cwd });
		} else {
			const env = options.env ?? process.env;
			const { paths, projectPath } = discoverManifestPaths(env, cwd);
			entries = await loadManifests(paths, {
				projectPaths: projectPath ? [projectPath] : [],
				cwd,
			});
		}
		if (gen !== this.lifecycleGen) return;

		this.entriesByName = new Map(entries.map((entry) => [entry.name, entry]));
		this.configuredMeta.clear();
		this.lastError = undefined;

		const runner = new FeedRunner(entries, {
			sessionId: options.sessionId,
			cwd,
			hostEnv: options.env,
			decider: this.decider,
			maxSubscribed: this.maxFeeds,
			onEvent: (event) => this.handleConfiguredEvent(event),
			logger: (level, message, meta) => {
				const feedKey = typeof meta?.feed === "string" ? meta.feed : undefined;
				if (level === "error") {
					this.lastError = message;
					if (feedKey) {
						const record = this.ensureConfiguredMeta(feedKey);
						record.lastError = message;
					}
					this.notifyStatus();
				}
				this.logger?.(level, message, meta);
			},
		});
		if (gen !== this.lifecycleGen) return;
		this.runner = runner;
		runner.start();
		if (gen !== this.lifecycleGen) {
			runner.stop();
			if (this.runner === runner) this.runner = null;
			return;
		}
		this.notifyStatus();
	}

	private ensureConfiguredMeta(id: string): ConfiguredMeta {
		let meta = this.configuredMeta.get(id);
		if (!meta) {
			meta = { deliveries: 0, wakes: 0 };
			this.configuredMeta.set(id, meta);
		}
		return meta;
	}

	private handleConfiguredEvent(event: FeedEvent): boolean {
		const entry = this.entriesByName.get(event.feed);
		const id = event.instanceId ?? event.feed;
		const onIdle: OnIdleMode = entry?.onIdle ?? "wake";
		const delivery: DeliveryMode = event.delivery ?? entry?.delivery ?? "followUp";
		const content = renderFeedElement(event);
		const item: FeedQueueItem = {
			kind: "feed",
			seq: this.nextSeq(),
			id,
			feedName: event.feed,
			timestamp: this.now(),
			content,
			delivery,
			onIdle,
			from: event.from,
		};

		const meta = this.ensureConfiguredMeta(id);
		try {
			const accepted = this.onFeedItem(item);
			if (accepted === false) {
				// Leave event in FeedRunner's queue for later drain/check.
				return false;
			}
			meta.deliveries += 1;
			meta.wakes += 1;
			return true;
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			meta.lastError = message;
			this.lastError = message;
			this.notifyStatus();
			return false;
		}
	}

	availableConfiguredFeeds(): AvailableConfiguredFeed[] {
		return Array.from(this.entriesByName.values(), (entry) => ({
			name: entry.name,
			optional: entry.optional,
			description: entry.description || undefined,
			scopeFields: entry.scope ? Object.keys(entry.scope).sort() : undefined,
		}));
	}

	availableSubscribableFeeds(): AvailableConfiguredFeed[] {
		const configured = this.availableConfiguredFeeds()
			.filter((entry) => entry.optional)
			.sort((a, b) => a.name.localeCompare(b.name));
		configured.push({
			name: "timer",
			optional: true,
			description: "Built-in timer (Go duration or 5-field cron)",
			scopeFields: ["schedule"],
		});
		return configured;
	}

	listActiveAndRecent(): FeedSummary[] {
		const summaries: FeedSummary[] = [];

		if (this.runner) {
			for (const row of this.runner.status()) {
				const entry = this.entriesByName.get(row.name);
				const meta = this.configuredMeta.get(row.id);
				const isUnsubscribedTemplate =
					entry?.optional === true && row.state === "stopped" && !row.id.includes("[") && meta?.startedAt === undefined;
				if (!isUnsubscribedTemplate) {
					summaries.push(this.configuredRowToSummary(row));
				}
			}
		}
		for (const timer of this.timers.values()) {
			summaries.push(timer.getSummary());
		}
		for (const inst of this.adHoc.values()) {
			summaries.push(this.adHocToSummary(inst));
		}

		return summaries;
	}

	activeSubscribedCount(): number {
		let count = 0;
		if (this.runner) {
			const alwaysOn = new Set(
				Array.from(this.entriesByName.values())
					.filter((entry) => !entry.optional)
					.map((entry) => entry.name),
			);
			for (const row of this.runner.status()) {
				if (!alwaysOn.has(row.id) && isActiveStatus(row.state)) {
					count += 1;
				}
			}
		}
		for (const timer of this.timers.values()) {
			if (timer.isActive) count += 1;
		}
		for (const proc of this.adHoc.values()) {
			if (proc.status === "running") count += 1;
		}
		return count;
	}

	private notifyStatus(): void {
		if (!this.onStatusChange) return;
		const configured = this.runner ? this.runner.status().filter((r) => isActiveStatus(r.state)).length : 0;
		this.onStatusChange({
			active: this.activeSubscribedCount(),
			configured,
			lastError: this.lastError,
		});
	}

	subscribe(params: SubscribeFeedParams): SubscribeFeedResult {
		if (this.stoppingCount > 0) {
			return {
				ok: false,
				message: "feeds bridge is shutting down",
			};
		}
		const hasFeed = typeof params.feed === "string" && params.feed.trim() !== "";
		const hasCommand = typeof params.command === "string" && params.command.trim() !== "";
		if (hasFeed === hasCommand) {
			return {
				ok: false,
				message: 'subscribe requires exactly one of "feed" or "command"',
			};
		}

		if (hasFeed) {
			const feedName = params.feed!.trim();
			if (feedName === "timer") {
				return this.subscribeTimer(params);
			}
			return this.subscribeConfigured(feedName, params);
		}
		return this.subscribeAdHoc(params);
	}

	private subscribeTimer(params: SubscribeFeedParams): SubscribeFeedResult {
		const scope = params.scope ?? {};
		const schedule = scope.schedule;
		if (typeof schedule !== "string" || schedule.trim() === "") {
			return { ok: false, message: 'timer feed requires scope.schedule (Go duration or 5-field cron)' };
		}
		for (const key of Object.keys(scope)) {
			if (key !== "schedule") {
				return { ok: false, message: `timer feed: unknown scope field "${key}"` };
			}
		}

		const once = params.once === true;
		const untilJob = params.untilJob;
		const id = formatTimerInstanceId(schedule, once, untilJob);
		const existing = this.timers.get(id);
		if (existing && existing.isActive) {
			return { ok: true, id, scopeKind: "timer", existing: true };
		}

		if (this.activeSubscribedCount() >= this.maxFeeds) {
			return {
				ok: false,
				message: `feed instance cap reached (${this.maxFeeds}); cancel an active subscription first`,
			};
		}

		try {
			const timer = createTimerFeed({
				id,
				schedule,
				once,
				untilJob,
				delivery: params.delivery ?? "steer",
				onFire: (item) => this.onFeedItem(item),
				onEnd: () => this.notifyStatus(),
				now: this.now,
				nextSeq: this.nextSeq,
				setTimer: this.setTimer,
				clearTimer: this.clearTimer,
			});
			this.timers.set(id, timer);
			this.notifyStatus();
			return { ok: true, id, scopeKind: "timer" };
		} catch (err) {
			return { ok: false, message: err instanceof Error ? err.message : String(err) };
		}
	}

	private subscribeConfigured(feedName: string, params: SubscribeFeedParams): SubscribeFeedResult {
		if (!this.runner) {
			return { ok: false, message: "feeds bridge has not been started" };
		}
		const entry = this.entriesByName.get(feedName);
		if (!entry) {
			const available = this.availableConfiguredFeeds()
				.filter((f) => f.optional)
				.map((f) => f.name);
			const hint = available.length > 0 ? ` Available optional feeds: ${available.join(", ")}, timer.` : " Available optional feeds: timer.";
			return { ok: false, message: `unknown feed "${feedName}".${hint}` };
		}
		if (!entry.optional) {
			return { ok: false, message: `feed "${feedName}" is always-on; it cannot be subscribed to` };
		}

		const once = params.once === true;
		const predictedId = instanceId(feedName, params.scope, once);
		const existingRow = this.runner.status().find((row) => row.id === predictedId);
		const alreadyActive = existingRow !== undefined && isActiveStatus(existingRow.state);
		if (!alreadyActive && this.activeSubscribedCount() >= this.maxFeeds) {
			return {
				ok: false,
				message: `feed instance cap reached (${this.maxFeeds}); cancel an active subscription first`,
			};
		}

		try {
			const id = this.runner.subscribe(feedName, params.scope, { once });
			const meta = this.ensureConfiguredMeta(id);
			if (!alreadyActive) {
				meta.startedAt = this.now();
				meta.untilJob = params.untilJob;
			} else {
				meta.startedAt = meta.startedAt ?? this.now();
				if (params.untilJob !== undefined) meta.untilJob = params.untilJob;
			}
			meta.once = once;
			this.notifyStatus();
			return { ok: true, id, scopeKind: "configured", existing: alreadyActive || undefined };
		} catch (err) {
			return { ok: false, message: err instanceof Error ? err.message : String(err) };
		}
	}

	private subscribeAdHoc(params: SubscribeFeedParams): SubscribeFeedResult {
		if (this.activeSubscribedCount() >= this.maxFeeds) {
			return {
				ok: false,
				message: `feed instance cap reached (${this.maxFeeds}); cancel an active subscription first`,
			};
		}

		const command = params.command!;
		const maxDeliveries = params.maxDeliveries ?? DEFAULT_AD_HOC_MAX_DELIVERIES;
		if (!Number.isInteger(maxDeliveries) || maxDeliveries < 1) {
			return { ok: false, message: "maxDeliveries must be a positive integer" };
		}

		const index = ++this.adHocCounter;
		const name = params.label?.trim() || `ad-hoc-${index}`;
		const id = `feed:ad-hoc-${index}`;
		const once = params.once === true;

		let resolveExit!: () => void;
		const exitPromise = new Promise<void>((resolve) => {
			resolveExit = resolve;
		});

		const inst: AdHocInstance = {
			id,
			name,
			command,
			once,
			untilJob: params.untilJob,
			maxDeliveries,
			delivery: params.delivery ?? "followUp",
			startedAt: this.now(),
			status: "running",
			child: null,
			buffer: "",
			bufferBytes: 0,
			stderrChunks: [],
			stderrBytes: 0,
			deliveries: 0,
			wakes: 0,
			pending: 0,
			stopRequested: false,
			escalateTimer: null,
			postExitTimer: null,
			armPostExitDrain: () => {},
			exitPromise,
			resolveExit,
		};

		const useStdinPipe = params.input !== undefined && params.input.length > 0;
		let child: SpawnedProcess;
		try {
			child = this.processPort.spawn("bash", ["-c", command], {
				cwd: params.cwd ?? this.defaultCwd,
				env: params.env ?? this.defaultEnv ?? process.env,
				detached: true,
				stdio: [useStdinPipe ? "pipe" : "ignore", "pipe", "pipe"],
			});
		} catch (err) {
			return { ok: false, message: `failed to spawn ad-hoc feed: ${err instanceof Error ? err.message : String(err)}` };
		}

		if (useStdinPipe && child.stdin !== null) {
			child.stdin.on("error", () => {
				// Ignore EPIPE if child exits before reading stdin.
			});
			child.stdin.end(params.input);
		}

		inst.child = child;
		this.adHoc.set(id, inst);

		let finalized = false;
		const stdoutDecoder = new StringDecoder("utf8");

		child.stderr?.on("error", (err) => {
			if (finalized || inst.status !== "running") return;
			this.faultAdHoc(inst, `stderr error: ${err instanceof Error ? err.message : String(err)}`);
		});
		child.stderr?.on("data", (chunk: Buffer | string) => {
			if (inst.stderrBytes >= STDERR_CAP_BYTES) return;
			const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
			const remaining = STDERR_CAP_BYTES - inst.stderrBytes;
			const slice = buf.length > remaining ? buf.subarray(0, remaining) : buf;
			inst.stderrChunks.push(slice);
			inst.stderrBytes += slice.length;
		});

		const lineTooLongMessage = `malformed_output: line exceeds ${MAX_LINE_BYTES} bytes before newline`;
		const appendStdoutText = (text: string): void => {
			if (inst.status !== "running" || text === "") return;
			let nl = text.indexOf("\n");
			if (nl === -1) {
				const chunkBytes = Buffer.byteLength(text, "utf8");
				if (inst.bufferBytes + chunkBytes > MAX_LINE_BYTES) {
					this.faultAdHoc(inst, lineTooLongMessage);
					return;
				}
				inst.buffer += text;
				inst.bufferBytes += chunkBytes;
				return;
			}

			const firstPrefix = text.slice(0, nl);
			const firstPrefixBytes = Buffer.byteLength(firstPrefix, "utf8");
			if (inst.bufferBytes + firstPrefixBytes > MAX_LINE_BYTES) {
				this.faultAdHoc(inst, lineTooLongMessage);
				return;
			}

			const firstLine = inst.buffer + firstPrefix;
			this.clearAdHocBuffers(inst);
			if (firstLine.trim() !== "") {
				this.handleAdHocLine(inst, firstLine);
				if (inst.status !== "running") return;
			}

			let pos = nl + 1;
			for (;;) {
				nl = text.indexOf("\n", pos);
				if (nl === -1) break;
				const line = text.slice(pos, nl);
				if (Buffer.byteLength(line, "utf8") > MAX_LINE_BYTES) {
					this.faultAdHoc(inst, lineTooLongMessage);
					return;
				}
				pos = nl + 1;
				if (line.trim() !== "") {
					this.handleAdHocLine(inst, line);
					if (inst.status !== "running") return;
				}
			}

			if (pos < text.length) {
				const tail = text.slice(pos);
				const tailBytes = Buffer.byteLength(tail, "utf8");
				if (tailBytes > MAX_LINE_BYTES) {
					this.faultAdHoc(inst, lineTooLongMessage);
					return;
				}
				inst.buffer = tail;
				inst.bufferBytes = tailBytes;
			}
		};

		child.stdout?.on("error", (err) => {
			if (finalized || inst.status !== "running") return;
			this.faultAdHoc(inst, `stdout error: ${err instanceof Error ? err.message : String(err)}`);
		});
		child.stdout?.setEncoding("utf8");
		child.stdout?.on("data", (chunk: string | Buffer) => {
			if (inst.status !== "running") return;
			if (typeof chunk !== "string") {
				const nlIdx = chunk.indexOf(0x0a);
				const prefixBytes = nlIdx === -1 ? chunk.length : nlIdx;
				if (inst.bufferBytes + prefixBytes > MAX_LINE_BYTES) {
					this.faultAdHoc(inst, lineTooLongMessage);
					return;
				}
			}
			const text = typeof chunk === "string" ? chunk : stdoutDecoder.write(chunk);
			appendStdoutText(text);
		});

		const finalize = (code: number | null, signal: NodeJS.Signals | null) => {
			if (finalized) return;
			finalized = true;
			this.clearAdHocTimers(inst);
			inst.child = null;
			if (inst.status === "running") {
				if (inst.stopRequested) {
					inst.status = "stopped";
				} else if (code === 0) {
					const decodedTail = stdoutDecoder.end();
					if (decodedTail !== "") {
						appendStdoutText(decodedTail);
					}
					// Flush a trailing unterminated non-empty line on clean exit.
					if (inst.status === "running" && inst.buffer.trim() !== "") {
						const tail = inst.buffer;
						this.clearAdHocBuffers(inst);
						this.handleAdHocLine(inst, tail);
					}
					if (inst.status === "running") {
						inst.status = "ended";
					}
				} else {
					const stderr = Buffer.concat(inst.stderrChunks).toString("utf8").trim();
					const reason = signal ? `killed by ${signal}` : `exited ${code ?? "abnormal"}`;
					inst.status = "faulted";
					inst.lastError = stderr ? `${reason}: ${stderr}` : reason;
					this.lastError = inst.lastError;
				}
			}
			this.clearAdHocBuffers(inst);
			inst.resolveExit();
			this.notifyStatus();
		};

		inst.armPostExitDrain = (code, signal) => {
			if (finalized || inst.postExitTimer !== null) return;
			inst.postExitTimer = setTimeout(() => {
				inst.postExitTimer = null;
				if (finalized) return;
				const stdout = child.stdout;
				const stderr = child.stderr;
				finalize(code, signal);
				try {
					stdout?.destroy();
				} catch {
					// Ignore destroy errors after post-exit drain timeout.
				}
				try {
					stderr?.destroy();
				} catch {
					// Ignore destroy errors after post-exit drain timeout.
				}
			}, POST_EXIT_DRAIN_MS);
			inst.postExitTimer.unref?.();
		};

		child.onError((err) => {
			if (finalized) return;
			finalized = true;
			if (inst.status === "running" && !inst.stopRequested) {
				inst.status = "faulted";
				inst.lastError = `process error: ${err.message}`;
				this.lastError = inst.lastError;
			}
			this.clearAdHocTimers(inst);
			this.clearAdHocBuffers(inst);
			inst.child = null;
			inst.resolveExit();
			this.notifyStatus();
		});

		child.onExit((code, signal) => {
			// Wait for onClose when available so piped stdout/stderr finish draining
			// before transitioning out of "running" (Node emits exit before close),
			// bounded by a post-exit drain timer in case a grandchild holds stdio open.
			if (!child.onClose) {
				finalize(code, signal);
			} else {
				inst.armPostExitDrain(code, signal);
			}
		});

		child.onClose?.((code, signal) => {
			finalize(code, signal);
		});

		this.notifyStatus();
		return { ok: true, id, scopeKind: "ad-hoc" };
	}

	private handleAdHocLine(inst: AdHocInstance, line: string): void {
		let record;
		try {
			record = parseMessageLine(line, inst.name);
		} catch (err) {
			if (err instanceof ProtocolError) {
				this.faultAdHoc(inst, `malformed_output: ${err.message}`);
				return;
			}
			this.faultAdHoc(inst, err instanceof Error ? err.message : String(err));
			return;
		}

		const item: FeedQueueItem = {
			kind: "feed",
			seq: this.nextSeq(),
			id: inst.id,
			feedName: inst.name,
			timestamp: this.now(),
			content: renderFeedElement(record),
			delivery: inst.delivery,
			onIdle: "wake",
			from: record.from,
		};

		inst.deliveries += 1;
		try {
			const accepted = this.onFeedItem(item);
			if (accepted === false) {
				inst.pending += 1;
			} else {
				inst.wakes += 1;
			}
		} catch (err) {
			inst.lastError = err instanceof Error ? err.message : String(err);
			inst.pending += 1;
		}

		if (inst.once) {
			this.stopAdHoc(inst, "ended");
		} else if (inst.deliveries >= inst.maxDeliveries) {
			this.stopAdHoc(inst, "ended");
		}
	}

	private faultAdHoc(inst: AdHocInstance, message: string): void {
		inst.lastError = message;
		this.lastError = message;
		this.stopAdHoc(inst, "faulted");
	}

	private clearAdHocTimers(inst: AdHocInstance): void {
		if (inst.escalateTimer !== null) {
			clearTimeout(inst.escalateTimer);
			inst.escalateTimer = null;
		}
		if (inst.postExitTimer !== null) {
			clearTimeout(inst.postExitTimer);
			inst.postExitTimer = null;
		}
	}

	private clearAdHocBuffers(inst: AdHocInstance): void {
		inst.buffer = "";
		inst.bufferBytes = 0;
	}

	private killAdHocProcess(child: SpawnedProcess, signal: NodeJS.Signals): void {
		const pid = child.pid;
		if (pid !== undefined && pid > 0) {
			try {
				this.processPort.kill(-pid, signal);
				return;
			} catch {
				// Fall back to direct kill when not a process-group leader (or in mocks).
			}
		}
		try {
			child.kill(signal);
		} catch {
			// Process already exited.
		}
	}

	private stopAdHoc(inst: AdHocInstance, targetStatus: "stopped" | "ended" | "faulted"): void {
		inst.stopRequested = true;
		inst.status = targetStatus;
		this.clearAdHocBuffers(inst);
		const child = inst.child;
		if (!child) {
			this.clearAdHocTimers(inst);
			inst.resolveExit();
			this.notifyStatus();
			return;
		}
		this.killAdHocProcess(child, "SIGTERM");
		if (inst.escalateTimer === null) {
			inst.escalateTimer = setTimeout(() => {
				inst.escalateTimer = null;
				if (inst.child) {
					this.killAdHocProcess(inst.child, "SIGKILL");
					inst.armPostExitDrain(null, "SIGKILL");
				}
			}, SIGKILL_ESCALATION_MS);
			inst.escalateTimer.unref?.();
		}
		this.notifyStatus();
	}

	drain(feedOrInstance?: string): FeedEvent[] {
		if (!this.runner) return [];
		return feedOrInstance ? this.runner.drainFeed(feedOrInstance) : this.runner.drain();
	}

	list(): FeedSummary[] {
		const summaries: FeedSummary[] = [];

		if (this.runner) {
			for (const row of this.runner.status()) {
				summaries.push(this.configuredRowToSummary(row));
			}
		}
		for (const timer of this.timers.values()) {
			summaries.push(timer.getSummary());
		}
		for (const inst of this.adHoc.values()) {
			summaries.push(this.adHocToSummary(inst));
		}

		return summaries;
	}

	inspect(id: string): FeedInspectInfo | undefined {
		const timer = this.timers.get(id);
		if (timer) return timer.getInspect();

		const inst = this.adHoc.get(id);
		if (inst) return this.adHocToInspect(inst);

		if (this.runner) {
			const row = this.runner.status().find((r) => r.id === id || r.name === id);
			if (row) return this.configuredRowToInspect(row);
		}
		return undefined;
	}

	async cancel(id: string): Promise<{ ok: boolean; message: string }> {
		const timer = this.timers.get(id);
		if (timer) {
			if (!timer.isActive) {
				return { ok: false, message: `timer feed ${id} is already stopped` };
			}
			timer.stop("cancelled");
			return { ok: true, message: `Cancelled timer feed ${id}` };
		}

		const inst = this.adHoc.get(id);
		if (inst) {
			if (inst.status !== "running") {
				return { ok: false, message: `ad-hoc feed ${id} is already ${inst.status}` };
			}
			this.stopAdHoc(inst, "stopped");
			await inst.exitPromise;
			return { ok: true, message: `Cancelled ad-hoc feed ${id}` };
		}

		if (this.runner) {
			const row = this.runner.status().find((r) => r.id === id);
			if (row) {
				if (!isActiveStatus(row.state)) {
					return { ok: false, message: `feed ${id} is already ${row.state}` };
				}
				try {
					this.runner.unsubscribe(id);
					this.notifyStatus();
					return { ok: true, message: `Cancelled feed ${id}` };
				} catch (err) {
					return { ok: false, message: err instanceof Error ? err.message : String(err) };
				}
			}
		}

		return { ok: false, message: `unknown feed "${id}"` };
	}

	onJobEnded(jobId: string): void {
		for (const timer of this.timers.values()) {
			if (timer.isActive && timer.untilJob === jobId) {
				timer.stop(`until_job:${jobId}`);
			}
		}
		for (const inst of this.adHoc.values()) {
			if (inst.status === "running" && inst.untilJob === jobId) {
				this.stopAdHoc(inst, "stopped");
			}
		}
		if (this.runner) {
			for (const [id, meta] of this.configuredMeta.entries()) {
				if (meta.untilJob !== jobId) continue;
				const row = this.runner.status().find((r) => r.id === id);
				if (row && isActiveStatus(row.state)) {
					try {
						this.runner.unsubscribe(id);
					} catch {
						// Ignore if already stopped.
					}
				}
			}
			this.notifyStatus();
		}
	}

	async stop(): Promise<void> {
		this.lifecycleGen += 1;
		await this.stopInternal();
	}

	private async stopInternal(): Promise<void> {
		this.stoppingCount += 1;
		try {
			for (;;) {
				for (const timer of this.timers.values()) {
					timer.stop("shutdown");
				}
				this.timers.clear();

				const exits: Promise<void>[] = [];
				for (const inst of this.adHoc.values()) {
					if (inst.child || inst.status === "running") {
						this.stopAdHoc(inst, "stopped");
						exits.push(inst.exitPromise);
					} else {
						this.clearAdHocTimers(inst);
						this.clearAdHocBuffers(inst);
					}
				}
				if (exits.length > 0) {
					await Promise.all(exits);
				}
				this.adHoc.clear();

				if (this.runner) {
					this.runner.stop();
					this.runner = null;
				}
				this.configuredMeta.clear();

				if (this.timers.size === 0 && this.adHoc.size === 0 && this.runner === null) {
					break;
				}
			}
		} finally {
			this.stoppingCount -= 1;
		}
		this.notifyStatus();
	}

	private configuredRowToSummary(row: FeedStatusRow): FeedSummary {
		const meta = this.configuredMeta.get(row.id);
		const entry = this.entriesByName.get(row.name);
		const startedAt = meta?.startedAt;
		const elapsedMs = startedAt !== undefined ? Math.max(0, this.now() - startedAt) : undefined;
		const summaryParts: string[] = [];
		if (row.description) summaryParts.push(row.description);
		if (entry?.optional && row.state === "stopped" && !row.id.includes("[") && !meta?.startedAt) {
			summaryParts.push("(optional)");
		}
		return {
			id: row.id,
			name: row.name,
			scopeKind: "configured",
			status: row.state,
			startedAt,
			elapsedMs,
			once: meta?.once,
			untilJob: meta?.untilJob,
			summary: summaryParts.length > 0 ? summaryParts.join(" ") : undefined,
		};
	}

	private configuredRowToInspect(row: FeedStatusRow): FeedInspectInfo {
		const summary = this.configuredRowToSummary(row);
		const meta = this.configuredMeta.get(row.id);
		const entry = this.entriesByName.get(row.name);
		const detailParts = [`on_idle=${entry?.onIdle ?? "wake"}`];
		if (entry?.delivery) detailParts.push(`delivery=${entry.delivery}`);
		if (row.pid !== undefined) detailParts.push(`pid=${row.pid}`);
		if (row.restarts > 0) detailParts.push(`restarts=${row.restarts}`);
		if (entry?.scope) detailParts.push(`scope=[${Object.keys(entry.scope).sort().join(",")}]`);
		return {
			...summary,
			deliveries: meta?.deliveries ?? 0,
			wakes: meta?.wakes ?? 0,
			pending: row.queued,
			lastError: row.lastError ?? meta?.lastError,
			detail: detailParts.join(" "),
		};
	}

	private adHocToSummary(inst: AdHocInstance): FeedSummary {
		const elapsedMs = Math.max(0, this.now() - inst.startedAt);
		return {
			id: inst.id,
			name: inst.name,
			scopeKind: "ad-hoc",
			status: inst.status,
			startedAt: inst.startedAt,
			elapsedMs,
			once: inst.once,
			untilJob: inst.untilJob,
			summary: inst.lastError ? `error: ${inst.lastError}` : inst.command,
		};
	}

	private adHocToInspect(inst: AdHocInstance): FeedInspectInfo {
		const summary = this.adHocToSummary(inst);
		return {
			...summary,
			deliveries: inst.deliveries,
			wakes: inst.wakes,
			maxDeliveries: inst.once ? 1 : inst.maxDeliveries,
			pending: inst.pending,
			lastError: inst.lastError,
			detail: `command=${inst.command}${inst.child?.pid ? ` pid=${inst.child.pid}` : ""}`,
		};
	}
}
