import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, it } from "node:test"

import { createPooPlugin } from "../src/index.ts"

interface SentPrompt {
	sessionID: string
	text: string
	delivery: string
}

/** Push-driven stand-in for the server event stream. */
class MockEventStream {
	private queue: unknown[] = []
	private wake: (() => void) | undefined

	push(event: unknown): void {
		this.queue.push(event)
		this.wake?.()
	}

	async *stream(signal: AbortSignal, types?: readonly string[]): AsyncGenerator<unknown> {
		const onAbort = () => this.wake?.()
		signal.addEventListener("abort", onAbort, { once: true })
		try {
			while (!signal.aborted) {
				while (this.queue.length > 0) {
					const event = this.queue.shift()! as { type?: string }
					// Model the host's type filter: a production-type-string
					// mismatch must fail tests, not silently pass.
					if (types && event.type !== undefined && !types.includes(event.type)) continue
					yield event
				}
				await new Promise<void>((resolve) => {
					this.wake = resolve
				})
			}
		} finally {
			signal.removeEventListener("abort", onAbort)
		}
	}
}

interface MockCtx {
	dir: string
	tools: Map<string, { description: string; input: unknown; execute: (input: any, context: any) => Promise<any> }>
	hooks: Map<string, (event: any) => void>
	stream: MockEventStream
	prompts: SentPrompt[]
	storage: Map<string, unknown>
	subscribedTypes: string[]
}

/** Invoke a registered tool the way the harness would: the execute.before
 * hook fires first, then the tool's executor. */
async function callTool(mock: MockCtx, name: string, input: Record<string, unknown>, sessionID: string) {
	const before = mock.hooks.get("execute.before")
	before?.({ tool: name, sessionID, input })
	return mock.tools.get(name)!.execute(input, toolContext(sessionID))
}

function makeMockCtx(opts: {
	parentID?: string | null | Record<string, string | null>
	locations?: Record<string, string | ((dir: string) => string)>
} = {}): MockCtx {
	const dir = mkdtempSync(join(tmpdir(), "poo-tools-opencode-"))
	const stream = new MockEventStream()
	const prompts: SentPrompt[] = []
	const storage = new Map<string, unknown>()
	const tools = new Map()
	const hooks = new Map()
	const subscribedTypes: string[] = []
	const resolveParent = (sessionID: string) =>
		typeof opts.parentID === "object" && opts.parentID !== null ? (opts.parentID[sessionID] ?? null) : (opts.parentID ?? null)
	const resolveLocation = (sessionID: string) => {
		const override = opts.locations?.[sessionID]
		if (override === undefined) return dir
		return typeof override === "function" ? override(dir) : override
	}
	const ctx: MockCtx = {
		dir,
		tools,
		hooks,
		stream,
		prompts,
		storage,
		subscribedTypes,
	}
	const pluginCtx = {
		location: { directory: dir, project: { directory: dir } },
		options: {},
		tool: {
			transform: async (cb: any) => {
				cb({
					add: (tool: any) => tools.set(tool.name, tool),
					namespace: () => {},
					list: () => [],
					get: () => undefined,
					update: () => {},
					remove: () => {},
				})
			},
			hook: async (name: string, cb: any) => {
				hooks.set(name, cb)
			},
		},
		event: {
			subscribe: ({ types, signal }: { types: string[]; signal: AbortSignal }) => {
				subscribedTypes.push(...types)
				return stream.stream(signal, types)
			},
		},
		session: {
			get: async ({ sessionID }: { sessionID: string }) => ({
				id: sessionID,
				parentID: resolveParent(sessionID),
				location: { directory: resolveLocation(sessionID) },
			}),
			prompt: async (input: { sessionID: string; text: string; delivery: string }) => {
				prompts.push({ sessionID: input.sessionID, text: input.text, delivery: input.delivery })
				return { id: `msg_${prompts.length}` }
			},
		},
		storage: {
			get: async (key: string) => storage.get(key),
			set: async (key: string, value: unknown) => {
				storage.set(key, value)
			},
			remove: async (key: string) => {
				storage.delete(key)
			},
			scan: async () => ({ entries: [] }),
		},
	}
	;(ctx as any).pluginCtx = pluginCtx
	return ctx
}

