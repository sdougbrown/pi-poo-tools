import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { describe, it } from "node:test";
import { MAX_SCRIPT_NAME_LEN, ScriptStore, buildScriptCommand, shellQuote } from "../src/scripts-store.ts";

describe("ScriptStore validation and revisions", () => {
	it("rejects invalid script names and empty source", () => {
		const store = new ScriptStore();
		assert.equal(store.save({ name: "", source: "echo hi" }).ok, false);
		assert.equal(store.save({ name: "-bad", source: "echo hi" }).ok, false);
		assert.equal(store.save({ name: "has space", source: "echo hi" }).ok, false);
		assert.equal(store.save({ name: "a/b", source: "echo hi" }).ok, false);
		assert.equal(store.save({ name: "a".repeat(MAX_SCRIPT_NAME_LEN + 1), source: "echo hi" }).ok, false);
		assert.equal(store.save({ name: "ok", source: "   \n\t " }).ok, false);
	});

	it("saves, deduplicates identical revisions, bumps on changes, and keeps revision monotonic after remove", () => {
		let now = 1000;
		const store = new ScriptStore({ now: () => now });

		const s1 = store.save({ name: "check_ci.sh", source: "echo $1\n", description: "check CI" });
		assert.equal(s1.ok, true);
		assert.equal(s1.changed, true);
		assert.equal(s1.record.revision, 1);
		assert.equal(s1.record.engine, "bash");
		assert.equal(s1.record.sha256.length, 64);
		assert.equal(s1.record.createdAt, 1000);
		assert.equal(s1.record.updatedAt, 1000);

		now = 2000;
		const same = store.save({ name: "check_ci.sh", source: "echo $1\n", description: "check CI" });
		assert.equal(same.ok, true);
		assert.equal(same.changed, false);
		assert.equal(same.record.revision, 1);
		assert.equal(same.record.updatedAt, 1000);

		now = 3000;
		const updated = store.save({ name: "check_ci.sh", source: "echo updated:$1\n", description: "check CI" });
		assert.equal(updated.ok, true);
		assert.equal(updated.changed, true);
		assert.equal(updated.record.revision, 2);
		assert.equal(updated.record.createdAt, 1000);
		assert.equal(updated.record.updatedAt, 3000);

		const removed = store.remove("check_ci.sh");
		assert.equal(removed.ok, true);
		assert.equal(removed.record.revision, 2);
		assert.equal(store.inspect("check_ci.sh"), undefined);
		assert.equal(store.remove("check_ci.sh").ok, false);

		now = 4000;
		const recreated = store.save({ name: "check_ci.sh", source: "echo fresh\n" });
		assert.equal(recreated.ok, true);
		assert.equal(recreated.record.revision, 3);
		assert.equal(recreated.record.createdAt, 4000);
	});

	it("pins resolved snapshots independently of later edits or removals", () => {
		const store = new ScriptStore();
		store.save({ name: "watcher", source: "echo v1" });
		const pinned = store.resolve("watcher");
		assert.ok(pinned);
		assert.equal(pinned.revision, 1);
		assert.equal(pinned.source, "echo v1");

		store.save({ name: "watcher", source: "echo v2" });
		assert.equal(pinned.source, "echo v1");
		assert.equal(store.resolve("watcher")?.revision, 2);

		store.remove("watcher");
		assert.equal(store.resolve("watcher"), undefined);
		assert.equal(pinned.source, "echo v1");
	});

	it("round-trips state via exportState and importState while preserving revision tracking", () => {
		const src = new ScriptStore({ now: () => 500 });
		src.save({ name: "b", source: "echo b1" });
		src.save({ name: "a", source: "echo a1" });
		src.save({ name: "a", source: "echo a2", description: "second" });
		const exported = src.exportState();
		assert.deepEqual(exported.map((s) => s.name), ["a", "b"]);

		const restored = new ScriptStore({ now: () => 900 });
		restored.importState(exported);
		assert.equal(restored.inspect("a")?.revision, 2);
		assert.equal(restored.inspect("a")?.description, "second");
		assert.equal(restored.inspect("b")?.revision, 1);

		const next = restored.save({ name: "a", source: "echo a3" });
		assert.equal(next.ok, true);
		assert.equal(next.record.revision, 3);
	});

	it("ignores non-string description values during importState", () => {
		const store = new ScriptStore();
		store.importState([
			{ name: "s-null", engine: "bash", source: "echo 1", description: null as unknown as string, revision: 1, sha256: "", createdAt: 1, updatedAt: 1 },
			{ name: "s-num", engine: "bash", source: "echo 2", description: 123 as unknown as string, revision: 1, sha256: "", createdAt: 1, updatedAt: 1 },
		]);
		assert.equal(store.inspect("s-null")?.description, undefined);
		assert.equal(store.inspect("s-num")?.description, undefined);
	});
});

describe("buildScriptCommand and shellQuote", () => {
	it("passes hostile positional arguments safely and preserves stdin", () => {
		assert.equal(shellQuote("it's"), "'it'\\''s'");
		const store = new ScriptStore();
		store.save({
			name: "echo-args",
			source: 'printf "0=%s\\n1=%s\\n2=%s\\n3=%s\\nstdin=%s\\n" "$0" "$1" "$2" "$3" "$(cat)"',
		});
		const resolved = store.resolve("echo-args")!;
		const hostile = [
			"$(echo INJECTED)",
			"it's \"quoted\" `ticks` $HOME *",
			"line1\nline2",
		];
		const { command } = buildScriptCommand(resolved, hostile);
		const output = execFileSync("bash", ["-c", command], {
			encoding: "utf8",
			input: "payload-from-stdin",
		});

		assert.equal(
			output,
			"0=echo-args\n1=$(echo INJECTED)\n2=it's \"quoted\" `ticks` $HOME *\n3=line1\nline2\nstdin=payload-from-stdin\n",
		);
	});

	it("adds -- after bash -c so source starting with - is not parsed as an option", () => {
		const { command } = buildScriptCommand({
			name: "echo OK",
			engine: "bash",
			source: "-x",
			revision: 1,
			sha256: "abc",
		});
		assert.ok(command.startsWith("bash -c -- "), `expected -- after -c, got: ${command}`);
		assert.throws(
			() => execFileSync("bash", ["-c", command], { encoding: "utf8", stdio: "pipe" }),
			(err: { status?: number }) => err.status === 127,
		);
	});
});
