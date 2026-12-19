import { spawn } from "node:child_process";
import type { Readable, Writable } from "node:stream";

export const DEFAULT_AUTO_BG_MS = 120_000;
export const DEFAULT_JOB_TIMEOUT_MS = 1_800_000;
export const DEFAULT_MAX_JOB_TIMEOUT_MS = 14_400_000;
export const DEFAULT_MAX_RUNNING = 64;
export const DEFAULT_SLEEP_THRESHOLD_S = 15;
export const DEFAULT_MAX_UNATTENDED_WAKES = 0;
export const DEFAULT_ON_IDLE: OnIdleMode = "wake";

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
	/** Show editor hints (false when PI_POO_HINT=0). */
	showHints: boolean;
}

function parseNonNegativeInt(raw: string | undefined, fallback: number): number {
	if (raw === undefined || raw.trim() === "") return fallback;
	const parsed = Number(raw);
	if (!Number.isFinite(parsed) || parsed < 0 || !Number.isInteger(parsed)) return fallback;
	return parsed;
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
	if (raw === undefined || raw.trim() === "") return fallback;
	const parsed = Number(raw);
	if (!Number.isInteger(parsed) || parsed < 1) return fallback;
	return parsed;
}

function parseOnIdle(raw: string | undefined, fallback: OnIdleMode): OnIdleMode {
	if (raw === "wake" || raw === "hold") return raw;
	return fallback;
}

export function loadConfig(env: Readonly<Record<string, string | undefined>> = process.env): PooToolsConfig {
	return {
		autoBgMs: parseNonNegativeInt(env.PI_POO_AUTO_BG_MS, DEFAULT_AUTO_BG_MS),
		jobTimeoutMs: parseNonNegativeInt(env.PI_POO_JOB_TIMEOUT_MS, DEFAULT_JOB_TIMEOUT_MS),
		maxJobTimeoutMs: parseNonNegativeInt(env.PI_POO_MAX_JOB_TIMEOUT_MS, DEFAULT_MAX_JOB_TIMEOUT_MS),
		maxRunning: parseNonNegativeInt(env.PI_POO_MAX_RUNNING, DEFAULT_MAX_RUNNING),
		maxFeeds: parsePositiveInt(env.PI_POO_MAX_FEEDS, MAX_FEED_INSTANCES),
		sleepThresholdS: parseNonNegativeInt(env.PI_POO_SLEEP_THRESHOLD_S, DEFAULT_SLEEP_THRESHOLD_S),
		maxUnattendedWakes: parseNonNegativeInt(env.PI_POO_MAX_UNATTENDED_WAKES, DEFAULT_MAX_UNATTENDED_WAKES),
		onIdle: parseOnIdle(env.PI_POO_ON_IDLE, DEFAULT_ON_IDLE),
		showHints: env.PI_POO_HINT !== "0",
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
