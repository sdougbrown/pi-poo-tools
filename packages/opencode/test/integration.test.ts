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

	async *stream(signal: AbortSignal): AsyncGenerator<unknown> {
		const onAbort = () => this.wake?.()
		signal.addEventListener("abort", onAbort, { once: true })
		try {
			while (!signal.aborted) {
				while (this.queue.length > 0) yield this.queue.shift()!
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
	sessionInfo: Record<string, unknown>
}

/** Invoke a registered tool the way the harness would: the execute.before
 * hook fires first, then the tool's executor. */
async function callTool(mock: MockCtx, name: string, input: Record<string, unknown>, sessionID: string) {
	const before = mock.hooks.get("execute.before")
	before?.({ tool: name, sessionID, input })
	return mock.tools.get(name)!.execute(input, toolContext(sessionID))
}

function makeMockCtx(opts: { parentID?: string | null } = {}): MockCtx {
	const dir = mkdtempSync(join(tmpdir(), "poo-tools-opencode-"))
	const stream = new MockEventStream()
	const prompts: SentPrompt[] = []
	const storage = new Map<string, unknown>()
	const tools = new Map()
	const hooks = new Map()
	const sessionInfo = { parentID: opts.parentID ?? null, location: { directory: dir } }
	const ctx: MockCtx = {
		dir,
		tools,
		hooks,
		stream,
		prompts,
		storage,
		sessionInfo,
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
			subscribe: ({ signal }: { signal: AbortSignal }) => stream.stream(signal),
		},
		session: {
			get: async ({ sessionID }: { sessionID: string }) => ({ id: sessionID, ...sessionInfo }),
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

		// An echo of this plugin's own delivery must not create runtimes.
		mock.stream.push({
			type: "session.inbox.enqueued",
			data: {
				sessionID: "ses_f",
				item: { type: "user", payload: { text: "<job id=\"j1\">echo</job>" } },
			},
		})
		await new Promise((resolve) => setTimeout(resolve, 150))
		assert.equal(poo.sessions.has("ses_f"), false, "own delivery echo created a runtime")
		await poo.stop()
	})

	it("ignores child sessions and out-of-project sessions", async () => {
		const mock = makeMockCtx({ parentID: "ses_parent" })
		cleanups.push(() => rmSync(mock.dir, { recursive: true, force: true }))
		const poo = createPooPlugin((mock as any).pluginCtx, { env: {}, feedEntries: [] })

		mock.stream.push({
			type: "session.inbox.enqueued",
			data: { sessionID: "ses_child", item: { type: "user", payload: { text: "from a subagent" } } },
		})
		await new Promise((resolve) => setTimeout(resolve, 150))
		assert.equal(poo.sessions.has("ses_child"), false, "child session started a runtime")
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
