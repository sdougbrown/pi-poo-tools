import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { loadConfig, parsePooToolsSettings, type PooToolsConfig, type PooToolsSettings } from "./types.ts";

export interface ResolveConfigOptions {
	env?: Readonly<Record<string, string | undefined>>;
	cwd?: string;
	agentDir?: string;
	/** Pre-loaded `pooTools` block (e.g. from `pi.getSettings()?.pooTools`). */
	settings?: unknown;
	/** Explicitly enable or disable reading `settings.json` files from disk. */
	readFiles?: boolean;
}

export interface ReadSettingsOptions {
	env?: Readonly<Record<string, string | undefined>>;
	cwd?: string;
	agentDir?: string;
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

/** Resolve Pi's user agent config directory (`PI_CODING_AGENT_DIR` or `~/.pi/agent`). */
export function resolveAgentDir(env: Readonly<Record<string, string | undefined>> = process.env): string {
	const home = env.HOME || homedir();
	const envDir = env.PI_CODING_AGENT_DIR;
	if (envDir && envDir.trim().length > 0) {
		return expandTilde(envDir.trim(), home);
	}
	return join(home, ".pi", "agent");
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
 * user values.
 */
export function readPooToolsSettings(options: ReadSettingsOptions = {}): PooToolsSettings {
	const env = options.env ?? process.env;
	const agentDir = options.agentDir ?? resolveAgentDir(env);
	const userSettings = readPooToolsBlockFromFile(join(agentDir, "settings.json"));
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
 * Resolve full `PooToolsConfig` with precedence:
 * `env` (`PI_POO_*`) > project `<cwd>/.pi/settings.json` > user `<agentDir>/settings.json` > defaults.
 *
 * When `options.settings` is provided and `options.readFiles` is not `true`, disk files
 * are skipped so callers and tests stay isolated from real user settings.
 */
export function resolveConfig(options: ResolveConfigOptions = {}): PooToolsConfig {
	const env = options.env ?? process.env;
	const shouldReadFiles = options.readFiles ?? options.settings === undefined;
	const fileSettings = shouldReadFiles
		? readPooToolsSettings({ env, cwd: options.cwd, agentDir: options.agentDir })
		: {};
	const explicitSettings = options.settings !== undefined ? parsePooToolsSettings(options.settings) : {};
	return loadConfig(env, { ...fileSettings, ...explicitSettings });
}
