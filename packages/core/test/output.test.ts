import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
	escapeXml,
	formatOutputWithSpill,
	readBoundedTail,
	renderJobElement,
	stripProgressNoise,
	truncateHeadTail,
} from "../src/output.ts";
import {
	DEFAULT_AUTO_BG_MS,
	DEFAULT_JOB_TIMEOUT_MS,
	DEFAULT_MAX_JOB_TIMEOUT_MS,
	DEFAULT_MAX_RUNNING,
	DEFAULT_SLEEP_THRESHOLD_S,
	MAX_FEED_INSTANCES,
	loadConfig,
} from "../src/types.ts";

describe("loadConfig", () => {
	it("returns defaults when env is empty", () => {
		assert.equal(MAX_FEED_INSTANCES, 32);
		assert.deepEqual(loadConfig({}), {
			autoBgMs: DEFAULT_AUTO_BG_MS,
			jobTimeoutMs: DEFAULT_JOB_TIMEOUT_MS,
			maxJobTimeoutMs: DEFAULT_MAX_JOB_TIMEOUT_MS,
			maxRunning: DEFAULT_MAX_RUNNING,
			maxFeeds: MAX_FEED_INSTANCES,
			sleepThresholdS: DEFAULT_SLEEP_THRESHOLD_S,
			maxUnattendedWakes: 0,
			onIdle: "wake",
			showHints: true,
		});
	});

	it("parses valid overrides and ignores invalid values", () => {
		const cfg = loadConfig({
			PI_POO_AUTO_BG_MS: "0",
			PI_POO_JOB_TIMEOUT_MS: "60000",
			PI_POO_MAX_JOB_TIMEOUT_MS: "-5",
			PI_POO_MAX_RUNNING: "abc",
			PI_POO_MAX_FEEDS: "12",
			PI_POO_SLEEP_THRESHOLD_S: "30",
			PI_POO_MAX_UNATTENDED_WAKES: "3",
			PI_POO_ON_IDLE: "hold",
			PI_POO_HINT: "0",
		}, undefined, { envPrefix: "PI_POO_" });
		assert.equal(cfg.autoBgMs, 0);
		assert.equal(cfg.jobTimeoutMs, 60_000);
		assert.equal(cfg.maxJobTimeoutMs, DEFAULT_MAX_JOB_TIMEOUT_MS);
		assert.equal(cfg.maxRunning, DEFAULT_MAX_RUNNING);
		assert.equal(cfg.maxFeeds, 12);
		assert.equal(cfg.sleepThresholdS, 30);
		assert.equal(cfg.maxUnattendedWakes, 3);
		assert.equal(cfg.onIdle, "hold");
		assert.equal(cfg.showHints, false);

		for (const bad of ["0", "-1", "1.5", "abc", ""]) {
			assert.equal(loadConfig({ PI_POO_MAX_FEEDS: bad }, undefined, { envPrefix: "PI_POO_" }).maxFeeds, MAX_FEED_INSTANCES);
		}
	});
});

describe("stripProgressNoise", () => {
	it("collapses bare CR progress frames while preserving CRLF newlines", () => {
		const input = "downloading 10%\rdownloading 50%\rdownloading 100%\r\ndone\r\n";
		assert.equal(stripProgressNoise(input), "downloading 100%\r\ndone\r\n");
	});

	it("leaves trailing bare CR from wiping out line content", () => {
		assert.equal(stripProgressNoise("step 1\rstep 2\r\nfinal\r"), "step 2\r\nfinal");
		assert.equal(stripProgressNoise("step 1\rstep 2\r\r"), "step 2");
		assert.equal(stripProgressNoise("\r\r"), "");
		assert.equal(stripProgressNoise("\rhello"), "hello");
	});

	it("returns text without CR unchanged", () => {
		const input = "alpha\nbeta\ngamma";
		assert.equal(stripProgressNoise(input), input);
	});

	it("collapses large CR-heavy lines without error", () => {
		const input = `${"p\r".repeat(100_000)}done`;
		assert.equal(stripProgressNoise(input), "done");
	});
});

