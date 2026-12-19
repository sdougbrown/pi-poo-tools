# `@dougbots/pi-poo-tools`

Event-driven async jobs, session services, feeds, saved bash scripts, and `oppi` execution hygiene for [Pi](https://pi.dev) (1.4.0+). Built directly on [`@dougbots/agent-feeds-core`](https://www.npmjs.com/package/@dougbots/agent-feeds-core).

## Install

```bash
pi install npm:@dougbots/pi-poo-tools
```

Or try it locally for one session:

```bash
pi -e ./src/index.ts
```

> **Replaces `pi-bg-bash`:** Both extensions override Pi's built-in `bash` tool and register `/bg` and `ctrl+shift+b`. Remove `pi-bg-bash` before installing `@dougbots/pi-poo-tools`.

## Tools

| Tool | Purpose |
|---|---|
| `bash` | Runs shell commands or saved scripts (`saved`). Foreground calls auto-promote to background jobs after `PI_POO_AUTO_BG_MS` (default `120s`). Supports `background: true`, trailing `&`, and session services (`nohup ... &` / `setsid ... &`). Uses `oppi` `SIGINT`-group → `SIGKILL` teardown, file-backed stdio, `\r` progress-bar stripping, and 1/3-head + 2/3-tail truncation with `grep -n` / `sed -n` spill pointers. |
| `jobs` | Unified management across bounded jobs, services, and feeds: `action: "list" \| "inspect" \| "cancel" \| "detach"`. Bounded live-job polls are guarded against unchanged repeat calls; services and ended jobs are exempt. |
| `subscribe_feed` | Subscribes to configured `@dougbots/agent-feeds-core` manifest feeds, the built-in `timer` feed (`scope: { schedule: "10m" }`, Go duration or 5-field cron), or ad-hoc JSON-lines bash feeds (`command` or `saved`). Supports `once: true` and `until_job: "j1"`. |
| `scripts` | Manages named, versioned bash scripts in the session (`list`, `save`, `inspect`, `remove`). Launches from `bash` or `subscribe_feed` pin the resolved revision. Persisted across session resume via `pi.appendEntry`. |

There is no `feeds_check` tool — `on_idle: "hold"` feeds coalesce automatically into the next idle wake or user turn via `before_agent_start`.

## Commands & shortcuts

- **`/bg`** and **`ctrl+shift+b`**: promote running foreground `bash` command(s) to background jobs in place without restarting them.
- **Footer status (`poo`)**: displays active counts (`poo: 2 jobs · 1 svc · 1 feed`) and clears when idle.

## Guardrails & Coaching

- **Sleep / no-op guard**: while bounded jobs are running, `tool_call` blocks leading foreground `sleep >= PI_POO_SLEEP_THRESHOLD_S` (default `15s`) and standalone no-ops (`true`, `:`, literal `echo`/`printf`), coaching the model to end its turn or subscribe to a `timer` check-in.
- **Repeated-poll guard**: consecutive unchanged `jobs(action="list")` or bounded live `jobs(action="inspect")` calls are refused until another tool call or turn boundary occurs.
- **Coalesced event delivery**: job completions and feed events flow through one ordered queue with `steer` / `followUp` delivery, settling deferral, and `on_idle` hold/wake semantics.

## Configuration

| Env var | Default | Description |
|---|---|---|
| `PI_POO_AUTO_BG_MS` | `120000` | Auto-promote foreground `bash` after ms (`0` disables) |
| `PI_POO_JOB_TIMEOUT_MS` | `1800000` | Default bounded job timeout in ms (`30m`) |
| `PI_POO_MAX_JOB_TIMEOUT_MS` | `14400000` | Max requested timeout in ms (`4h`) |
| `PI_POO_MAX_RUNNING` | `64` | Maximum concurrent running jobs |
| `PI_POO_SLEEP_THRESHOLD_S` | `15` | Leading `sleep` block threshold in seconds (`0` disables) |
| `PI_POO_MAX_UNATTENDED_WAKES` | `0` | Cap on consecutive idle wakes (`0` = unlimited) |
| `PI_POO_ON_IDLE` | `wake` | Default idle delivery mode (`wake` \| `hold`) |
| `PI_POO_HINT` | *(enabled)* | Set to `0` to hide the `ctrl+shift+b` / `/bg` hint widget |

## Development

```bash
npm run typecheck   # tsc --noEmit (zero-build Node 22 native TS)
npm test            # node --test test/*.test.ts
```

Note: `src/agent-feeds-core.d.ts` carries temporary ambient declarations for `@dougbots/agent-feeds-core@0.4.0` because its published tarball ships `dist/index-CVt21cif.d.ts` instead of `dist/index.d.ts`.
