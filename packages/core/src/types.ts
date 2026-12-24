import { spawn } from "node:child_process";
import type { Readable, Writable } from "node:stream";

export const DEFAULT_AUTO_BG_MS = 120_000;
export const DEFAULT_JOB_TIMEOUT_MS = 1_800_000;
export const DEFAULT_MAX_JOB_TIMEOUT_MS = 14_400_000;
export const DEFAULT_MAX_RUNNING = 64;
export const DEFAULT_SLEEP_THRESHOLD_S = 15;
export const DEFAULT_MAX_UNATTENDED_WAKES = 0;
export const DEFAULT_ON_IDLE: OnIdleMode = "wake";
export const MAX_TIMEOUT_MS = 2_147_483_647; // 2^31 - 1 ms (~24.85 days), Node setTimeout ceiling.

export const TAIL_MAX_BYTES = 4096;
export const TAIL_MAX_LINES = 40;
export const OUTPUT_MAX_BYTES = 51_200;
export const OUTPUT_MAX_LINES = 2000;
export const MAX_FEED_INSTANCES = 32;
export const DEFAULT_AD_HOC_MAX_DELIVERIES = 256;

export type DeliveryMode = "steer" | "followUp";
export type OnIdleMode = "wake" | "hold";
export type HeldReason = "on_idle" | "wake_limit";

export interface PooToolsConfig {
	/** Promote foreground bash to a background job after this many ms. 0 disables auto-background. */
	autoBgMs: number;
	/** Default wall-clock timeout for background jobs in ms. */
	jobTimeoutMs: number;
	/** Maximum allowed timeout a caller may request in ms (4h cap by default). */
	maxJobTimeoutMs: number;
	/** Maximum concurrently running background jobs. */
	maxRunning: number;
	/** Maximum concurrently active subscribed feed instances (configured, timer, and ad-hoc). */
	maxFeeds: number;
	/** Refuse leading `sleep >= sleepThresholdS` while bounded jobs run. 0 disables guard. */
	sleepThresholdS: number;
	/** Cap on unattended idle wakes. 0 means unlimited. */
	maxUnattendedWakes: number;
	/** Default idle delivery behavior for jobs/events. */
	onIdle: OnIdleMode;
	/** Show editor hints (configurable via pooTools.showHints or PI_POO_HINT). */
	showHints: boolean;
}

/** Optional settings block stored under `"pooTools"` in Pi `settings.json`. */
export type PooToolsSettings = Partial<PooToolsConfig>;

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseNonNegativeInt(raw: string | undefined, fallback: number): number {
	if (raw === undefined || raw.trim() === "") return fallback;
	const parsed = Number(raw);
	if (!Number.isSafeInteger(parsed) || parsed < 0) return fallback;
	return parsed;
}

function parseTimeoutMs(raw: string | undefined, fallback: number): number {
	return Math.min(parseNonNegativeInt(raw, fallback), MAX_TIMEOUT_MS);
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
	if (raw === undefined || raw.trim() === "") return fallback;
	const parsed = Number(raw);
	if (!Number.isSafeInteger(parsed) || parsed < 1) return fallback;
	return parsed;
}

function parseEnvHint(raw: string | undefined, fallback: boolean): boolean {
	if (raw === undefined) return fallback;
	const normalized = raw.trim().toLowerCase();
	if (normalized === "") return fallback;
	if (normalized === "0" || normalized === "false") return false;
	if (normalized === "1" || normalized === "true") return true;
	return fallback;
}

function parseOnIdle(raw: unknown, fallback: OnIdleMode): OnIdleMode {
	if (raw === "wake" || raw === "hold") return raw;
	return fallback;
}

