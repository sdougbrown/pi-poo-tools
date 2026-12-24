import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { describe, it } from "node:test";

import { createNodeProcessPort } from "../src/types.ts";

/** The real ProcessPort — no fakes: this is the translation layer every
 * production call site runs on (bash-runner, feeds-bridge, adapters). */
describe("createNodeProcessPort", () => {
	it("spawns with stdio pipes, streams stdout, and passes cwd/env through", async () => {
		const port = createNodeProcessPort();
		const proc = port.spawn("node", ["-e", "console.log(process.env.PORT_TEST_MARKER); console.error('err-marker')"], {
			env: { ...process.env, PORT_TEST_MARKER: "spawned-ok" },
			stdio: ["ignore", "pipe", "pipe"],
		});
		assert.ok(proc.pid && proc.pid > 0);
		const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
			proc.onExit((code, signal) => resolve({ code, signal }));
		});
		const stdout = await new Promise<string>((resolve) => {
			let text = "";
			proc.stdout!.setEncoding("utf8");
			proc.stdout!.on("data", (chunk: string) => {
				text += chunk;
			});
			proc.stdout!.on("end", () => resolve(text));
		});
		const stderr = await new Promise<string>((resolve) => {
			let text = "";
			proc.stderr!.setEncoding("utf8");
			proc.stderr!.on("data", (chunk: string) => {
				text += chunk;
			});
			proc.stderr!.on("end", () => resolve(text));
		});
		const result = await exit;
		assert.equal(result.code, 0);
		assert.equal(result.signal, null);
		assert.match(stdout, /spawned-ok/);
		assert.match(stderr, /err-marker/);
	});

	it("SIGTERM carries through kill and isAlive flips false after exit", async () => {
		const port = createNodeProcessPort();
		const proc = port.spawn("node", ["-e", "process.stdout.write('alive\\n'); setInterval(() => {}, 1000)"], {
			stdio: ["ignore", "pipe", "ignore"],
		});
		const pid = proc.pid!;
		const sawAlive = new Promise<void>((resolve) => {
			proc.stdout!.setEncoding("utf8");
			proc.stdout!.on("data", () => resolve());
		});
		await sawAlive;
		assert.equal(port.isAlive(pid), true);
		const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
			proc.onExit((code, signal) => resolve({ code, signal }));
		});
		assert.equal(proc.kill("SIGTERM"), true);
		const result = await exit;
		assert.equal(result.signal, "SIGTERM");
		assert.equal(port.isAlive(pid), false);
	});

	it("port.kill delivers a signal by pid", async () => {
		const port = createNodeProcessPort();
		const proc = port.spawn("node", ["-e", "setInterval(() => {}, 1000)"], {
			stdio: ["ignore", "ignore", "ignore"],
		});
		const pid = proc.pid!;
		const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
			proc.onExit((code, signal) => resolve({ code, signal }));
		});
		port.kill(pid, "SIGKILL");
		const result = await exit;
		assert.equal(result.signal, "SIGKILL");
		assert.equal(port.isAlive(pid), false);
	});

	it("isAlive reports false for a pid that does not exist (ESRCH path)", () => {
		const port = createNodeProcessPort();
		// Scan /proc for a pid that is not allocated; a hardcoded high pid
		// can legitimately exist (pids wrap the full pid_max range), which
		// would flip this assertion without any code change.
		if (!existsSync("/proc")) return; // ESRCH-after-exit is covered above
		let unused = -1;
		for (let candidate = 300_000; candidate < 4_194_304; candidate += 977) {
			if (!existsSync(`/proc/${candidate}`)) {
				unused = candidate;
				break;
			}
		}
		assert.notEqual(unused, -1, "no unallocated pid found in the scan range");
		assert.equal(port.isAlive(unused), false);
	});

	it("reports spawn failures through onError when the command does not exist", async () => {
		const port = createNodeProcessPort();
		const proc = port.spawn("poo-tools-definitely-not-a-command", [], { stdio: ["ignore", "ignore", "ignore"] });
		assert.equal(proc.pid, undefined);
		const failure = await new Promise<Error>((resolve) => {
			proc.onError((err) => resolve(err));
		});
		assert.ok(failure instanceof Error);
		assert.match(failure.message, /not a command|ENOENT|spawn/i);
	});
});
