import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, it } from "node:test";
import type { FeedEntry } from "@dougbots/agent-feeds-core";
import type { ExtensionAPI, ExtensionContext, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { createPooRuntime } from "../src/index.ts";
import { loadConfig, type ProcessPort, type SpawnedProcess } from "@dougbots/poo-tools-core";
import { formatStatusText } from "../src/ui.ts";

interface SentMessage {
	customType: string;
	content: string;
	display: boolean;
	details: unknown;
	options: { triggerTurn?: boolean; deliverAs?: "steer" | "followUp" | "nextTurn" } | undefined;
}

interface FakeProcHandle {
	pid: number;
	command: string;
	stdout: PassThrough;
	stderr: PassThrough;
	stdin: PassThrough;
	kills: Array<{ pid: number; signal: NodeJS.Signals }>;
	emitExit: (code: number | null, signal?: NodeJS.Signals | null) => void;
	isAlive: () => boolean;
}

function createFakeProcessPort() {
	let nextPid = 1000;
	let nowMs = 10_000;
	const spawned: FakeProcHandle[] = [];
	const byPid = new Map<number, FakeProcHandle>();

	const port: ProcessPort = {
		spawn(_cmd, args) {
			const pid = nextPid++;
			const command = args[args.length - 1] ?? "";
			const stdout = new PassThrough();
			const stderr = new PassThrough();
			const stdin = new PassThrough();
			const kills: Array<{ pid: number; signal: NodeJS.Signals }> = [];
			let alive = true;
			let exitCb: ((code: number | null, signal: NodeJS.Signals | null) => void) | undefined;

			const emitExit = (code: number | null, signal: NodeJS.Signals | null = null) => {
				if (!alive) return;
				alive = false;
				stdout.end();
				stderr.end();
				exitCb?.(code, signal);
			};

			const handle: FakeProcHandle = {
				pid,
				command,
				stdout,
				stderr,
				stdin,
				kills,
				emitExit,
				isAlive: () => alive,
			};
			spawned.push(handle);
			byPid.set(pid, handle);

			const proc: SpawnedProcess = {
				pid,
				stdout,
				stderr,
				stdin,
				onExit(cb) {
					exitCb = cb;
				},
				onError() {
					// unused in happy-path fake
				},
				kill(signal = "SIGTERM") {
					kills.push({ pid, signal });
					emitExit(null, signal);
					return true;
				},
			};
			return proc;
		},
		kill(targetPid, signal) {
			const realPid = targetPid < 0 ? -targetPid : targetPid;
			const handle = byPid.get(realPid);
			if (!handle || !handle.isAlive()) {
				const err = new Error("ESRCH") as NodeJS.ErrnoException;
				err.code = "ESRCH";
				throw err;
			}
			handle.kills.push({ pid: targetPid, signal });
			handle.emitExit(null, signal);
		},
		isAlive(targetPid) {
			const realPid = targetPid < 0 ? -targetPid : targetPid;
			return byPid.get(realPid)?.isAlive() ?? false;
		},
		now() {
			return nowMs;
		},
	};

	return {
		port,
		spawned,
		advance(ms: number) {
			nowMs += ms;
		},
	};
}

interface MockHarness {
	pi: ExtensionAPI;
	ctx: ExtensionToolContext;
	tools: Map<string, { execute: (...args: unknown[]) => Promise<{ content: { type: string; text: string }[]; isError?: boolean; details?: unknown; structuredContent?: unknown }> }>;
	handlers: Map<string, Array<(event: unknown, ctx: ExtensionContext) => unknown>>;
	commands: Map<string, (args: string, ctx: ExtensionContext) => Promise<void> | void>;
	shortcuts: Map<string, (ctx: ExtensionContext) => Promise<void> | void>;
	sentMessages: SentMessage[];
	entries: Array<{ type: "custom"; customType: string; data: unknown }>;
	statuses: Map<string, string | undefined>;
	widgets: Map<string, unknown>;
	notifications: Array<{ message: string; type?: string }>;
	setIdle(idle: boolean): void;
	invalidate(): void;
	createFreshCtx(): ExtensionToolContext;
	callTool(name: string, params: Record<string, unknown>, signal?: AbortSignal, overrideCtx?: ExtensionToolContext): Promise<{ text: string; isError: boolean; details: unknown; structuredContent: unknown }>;
	emit(eventName: string, event: unknown, overrideCtx?: ExtensionContext): Promise<unknown[]>;
}

const STALE_CTX_MESSAGE =
	"This extension ctx is stale after session replacement or reload. Do not use a captured pi or command ctx after ctx.newSession(), ctx.fork(), ctx.switchSession(), or ctx.reload().";

function createMockHarness(cwd: string): MockHarness {
	const tools = new Map<string, { execute: (...args: unknown[]) => Promise<{ content: { type: string; text: string }[]; isError?: boolean; details?: unknown; structuredContent?: unknown }> }>();
	const handlers = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => unknown>>();
	const commands = new Map<string, (args: string, ctx: ExtensionContext) => Promise<void> | void>();
	const shortcuts = new Map<string, (ctx: ExtensionContext) => Promise<void> | void>();
	const sentMessages: SentMessage[] = [];
	const entries: Array<{ type: "custom"; customType: string; data: unknown }> = [];
	const statuses = new Map<string, string | undefined>();
	const widgets = new Map<string, unknown>();
	const notifications: Array<{ message: string; type?: string }> = [];
	let idle = true;
	let stale = false;
	let callSeq = 0;

	const assertActive = () => {
		if (stale) throw new Error(STALE_CTX_MESSAGE);
	};

	const makeCtx = (assertFn: () => void, sessionId: string): ExtensionToolContext => {
		const ui = {
			setStatus(key: string, text: string | undefined) {
				assertFn();
				statuses.set(key, text);
			},
			setWidget(key: string, content: unknown) {
				assertFn();
				widgets.set(key, content);
			},
			notify(message: string, type?: string) {
				assertFn();
				notifications.push({ message, type });
			},
		};
		const sessionManager = {
			getSessionId: () => sessionId,
			getBranch: () => entries,
		};
		return {
			get cwd() {
				assertFn();
				return cwd;
			},
			get hasUI() {
				assertFn();
				return true;
			},
			get mode() {
				assertFn();
				return "tui";
			},
			isIdle: () => {
				assertFn();
				return idle;
			},
			get sessionManager() {
				assertFn();
				return sessionManager;
			},
			get ui() {
				assertFn();
				return ui;
			},
		} as unknown as ExtensionToolContext;
	};

	const ctx = makeCtx(assertActive, "sess-test-1");

	const pi = {
		on(event: string, handler: (event: unknown, ctx: ExtensionContext) => unknown) {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
			return () => {
				const idx = list.indexOf(handler);
				if (idx !== -1) list.splice(idx, 1);
			};
		},
		registerTool(def: { name: string; execute: (...args: unknown[]) => Promise<{ content: { type: string; text: string }[]; isError?: boolean; details?: unknown; structuredContent?: unknown }> }) {
			tools.set(def.name, def);
		},
		registerCommand(name: string, opts: { handler: (args: string, ctx: ExtensionContext) => Promise<void> | void }) {
			commands.set(name, opts.handler);
		},
		registerShortcut(key: string, opts: { handler: (ctx: ExtensionContext) => Promise<void> | void }) {
			shortcuts.set(key, opts.handler);
		},
		registerMessageRenderer() {
			// no-op for unit tests
		},
		sendMessage(
			message: { customType: string; content: string; display: boolean; details: unknown },
			options?: { triggerTurn?: boolean; deliverAs?: "steer" | "followUp" | "nextTurn" },
		) {
			assertActive();
			sentMessages.push({ ...message, options });
		},
		appendEntry(customType: string, data?: unknown) {
			assertActive();
			entries.push({ type: "custom", customType, data });
		},
	} as unknown as ExtensionAPI;

	const emit = async (eventName: string, event: unknown, overrideCtx?: ExtensionContext): Promise<unknown[]> => {
		const list = handlers.get(eventName) ?? [];
		const results: unknown[] = [];
		for (const fn of list) {
			results.push(await fn(event, overrideCtx ?? ctx));
		}
		return results;
	};

	const callTool = async (name: string, params: Record<string, unknown>, signal?: AbortSignal, overrideCtx?: ExtensionToolContext) => {
		const activeCtx = overrideCtx ?? ctx;
		const toolCallId = `tc-${++callSeq}`;
		const gateResults = await emit("tool_call", { type: "tool_call", toolCallId, toolName: name, input: params }, activeCtx);
		for (const res of gateResults) {
			if (res && typeof res === "object" && (res as { block?: boolean }).block) {
				return {
					text: (res as { reason?: string }).reason ?? "blocked",
					isError: true,
					details: undefined,
					structuredContent: undefined,
				};
			}
		}
		const tool = tools.get(name);
		assert.ok(tool, `tool "${name}" should be registered`);
		const result = await tool.execute(toolCallId, params, signal, undefined, activeCtx);
		return {
			text: result.content.map((c) => c.text).join("\n"),
			isError: result.isError === true,
			details: result.details,
			structuredContent: result.structuredContent,
		};
	};

	return {
		pi,
		ctx,
		tools,
		handlers,
		commands,
		shortcuts,
		sentMessages,
		entries,
		statuses,
		widgets,
		notifications,
		setIdle(next) {
			idle = next;
		},
		invalidate() {
			stale = true;
		},
		createFreshCtx() {
			return makeCtx(() => {
				// fresh context stays active
			}, "sess-test-2");
		},
		callTool,
		emit,
	};
}

const tempDirs: string[] = [];
function makeTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "pi-poo-int-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		rmSync(tempDirs.pop()!, { recursive: true, force: true });
	}
});

