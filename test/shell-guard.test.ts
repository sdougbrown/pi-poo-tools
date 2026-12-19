import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { checkSleepOrNoop, classifyBashLaunch } from "../src/shell-guard.ts";

describe("checkSleepOrNoop", () => {
	it("blocks leading sleeps at or above threshold across units and chained commands", () => {
		for (const cmd of [
			"sleep 15",
			"sleep 60",
			"sleep 1m",
			"sleep 0.5m",
			"sleep 2h",
			"sleep 1d",
			"sleep 10 10",
			"sleep 1m 30s",
			"sleep 60; echo done",
			"sleep 60 && gh pr checks 12",
			"sleep 60 &",
			"/bin/sleep 30",
			"FOO=bar sleep 20",
		]) {
			const res = checkSleepOrNoop(cmd);
			assert.equal(res.blocked, true, `expected blocked for: ${cmd}`);
			assert.equal(res.kind, "sleep", `expected sleep for: ${cmd}`);
		}
	});

	it("allows short sleeps, disabled threshold, loops, pipelines, subshells, and non-leading sleeps", () => {
		assert.equal(checkSleepOrNoop("sleep 5").blocked, false);
		assert.equal(checkSleepOrNoop("sleep 14.9").blocked, false);
		assert.equal(checkSleepOrNoop("sleep 60", 0).blocked, false);
		assert.equal(checkSleepOrNoop("sleep 20", 30).blocked, false);
		assert.equal(checkSleepOrNoop("sleep infinity").blocked, false);
		assert.equal(checkSleepOrNoop("for i in 1 2; do sleep 20; done").blocked, false);
		assert.equal(checkSleepOrNoop("while true; do sleep 30; done").blocked, false);
		assert.equal(checkSleepOrNoop("until false; do sleep 30; done").blocked, false);
		assert.equal(checkSleepOrNoop("sleep 30 | cat").blocked, false);
		assert.equal(checkSleepOrNoop("echo hi | sleep 30").blocked, false);
		assert.equal(checkSleepOrNoop("(sleep 30)").blocked, false);
		assert.equal(checkSleepOrNoop("echo starting && sleep 30").blocked, false);
	});

	it("blocks standalone no-ops", () => {
		for (const cmd of ["true", ":", "echo waiting", 'echo "still waiting"', 'printf "ok\\n"', "echo 'price: $5'", 'echo "$ "', 'echo "\\$HOME"', "echo \\$HOME", "FOO=bar echo hi"]) {
			const res = checkSleepOrNoop(cmd);
			assert.equal(res.blocked, true, `expected blocked for: ${cmd}`);
			assert.equal(res.kind, "noop", `expected noop for: ${cmd}`);
		}
	});

	it("allows echo/printf with redirects, pipes, command substitutions, variable expansions, globs, or follow-up commands", () => {
		for (const cmd of [
			"echo hi > out.txt",
			"echo hi < in.txt",
			"echo hi 2>&1",
			"echo hi | cat",
			"echo $(date)",
			'echo "$(date)"',
			"echo `date`",
			'echo "$PATH"',
			"echo $HOME",
			'printf "%s\\n" "$VAR"',
			'echo "$?"',
			'echo "${FOO}"',
			"echo *.ts",
			"echo foo?",
			"echo [a-z]",
			"echo starting && npm test",
			"true; ls",
			"FOO=bar",
			"",
			"# just a comment",
		]) {
			assert.equal(checkSleepOrNoop(cmd).blocked, false, `expected allowed for: ${cmd}`);
		}
	});
});

describe("classifyBashLaunch", () => {
	it("detects trailing unquoted & on simple commands, pipelines, and && chains", () => {
		assert.deepEqual(classifyBashLaunch("npm test &"), {
			kind: "background",
			command: "npm test",
			originalCommand: "npm test &",
			autoDetected: true,
		});
		assert.deepEqual(classifyBashLaunch("npm run build | tee build.log &"), {
			kind: "background",
			command: "npm run build | tee build.log",
			originalCommand: "npm run build | tee build.log &",
			autoDetected: true,
		});
		assert.deepEqual(classifyBashLaunch("cd app && npm run dev &"), {
			kind: "background",
			command: "cd app && npm run dev",
			originalCommand: "cd app && npm run dev &",
			autoDetected: true,
		});
	});

	it("does not misclassify quoted &, redirections, &&, |&, comments, or trailing semicolons", () => {
		for (const cmd of [
			'echo "foo &"',
			"echo 'foo &'",
			"npm test 2>&1",
			"npm test >&2",
			"a && b",
			"a |& b",
			"cmd &> out.log",
			"cmd # comment &",
			"cmd;",
			'echo "unclosed &',
			"(cmd &",
		]) {
			const res = classifyBashLaunch(cmd);
			assert.equal(res.kind, "foreground", `expected foreground for: ${cmd}`);
			assert.equal(res.autoDetected, false, `expected autoDetected=false for: ${cmd}`);
			assert.equal(res.command, cmd);
		}
	});

	it("detects top-level nohup/setsid ... & as service launches", () => {
		const nohup = classifyBashLaunch("nohup npm start >app.log 2>&1 &");
		assert.equal(nohup.kind, "service");
		assert.equal(nohup.autoDetected, true);
		assert.equal(nohup.command, "npm start >app.log 2>&1");

		const setsid = classifyBashLaunch("setsid python3 -m http.server 8000 &");
		assert.equal(setsid.kind, "service");
		assert.equal(setsid.autoDetected, true);
		assert.equal(setsid.command, "python3 -m http.server 8000");

		const setsidFlag = classifyBashLaunch("setsid -f myserver &");
		assert.equal(setsidFlag.kind, "service");
		assert.equal(setsidFlag.autoDetected, true);
		assert.equal(setsidFlag.command, "setsid -f myserver");

		const envNohup = classifyBashLaunch("PORT=3000 nohup node server.js &");
		assert.equal(envNohup.kind, "service");
		assert.equal(envNohup.autoDetected, true);
		assert.equal(envNohup.command, "PORT=3000 node server.js");

		const nohupDash = classifyBashLaunch("nohup -- myserver &");
		assert.equal(nohupDash.kind, "service");
		assert.equal(nohupDash.autoDetected, true);
		assert.equal(nohupDash.command, "nohup -- myserver");

		const quotedCmdSub = classifyBashLaunch('echo $(echo ")") &');
		assert.equal(quotedCmdSub.kind, "background");
		assert.equal(quotedCmdSub.autoDetected, true);
		assert.equal(quotedCmdSub.command, 'echo $(echo ")")');

		assert.equal(classifyBashLaunch("nohup npm start").kind, "foreground");
		assert.equal(classifyBashLaunch("echo hi && nohup srv &").kind, "background");
	});
});
