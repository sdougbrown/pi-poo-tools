// Ambient type declarations for @dougbots/agent-feeds-core@0.4.0.
// Upstream package.json points `types` to `./dist/index.d.ts`, while its tarball
// ships a hashed `tsdown` output (`./dist/index-CVt21cif.d.ts`).
// Remove this file once @dougbots/agent-feeds-core ships `./dist/index.d.ts`.
declare module "@dougbots/agent-feeds-core" {
	export const FEED_NAME_PATTERN: RegExp;
	export type OnIdle = "wake" | "hold";
	export type Delivery = "steer" | "followUp";
	export type FeedState = "starting" | "running" | "restarting" | "suspended" | "faulted" | "stopped";

	export interface FilterSpec {
		question?: string;
		minNoProbability?: number;
		command?: string[];
		data?: string[];
	}

	export interface RawFeedEntry {
		description?: unknown;
		command?: unknown;
		env?: unknown;
		restart?: unknown;
		on_idle?: unknown;
		max_pending?: unknown;
		filter?: unknown;
		optional?: unknown;
		scope?: unknown;
		delivery?: unknown;
		[key: string]: unknown;
	}

	export interface ScopeField {
		type: "string";
		pattern?: string;
	}

	export interface RawFeedManifest {
		version?: unknown;
		feeds?: unknown;
		commands?: unknown;
		[key: string]: unknown;
	}

	export interface FeedEntry {
		name: string;
		description: string;
		command: string[];
		env: Record<string, string>;
		restart: boolean;
		onIdle: OnIdle;
		maxPending: number;
		filter?: FilterSpec;
		optional: boolean;
		delivery?: Delivery;
		scope?: Record<string, ScopeField>;
		source: string;
	}

	export interface FeedRecord {
		feed: string;
		text: string;
		from?: string;
		data?: Record<string, unknown>;
		image?: {
			path: string;
			media?: string;
		};
	}

	export interface FeedEvent extends FeedRecord {
		receivedAt: string;
		instanceId?: string;
		delivery?: Delivery;
	}

	export interface FeedStatusRow {
		name: string;
		id: string;
		description: string;
		state: FeedState;
		lastError?: string;
		pid?: number;
		queued: number;
		restarts: number;
	}

	export interface EnvResolutionContext {
		sessionId?: string;
		hostEnv: Record<string, string | undefined>;
		scope?: Record<string, string>;
	}

	export type QuestionDecider = (
		feed: string,
		question: string,
		state: {
			feed: string;
			from?: string;
			text: string;
			data?: Record<string, unknown>;
		},
	) => Promise<boolean | null>;

	export interface RunnerLogger {
		(level: "debug" | "info" | "warn" | "error", message: string, meta?: Record<string, unknown>): void;
	}

	export const MANIFEST_VERSION: 1;
	export class ManifestError extends Error {
		readonly source?: string | undefined;
		constructor(message: string, source?: string | undefined);
	}

	export function discoverManifestPaths(
		env?: Record<string, string | undefined>,
		cwd?: string,
	): { paths: string[]; projectPath: string | null };

	export function nearestAgentsFeeds(start: string): string | null;

	export interface LoadManifestsOptions {
		projectPaths?: string[];
		cwd?: string;
		commandTimeoutMs?: number;
	}

	export function loadManifests(paths: string[], options?: LoadManifestsOptions): Promise<FeedEntry[]>;
	export function parseManifest(text: string, source: string): FeedEntry[];
	export function parseManifestEnvelope(
		text: string,
		source: string,
		options?: { allowCommands?: boolean },
	): { entries: FeedEntry[]; commands: string[][] };

	export class EnvResolutionError extends Error {
		constructor(message: string);
	}
	export function resolveEnv(
		entryName: string,
		entryEnv: Record<string, string>,
		context: EnvResolutionContext,
	): Record<string, string>;
	export function benignEnv(hostEnv: Record<string, string | undefined>): Record<string, string>;

	export const MAX_LINE_BYTES: number;
	export class ProtocolError extends Error {
		constructor(message: string);
	}
	export function parseMessageLine(line: string, feedName: string): FeedRecord;
	export function escapeXml(value: string): string;
	export function renderFeedElement(record: FeedRecord): string;

