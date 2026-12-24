import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it, mock } from "node:test";
import { PI_ENV_PREFIX, readPiPooToolsSettings, readPooToolsSettings, resolveAgentDir, resolvePiConfig } from "../src/settings.ts";
import {
	DEFAULT_AUTO_BG_MS,
	DEFAULT_JOB_TIMEOUT_MS,
	DEFAULT_MAX_JOB_TIMEOUT_MS,
	DEFAULT_MAX_RUNNING,
	DEFAULT_MAX_UNATTENDED_WAKES,
	DEFAULT_ON_IDLE,
	DEFAULT_SLEEP_THRESHOLD_S,
	loadConfig,
	MAX_FEED_INSTANCES,
} from "@dougbots/poo-tools-core";

const tempDirs: string[] = [];

function makeTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "pi-poo-settings-"));
	tempDirs.push(dir);
	return dir;
}

function writeSettings(dir: string, content: unknown): void {
	mkdirSync(dir, { recursive: true });
	const text = typeof content === "string" ? content : JSON.stringify(content);
	writeFileSync(join(dir, "settings.json"), text, "utf8");
}

afterEach(() => {
	while (tempDirs.length > 0) {
		rmSync(tempDirs.pop()!, { recursive: true, force: true });
	}
});

describe("resolveAgentDir", () => {
	it("respects PI_CODING_AGENT_DIR with tilde expansion and defaults to ~/.pi/agent", () => {
		assert.equal(resolveAgentDir({ HOME: "/home/tester" }), join("/home/tester", ".pi", "agent"));
		assert.equal(resolveAgentDir({ HOME: "/home/tester", PI_CODING_AGENT_DIR: "~/custom-pi" }), join("/home/tester", "custom-pi"));
		assert.equal(resolveAgentDir({ HOME: "/home/tester", PI_CODING_AGENT_DIR: "/opt/pi-agent" }), "/opt/pi-agent");
		assert.equal(resolveAgentDir({ HOME: "/home/tester", PI_CODING_AGENT_DIR: "   " }), join("/home/tester", ".pi", "agent"));
	});

	it("returns undefined and skips user settings cleanly when os.homedir() throws", () => {
		const cwd = makeTempDir();
		writeSettings(join(cwd, ".pi"), { pooTools: { maxFeeds: 9 } });

		const homedirMock = mock.method(os, "homedir", () => {
			throw Object.assign(new Error("no home"), { code: "ERR_SYSTEM_ERROR" });
		});
		try {
			assert.equal(resolveAgentDir({}), undefined);
			assert.equal(resolveAgentDir({ PI_CODING_AGENT_DIR: "~/custom-pi" }), undefined);
			assert.equal(resolveAgentDir({ PI_CODING_AGENT_DIR: "/opt/pi-agent" }), "/opt/pi-agent");
			assert.deepEqual(readPooToolsSettings({ env: {}, cwd }), { maxFeeds: 9 });
			assert.equal(resolvePiConfig({}, { env: {}, cwd }).maxFeeds, 9);
		} finally {
			homedirMock.mock.restore();
		}
	});
});