describe("truncateHeadTail", () => {
	it("does not truncate content within line and byte limits", () => {
		const text = "a\nb\nc";
		assert.deepEqual(truncateHeadTail(text, { maxLines: 10, maxBytes: 100 }), {
			text,
			truncated: false,
			elidedLines: 0,
			elidedBytes: 0,
		});
	});

	it("keeps 1/3 head and 2/3 tail on line boundaries when exceeding line limit", () => {
		const lines = Array.from({ length: 30 }, (_, i) => `line-${i + 1}`);
		const res = truncateHeadTail(lines.join("\n"), { maxLines: 9, maxBytes: 10_000 });
		assert.equal(res.truncated, true);
		assert.equal(res.elidedLines, 21);
		assert.ok(res.elidedBytes > 0);
		assert.ok(res.text.startsWith("line-1\nline-2\nline-3\n"));
		assert.ok(res.text.endsWith("line-25\nline-26\nline-27\nline-28\nline-29\nline-30"));
		assert.match(res.text, /\.\.\. \[21 lines \/ \d+ bytes elided\] \.\.\./);
	});

	it("handles byte limit truncation with a single oversized UTF-8 line", () => {
		const text = "😀".repeat(80); // 320 bytes
		const res = truncateHeadTail(text, { maxLines: 10, maxBytes: 60 });
		assert.equal(res.truncated, true);
		assert.ok(res.elidedBytes > 0);
		// Must not emit replacement characters from split code points.
		assert.ok(!res.text.includes("\uFFFD"));
	});
});

describe("formatOutputWithSpill", () => {
	it("strips progress noise, combines stdout/stderr, and adds grep/sed hints on truncation", () => {
		const stdout = Array.from({ length: 40 }, (_, i) => `p${i}\rout-${i}`).join("\n");
		const res = formatOutputWithSpill(stdout, "warn-1\nwarn-2", "/tmp/job-1.log", {
			maxLines: 9,
			maxBytes: 10_000,
		});
		assert.equal(res.truncated, true);
		assert.ok(!res.text.includes("\r"));
		assert.ok(res.text.includes("[stderr]\nwarn-1\nwarn-2"));
		assert.ok(res.text.includes("Full output saved to: /tmp/job-1.log"));
		assert.ok(res.text.includes('grep -n <pattern> "/tmp/job-1.log"'));
		assert.ok(res.text.includes('sed -n \'<start>,<end>p\' "/tmp/job-1.log"'));
	});
});

describe("readBoundedTail", () => {
	it("reads bounded tail lines and bytes without breaking UTF-8", () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-poo-output-"));
		try {
			const file = join(dir, "job.log");
			const lines = Array.from({ length: 100 }, (_, i) => `row-${i} café`);
			writeFileSync(file, `${lines.join("\n")}\n`, "utf8");

			const tail = readBoundedTail(file, 80, 10);
			assert.equal(tail.truncated, true);
			assert.ok(tail.totalBytes > 80);
			assert.ok(tail.text.endsWith("row-99 café"));
			assert.ok(!tail.text.includes("\uFFFD"));
			assert.ok(Buffer.byteLength(tail.text, "utf8") <= 80);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("escapeXml & renderJobElement", () => {
	it("escapes XML metacharacters in attributes and body", () => {
		assert.equal(escapeXml(`a & b < c > d "e" 'f'`), "a &amp; b &lt; c &gt; d &quot;e&quot; &apos;f&apos;");
		const xml = renderJobElement({
			id: "j1",
			tool: "bash",
			outcome: "failed",
			exitCode: 2,
			elapsedMs: 1234.6,
			logPath: "/tmp/a&b.log",
			body: "error <boom> & 'bad'",
		});
		assert.equal(
			xml,
			'<job id="j1" tool="bash" outcome="failed" exit_code="2" elapsed_ms="1235" log="/tmp/a&amp;b.log">\nerror &lt;boom&gt; &amp; &apos;bad&apos;\n</job>',
		);
	});
});
