/**
 * Pi's settings sources: the `pooTools` block from user
 * `<agentDir>/settings.json` (`PI_CODING_AGENT_DIR` or `~/.pi/agent`), the
 * project `<cwd>/.pi/settings.json`, and `pi.getSettings()`. Core owns only
 * the parse and merge logic; this module is the pi adapter's source layer.
 */
import { readFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { parsePooToolsSettings, resolveConfig, type PooToolsConfig, type PooToolsSettings } from "@dougbots/poo-tools-core";

/** The env namespace pi's config layer reads (PI_POO_*). Core's default
 * namespace is the harness-neutral POO_TOOLS_; pi states its own explicitly. */
export const PI_ENV_PREFIX = "PI_POO_";

export interface ReadSettingsOptions {
	env?: Readonly<Record<string, string | undefined>>;
	cwd?: string;
	agentDir?: string;
}

export interface ResolvePiConfigOptions extends ReadSettingsOptions {
	env?: Readonly<Record<string, string | undefined>>;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stripBom(text: string): string {
	return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function expandTilde(path: string, home: string): string {
	if (path === "~") return home;
	if (path.startsWith("~/")) return join(home, path.slice(2));
	return path;
}

function safeHomedir(): string | undefined {
	try {
		return os.homedir() || undefined;
	} catch {
		return undefined;
	}
}

/** Resolve Pi's user agent config directory (`PI_CODING_AGENT_DIR` or `~/.pi/agent`). */
export function resolveAgentDir(env: Readonly<Record<string, string | undefined>> = process.env): string | undefined {
	const home = env.HOME || safeHomedir();
	const envDir = env.PI_CODING_AGENT_DIR;
	if (envDir && envDir.trim().length > 0) {
		const trimmed = envDir.trim();
		if (trimmed === "~" || trimmed.startsWith("~/")) {
			return home ? expandTilde(trimmed, home) : undefined;
		}
		return trimmed;
	}
	return home ? join(home, ".pi", "agent") : undefined;
}

function readPooToolsBlockFromFile(filePath: string): PooToolsSettings {
	try {
		const raw = readFileSync(filePath, "utf8");
		const parsed: unknown = JSON.parse(stripBom(raw));
		if (!isPlainObject(parsed)) return {};
		return parsePooToolsSettings(parsed.pooTools);
	} catch {
		return {};
	}
}

/**
 * Read and merge the `"pooTools"` block from user `<agentDir>/settings.json` and
 * optional project `<cwd>/.pi/settings.json`. Missing or malformed files and invalid
 * field values are ignored without throwing; invalid project fields preserve valid
 * user values. Precedence: project settings override user settings — including
 * security-relevant knobs (`sleepThresholdS`, job timeouts, `maxRunning`,
 * `maxFeeds`). Within the existing trust model this is safe: a cloned repo can
 * already run arbitrary bash, so letting its settings.json adjust knobs for the
 * session grants no new power, but readers should know a repo can tune these.
 */
export function readPooToolsSettings(options: ReadSettingsOptions = {}): PooToolsSettings {
	const env = options.env ?? process.env;
	const agentDir = options.agentDir ?? resolveAgentDir(env);
	const userSettings = agentDir ? readPooToolsBlockFromFile(join(agentDir, "settings.json")) : {};
	const projectSettings = options.cwd ? readPooToolsBlockFromFile(join(options.cwd, ".pi", "settings.json")) : {};
	return { ...userSettings, ...projectSettings };
}

/**
 * Read `settings.pooTools` via Pi's `ExtensionAPI.getSettings()` (matching how
 * `@dougbots/pi-rm-guard` reads `rmGuard`). Returns `found: false` when the API
 * is unavailable or throws (for example, during extension loading).
 */
export function readPiPooToolsSettings(pi: { getSettings?: () => unknown }): {
	found: boolean;
	settings?: PooToolsSettings;
} {
	if (typeof pi.getSettings !== "function") return { found: false };
	try {
		const raw = pi.getSettings();
		if (!isPlainObject(raw)) return { found: false };
		return { found: true, settings: parsePooToolsSettings(raw.pooTools) };
	} catch {
		return { found: false };
	}
}

/**
 * Files-only config resolution: env (`PI_POO_*`) over the merged settings
 * files, with the same sources and precedence as `resolvePiConfig`'s files
 * arm. Exists so construction-time callers get the composition in one place
 * without calling `pi.getSettings()` (which must wait for a live session).
 */
export function resolvePiFilesConfig(options: ResolvePiConfigOptions = {}): PooToolsConfig {
	return resolveConfig({ env: options.env ?? process.env, settings: readPooToolsSettings(options), envPrefix: PI_ENV_PREFIX });
}

/**
 * Pi's full config resolution with precedence:
 * `env` (`PI_POO_*`) > project `<cwd>/.pi/settings.json` > user
 * `<agentDir>/settings.json` > defaults, preferring `pi.getSettings()`'s
 * merged `settings.pooTools` over both files when available.
 */
export function resolvePiConfig(
	pi: { getSettings?: () => unknown },
	options: ResolvePiConfigOptions = {},
): PooToolsConfig {
	const viaApi = readPiPooToolsSettings(pi);
	if (viaApi.found) {
		return resolveConfig({ env: options.env ?? process.env, settings: viaApi.settings, envPrefix: PI_ENV_PREFIX });
	}
	return resolvePiFilesConfig(options);
}