function toolContext(sessionID: string, extra: Record<string, unknown> = {}) {
	return {
		sessionID,
		agent: "build",
		messageID: `msg_${sessionID}`,
		id: `call_${Math.random().toString(36).slice(2)}`,
		signal: new AbortController().signal,
		...extra,
	}
}

async function until(predicate: () => boolean, timeoutMs = 10_000): Promise<void> {
	const deadline = Date.now() + timeoutMs
	while (!predicate()) {
		if (Date.now() > deadline) throw new Error("condition not met in time")
		await new Promise((resolve) => setTimeout(resolve, 25))
	}
}

const cleanups: (() => void)[] = []
afterEach(() => {
	for (const cleanup of cleanups.splice(0)) cleanup()
})

describe("poo-tools-opencode plugin", () => {
	it("registers the four tools", async () => {
		const mock = makeMockCtx()
		cleanups.push(() => rmSync(mock.dir, { recursive: true, force: true }))
		createPooPlugin((mock as any).pluginCtx, { env: {}, feedEntries: [] })
		await until(() => mock.tools.size >= 4)
		for (const name of ["job", "jobs", "scripts", "feeds"]) {
			assert.ok(mock.tools.has(name), `missing tool ${name}`)
		}
	})

	it("delivers a background job completion as a steer prompt with a <job> element", async () => {
		const mock = makeMockCtx()
		cleanups.push(() => rmSync(mock.dir, { recursive: true, force: true }))
		const poo = createPooPlugin((mock as any).pluginCtx, { env: {}, feedEntries: [] })

		const result = await callTool(mock, "job",
			{ command: "echo job-done-marker", background: true, description: "marker job" },
			"ses_a",
		)
		assert.equal(result.isError, undefined)
		assert.match(String(result.content), /j1/)

		await until(() => mock.prompts.some((p) => p.text.includes("<job ")))
		const delivered = mock.prompts.find((p) => p.text.includes("<job "))!
		assert.equal(delivered.sessionID, "ses_a")
		assert.equal(delivered.delivery, "steer")
		assert.match(delivered.text, /job-done-marker/)
		await poo.stop()
	})

	it("persists scripts per session and restores them on a fresh runtime", async () => {
		const mock = makeMockCtx()
		cleanups.push(() => rmSync(mock.dir, { recursive: true, force: true }))
		const poo = createPooPlugin((mock as any).pluginCtx, { env: {}, feedEntries: [] })

		const saved = await callTool(mock, "scripts",
			{ action: "save", name: "greet", source: "echo hi from script" },
			"ses_b",
		)
		assert.match(String(saved.content), /Saved script greet/)
		assert.ok(mock.storage.has("poo-tools/scripts/ses_b"), "scripts not persisted to storage")

		await poo.teardown("ses_b")
		const rt = await poo.getRuntime("ses_b")
		const resolved = rt.scriptStore.resolve("greet")
		assert.ok(resolved, "script not restored after teardown")
		assert.match(resolved!.source, /hi from script/)
		await poo.stop()
	})

	it("delivers an ad-hoc feed event as a prompt with a <feed> element", async () => {
		const mock = makeMockCtx()
		cleanups.push(() => rmSync(mock.dir, { recursive: true, force: true }))
		const poo = createPooPlugin((mock as any).pluginCtx, { env: {}, feedEntries: [] })

		const sub = await callTool(mock, "feeds",
			// The ad-hoc command runs through `bash -c`, so the node payload must quote.
			{
				action: "subscribe",
				command: "node -e \"process.stdout.write(JSON.stringify({text:'ad-hoc-marker',from:'clock'})+'\\n')\"",
			},
			"ses_c",
		)
		assert.equal(sub.isError, undefined, String(sub.content))
		assert.match(String(sub.content), /Subscribed ad-hoc feed/)

		await until(() => mock.prompts.some((p) => p.text.includes("<feed ")))
		const delivered = mock.prompts.find((p) => p.text.includes("<feed "))!
		assert.equal(delivered.sessionID, "ses_c")
		assert.match(delivered.text, /ad-hoc-marker/)
		await poo.stop()
	})

	it("refuses an unchanged repeat jobs list while a bounded job is running", async () => {
		const mock = makeMockCtx()
		cleanups.push(() => rmSync(mock.dir, { recursive: true, force: true }))
		const poo = createPooPlugin((mock as any).pluginCtx, { env: {}, feedEntries: [] })

		// The guard targets polling while bounded jobs are still running.
		const started = await callTool(mock, "job",
			{ command: "sleep 30", background: true, description: "long job" },
			"ses_d",
		)
		assert.equal(started.isError, undefined)
		await until(() => {
			const rt = poo.sessions.get("ses_d")
			return rt !== undefined && rt.jobManager.listJobs().some((job) => job.status === "running")
		})

		const first = await callTool(mock, "jobs", { action: "list" }, "ses_d")
		assert.equal(first.isError, false)
		const second = await callTool(mock, "jobs", { action: "list" }, "ses_d")
		assert.equal(second.isError, true, "unchanged repeat poll was not refused")
		assert.match(String(second.content), /refused|unchanged|repeat/i)

		// Another tool call resets the guard, so the next list succeeds.
		await callTool(mock, "scripts", { action: "list" }, "ses_d")
		const third = await callTool(mock, "jobs", { action: "list" }, "ses_d")
		assert.equal(third.isError, false)
		await poo.stop()
	})

	it("cancelling a running job kills the process instead of only marking the record", async () => {
		const mock = makeMockCtx()
		cleanups.push(() => rmSync(mock.dir, { recursive: true, force: true }))
		const poo = createPooPlugin((mock as any).pluginCtx, { env: {}, feedEntries: [] })

		const started = await callTool(mock, "job", { command: "sleep 30", background: true, description: "napper" }, "ses_c")
		assert.equal(started.isError, undefined)
		const rt = await poo.getRuntime("ses_c")
		const job = rt.jobManager.listJobs().find((record) => record.status === "running")
		assert.ok(job, "no running job after start")
		const pid = job.pid
		assert.ok(pid !== undefined && pid > 0, "running job has no pid")
		let alive = true
		try {
			process.kill(pid, 0)
		} catch {
			alive = false
		}
		assert.ok(alive, "job process not alive before cancel")

		const cancelled = await callTool(mock, "jobs", { action: "cancel", job: job.id }, "ses_c")
		assert.equal(cancelled.isError, false)
		// The process must actually die, not just be marked cancelled.
		await until(() => {
			try {
				process.kill(pid, 0)
				return false
			} catch {
				return true
			}
		})
		const record = rt.jobManager.listJobs().find((entry) => entry.id === job.id)
		assert.equal(record?.outcome, "cancelled")
		await poo.stop()
	})

	it("runs foreground jobs with output and error mapping, and saved scripts with pinned identity", async () => {
		const mock = makeMockCtx()
		cleanups.push(() => rmSync(mock.dir, { recursive: true, force: true }))
		const poo = createPooPlugin((mock as any).pluginCtx, { env: {}, feedEntries: [] })

		// Foreground, default mode: output returns inline, no error.
		const ok = await callTool(mock, "job", { command: "echo fg-marker" }, "ses_fg")
		assert.equal(ok.isError, false)
		assert.match(String(ok.content), /fg-marker/)

		// Failing foreground command: error flag and outcome text.
		const failed = await callTool(mock, "job", { command: "exit 3" }, "ses_fg")
		assert.equal(failed.isError, true)
		assert.match(String(failed.content), /failed|exit/i)

		// Saved-script path: resolve, pin revision, execute with args.
		const saved = await callTool(mock, "scripts", { action: "save", name: "greet", source: 'echo "hello $1"' }, "ses_fg")
		assert.match(String(saved.content), /Saved script greet/)
		const ran = await callTool(mock, "job", { saved: "greet", args: ["saved-marker"] }, "ses_fg")
		assert.equal(ran.isError, false)
		assert.match(String(ran.content), /hello saved-marker/)

		// The sleep guard reads the SCRIPT's source, not the bare name: a
		// saved long-sleep is blocked while a bounded job runs.
		const blocker = await callTool(mock, "job", { command: "node -e \"setTimeout(() => {}, 60000)\"", background: true, description: "blocker" }, "ses_fg")
		assert.equal(blocker.isError, undefined)
		const savedSleep = await callTool(mock, "scripts", { action: "save", name: "napper", source: "sleep 45" }, "ses_fg")
		assert.match(String(savedSleep.content), /Saved script napper/)
		const blocked = await callTool(mock, "job", { saved: "napper" }, "ses_fg")
		assert.equal(blocked.isError, true)
		assert.match(String(blocked.content), /sleep/i)

		// An identical saved relaunch while the first still runs hits the
		// duplicate guard on the saved identity (name@revision + args).
		const savedWait = await callTool(mock, "scripts", { action: "save", name: "waiter", source: "d=0; while [ $d -lt 60 ]; do sleep 1; d=$((d+1)); done" }, "ses_fg")
		assert.match(String(savedWait.content), /Saved script waiter/)
		const first = await callTool(mock, "job", { saved: "waiter", background: true }, "ses_fg")
		assert.equal(first.isError, undefined)
		const second = await callTool(mock, "job", { saved: "waiter", background: true }, "ses_fg")
		assert.equal(second.isError, true)
		assert.match(String(second.content), /duplicate call refused/)
		assert.match(String(second.content), /j\d+/)

		// The no-poll coaching guard also covers the built-in bash tool path:
		// a sleep is blocked while the waiter runs, a plain command is not.
		const hook = mock.hooks.get("execute.before")!
		const bashBlocked = hook({ tool: "bash", sessionID: "ses_fg", input: { command: "sleep 45" } })
		assert.equal((bashBlocked as { block?: boolean } | undefined)?.block, true)
		// A literal `echo` is also a blocked no-op; a real command is not.
		const bashAllowed = hook({ tool: "bash", sessionID: "ses_fg", input: { command: "ls -la" } })
		assert.equal((bashAllowed as { block?: boolean } | undefined)?.block ?? false, false)

		// Cleanup: cancel the still-running jobs so the suite exits promptly.
		const list = await callTool(mock, "jobs", { action: "list" }, "ses_fg")
		const jobs = await poo.getRuntime("ses_fg")
		for (const record of jobs.jobManager.listJobs()) {
			if (record.status === "running") await callTool(mock, "jobs", { action: "cancel", job: record.id }, "ses_fg")
		}
		void list
		await poo.stop()
	})

	it("delivers duration warnings with the mode matching the session's busy state", async () => {
		const mock = makeMockCtx()
		cleanups.push(() => rmSync(mock.dir, { recursive: true, force: true }))
		const poo = createPooPlugin((mock as any).pluginCtx, { env: {}, feedEntries: [] })

		// A 2s bounded job warns at ~90% of its budget (~1.8s). The session's
		// execution.started event arrives while the tool call is live, so the
		// session is busy when the warning fires → steer.
		mock.stream.push({ type: "session.execution.started", data: { sessionID: "ses_w" } })
		const started = await callTool(
			mock,
			"job",
			{ command: "sleep 10", background: true, timeout: 2, description: "short-lived" },
			"ses_w",
		)
		assert.equal(started.isError, undefined)
		await until(() => mock.prompts.some((p) => p.text.startsWith("[duration warning:")), 15_000)
		const warning = mock.prompts.find((p) => p.text.startsWith("[duration warning:"))!
		assert.equal(warning.sessionID, "ses_w")
		assert.equal(warning.delivery, "steer", "busy session must get its warning as steer")

		// Clear the busy state, then verify the not-busy → queue half.
		mock.stream.push({ type: "session.execution.succeeded", data: { sessionID: "ses_w" } })
		await new Promise<void>((resolve) => setImmediate(resolve))

		// Not busy → queue: a second short job without a live execution event.
		const second = await callTool(
			mock,
			"job",
			{ command: "sleep 11", background: true, timeout: 2, description: "short-lived-2" },
			"ses_w",
		)
		assert.equal(second.isError, undefined)
		const warningsBefore = mock.prompts.filter((p) => p.text.startsWith("[duration warning:")).length
		await until(
			() => mock.prompts.filter((p) => p.text.startsWith("[duration warning:")).length > warningsBefore,
			15_000,
		)
		const queued = mock.prompts.filter((p) => p.text.startsWith("[duration warning:") && p.delivery === "queue")
		assert.ok(queued.length > 0, "idle session must get its warning as queue")
		await poo.stop()
	})

	it("rejects cross-field feeds params the way pi does (shared validator)", async () => {
		const mock = makeMockCtx()
		cleanups.push(() => rmSync(mock.dir, { recursive: true, force: true }))
		const poo = createPooPlugin((mock as any).pluginCtx, { env: {}, feedEntries: [] })

		const withInput = await callTool(mock, "feeds", { action: "subscribe", feed: "timer", input: "x" }, "ses_x")
		assert.equal(withInput.isError, true)
		assert.match(String(withInput.content), /"input" is only valid with "command" or "saved"/)

		const withArgs = await callTool(mock, "feeds", { action: "subscribe", command: "echo hi", args: ["a"] }, "ses_x")
		assert.equal(withArgs.isError, true)
		assert.match(String(withArgs.content), /"args" is only valid with "saved"/)

		const withIdOnList = await callTool(mock, "feeds", { action: "list", id: "feed:timer" }, "ses_x")
		assert.equal(withIdOnList.isError, true)
		assert.match(String(withIdOnList.content), /"list" does not accept "id"/)
		await poo.stop()
	})

	it("starts a runtime from a user prompt event but not from this plugin's own deliveries", async () => {
		const mock = makeMockCtx()
		cleanups.push(() => rmSync(mock.dir, { recursive: true, force: true }))
		const poo = createPooPlugin((mock as any).pluginCtx, { env: {}, feedEntries: [] })

		mock.stream.push({
			type: "session.inbox.enqueued",
			data: { sessionID: "ses_e", item: { type: "user", payload: { text: "hello there" } } },
		})
		await until(() => poo.sessions.has("ses_e"))
		assert.ok(poo.sessions.has("ses_e"), "user prompt did not start the runtime")

		// An echo of this plugin's own delivery must not create runtimes —
		// job/feed elements and duration warnings alike.
		mock.stream.push({
			type: "session.inbox.enqueued",
			data: {
				sessionID: "ses_f",
				item: { type: "user", payload: { text: "<job id=\"j1\">echo</job>" } },
			},
		})
		mock.stream.push({
			type: "session.inbox.enqueued",
			data: {
				sessionID: "ses_g",
				item: {
					type: "user",
					payload: { text: "[duration warning: job j1 has used 1s / 10s (10% of its timeout budget). Inspect progress, wrap up, or cancel if stuck]" },
				},
			},
		})
		// The stream is ordered: once a sentinel user event has been
		// processed, the skipped echo before it was already handled, so the
		// negative assertion cannot pass vacuously on a slow loop resumption.
		mock.stream.push({
			type: "session.inbox.enqueued",
			data: { sessionID: "ses_sentinel", item: { type: "user", payload: { text: "sentinel" } } },
		})
		await until(() => poo.sessions.has("ses_sentinel"))
		assert.equal(poo.sessions.has("ses_f"), false, "own delivery echo created a runtime")
		assert.equal(poo.sessions.has("ses_g"), false, "duration-warning echo created a runtime")
		await poo.stop()
	})

	it("subscribes with exactly the seven lifecycle event types the contract requires", async () => {
		const mock = makeMockCtx()
		cleanups.push(() => rmSync(mock.dir, { recursive: true, force: true }))
		const poo = createPooPlugin((mock as any).pluginCtx, { env: {}, feedEntries: [] })
		// The mock's stream filters by the subscription's types, so a
		// production type-string mismatch would make every event-based test
		// in this file hang; this assertion names the contract directly.
		const expected = [
			"session.inbox.enqueued",
			"session.execution.started",
			"session.execution.succeeded",
			"session.execution.failed",
			"session.execution.interrupted",
			"session.deleted",
			"session.archived",
		]
		for (const type of expected) {
			assert.ok(mock.subscribedTypes.includes(type), `subscription missing "${type}"`)
		}
		assert.equal(mock.subscribedTypes.length, expected.length, "unexpected extra subscription types")
		await poo.stop()
	})

	it("ignores child sessions and out-of-project sessions", async () => {
		const mock = makeMockCtx({
			parentID: { ses_child: "ses_parent" },
			locations: { ses_displaced: (dir) => `${dir}-other` },
		})
		cleanups.push(() => rmSync(mock.dir, { recursive: true, force: true }))
		const poo = createPooPlugin((mock as any).pluginCtx, { env: {}, feedEntries: [] })

		mock.stream.push({
			type: "session.inbox.enqueued",
			data: { sessionID: "ses_child", item: { type: "user", payload: { text: "from a subagent" } } },
		})
		// Sentinel: a valid in-project session proves the stream reached past
		// the skipped child event before the negative assertion runs.
		mock.stream.push({
			type: "session.inbox.enqueued",
			data: { sessionID: "ses_ok", item: { type: "user", payload: { text: "sentinel" } } },
		})
		await until(() => poo.sessions.has("ses_ok"))
		assert.equal(poo.sessions.has("ses_child"), false, "child session started a runtime")

		// Out-of-project: an event whose own location is outside the project
		// is rejected on the fast path, and a top-level session whose
		// session-info location is outside is rejected via session.get.
		mock.stream.push({
			type: "session.inbox.enqueued",
			location: { directory: `${mock.dir}-foreign` },
			data: { sessionID: "ses_foreign", item: { type: "user", payload: { text: "wrong project" } } },
		})
		mock.stream.push({
			type: "session.inbox.enqueued",
			data: { sessionID: "ses_displaced", item: { type: "user", payload: { text: "moved elsewhere" } } },
		})
		mock.stream.push({
			type: "session.inbox.enqueued",
			data: { sessionID: "ses_ok2", item: { type: "user", payload: { text: "sentinel 2" } } },
		})
		await until(() => poo.sessions.has("ses_ok2"))
		assert.equal(poo.sessions.has("ses_foreign"), false, "event-location rejection failed")
		assert.equal(poo.sessions.has("ses_displaced"), false, "session-location rejection failed")
		await poo.stop()
	})

	it("tears the runtime down on session deletion", async () => {
		const mock = makeMockCtx()
		cleanups.push(() => rmSync(mock.dir, { recursive: true, force: true }))
		const poo = createPooPlugin((mock as any).pluginCtx, { env: {}, feedEntries: [] })

		await poo.getRuntime("ses_g")
		assert.ok(poo.sessions.has("ses_g"))
		mock.stream.push({ type: "session.deleted", data: { sessionID: "ses_g" } })
		await until(() => !poo.sessions.has("ses_g"))
		assert.equal(poo.sessions.has("ses_g"), false, "runtime survived session deletion")
		await poo.stop()
	})
})