function isNonNegativeInt(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isPositiveInt(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

export function defaultConfig(): PooToolsConfig {
	return {
		autoBgMs: DEFAULT_AUTO_BG_MS,
		jobTimeoutMs: DEFAULT_JOB_TIMEOUT_MS,
		maxJobTimeoutMs: DEFAULT_MAX_JOB_TIMEOUT_MS,
		maxRunning: DEFAULT_MAX_RUNNING,
		maxFeeds: MAX_FEED_INSTANCES,
		sleepThresholdS: DEFAULT_SLEEP_THRESHOLD_S,
		maxUnattendedWakes: DEFAULT_MAX_UNATTENDED_WAKES,
		onIdle: DEFAULT_ON_IDLE,
		showHints: true,
	};
}

/** Extract only valid `pooTools` fields from an untrusted JSON value. */
export function parsePooToolsSettings(raw: unknown): PooToolsSettings {
	if (!isPlainObject(raw)) return {};
	const parsed: PooToolsSettings = {};
	if (isNonNegativeInt(raw.autoBgMs)) parsed.autoBgMs = Math.min(raw.autoBgMs, MAX_TIMEOUT_MS);
	if (isNonNegativeInt(raw.jobTimeoutMs)) parsed.jobTimeoutMs = Math.min(raw.jobTimeoutMs, MAX_TIMEOUT_MS);
	if (isNonNegativeInt(raw.maxJobTimeoutMs)) parsed.maxJobTimeoutMs = Math.min(raw.maxJobTimeoutMs, MAX_TIMEOUT_MS);
	if (isPositiveInt(raw.maxRunning)) parsed.maxRunning = raw.maxRunning;
	if (isPositiveInt(raw.maxFeeds)) parsed.maxFeeds = raw.maxFeeds;
	if (isNonNegativeInt(raw.sleepThresholdS)) parsed.sleepThresholdS = raw.sleepThresholdS;
	if (isNonNegativeInt(raw.maxUnattendedWakes)) parsed.maxUnattendedWakes = raw.maxUnattendedWakes;
	if (raw.onIdle === "wake" || raw.onIdle === "hold") parsed.onIdle = raw.onIdle;
	if (typeof raw.showHints === "boolean") parsed.showHints = raw.showHints;
	return parsed;
}

/**
 * Resolve config from defaults, an optional `settings` object (e.g. `pooTools` from
 * Pi `settings.json`), and `env` overrides. Precedence: `env` > `settings` > defaults.
 * Pure: never reads from disk. `opts.envPrefix` selects the env namespace —
 * the harness-neutral default is `POO_TOOLS_`; the pi adapter passes its
 * legacy `PI_POO_` namespace explicitly.
 */
export function loadConfig(
	env: Readonly<Record<string, string | undefined>> = process.env,
	settings?: unknown,
	opts: { envPrefix?: string } = {},
): PooToolsConfig {
	const prefix = opts.envPrefix ?? "POO_TOOLS_";
	const envValue = (suffix: string) => env[`${prefix}${suffix}`];
	const base = { ...defaultConfig(), ...parsePooToolsSettings(settings) };
	return {
		autoBgMs: parseTimeoutMs(envValue("AUTO_BG_MS"), base.autoBgMs),
		jobTimeoutMs: parseTimeoutMs(envValue("JOB_TIMEOUT_MS"), base.jobTimeoutMs),
		maxJobTimeoutMs: parseTimeoutMs(envValue("MAX_JOB_TIMEOUT_MS"), base.maxJobTimeoutMs),
		maxRunning: parsePositiveInt(envValue("MAX_RUNNING"), base.maxRunning),
		maxFeeds: parsePositiveInt(envValue("MAX_FEEDS"), base.maxFeeds),
		sleepThresholdS: parseNonNegativeInt(envValue("SLEEP_THRESHOLD_S"), base.sleepThresholdS),
		maxUnattendedWakes: parseNonNegativeInt(envValue("MAX_UNATTENDED_WAKES"), base.maxUnattendedWakes),
		onIdle: parseOnIdle(envValue("ON_IDLE"), base.onIdle),
		showHints: parseEnvHint(envValue("HINT"), base.showHints),
	};
}

export type StdioEntry = "ignore" | "pipe" | number;

export interface SpawnOptions {
	cwd?: string;
	env?: NodeJS.ProcessEnv;
	detached?: boolean;
	stdio?: [StdioEntry, StdioEntry, StdioEntry];
}

export interface SpawnedProcess {
	readonly pid: number | undefined;
	readonly stdout: Readable | null;
	readonly stderr: Readable | null;
	readonly stdin: Writable | null;
	onExit(cb: (code: number | null, signal: NodeJS.Signals | null) => void): void;
	onClose?(cb: (code: number | null, signal: NodeJS.Signals | null) => void): void;
	onError(cb: (err: Error) => void): void;
	kill(signal?: NodeJS.Signals): boolean;
	unref?(): void;
}

export interface ProcessPort {
	spawn(command: string, args: string[], options?: SpawnOptions): SpawnedProcess;
	kill(pid: number, signal: NodeJS.Signals): void;
	isAlive(pid: number): boolean;
	now(): number;
}

export function createNodeProcessPort(): ProcessPort {
	return {
		spawn(command, args, options) {
			const child = spawn(command, args, {
				cwd: options?.cwd,
				env: options?.env,
				detached: options?.detached,
				stdio: options?.stdio ?? "pipe",
			});
			return {
				get pid() {
					return child.pid;
				},
				get stdout() {
					return child.stdout;
				},
				get stderr() {
					return child.stderr;
				},
				get stdin() {
					return child.stdin;
				},
				onExit(cb) {
					child.once("exit", cb);
				},
				onClose(cb) {
					child.once("close", cb);
				},
				onError(cb) {
					child.once("error", cb);
				},
				kill(signal) {
					return child.kill(signal);
				},
				unref() {
					child.unref();
				},
			};
		},
		kill(pid, signal) {
			process.kill(pid, signal);
		},
		isAlive(pid) {
			try {
				process.kill(pid, 0);
				return true;
			} catch (err) {
				const code = (err as NodeJS.ErrnoException).code;
				// EPERM means the process exists but belongs to another user.
				return code === "EPERM";
			}
		},
		now() {
			return Date.now();
		},
	};
}

export type JobKind = "bounded" | "service";
export type JobStatus = "running" | "ended" | "detached";
export type JobOutcome = "completed" | "failed" | "timed_out" | "cancelled";

export interface JobRecord {
	id: string;
	tool: string;
	kind: JobKind;
	status: JobStatus;
	command: string;
	description?: string;
	startedAt: number;
	endedAt?: number;
	timeoutMs?: number;
	pid?: number;
	exitCode?: number | null;
	signal?: NodeJS.Signals | null;
	outcome?: JobOutcome;
	logPath?: string;
	stderrPath?: string;
	summary?: string;
	detachable: boolean;
	autoPromoted?: boolean;
	callKey?: string;
}

export interface JobResultPayload {
	id: string;
	tool: string;
	kind: JobKind;
	outcome: JobOutcome;
	exitCode?: number | null;
	signal?: NodeJS.Signals | null;
	elapsedMs: number;
	stdout: string;
	stderr: string;
	logPath?: string;
	stderrPath?: string;
	summary?: string;
	truncated?: boolean;
}

export type ScriptEngine = "bash";

export interface ScriptRecord {
	name: string;
	engine: ScriptEngine;
	source: string;
	description?: string;
	revision: number;
	sha256: string;
	createdAt: number;
	updatedAt: number;
}

export interface ResolvedScript {
	name: string;
	engine: ScriptEngine;
	source: string;
	revision: number;
	sha256: string;
}

export type FeedScopeKind = "configured" | "ad-hoc" | "timer";

export interface FeedSummary {
	id: string;
	name: string;
	scopeKind: FeedScopeKind;
	status: string;
	startedAt?: number;
	elapsedMs?: number;
	once?: boolean;
	untilJob?: string;
	summary?: string;
}

export interface FeedInspectInfo extends FeedSummary {
	deliveries?: number;
	wakes?: number;
	maxDeliveries?: number;
	maxWakes?: number;
	pending?: number;
	lastError?: string;
	detail?: string;
}

export interface FeedProvider {
	list(): FeedSummary[];
	inspect(id: string): FeedInspectInfo | undefined;
	cancel(id: string): Promise<{ ok: boolean; message: string }>;
	onJobEnded(jobId: string): void;
}

export interface JobQueueItem {
	kind: "job";
	seq: number;
	id: string;
	timestamp: number;
	payload: JobResultPayload;
	delivery: DeliveryMode;
	onIdle: OnIdleMode;
	heldReason?: HeldReason;
}

export interface FeedQueueItem {
	kind: "feed";
	seq: number;
	id: string;
	feedName: string;
	timestamp: number;
	content: string;
	delivery: DeliveryMode;
	onIdle: OnIdleMode;
	from?: string;
	heldReason?: HeldReason;
}

export type QueueItem = JobQueueItem | FeedQueueItem;