describe("pooTools settings resolution", () => {
	it("loads all 9 knobs from user settings.json via PI_CODING_AGENT_DIR", () => {
		const agentDir = makeTempDir();
		const cwd = makeTempDir();
		writeSettings(agentDir, {
			pooTools: {
				showHints: false,
				autoBgMs: 0,
				jobTimeoutMs: 60_000,
				maxJobTimeoutMs: 120_000,
				maxRunning: 16,
				maxFeeds: 12,
				sleepThresholdS: 0,
				maxUnattendedWakes: 5,
				onIdle: "hold",
			},
		});

		const cfg = resolvePiConfig({}, { env: { PI_CODING_AGENT_DIR: agentDir }, cwd });
		assert.deepEqual(cfg, {
			showHints: false,
			autoBgMs: 0,
			jobTimeoutMs: 60_000,
			maxJobTimeoutMs: 120_000,
			maxRunning: 16,
			maxFeeds: 12,
			sleepThresholdS: 0,
			maxUnattendedWakes: 5,
			onIdle: "hold",
		});
	});

	it("layers project <cwd>/.pi/settings.json over user settings.json", () => {
		const agentDir = makeTempDir();
		const cwd = makeTempDir();
		writeSettings(agentDir, {
			pooTools: {
				showHints: false,
				maxRunning: 10,
				maxFeeds: 8,
				sleepThresholdS: 20,
				onIdle: "hold",
			},
		});
		writeSettings(join(cwd, ".pi"), {
			pooTools: {
				maxFeeds: 12,
				sleepThresholdS: 5,
				onIdle: "wake",
			},
		});

		const cfg = resolvePiConfig({}, { env: {}, agentDir, cwd });
		assert.equal(cfg.showHints, false);
		assert.equal(cfg.maxRunning, 10);
		assert.equal(cfg.maxFeeds, 12);
		assert.equal(cfg.sleepThresholdS, 5);
		assert.equal(cfg.onIdle, "wake");
	});

	it("applies env > project > user > defaults precedence, including PI_POO_HINT fallthrough", () => {
		const agentDir = makeTempDir();
		const cwd = makeTempDir();
		writeSettings(agentDir, {
			pooTools: {
				showHints: false,
				maxFeeds: 8,
				autoBgMs: 5000,
			},
		});
		writeSettings(join(cwd, ".pi"), {
			pooTools: {
				maxFeeds: 12,
				autoBgMs: 10_000,
			},
		});

		// Unset/empty PI_POO_HINT respects showHints: false from settings.json.
		for (const unset of [undefined, "", "   "]) {
			const cfg = resolvePiConfig({}, {
				env: { PI_POO_HINT: unset, PI_POO_MAX_FEEDS: "20" },
				agentDir,
				cwd,
			});
			assert.equal(cfg.showHints, false);
			assert.equal(cfg.maxFeeds, 20);
			assert.equal(cfg.autoBgMs, 10_000);
		}

		// PI_POO_HINT=1 / true overrides showHints: false.
		for (const truthy of ["1", "true", " TRUE "]) {
			assert.equal(resolvePiConfig({}, { env: { PI_POO_HINT: truthy }, agentDir, cwd }).showHints, true);
		}

		// PI_POO_HINT=0 / false overrides showHints: true.
		writeSettings(join(cwd, ".pi"), { pooTools: { showHints: true } });
		for (const falsy of ["0", "false", " FALSE "]) {
			assert.equal(resolvePiConfig({}, { env: { PI_POO_HINT: falsy }, agentDir, cwd }).showHints, false);
		}

		// Invalid PI_POO_HINT falls through to settings.json rather than clobbering it.
		assert.equal(resolvePiConfig({}, { env: { PI_POO_HINT: "maybe" }, agentDir, cwd }).showHints, true);
		writeSettings(join(cwd, ".pi"), {});
		assert.equal(resolvePiConfig({}, { env: { PI_POO_HINT: "maybe" }, agentDir, cwd }).showHints, false);
	});

	it("handles missing, malformed JSON, BOM-prefixed JSON, and non-object pooTools safely", () => {
		const missingDir = join(makeTempDir(), "does-not-exist");
		const malformedDir = makeTempDir();
		writeSettings(malformedDir, "{ not valid json");
		const arrayDir = makeTempDir();
		writeSettings(arrayDir, { pooTools: ["not", "an", "object"] });
		const bomDir = makeTempDir();
		writeSettings(bomDir, `\uFEFF${JSON.stringify({ pooTools: { maxFeeds: 7 } })}`);

		const defaults = {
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

		assert.deepEqual(resolvePiConfig({}, { env: {}, agentDir: missingDir }), defaults);
		assert.deepEqual(resolvePiConfig({}, { env: {}, agentDir: malformedDir }), defaults);
		assert.deepEqual(resolvePiConfig({}, { env: {}, agentDir: arrayDir }), defaults);
		assert.equal(resolvePiConfig({}, { env: {}, agentDir: bomDir }).maxFeeds, 7);
	});

	it("ignores out-of-range and wrong-typed fields without clobbering valid user values", () => {
		const agentDir = makeTempDir();
		const cwd = makeTempDir();
		writeSettings(agentDir, {
			pooTools: {
				showHints: false,
				autoBgMs: 4000,
				jobTimeoutMs: 5000,
				maxJobTimeoutMs: 9000,
				maxRunning: 10,
				maxFeeds: 6,
				sleepThresholdS: 25,
				maxUnattendedWakes: 2,
				onIdle: "hold",
			},
		});
		writeSettings(join(cwd, ".pi"), {
			pooTools: {
				showHints: "false",
				autoBgMs: -1,
				jobTimeoutMs: 1.5,
				maxJobTimeoutMs: "9999",
				maxRunning: 0,
				maxFeeds: 0,
				sleepThresholdS: -5,
				maxUnattendedWakes: null,
				onIdle: "pause",
			},
		});

		const merged = readPooToolsSettings({ env: {}, agentDir, cwd });
		assert.deepEqual(merged, {
			showHints: false,
			autoBgMs: 4000,
			jobTimeoutMs: 5000,
			maxJobTimeoutMs: 9000,
			maxRunning: 10,
			maxFeeds: 6,
			sleepThresholdS: 25,
			maxUnattendedWakes: 2,
			onIdle: "hold",
		});

		// loadConfig enforces int >= 1 for maxRunning and maxFeeds on env too.
		assert.equal(loadConfig({ PI_POO_MAX_RUNNING: "0" }, undefined, { envPrefix: PI_ENV_PREFIX }).maxRunning, DEFAULT_MAX_RUNNING);
		assert.equal(loadConfig({ PI_POO_MAX_FEEDS: "0" }, undefined, { envPrefix: PI_ENV_PREFIX }).maxFeeds, MAX_FEED_INSTANCES);
		// loadConfig with explicit settings object is pure and respects PI_POO_HINT fallthrough.
		assert.equal(loadConfig({}, { showHints: false }, { envPrefix: PI_ENV_PREFIX }).showHints, false);
		assert.equal(loadConfig({ PI_POO_HINT: "1" }, { showHints: false }, { envPrefix: PI_ENV_PREFIX }).showHints, true);
	});

	it("readPiPooToolsSettings handles missing, throwing, and valid pi.getSettings()", () => {
		assert.deepEqual(readPiPooToolsSettings({}), { found: false });
		assert.deepEqual(
			readPiPooToolsSettings({
				getSettings() {
					throw new Error("cannot call during load");
				},
			}),
			{ found: false },
		);
		assert.deepEqual(
			readPiPooToolsSettings({
				getSettings: () => ({ pooTools: { showHints: false, maxFeeds: 12, maxRunning: 0 } }),
			}),
			{ found: true, settings: { showHints: false, maxFeeds: 12 } },
		);
	});
});