	export class BoundedQueue<T> {
		readonly cap: number;
		constructor(cap: number);
		get size(): number;
		push(value: T): boolean;
		drainAll(): T[];
		peekLast(): T | undefined;
		removeLast(): T | undefined;
		clear(): void;
	}

	export const MAX_RECORD_BYTES: number;
	export const MAX_TOTAL_BYTES: number;
	export const MAX_RECORDS: 256;
	export const FILTER_TIMEOUT_MS: 30000;
	export class FilterError extends Error {
		constructor(message: string);
	}
	export const DECIDER_STATE_MAX_BYTES: number;
	export interface DeciderState {
		feed: string;
		from?: string;
		text: string;
		data?: Record<string, unknown>;
		truncated?: boolean;
	}
	export function buildDeciderState(
		record: FeedRecord,
		allowlist: string[] | undefined,
		maxBytes?: number,
	): DeciderState;
	export function runCommandFilter(
		command: string[],
		record: FeedRecord,
		options: { cwd?: string; env?: Record<string, string> },
	): Promise<FeedRecord[]>;

	export const MAX_SUBSCRIBED_INSTANCES: 8;

	export interface FeedRunnerOptions {
		sessionId?: string;
		cwd?: string;
		hostEnv?: Record<string, string | undefined>;
		decider?: QuestionDecider;
		onEvent?: (event: FeedEvent) => boolean | void;
		logger?: RunnerLogger;
	}

	export interface SubscribeOptions {
		once?: boolean;
	}

	export class FeedRunner {
		constructor(entries: FeedEntry[], options?: FeedRunnerOptions);
		start(): void;
		stop(): void;
		subscribe(name: string, scope?: Record<string, string>, options?: SubscribeOptions): string;
		unsubscribe(id: string): void;
		status(): FeedStatusRow[];
		drain(): FeedEvent[];
		drainFeed(feedOrInstance: string): FeedEvent[];
		get pending(): number;
		takeWake(signal: AbortSignal): Promise<{ events: FeedEvent[]; restore: () => void } | null>;
		takeBatch(): { events: FeedEvent[]; restore: () => void };
		requeue(events: FeedEvent[]): void;
	}

	export function instanceId(name: string, scope: Record<string, string> | undefined, once: boolean): string;
	export const STATE_FILE_DIR: () => string;
	export const STATE_FILE: () => string;
	export const stateFileFor: (sessionId: string) => string;

	export interface ControlServerHandle {
		url: string;
		port: number;
		pid: number;
		getSession(): SessionBinding | null;
		unbind(): void;
		close(): Promise<void>;
	}

	export interface ControlStateFile {
		url: string;
		live?: boolean;
		pid: number;
		startedAt: string;
		sessionId?: string | null;
	}

	export interface SessionBinding {
		sessionId: string;
		busy: boolean;
		updatedAt: string;
	}

	export function startControlServer(
		runner: FeedRunner,
		options?: {
			stateFile?: string;
			directory?: string;
			session?: { id?: string; hostPid?: number; live: boolean };
		},
	): Promise<ControlServerHandle>;
	export function readControlState(stateFile?: string): Promise<ControlStateFile | null>;

	export interface DrainResult {
		events: FeedEvent[];
	}
	export function statusRemote(baseUrl: string, timeoutMs?: number): Promise<{ feeds: FeedStatusRow[] }>;
	export interface DrainIdentity {
		sessionId?: string | null;
		ppidChain?: number[];
	}
	export function drainRemote(
		baseUrl: string,
		feed?: string,
		timeoutMs?: number,
		identity?: DrainIdentity,
	): Promise<FeedEvent[]>;
	export function renderStatus(rows: FeedStatusRow[]): string;
	export function spoolPathFor(pid: number): string;
	export function readSpool(pid?: number): Promise<FeedEvent[]>;

	export interface WakeLoopOptions {
		command: string[];
		getSessionId: () => string | null;
		isBusy: () => boolean;
		lastHeartbeatAt: () => number;
		staleMs?: number;
		afterWake?: () => void;
		spawn?: (file: string, args: string[]) => Promise<void>;
		logger?: (message: string) => void;
		intervalMs?: number;
	}
	export interface WakeLoopHandle {
		stop(): void;
	}
	export function startWakeLoop(runner: FeedRunner, options: WakeLoopOptions): WakeLoopHandle;
}