describe("pi-poo-tools integration", () => {
	it("registers all 4 tools and formats status bar text", async () => {
		const dir = makeTempDir();
		const harness = createMockHarness(dir);
		const fake = createFakeProcessPort();
		createPooRuntime(harness.pi, {
			config: loadConfig({ PI_POO_AUTO_BG_MS: "0" }, undefined, { envPrefix: "PI_POO_" }),
			processPort: fake.port,
			spillDir: dir,
			feedEntries: [],
		});

		assert.deepEqual([...harness.tools.keys()].sort(), ["bash", "feeds", "jobs", "scripts"]);
		assert.equal(formatStatusText({ bounded: 0, service: 0, feeds: 0 }), undefined);
		assert.equal(formatStatusText({ bounded: 2, service: 1, feeds: 1 }), "poo: 2 jobs · 1 svc · 1 feed");
	});

	it("auto-promotes long foreground bash and wakes idle agent on completion", async () => {
		const dir = makeTempDir();
		const harness = createMockHarness(dir);
		const fake = createFakeProcessPort();
		createPooRuntime(harness.pi, {
			config: loadConfig({ PI_POO_AUTO_BG_MS: "25" }, undefined, { envPrefix: "PI_POO_" }),
			processPort: fake.port,
			graceMs: 20,
			spillDir: dir,
			feedEntries: [],
		});
		await harness.emit("session_start", { type: "session_start", reason: "startup" });

		const res = await harness.callTool("bash", { command: "build-all" });
		assert.equal(res.isError, false);
		assert.match(res.text, /auto-promoted to job j1/);
		assert.equal(harness.statuses.get("poo"), "poo: 1 job");

		const proc = fake.spawned[0]!;
		proc.stdout.write("build succeeded\n");
		proc.emitExit(0, null);
		await new Promise((r) => setImmediate(r));

		assert.equal(harness.sentMessages.length, 1);
		assert.match(harness.sentMessages[0]!.content, /<job id="j1" tool="bash" outcome="completed"/);
		assert.match(harness.sentMessages[0]!.content, /build succeeded/);
		assert.equal(harness.sentMessages[0]!.options?.triggerTurn, true);
		assert.equal(harness.statuses.get("poo"), undefined);
	});

	it("supports manual promotion via /bg and ctrl+shift+b", async () => {
		const dir = makeTempDir();
		const harness = createMockHarness(dir);
		const fake = createFakeProcessPort();
		const runtime = createPooRuntime(harness.pi, {
			config: loadConfig({ PI_POO_AUTO_BG_MS: "0" }, undefined, { envPrefix: "PI_POO_" }),
			processPort: fake.port,
			spillDir: dir,
			feedEntries: [],
		});
		await harness.emit("session_start", { type: "session_start", reason: "startup" });

		const bashPromise = harness.callTool("bash", { command: "slow-task" });
		await new Promise((r) => setImmediate(r));
		assert.equal(runtime.activeForegroundCount(), 1);
		assert.ok(harness.widgets.get("poo-hint") !== undefined);

		await harness.commands.get("bg")!("", harness.ctx);
		const res = await bashPromise;
		assert.equal(res.isError, false);
		assert.match(res.text, /started job j1/);
		assert.equal(runtime.activeForegroundCount(), 0);
		assert.equal(harness.widgets.get("poo-hint"), undefined);

		fake.spawned[0]!.emitExit(0, null);
		await new Promise((r) => setImmediate(r));
		await harness.emit("session_shutdown", { type: "session_shutdown", reason: "quit" });
	});

	it("manages service jobs, allows repeated service inspect, detaches, and survives quit", async () => {
		const dir = makeTempDir();
		const harness = createMockHarness(dir);
		const fake = createFakeProcessPort();
		createPooRuntime(harness.pi, {
			config: loadConfig({ PI_POO_AUTO_BG_MS: "0" }, undefined, { envPrefix: "PI_POO_" }),
			processPort: fake.port,
			graceMs: 20,
			spillDir: dir,
			feedEntries: [],
		});
		await harness.emit("session_start", { type: "session_start", reason: "startup" });

		const svcRes = await harness.callTool("bash", { command: "nohup my-server &" });
		assert.equal(svcRes.isError, false);
		assert.match(svcRes.text, /started service j1/);

		const boundedRes = await harness.callTool("bash", { command: "long-build", background: true });
		assert.equal(boundedRes.isError, false);
		assert.match(boundedRes.text, /started job j2/);

		// Service inspect is exempt from repeated-poll refusal.
		const insp1 = await harness.callTool("jobs", { action: "inspect", job: "j1" });
		const insp2 = await harness.callTool("jobs", { action: "inspect", job: "j1" });
		assert.equal(insp1.isError, false);
		assert.equal(insp2.isError, false);

		// Detach service j1 -> promoted out of session teardown.
		const detachRes = await harness.callTool("jobs", { action: "detach", job: "j1" });
		assert.equal(detachRes.isError, false);
		assert.match(detachRes.text, /detached/i);

		await harness.emit("session_shutdown", { type: "session_shutdown", reason: "quit" });
		assert.equal(fake.spawned[0]!.isAlive(), true, "detached service must survive session_shutdown");
		assert.equal(fake.spawned[1]!.isAlive(), false, "contained bounded job must be killed on quit");
	});

	it("blocks foreground sleep/no-ops while bounded jobs run, not when only services run", async () => {
		const dir = makeTempDir();
		const harness = createMockHarness(dir);
		const fake = createFakeProcessPort();
		createPooRuntime(harness.pi, {
			config: loadConfig({ PI_POO_AUTO_BG_MS: "0", PI_POO_SLEEP_THRESHOLD_S: "15" }, undefined, { envPrefix: "PI_POO_" }),
			processPort: fake.port,
			spillDir: dir,
			feedEntries: [],
		});
		await harness.emit("session_start", { type: "session_start", reason: "startup" });

		// No jobs running -> allowed.
		const noJobSleepPromise = harness.callTool("bash", { command: "sleep 30" });
		await new Promise((r) => setImmediate(r));
		fake.spawned[0]!.emitExit(0, null);
		const noJobSleep = await noJobSleepPromise;
		assert.equal(noJobSleep.isError, false);

		// Service job only -> still allowed.
		await harness.callTool("bash", { command: "setsid dev-server &" });
		const svcOnlyCheck = await harness.emit("tool_call", {
			type: "tool_call",
			toolCallId: "tc-check",
			toolName: "bash",
			input: { command: "sleep 30" },
		});
		assert.equal((svcOnlyCheck[0] as { block?: boolean } | undefined)?.block, undefined);

		// Bounded job running -> blocked!
		await harness.callTool("bash", { command: "npm test", background: true });
		const blocked = await harness.callTool("bash", { command: "sleep 30" });
		assert.equal(blocked.isError, true);
		assert.match(blocked.text, /Refused sleep/);
		assert.match(blocked.text, /feeds\(action="subscribe", feed="timer"/);

		// Direct bash.execute (bypassing tool_call) is also blocked.
		const bashTool = harness.tools.get("bash");
		assert.ok(bashTool);
		const directBlocked = await bashTool.execute("tc-direct", { command: "sleep 30" }, undefined, undefined, harness.ctx);
		assert.equal(directBlocked.isError, true);
		assert.match(directBlocked.content.map((c) => c.text).join("\n"), /Refused sleep/);

		// Saved script starting with a blocking sleep is also blocked.
		await harness.callTool("scripts", { action: "save", name: "sleeper", source: "sleep 30" });
		const savedBlocked = await harness.callTool("bash", { saved: "sleeper" });
		assert.equal(savedBlocked.isError, true);
		assert.match(savedBlocked.text, /Refused sleep/);

		await harness.emit("session_shutdown", { type: "session_shutdown", reason: "quit" });
	});

	it("blocks repeated unchanged jobs(list/inspect) polls and resets after another tool call", async () => {
		const dir = makeTempDir();
		const harness = createMockHarness(dir);
		const fake = createFakeProcessPort();
		createPooRuntime(harness.pi, {
			config: loadConfig({ PI_POO_AUTO_BG_MS: "0" }, undefined, { envPrefix: "PI_POO_" }),
			processPort: fake.port,
			spillDir: dir,
			feedEntries: [],
		});
		await harness.emit("session_start", { type: "session_start", reason: "startup" });
		try {
			await harness.callTool("bash", { command: "npm test", background: true });

			const l1 = await harness.callTool("jobs", { action: "list" });
			assert.equal(l1.isError, false);
			const l2 = await harness.callTool("jobs", { action: "list" });
			assert.equal(l2.isError, true);
			assert.match(l2.text, /refused repeated poll/i);

			// Another tool call resets the poll guard.
			await harness.callTool("scripts", { action: "list" });
			const l3 = await harness.callTool("jobs", { action: "list" });
			assert.equal(l3.isError, false);
		} finally {
			await harness.emit("session_shutdown", { type: "session_shutdown", reason: "quit" });
		}
	});

	it("auto-stops a timer subscribed with until_job when that job finishes first", async () => {
		const dir = makeTempDir();
		const harness = createMockHarness(dir);
		const fake = createFakeProcessPort();
		const runtime = createPooRuntime(harness.pi, {
			config: loadConfig({ PI_POO_AUTO_BG_MS: "0" }, undefined, { envPrefix: "PI_POO_" }),
			processPort: fake.port,
			spillDir: dir,
			feedEntries: [],
		});
		await harness.emit("session_start", { type: "session_start", reason: "startup" });

		await harness.callTool("bash", { command: "long-job", background: true });
		const sub = await harness.callTool("feeds", {
			action: "subscribe",
			feed: "timer",
			scope: { schedule: "10m" },
			once: true,
			until_job: "j1",
		});
		assert.equal(sub.isError, false);
		assert.equal(runtime.feedsBridge.activeSubscribedCount(), 1);

		fake.spawned[0]!.emitExit(0, null);
		await new Promise((r) => setImmediate(r));
		assert.equal(runtime.feedsBridge.activeSubscribedCount(), 0);

		await harness.emit("session_shutdown", { type: "session_shutdown", reason: "quit" });
	});

	it("saves versioned scripts, rehydrates from session branch, and runs pinned scripts in bash & ad-hoc feed", async () => {
		const dir = makeTempDir();
		const harness = createMockHarness(dir);
		const fake = createFakeProcessPort();
		createPooRuntime(harness.pi, {
			config: loadConfig({ PI_POO_AUTO_BG_MS: "0" }, undefined, { envPrefix: "PI_POO_" }),
			processPort: fake.port,
			spillDir: dir,
			feedEntries: [],
		});
		await harness.emit("session_start", { type: "session_start", reason: "startup" });

		const saved = await harness.callTool("scripts", {
			action: "save",
			name: "emit-ping",
			source: 'echo \'{"text":"ping"}\'',
			description: "Emit one ping event",
		});
		assert.equal(saved.isError, false);
		assert.match(saved.text, /Saved script emit-ping \(r1/);
		assert.equal(harness.entries.length, 1);

		// Rehydrate into a brand-new runtime from the recorded branch entry.
		const harness2 = createMockHarness(dir);
		harness2.entries.push(...harness.entries);
		const fake2 = createFakeProcessPort();
		createPooRuntime(harness2.pi, {
			config: loadConfig({ PI_POO_AUTO_BG_MS: "0" }, undefined, { envPrefix: "PI_POO_" }),
			processPort: fake2.port,
			spillDir: dir,
			feedEntries: [],
		});
		await harness2.emit("session_start", { type: "session_start", reason: "resume" });

		const list2 = await harness2.callTool("scripts", { action: "list" });
		assert.match(list2.text, /emit-ping · r1/);

		const sub = await harness2.callTool("feeds", {
			action: "subscribe",
			saved: "emit-ping",
			args: ["a"],
			once: true,
		});
		assert.equal(sub.isError, false);
		fake2.spawned[0]!.stdout.write('{"text":"ping"}\n');
		await new Promise((r) => setImmediate(r));
		assert.equal(harness2.sentMessages.length, 1);
		assert.match(harness2.sentMessages[0]!.content, /ping/);

		await harness2.emit("session_shutdown", { type: "session_shutdown", reason: "quit" });
	});

	it("holds on_idle='hold' feeds until next user turn via before_agent_start, and coalesces them on idle job wake", async () => {
		const dir = makeTempDir();
		const feedScript = join(dir, "hold-feed.mjs");
		writeFileSync(
			feedScript,
			'process.stdout.write(JSON.stringify({ text: "held-msg" }) + "\\n");\nsetTimeout(() => {}, 5000);\n',
			"utf8",
		);
		const holdEntry: FeedEntry = {
			name: "quiet",
			description: "Hold feed",
			command: [process.execPath, feedScript],
			env: {},
			restart: false,
			onIdle: "hold",
			maxPending: 10,
			optional: true,
			delivery: "followUp",
			source: "test",
		};

		const harness = createMockHarness(dir);
		const fake = createFakeProcessPort();
		const runtime = createPooRuntime(harness.pi, {
			config: loadConfig({ PI_POO_AUTO_BG_MS: "0" }, undefined, { envPrefix: "PI_POO_" }),
			processPort: fake.port,
			spillDir: dir,
			feedEntries: [holdEntry],
		});
		await harness.emit("session_start", { type: "session_start", reason: "startup" });

		// Inject a held feed item directly via eventBus (deterministic, no OS timing flakiness).
		runtime.eventBus.enqueueFeed({
			id: "feed:quiet",
			feedName: "quiet",
			timestamp: Date.now(),
			content: '<feed name="quiet">held-one</feed>',
			delivery: "followUp",
			onIdle: "hold",
		});
		assert.equal(harness.sentMessages.length, 0, "hold feed must not wake idle Pi");

		// Next user turn drains held item automatically via before_agent_start.
		const results = await harness.emit("before_agent_start", {
			type: "before_agent_start",
			messageType: "user",
			prompt: "hi",
			systemPrompt: "",
			systemPromptOptions: {},
		});
		const injected = results[0] as { message?: { content: string } } | undefined;
		assert.ok(injected?.message?.content.includes("held-one"));

		// Now enqueue another held item and finish a bounded job -> both coalesce into one wake!
		runtime.eventBus.enqueueFeed({
			id: "feed:quiet",
			feedName: "quiet",
			timestamp: Date.now(),
			content: '<feed name="quiet">held-two</feed>',
			delivery: "followUp",
			onIdle: "hold",
		});
		assert.equal(harness.sentMessages.length, 0);
		await harness.callTool("bash", { command: "job-wake", background: true });
		fake.spawned[0]!.emitExit(0, null);
		await new Promise((r) => setImmediate(r));

		assert.equal(harness.sentMessages.length, 1);
		assert.match(harness.sentMessages[0]!.content, /held-two/);
		assert.match(harness.sentMessages[0]!.content, /<job id="j1"/);

		await harness.emit("session_shutdown", { type: "session_shutdown", reason: "quit" });
	});

	it("keeps running jobs alive on reload shutdown", async () => {
		const dir = makeTempDir();
		const harness = createMockHarness(dir);
		const fake = createFakeProcessPort();
		createPooRuntime(harness.pi, {
			config: loadConfig({ PI_POO_AUTO_BG_MS: "0" }, undefined, { envPrefix: "PI_POO_" }),
			processPort: fake.port,
			spillDir: dir,
			feedEntries: [],
		});
		await harness.emit("session_start", { type: "session_start", reason: "startup" });
		await harness.callTool("bash", { command: "survive-reload", background: true });

		await harness.emit("session_shutdown", { type: "session_shutdown", reason: "reload" });
		assert.equal(fake.spawned[0]!.isAlive(), true, "reload must not kill running jobs");

		await harness.emit("session_shutdown", { type: "session_shutdown", reason: "quit" });
		assert.equal(fake.spawned[0]!.isAlive(), false, "quit must kill contained jobs");
	});

	it("resets settling state on turn_start when agent_before_settle continues the run", async () => {
		const dir = makeTempDir();
		const harness = createMockHarness(dir);
		const fake = createFakeProcessPort();
		createPooRuntime(harness.pi, {
			config: loadConfig({ PI_POO_AUTO_BG_MS: "0" }, undefined, { envPrefix: "PI_POO_" }),
			processPort: fake.port,
			spillDir: dir,
			feedEntries: [],
		});
		await harness.emit("session_start", { type: "session_start", reason: "startup" });
		try {
			await harness.callTool("bash", { command: "continued-job", background: true });
			harness.setIdle(false);
			await harness.emit("agent_before_settle", { type: "agent_before_settle" });
			// Run continues via turn_start without emitting agent_settled first.
			await harness.emit("turn_start", { type: "turn_start", turnIndex: 1, timestamp: Date.now() });

			fake.spawned[0]!.stdout.write("continued-done\n");
			fake.spawned[0]!.emitExit(0, null);
			await new Promise((r) => setImmediate(r));

			assert.equal(harness.sentMessages.length, 1);
			assert.match(harness.sentMessages[0]!.content, /continued-done/);
		} finally {
			await harness.emit("session_shutdown", { type: "session_shutdown", reason: "quit" });
		}
	});

	it("clears prior saved scripts on session_start(new) when the new branch has none", async () => {
		const dir = makeTempDir();
		const harness = createMockHarness(dir);
		const fake = createFakeProcessPort();
		createPooRuntime(harness.pi, {
			config: loadConfig({ PI_POO_AUTO_BG_MS: "0" }, undefined, { envPrefix: "PI_POO_" }),
			processPort: fake.port,
			spillDir: dir,
			feedEntries: [],
		});
		await harness.emit("session_start", { type: "session_start", reason: "startup" });
		await harness.callTool("scripts", {
			action: "save",
			name: "old-script",
			source: "echo old",
		});
		assert.match((await harness.callTool("scripts", { action: "list" })).text, /old-script/);

		// Switch to a brand-new session with an empty branch.
		harness.entries.length = 0;
		await harness.emit("session_start", { type: "session_start", reason: "new" });
		const afterNew = await harness.callTool("scripts", { action: "list" });
		assert.equal(afterNew.text, "No saved scripts in this session.");

		await harness.emit("session_shutdown", { type: "session_shutdown", reason: "quit" });
	});

	it("lists available optional feeds and built-in timer without draining events", async () => {
		const dir = makeTempDir();
		const harness = createMockHarness(dir);
		const fake = createFakeProcessPort();
		const ghCiEntry: FeedEntry = {
			name: "gh-ci",
			description: "GitHub CI status",
			command: [process.execPath, "-e", "setInterval(() => {}, 10000)"],
			env: {},
			restart: false,
			onIdle: "wake",
			maxPending: 8,
			optional: true,
			scope: { repo: { type: "string" }, pr: { type: "string" } },
			source: "test",
		};
		const prismEntry: FeedEntry = {
			name: "prism",
			description: "Code review feed",
			command: [process.execPath, "-e", "setInterval(() => {}, 10000)"],
			env: {},
			restart: false,
			onIdle: "hold",
			maxPending: 8,
			optional: true,
			source: "test",
		};
		const runtime = createPooRuntime(harness.pi, {
			config: loadConfig({ PI_POO_AUTO_BG_MS: "0" }, undefined, { envPrefix: "PI_POO_" }),
			processPort: fake.port,
			spillDir: dir,
			feedEntries: [ghCiEntry, prismEntry],
		});
		await harness.emit("session_start", { type: "session_start", reason: "startup" });
		try {
			// Hold one event in EventBus to prove feeds(action="list") never drains it.
			runtime.eventBus.enqueueFeed({
				id: "feed:prism",
				feedName: "prism",
				timestamp: Date.now(),
				content: '<feed name="prism">kept</feed>',
				delivery: "followUp",
				onIdle: "hold",
			});

			// Default action is "list".
			const defaultList = await harness.callTool("feeds", {});
			assert.equal(defaultList.isError, false);
			assert.match(defaultList.text, /Active\/recent feeds:\n\(none\)/);
			assert.match(defaultList.text, /gh-ci \(scope: pr, repo\) — GitHub CI status/);
			assert.match(defaultList.text, /prism — Code review feed/);
			assert.match(defaultList.text, /timer \(scope: schedule\)/);

			// Repeated list is exempt from poll guard.
			const repeatList = await harness.callTool("feeds", { action: "list" });
			assert.equal(repeatList.isError, false);

			// Held event is still queued for the next user turn.
			const injected = await harness.emit("before_agent_start", {
				type: "before_agent_start",
				messageType: "user",
				prompt: "check",
				systemPrompt: "",
				systemPromptOptions: {},
			});
			assert.ok((injected[0] as { message?: { content: string } } | undefined)?.message?.content.includes("kept"));
		} finally {
			await harness.emit("session_shutdown", { type: "session_shutdown", reason: "quit" });
		}
	});

	it("subscribes, inspects (including last error and repeat-exempt), forwards input, and cancels feeds with status refresh", async () => {
		const dir = makeTempDir();
		const harness = createMockHarness(dir);
		const fake = createFakeProcessPort();
		createPooRuntime(harness.pi, {
			config: loadConfig({ PI_POO_AUTO_BG_MS: "0" }, undefined, { envPrefix: "PI_POO_" }),
			processPort: fake.port,
			spillDir: dir,
			feedEntries: [],
		});
		await harness.emit("session_start", { type: "session_start", reason: "startup" });
		try {
			// Subscribe ad-hoc feed with stdin input.
			const sub = await harness.callTool("feeds", {
				action: "subscribe",
				command: "watch-events",
				input: '{"text":"hello"}\n',
				once: true,
			});
			assert.equal(sub.isError, false);
			assert.equal(harness.statuses.get("poo"), "poo: 1 feed");
			const adHocId = (sub.details as { id: string }).id;

			const proc = fake.spawned[0]!;
			const stdinChunks: string[] = [];
			proc.stdin.on("data", (chunk: Buffer | string) => stdinChunks.push(chunk.toString("utf8")));
			await new Promise((r) => setImmediate(r));
			assert.equal(stdinChunks.join(""), '{"text":"hello"}\n');

			// Emit malformed line to fault the feed and inspect last error.
			proc.stdout.write("not-json\n");
			await new Promise((r) => setImmediate(r));

			const insp1 = await harness.callTool("feeds", { action: "inspect", id: adHocId });
			const insp2 = await harness.callTool("feeds", { action: "inspect", id: adHocId });
			assert.equal(insp1.isError, false);
			assert.equal(insp2.isError, false);
			assert.match(insp1.text, new RegExp(`feed: ${adHocId}`));
			assert.match(insp1.text, /scope: ad-hoc/);
			assert.match(insp1.text, /status: faulted/);
			assert.match(insp1.text, /elapsed:/);
			assert.match(insp1.text, /once: true/);
			assert.match(insp1.text, /deliveries: 0\/1/);
			assert.match(insp1.text, /wakes: 0/);
			assert.match(insp1.text, /pending: 0/);
			assert.match(insp1.text, /last error: malformed_output:/);
			assert.match(insp1.text, /detail: command=watch-events/);
			assert.equal(harness.statuses.get("poo"), undefined);

			// Subscribe a live timer, list shows it, cancel removes it and refreshes status bar.
			const timerSub = await harness.callTool("feeds", {
				action: "subscribe",
				feed: "timer",
				scope: { schedule: "10m" },
				once: true,
			});
			assert.equal(timerSub.isError, false);
			assert.equal(harness.statuses.get("poo"), "poo: 1 feed");
			const timerId = (timerSub.details as { id: string }).id;

			const activeList = await harness.callTool("feeds", { action: "list" });
			assert.equal(activeList.isError, false);
			assert.ok(activeList.text.includes(timerId));

			const cancelled = await harness.callTool("feeds", { action: "cancel", id: timerId });
			assert.equal(cancelled.isError, false);
			assert.match(cancelled.text, /Cancelled timer feed/);
			assert.equal(harness.statuses.get("poo"), undefined);
		} finally {
			await harness.emit("session_shutdown", { type: "session_shutdown", reason: "quit" });
		}
	});

	it("validates feeds tool parameters per action", async () => {
		const dir = makeTempDir();
		const harness = createMockHarness(dir);
		const fake = createFakeProcessPort();
		createPooRuntime(harness.pi, {
			config: loadConfig({ PI_POO_AUTO_BG_MS: "0" }, undefined, { envPrefix: "PI_POO_" }),
			processPort: fake.port,
			spillDir: dir,
			feedEntries: [],
		});
		await harness.emit("session_start", { type: "session_start", reason: "startup" });
		try {
			assert.equal((await harness.callTool("feeds", { action: "inspect" })).isError, true);
			assert.equal((await harness.callTool("feeds", { action: "cancel" })).isError, true);
			assert.equal((await harness.callTool("feeds", { action: "list", id: "f1" })).isError, true);
			assert.equal((await harness.callTool("feeds", { action: "list", feed: "timer" })).isError, true);
			assert.equal((await harness.callTool("feeds", { action: "inspect", id: "f1", feed: "timer" })).isError, true);
			assert.equal((await harness.callTool("feeds", { action: "cancel", id: "f1", once: true })).isError, true);
			assert.equal((await harness.callTool("feeds", { action: "subscribe", id: "f1", feed: "timer" })).isError, true);
			assert.equal((await harness.callTool("feeds", { action: "subscribe" })).isError, true);
			assert.equal(
				(await harness.callTool("feeds", { action: "subscribe", feed: "timer", command: "echo {}" })).isError,
				true,
			);
			assert.equal(
				(await harness.callTool("feeds", { action: "subscribe", command: "echo {}", args: ["a"] })).isError,
				true,
			);
			assert.equal(
				(await harness.callTool("feeds", { action: "subscribe", feed: "timer", scope: { schedule: "1m" }, input: "x" }))
					.isError,
				true,
			);
			assert.equal(
				(await harness.callTool("feeds", { action: "subscribe", command: "echo {}", scope: { k: "v" } })).isError,
				true,
			);
			assert.equal((await harness.callTool("feeds", { action: "bogus" })).isError, true);
		} finally {
			await harness.emit("session_shutdown", { type: "session_shutdown", reason: "quit" });
		}
	});
});

describe("pi-poo-tools stale ctx shutdown safety", () => {
	async function withNoUnhandledErrors(fn: () => Promise<void>): Promise<void> {
		const errors: unknown[] = [];
		const onRejection = (reason: unknown) => errors.push(reason);
		const onException = (err: unknown) => errors.push(err);
		process.on("unhandledRejection", onRejection);
		process.on("uncaughtException", onException);
		try {
			await fn();
			// Keep the window open until the error channel stays quiet across
			// consecutive idle ticks: a deferred macrotask or timer-scheduled
			// cleanup that reports later than a fixed settle delay still lands
			// here instead of leaking past the assertion. A bounded tick
			// budget keeps a continuously-erroring run from hanging the suite.
			let quietTicks = 0;
			let totalTicks = 0;
			while (quietTicks < 3 && totalTicks < 150) {
				await new Promise((r) => setTimeout(r, 20));
				totalTicks += 1;
				quietTicks = errors.length > 0 ? 0 : quietTicks + 1;
			}
		} finally {
			process.off("unhandledRejection", onRejection);
			process.off("uncaughtException", onException);
		}
		assert.deepEqual(errors, [], `unexpected async errors: ${errors.map(String).join("; ")}`);
	}

	for (const reason of ["reload", "new", "fork", "resume", "quit"] as const) {
		it(`does not touch stale ctx/pi when a background job completes after session_shutdown(${reason})`, async () => {
			await withNoUnhandledErrors(async () => {
				const dir = makeTempDir();
				const harness = createMockHarness(dir);
				const fake = createFakeProcessPort();
				createPooRuntime(harness.pi, {
					config: loadConfig({ PI_POO_AUTO_BG_MS: "0" }, undefined, { envPrefix: "PI_POO_" }),
					processPort: fake.port,
					spillDir: dir,
					feedEntries: [],
				});

				await harness.emit("session_start", { type: "session_start", reason: "startup" });
				const started = await harness.callTool("bash", { command: `job-${reason}`, background: true });
				assert.equal(started.isError, false);
				const proc = fake.spawned[0]!;

				await harness.emit("session_shutdown", { type: "session_shutdown", reason });
				harness.invalidate();

				if (reason === "reload") {
					assert.equal(proc.isAlive(), true, "reload must keep OS job process alive");
					proc.stdout.write("late output after shutdown\n");
					proc.emitExit(0, null);
				} else {
					assert.equal(proc.isAlive(), false, `${reason} must stop contained job process`);
				}

				const sentBefore = harness.sentMessages.length;
				await new Promise((r) => setImmediate(r));
				assert.equal(harness.sentMessages.length, sentBefore);
			});
		});
	}

	it("does not touch stale ctx/pi when a late completion callback runs after session_shutdown(new)", async () => {
		await withNoUnhandledErrors(async () => {
			const dir = makeTempDir();
			const harness = createMockHarness(dir);
			const fake = createFakeProcessPort();
			const runtime = createPooRuntime(harness.pi, {
				config: loadConfig({ PI_POO_AUTO_BG_MS: "0" }, undefined, { envPrefix: "PI_POO_" }),
				processPort: fake.port,
				spillDir: dir,
				feedEntries: [],
			});

			await harness.emit("session_start", { type: "session_start", reason: "startup" });
			const reg = runtime.jobManager.registerJob({
				tool: "bash",
				kind: "bounded",
				command: "late-job",
			});
			assert.equal(reg.ok, true);
			await harness.emit("session_shutdown", { type: "session_shutdown", reason: "new" });
			harness.invalidate();

			// Simulate a completion resolving right after session_shutdown invalidated ctx/pi.
			const sentBefore = harness.sentMessages.length;
			runtime.jobManager.completeJob({
				id: reg.record.id,
				outcome: "completed",
				exitCode: 0,
				stdout: "late result",
			});
			await new Promise((r) => setImmediate(r));
			assert.equal(harness.sentMessages.length, sentBefore);
		});
	});

	for (const reason of ["reload", "quit"] as const) {
		it(`does not touch stale ctx/pi when a feed emits right after session_shutdown(${reason})`, async () => {
			await withNoUnhandledErrors(async () => {
				const dir = makeTempDir();
				const harness = createMockHarness(dir);
				const fake = createFakeProcessPort();
				const runtime = createPooRuntime(harness.pi, {
					config: loadConfig({ PI_POO_AUTO_BG_MS: "0" }, undefined, { envPrefix: "PI_POO_" }),
					processPort: fake.port,
					spillDir: dir,
					feedEntries: [],
				});

				await harness.emit("session_start", { type: "session_start", reason: "startup" });
				const sub = await harness.callTool("feeds", { action: "subscribe", command: "watch-events" });
				assert.equal(sub.isError, false);
				const proc = fake.spawned[0]!;

				await harness.emit("session_shutdown", { type: "session_shutdown", reason });
				harness.invalidate();

				const sentBefore = harness.sentMessages.length;
				// Simulate a buffered feed chunk arriving after shutdown invalidated ctx/pi.
				proc.stdout.emit("data", Buffer.from(`${JSON.stringify({ message: "late feed event" })}\n`));
				runtime.eventBus.enqueueFeed({
					id: "late-f1",
					feedName: "watcher",
					timestamp: Date.now(),
					content: "late feed item",
					delivery: "steer",
					onIdle: "wake",
				});
				await new Promise((r) => setImmediate(r));
				assert.equal(harness.sentMessages.length, sentBefore);
			});
		});
	}

	it("does not touch stale ctx/pi when a duration warning fires after session_shutdown or with a stale ctx", async () => {
		await withNoUnhandledErrors(async () => {
			const dir = makeTempDir();
			const harness = createMockHarness(dir);
			const fake = createFakeProcessPort();
			const scheduled: Array<() => void> = [];
			createPooRuntime(harness.pi, {
				config: loadConfig({ PI_POO_AUTO_BG_MS: "0" }, undefined, { envPrefix: "PI_POO_" }),
				processPort: fake.port,
				spillDir: dir,
				feedEntries: [],
				setTimer: (fn) => {
					scheduled.push(fn);
					return scheduled.length as unknown as ReturnType<typeof setTimeout>;
				},
				clearTimer: () => {
					// intentionally leave callback intact so we can simulate a racing timer fire
				},
			});

			await harness.emit("session_start", { type: "session_start", reason: "startup" });
			const started = await harness.callTool("bash", { command: "long-job", background: true, timeout: 60 });
			assert.equal(started.isError, false);
			assert.ok(scheduled.length >= 1, "duration warning timer should be scheduled");

			// Case A: timer fires after ctx became stale even before session_shutdown runs.
			harness.invalidate();
			for (const fire of scheduled) fire();

			// Case B: session_shutdown runs against the already-stale ctx without throwing.
			await harness.emit("session_shutdown", { type: "session_shutdown", reason: "reload" });
			for (const fire of scheduled) fire();
			fake.spawned[0]!.emitExit(0, null);
		});
	});

	it("resumes cleanly when session_start supplies a fresh ctx after session_shutdown", async () => {
		await withNoUnhandledErrors(async () => {
			const dir = makeTempDir();
			const harness = createMockHarness(dir);
			const fake = createFakeProcessPort();
			createPooRuntime(harness.pi, {
				config: loadConfig({ PI_POO_AUTO_BG_MS: "0" }, undefined, { envPrefix: "PI_POO_" }),
				processPort: fake.port,
				spillDir: dir,
				feedEntries: [],
			});

			await harness.emit("session_start", { type: "session_start", reason: "startup" });
			await harness.callTool("bash", { command: "first-session-job", background: true });
			await harness.emit("session_shutdown", { type: "session_shutdown", reason: "new" });
			harness.invalidate();

			// Simulate a host reusing the runtime with a fresh active ctx.
			const freshCtx = harness.createFreshCtx();
			await harness.emit("session_start", { type: "session_start", reason: "new" }, freshCtx);

			// Verify status bar updates and tool calls work cleanly on the new ctx without throwing.
			const jobsRes = await harness.callTool("jobs", { action: "list" }, undefined, freshCtx);
			assert.equal(jobsRes.isError, false);
			assert.equal(harness.statuses.get("poo"), undefined);
			await harness.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }, freshCtx);
		});
	});

	it("cancels active foreground bash on non-reload session_shutdown and never registers promoted job after shutdown", async () => {
		await withNoUnhandledErrors(async () => {
			const dir = makeTempDir();
			const harness = createMockHarness(dir);
			const fake = createFakeProcessPort();
			const runtime = createPooRuntime(harness.pi, {
				config: loadConfig({ PI_POO_AUTO_BG_MS: "0" }, undefined, { envPrefix: "PI_POO_" }),
				processPort: fake.port,
				graceMs: 20,
				spillDir: dir,
				feedEntries: [],
			});

			await harness.emit("session_start", { type: "session_start", reason: "startup" });
			const fgPromise = harness.callTool("bash", { command: "long-foreground" });
			await new Promise((r) => setImmediate(r));
			assert.equal(runtime.activeForegroundCount(), 1);
			const proc = fake.spawned[0]!;
			assert.equal(proc.isAlive(), true);

			// Promote right as shutdown starts to exercise the post-await runBash shuttingDown guard.
			const shutdownPromise = harness.emit("session_shutdown", { type: "session_shutdown", reason: "quit" });
			runtime.promoteActiveForeground();
			await shutdownPromise;
			const res = await fgPromise;

			assert.equal(proc.isAlive(), false, "foreground process must be cancelled on quit");
			assert.equal(runtime.jobManager.runningCounts().bounded, 0);
			assert.equal(res.isError, true);
		});
	});

	it("cancels pre-registered background handle when session_shutdown races with bash startup", async () => {
		await withNoUnhandledErrors(async () => {
			const dir = makeTempDir();
			const harness = createMockHarness(dir);
			const fake = createFakeProcessPort();
			const runtime = createPooRuntime(harness.pi, {
				config: loadConfig({ PI_POO_AUTO_BG_MS: "0" }, undefined, { envPrefix: "PI_POO_" }),
				processPort: fake.port,
				graceMs: 20,
				spillDir: dir,
				feedEntries: [],
			});

			await harness.emit("session_start", { type: "session_start", reason: "startup" });
			const bgPromise = harness.callTool("bash", { command: "racing-bg", background: true });
			const shutdownPromise = harness.emit("session_shutdown", { type: "session_shutdown", reason: "quit" });
			await Promise.all([bgPromise, shutdownPromise]);

			assert.equal(fake.spawned[0]!.isAlive(), false, "racing background process must be cancelled");
			assert.equal(runtime.jobManager.runningCounts().bounded, 0);
		});
	});

	it("completes teardown when UI throws a non-stale error during session_shutdown and suppresses UI throws in refreshStatus", async () => {
		await withNoUnhandledErrors(async () => {
			const dir = makeTempDir();
			const harness = createMockHarness(dir);
			const fake = createFakeProcessPort();
			const runtime = createPooRuntime(harness.pi, {
				config: loadConfig({ PI_POO_AUTO_BG_MS: "0" }, undefined, { envPrefix: "PI_POO_" }),
				processPort: fake.port,
				graceMs: 20,
				spillDir: dir,
				feedEntries: [],
			});

			await harness.emit("session_start", { type: "session_start", reason: "startup" });
			await harness.callTool("bash", { command: "ui-throw-job", background: true });
			const proc = fake.spawned[0]!;

			// Throw non-stale UI errors from setStatus/setWidget during async refreshStatus and shutdown.
			const origSetStatus = harness.ctx.ui.setStatus;
			const origSetWidget = harness.ctx.ui.setWidget;
			harness.ctx.ui.setStatus = () => {
				throw new Error("boom status");
			};
			harness.ctx.ui.setWidget = () => {
				throw new Error("boom widget");
			};

			// Enqueuing a feed / ending a feed triggers refreshStatus() synchronously.
			runtime.eventBus.enqueueFeed({
				id: "ui-err-f1",
				feedName: "alerts",
				timestamp: Date.now(),
				content: "ping",
				delivery: "followUp",
				onIdle: "hold",
			});
			assert.equal(runtime.eventBus.pendingCount(), 1);

			// Shutdown must not reject and must still kill the job and clear eventBus.
			await harness.emit("session_shutdown", { type: "session_shutdown", reason: "quit" });
			assert.equal(proc.isAlive(), false);
			assert.equal(runtime.eventBus.pendingCount(), 0);

			harness.ctx.ui.setStatus = origSetStatus;
			harness.ctx.ui.setWidget = origSetWidget;
		});
	});

	it("defers EventBus delivery during compaction instead of treating !isIdle() && !isStreaming as streaming", async () => {
		const dir = makeTempDir();
		const harness = createMockHarness(dir);
		const fake = createFakeProcessPort();
		const runtime = createPooRuntime(harness.pi, {
			config: loadConfig({ PI_POO_AUTO_BG_MS: "0", PI_POO_ON_IDLE: "hold" }, undefined, { envPrefix: "PI_POO_" }),
			processPort: fake.port,
			spillDir: dir,
			feedEntries: [],
		});

		await harness.emit("session_start", { type: "session_start", reason: "startup" });
		try {
			// Manual compaction: Pi reports isIdle() === false while no agent run is active.
			await harness.emit("session_before_compact", { type: "session_before_compact", reason: "manual", willRetry: false });
			harness.setIdle(false);

			runtime.eventBus.enqueueJob({
				id: "j-compact",
				tool: "bash",
				kind: "bounded",
				outcome: "completed",
				exitCode: 0,
				elapsedMs: 100,
				stdout: "done during compact",
				stderr: "",
			});
			assert.equal(harness.sentMessages.length, 0, "must defer during compaction rather than steering");
			assert.equal(runtime.eventBus.pendingCount(), 1);

			// Even without session_before_compact, !isIdle() && !isStreaming defers delivery.
			await harness.emit("session_compact", { type: "session_compact", reason: "manual", willRetry: false });
			assert.equal(harness.sentMessages.length, 0, "must remain deferred while ctx.isIdle() is still false");

			// Pi clears isCompacting right after session_compact returns -> next immediate flushes held/waking state.
			harness.setIdle(true);
			await new Promise((r) => setImmediate(r));
			assert.equal(harness.sentMessages.length, 0, "onIdle: hold must NOT have been bypassed");
			assert.equal(runtime.eventBus.heldCount(), 1);

			// Now verify a real active agent turn (agent_start) DOES deliver as streaming.
			harness.setIdle(false);
			await harness.emit("agent_start", { type: "agent_start" });
			runtime.eventBus.enqueueFeed({
				id: "f-live",
				feedName: "ci",
				timestamp: Date.now(),
				content: "live while streaming",
				delivery: "followUp",
				onIdle: "hold",
			});
			assert.equal(harness.sentMessages.length, 1);
			assert.match(harness.sentMessages[0]!.content, /live while streaming/);
			await harness.emit("agent_end", { type: "agent_end", messages: [] });
			await harness.emit("agent_settled", { type: "agent_settled" });
		} finally {
			await harness.emit("session_shutdown", { type: "session_shutdown", reason: "quit" });
		}
	});
});

