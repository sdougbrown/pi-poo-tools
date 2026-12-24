# `@dougbots/pi-poo-tools`

Brings [poo](https://gopoo.dev)'s event-driven async jobs, session services, feeds, saved bash scripts, and `oppi` execution hygiene to [Pi](https://pi.dev) (1.4.0+). Built directly on [`@dougbots/agent-feeds-core`](https://www.npmjs.com/package/@dougbots/agent-feeds-core).

## Install

```bash
pi install npm:@dougbots/pi-poo-tools
```

Or try it locally for one session:

```bash
pi -e ./packages/pi/src/index.ts
```

> **Replaces `pi-bg-bash`:** Both extensions override Pi's built-in `bash` tool and register `/bg` and `ctrl+shift+b`. Remove `pi-bg-bash` before installing `@dougbots/pi-poo-tools`.

## Tools

| Tool | Purpose |
|---|---|
| `bash` | Runs shell commands or saved scripts (`saved`). Foreground calls auto-promote to background jobs after `pooTools.autoBgMs` / `PI_POO_AUTO_BG_MS` (default `120s`). Supports `background: true`, trailing `&`, and session services (`nohup ... &` / `setsid ... &`). Uses `oppi` `SIGINT`-group → `SIGKILL` teardown, file-backed stdio, `\r` progress-bar stripping, and 1/3-head + 2/3-tail truncation with `grep -n` / `sed -n` spill pointers. |
| `jobs` | Unified management across bounded jobs, services, and feeds: `action: "list" \| "inspect" \| "cancel" \| "detach"`. Bounded live-job polls are guarded against unchanged repeat calls; services and ended jobs are exempt. |
| `feeds` | Unified feed tool (`action: "list" \| "inspect" \| "subscribe" \| "cancel"`, defaults to `"list"`). `list` shows active/recent feeds plus available optional manifest feeds (with scope fields & descriptions) and built-in `timer (scope: schedule)`. `subscribe` connects configured feeds, built-in `timer` (`scope: { schedule: "10m" }`, Go duration or 5-field cron), or ad-hoc JSON-lines bash feeds (`command` or `saved`, optional `args`/`input`), with `once: true` and `until_job: "j1"`. `inspect` shows status, counters, `last error`, and detail (exempt from repeat-poll refusal). `cancel` stops an active subscription by `id`. |
| `scripts` | Manages named, versioned bash scripts in the session (`list`, `save`, `inspect`, `remove`). Launches from `bash` or `feeds` pin the resolved revision. Persisted across session resume via `pi.appendEntry`. |

There is no `feeds_check` tool — `on_idle: "hold"` feeds coalesce automatically into the next idle wake or user turn via `before_agent_start`.

## Commands & shortcuts

- **`/bg`** and **`ctrl+shift+b`**: promote running foreground `bash` command(s) to background jobs in place without restarting them.
- **Footer status (`poo`)**: displays active counts (`poo: 2 jobs · 1 svc · 1 feed`) and clears when idle.

## Guardrails & Coaching

- **Sleep / no-op guard**: while bounded jobs are running, `tool_call` blocks leading foreground `sleep >= pooTools.sleepThresholdS` / `PI_POO_SLEEP_THRESHOLD_S` (default `15s`) and standalone no-ops (`true`, `:`, literal `echo`/`printf`), coaching the model to end its turn or subscribe to a `timer` check-in.
- **Repeated-poll guard**: consecutive unchanged `jobs(action="list")` or bounded live `jobs(action="inspect")` calls are refused until another tool call or turn boundary occurs. `feeds(action="list")` and `feeds(action="inspect")` are exempt and never drain events.
- **Coalesced event delivery**: job completions and feed events flow through one ordered queue with `steer` / `followUp` delivery, settling deferral, and `on_idle` hold/wake semantics.

## Configuration

Configure under `"pooTools"` in Pi's `settings.json` (user `~/.pi/agent/settings.json`, or `PI_CODING_AGENT_DIR/settings.json`, and project `<cwd>/.pi/settings.json`):

```json
{
  "pooTools": {
    "autoBgMs": 120000,
    "jobTimeoutMs": 1800000,
    "maxJobTimeoutMs": 14400000,
    "maxRunning": 64,
    "maxFeeds": 32,
    "sleepThresholdS": 15,
    "maxUnattendedWakes": 0,
    "onIdle": "wake",
    "showHints": true
  }
}
```

Precedence: `PI_POO_*` env vars > project `<cwd>/.pi/settings.json` > user `~/.pi/agent/settings.json` > defaults. Missing or malformed files and invalid fields are ignored and fall back to the next lower layer. When `pi.getSettings()` is available (Pi 1.4+), `@dougbots/pi-poo-tools` reads Pi's merged `settings.pooTools` on `session_start`, matching `@dougbots/pi-rm-guard`.

| Setting (`pooTools.*`) | Env var | Default | Description |
|---|---|---|---|
| `autoBgMs` | `PI_POO_AUTO_BG_MS` | `120000` | Auto-promote foreground `bash` after ms (`0` disables) |
| `jobTimeoutMs` | `PI_POO_JOB_TIMEOUT_MS` | `1800000` | Default bounded job timeout in ms (`30m`) |
| `maxJobTimeoutMs` | `PI_POO_MAX_JOB_TIMEOUT_MS` | `14400000` | Max requested timeout in ms (`4h`) |
| `maxRunning` | `PI_POO_MAX_RUNNING` | `64` | Maximum concurrent running jobs (integer ≥ `1`) |
| `maxFeeds` | `PI_POO_MAX_FEEDS` | `32` | Maximum concurrent active subscribed feeds (configured, timer, and ad-hoc; integer ≥ `1`) |
| `sleepThresholdS` | `PI_POO_SLEEP_THRESHOLD_S` | `15` | Leading `sleep` block threshold in seconds (`0` disables) |
| `maxUnattendedWakes` | `PI_POO_MAX_UNATTENDED_WAKES` | `0` | Cap on consecutive idle wakes (`0` = unlimited) |
| `onIdle` | `PI_POO_ON_IDLE` | `wake` | Default idle delivery mode (`wake` \| `hold`) |
| `showHints` | `PI_POO_HINT` | `true` | Show the `ctrl+shift+b` / `/bg` hint widget (`PI_POO_HINT=0`/`false` hides, `1`/`true` forces on, unset falls through to `settings.json`) |

## Footer / theme integration

Active counts are published under the extension status key `"poo"` in the format:

```text
poo: N job(s) · M svc · K feed(s)
```

Zero-count segments are omitted, and the status is cleared (`undefined`) when all three counts are zero.

To render custom badges in a Pi footer (`ctx.ui.setFooter`), read `footerData.getExtensionStatuses().get("poo")`, split bounded jobs (``), services (`󰒋`), and active feeds (``), and filter `"poo"` out of any raw extension status list:

```ts
function parsePooBadges(status: string | undefined): string[] {
	if (!status) return [];
	const jobs = Number(status.match(/\b(\d+)\s+jobs?\b/)?.[1] ?? 0);
	const svc = Number(status.match(/\b(\d+)\s+svc\b/)?.[1] ?? 0);
	const feeds = Number(status.match(/\b(\d+)\s+feeds?\b/)?.[1] ?? 0);
	const badges: string[] = [];
	if (jobs > 0) badges.push(` ${jobs}`);
	if (svc > 0) badges.push(`󰒋 ${svc}`);
	if (feeds > 0) badges.push(` ${feeds}`);
	return badges;
}

ctx.ui.setFooter((_tui, _theme, footerData) => ({
	dispose() {},
	invalidate() {},
	render(_width: number): string[] {
		const extensionStatuses = footerData.getExtensionStatuses();
		const badges = parsePooBadges(extensionStatuses.get("poo"));
		const otherStatuses = Array.from(extensionStatuses.entries())
			.filter(([key]) => key !== "poo")
			.map(([, value]) => value.replace(/[\r\n\t]/g, " ").replace(/ +/g, " ").trim())
			.filter(Boolean);
		const lines: string[] = [];
		if (badges.length > 0) lines.push(badges.join(" "));
		if (otherStatuses.length > 0) lines.push(otherStatuses.join(" "));
		return lines;
	},
}));
```

## Development

The package lives in the [poo-tools](https://github.com/sdougbrown/poo-tools) monorepo (`packages/pi`), with the harness-agnostic engine in `@dougbots/poo-tools-core` (`packages/core`).

```bash
npm install            # at the monorepo root, links the workspace
npm run check          # builds core dist, then typecheck + tests for every package
```