describe("settings.json integration", () => {
	it("loads pooTools from settings.json to suppress poo-hint and enforce maxFeeds", async () => {
		const agentDir = makeTempDir();
		const cwd = makeTempDir();
		writeFileSync(
			join(agentDir, "settings.json"),
			JSON.stringify({
				pooTools: {
					showHints: false,
					maxFeeds: 12,
					autoBgMs: 0,
				},
			}),
			"utf8",
		);

		const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
		const prevHint = process.env.PI_POO_HINT;
		process.env.PI_CODING_AGENT_DIR = agentDir;
		delete process.env.PI_POO_HINT;
		try {
			const harness = createMockHarness(cwd);
			const fake = createFakeProcessPort();
			const runtime = createPooRuntime(harness.pi, {
				processPort: fake.port,
				spillDir: cwd,
				feedEntries: [],
			});

			await harness.emit("session_start", { type: "session_start", reason: "startup" });
			assert.equal(runtime.config.showHints, false);
			assert.equal(runtime.config.maxFeeds, 12);

			// Foreground bash runs without rendering the poo-hint widget.
			const bashPromise = harness.callTool("bash", { command: "quiet-task" });
			await new Promise((r) => setImmediate(r));
			assert.equal(runtime.activeForegroundCount(), 1);
			assert.equal(harness.widgets.get("poo-hint"), undefined);
			fake.spawned[0]!.emitExit(0, null);
			const bashRes = await bashPromise;
			assert.equal(bashRes.isError, false);

			// Subscribe up to the configured maxFeeds cap of 12; the 13th is rejected.
			for (let i = 1; i <= 12; i++) {
				const sub = await harness.callTool("feeds", { action: "subscribe", command: `feed-${i}` });
				assert.equal(sub.isError, false, `expected feed #${i} to succeed: ${sub.text}`);
			}
			const overflow = await harness.callTool("feeds", { action: "subscribe", command: "feed-13" });
			assert.equal(overflow.isError, true);
			assert.match(overflow.text, /cap reached \(12\)/);

			await harness.emit("session_shutdown", { type: "session_shutdown", reason: "quit" });
		} finally {
			if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
			if (prevHint === undefined) delete process.env.PI_POO_HINT;
			else process.env.PI_POO_HINT = prevHint;
		}
	});

	it("applies project .pi/settings.json overrides on session_start and updates maxFeeds live", async () => {
		const agentDir = makeTempDir();
		const cwd = makeTempDir();
		mkdirSync(join(cwd, ".pi"), { recursive: true });
		writeFileSync(
			join(agentDir, "settings.json"),
			JSON.stringify({ pooTools: { showHints: true, maxFeeds: 10, autoBgMs: 0 } }),
			"utf8",
		);
		writeFileSync(
			join(cwd, ".pi", "settings.json"),
			JSON.stringify({ pooTools: { showHints: false, maxFeeds: 2 } }),
			"utf8",
		);

		const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
		const prevHint = process.env.PI_POO_HINT;
		process.env.PI_CODING_AGENT_DIR = agentDir;
		delete process.env.PI_POO_HINT;
		try {
			const harness = createMockHarness(cwd);
			const fake = createFakeProcessPort();
			const runtime = createPooRuntime(harness.pi, {
				processPort: fake.port,
				spillDir: cwd,
				feedEntries: [],
			});

			await harness.emit("session_start", { type: "session_start", reason: "startup" });
			assert.equal(runtime.config.showHints, false);
			assert.equal(runtime.config.maxFeeds, 2);

			assert.equal((await harness.callTool("feeds", { action: "subscribe", command: "f1" })).isError, false);
			assert.equal((await harness.callTool("feeds", { action: "subscribe", command: "f2" })).isError, false);
			const third = await harness.callTool("feeds", { action: "subscribe", command: "f3" });
			assert.equal(third.isError, true);
			assert.match(third.text, /cap reached \(2\)/);

			await harness.emit("session_shutdown", { type: "session_shutdown", reason: "quit" });
		} finally {
			if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
			if (prevHint === undefined) delete process.env.PI_POO_HINT;
			else process.env.PI_POO_HINT = prevHint;
		}
	});

	it("prefers pi.getSettings().pooTools when available", async () => {
		const cwd = makeTempDir();
		const harness = createMockHarness(cwd);
		let loadCalls = 0;
		(harness.pi as unknown as { getSettings: () => unknown }).getSettings = () => {
			loadCalls++;
			return { pooTools: { showHints: false, maxFeeds: 1, autoBgMs: 0 } };
		};
		const fake = createFakeProcessPort();
		const runtime = createPooRuntime(harness.pi, {
			processPort: fake.port,
			spillDir: cwd,
			feedEntries: [],
		});
		// Must not call pi.getSettings() during extension loading.
		assert.equal(loadCalls, 0);

		const prevHint = process.env.PI_POO_HINT;
		delete process.env.PI_POO_HINT;
		try {
			await harness.emit("session_start", { type: "session_start", reason: "startup" });
			assert.equal(loadCalls, 1);
			assert.equal(runtime.config.showHints, false);
			assert.equal(runtime.config.maxFeeds, 1);

			assert.equal((await harness.callTool("feeds", { action: "subscribe", command: "f1" })).isError, false);
			const second = await harness.callTool("feeds", { action: "subscribe", command: "f2" });
			assert.equal(second.isError, true);
			assert.match(second.text, /cap reached \(1\)/);

			await harness.emit("session_shutdown", { type: "session_shutdown", reason: "quit" });
		} finally {
			if (prevHint === undefined) delete process.env.PI_POO_HINT;
			else process.env.PI_POO_HINT = prevHint;
		}
	});
});
