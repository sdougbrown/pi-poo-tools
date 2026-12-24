import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { OUTPUT_MAX_BYTES, OUTPUT_MAX_LINES, TAIL_MAX_BYTES, TAIL_MAX_LINES, type JobOutcome } from "./types.ts";

const DEFAULT_HEAD_RATIO = 1 / 3;

/**
 * One duration formatter for the whole package — coaching prose, job
 * listings, and feed status lines render the same elapsed time the same
 * way ("2m30s", "27m", "1h5m", "2.5s", "500ms").
 */
export function formatDuration(ms: number): string {
	if (!Number.isFinite(ms) || ms <= 0) return "0ms";
	if (ms < 1000) return `${Math.round(ms)}ms`;
	const totalSeconds = ms / 1000;
	if (totalSeconds < 60) {
		return Number.isInteger(totalSeconds) ? `${totalSeconds}s` : `${totalSeconds.toFixed(1)}s`;
	}
	const wholeSeconds = Math.round(totalSeconds);
	const hours = Math.floor(wholeSeconds / 3600);
	const minutes = Math.floor((wholeSeconds % 3600) / 60);
	const seconds = wholeSeconds % 60;
	const parts: string[] = [];
	if (hours > 0) parts.push(`${hours}h`);
	if (minutes > 0) parts.push(`${minutes}m`);
	if (seconds > 0) parts.push(`${seconds}s`);
	return parts.join("");
}

function collapseCrFrames(line: string): string {
	if (!line.includes("\r")) return line;
	let end = line.length;
	while (end > 0) {
		const idx = line.lastIndexOf("\r", end - 1);
		if (idx === -1) return line.slice(0, end);
		if (idx + 1 < end) return line.slice(idx + 1, end);
		end = idx;
	}
	return "";
}

/** Collapse bare `\r`-delimited progress-bar frames while preserving `\r\n` newlines. */
export function stripProgressNoise(text: string): string {
	if (!text.includes("\r")) return text;
	const out: string[] = [];
	let start = 0;
	for (let i = 0; i < text.length; i++) {
		if (text[i] === "\n") {
			const hasCrLf = i > start && text[i - 1] === "\r";
			const rawLine = hasCrLf ? text.slice(start, i - 1) : text.slice(start, i);
			out.push(collapseCrFrames(rawLine));
			out.push(hasCrLf ? "\r\n" : "\n");
			start = i + 1;
		}
	}
	if (start < text.length) {
		out.push(collapseCrFrames(text.slice(start)));
	}
	return out.join("");
}

/** Drop up to 3 leading UTF-8 continuation bytes so slicing does not split a code point. */
function skipLeadingContinuations(buffer: Buffer): Buffer {
	let start = 0;
	while (start < buffer.length && start < 3 && ((buffer[start] ?? 0) & 0xc0) === 0x80) {
		start++;
	}
	return buffer.subarray(start);
}

/** Trim trailing bytes so slicing does not end inside an incomplete UTF-8 code point. */
function trimTrailingIncompleteUtf8(buffer: Buffer): Buffer {
	let end = buffer.length;
	while (end > 0) {
		const byte = buffer[end - 1] ?? 0;
		if ((byte & 0x80) === 0) return buffer.subarray(0, end);
		// Walk back to the start byte of the trailing sequence.
		let lead = end - 1;
		while (lead > 0 && ((buffer[lead] ?? 0) & 0xc0) === 0x80) {
			lead--;
		}
		const leadByte = buffer[lead] ?? 0;
		let expected = 1;
		if ((leadByte & 0xe0) === 0xc0) expected = 2;
		else if ((leadByte & 0xf0) === 0xe0) expected = 3;
		else if ((leadByte & 0xf8) === 0xf0) expected = 4;
		if (end - lead >= expected) return buffer.subarray(0, end);
		end = lead;
	}
	return buffer.subarray(0, end);
}

export interface TruncateOptions {
	maxLines?: number;
	maxBytes?: number;
	headRatio?: number;
}

export interface TruncateResult {
	text: string;
	truncated: boolean;
	elidedLines: number;
	elidedBytes: number;
}

/**
 * Truncate long output keeping 1/3 head + 2/3 tail on line boundaries (oppi convention).
 * Falls back to UTF-8-safe byte slicing if a single line alone exceeds `maxBytes`.
 */
export function truncateHeadTail(text: string, opts?: TruncateOptions): TruncateResult {
	const maxLines = Math.max(1, opts?.maxLines ?? OUTPUT_MAX_LINES);
	const maxBytes = Math.max(1, opts?.maxBytes ?? OUTPUT_MAX_BYTES);
	const rawRatio = opts?.headRatio ?? DEFAULT_HEAD_RATIO;
	const headRatio = Number.isFinite(rawRatio) ? Math.min(Math.max(rawRatio, 0), 1) : DEFAULT_HEAD_RATIO;

	const totalBytes = Buffer.byteLength(text, "utf8");
	const lines = text.split("\n");
	if (lines.length <= maxLines && totalBytes <= maxBytes) {
		return { text, truncated: false, elidedLines: 0, elidedBytes: 0 };
	}

	const headLineBudget = maxLines === 1 ? 0 : Math.max(0, Math.floor(maxLines * headRatio));
	const tailLineBudget = maxLines - headLineBudget;
	const headByteBudget = Math.floor(maxBytes * headRatio);
	const tailByteBudget = maxBytes - headByteBudget;

	const headLines: string[] = [];
	let headBytes = 0;
	for (let i = 0; i < lines.length && headLines.length < headLineBudget; i++) {
		const line = lines[i] ?? "";
		const cost = Buffer.byteLength(line, "utf8") + (headLines.length > 0 ? 1 : 0);
		if (headBytes + cost > headByteBudget) break;
		headLines.push(line);
		headBytes += cost;
	}

	const tailLines: string[] = [];
	let tailBytes = 0;
	for (let i = lines.length - 1; i >= headLines.length && tailLines.length < tailLineBudget; i--) {
		const line = lines[i] ?? "";
		const cost = Buffer.byteLength(line, "utf8") + (tailLines.length > 0 ? 1 : 0);
		if (tailBytes + cost > tailByteBudget) break;
		tailLines.push(line);
		tailBytes += cost;
	}
	tailLines.reverse();

	// Single huge line (or boundary lines) exceeded byte budgets on both ends.
	if (headLines.length === 0 && tailLines.length === 0) {
		const buf = Buffer.from(text, "utf8");
		const headSlice = trimTrailingIncompleteUtf8(buf.subarray(0, headByteBudget)).toString("utf8");
		const tailSlice = skipLeadingContinuations(buf.subarray(buf.length - tailByteBudget)).toString("utf8");
		const keptBytes = Buffer.byteLength(headSlice, "utf8") + Buffer.byteLength(tailSlice, "utf8");
		const elidedBytes = Math.max(0, totalBytes - keptBytes);
		const elidedLines = Math.max(0, lines.length - 1);
		const marker = `\n... [${elidedLines} lines / ${elidedBytes} bytes elided] ...\n`;
		return {
			text: `${headSlice}${marker}${tailSlice}`,
			truncated: true,
			elidedLines,
			elidedBytes,
		};
	}

	const elidedStart = headLines.length;
	const elidedEnd = lines.length - tailLines.length;
	const elidedLines = elidedEnd - elidedStart;
	if (elidedLines <= 0) {
		return { text, truncated: false, elidedLines: 0, elidedBytes: 0 };
	}

	const elidedBytes = Buffer.byteLength(lines.slice(elidedStart, elidedEnd).join("\n"), "utf8");
	const marker = `... [${elidedLines} lines / ${elidedBytes} bytes elided] ...`;
	const parts: string[] = [];
	if (headLines.length > 0) parts.push(headLines.join("\n"));
	parts.push(marker);
	if (tailLines.length > 0) parts.push(tailLines.join("\n"));

	return {
		text: parts.join("\n"),
		truncated: true,
		elidedLines,
		elidedBytes,
	};
}

/** Combine stdout/stderr after stripping progress noise, truncate head/tail, and append spill pointers. */
export function formatOutputWithSpill(
	stdout: string,
	stderr: string,
	spillPath: string | undefined,
	opts?: TruncateOptions,
): TruncateResult {
	const cleanOut = stripProgressNoise(stdout);
	const cleanErr = stripProgressNoise(stderr);
	let combined: string;
	if (cleanOut.length > 0 && cleanErr.length > 0) {
		const sep = cleanOut.endsWith("\n") ? "" : "\n";
		combined = `${cleanOut}${sep}[stderr]\n${cleanErr}`;
	} else if (cleanErr.length > 0) {
		combined = `[stderr]\n${cleanErr}`;
	} else {
		combined = cleanOut;
	}

	const result = truncateHeadTail(combined, opts);
	if (!result.truncated || spillPath === undefined || spillPath.length === 0) {
		return result;
	}

	const quoted = JSON.stringify(spillPath);
	const pointer = `\nFull output saved to: ${spillPath}\nInspect with: grep -n <pattern> ${quoted} or sed -n '<start>,<end>p' ${quoted}`;
	return {
		...result,
		text: `${result.text}${pointer}`,
	};
}

export interface BoundedTailResult {
	text: string;
	totalBytes: number;
	truncated: boolean;
	lines: number;
}

/** Read at most `maxBytes` and `maxLines` from the end of `filePath` without loading the full file. */
export function readBoundedTail(
	filePath: string,
	maxBytes = TAIL_MAX_BYTES,
	maxLines = TAIL_MAX_LINES,
): BoundedTailResult {
	const fd = openSync(filePath, "r");
	try {
		const totalBytes = fstatSync(fd).size;
		if (totalBytes === 0) {
			return { text: "", totalBytes: 0, truncated: false, lines: 0 };
		}

		// Read a modest window beyond maxBytes so stripping `\r` noise doesn't starve the tail.
		const windowSize = Math.min(totalBytes, Math.max(maxBytes * 2, 64 * 1024));
		const startPos = totalBytes - windowSize;
		const buffer = Buffer.allocUnsafe(windowSize);
		let offset = 0;
		while (offset < windowSize) {
			const read = readSync(fd, buffer, offset, windowSize - offset, startPos + offset);
			if (read === 0) break;
			offset += read;
		}
		const slice = buffer.subarray(0, offset);
		const safeSlice = startPos > 0 ? skipLeadingContinuations(slice) : slice;
		const cleaned = stripProgressNoise(safeSlice.toString("utf8")).replace(/\r?\n$/, "");
		const allLines = cleaned.length === 0 ? [] : cleaned.split(/\r?\n/);

		let truncated = startPos > 0 || allLines.length > maxLines;
		let tailText = allLines.slice(-maxLines).join("\n");
		const tailBuf = Buffer.from(tailText, "utf8");
		if (tailBuf.length > maxBytes) {
			truncated = true;
			tailText = skipLeadingContinuations(tailBuf.subarray(tailBuf.length - maxBytes)).toString("utf8");
		}
		const lineCount = tailText.length === 0 ? 0 : tailText.split("\n").length;
		return {
			text: tailText,
			totalBytes,
			truncated,
			lines: lineCount,
		};
	} finally {
		closeSync(fd);
	}
}

export function escapeXml(value: string): string {
	return value
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;")
		.replaceAll("'", "&apos;");
}

/** Decode standard XML named and numeric entities in a single pass (no double-unescaping). */
export function unescapeXml(value: string): string {
	if (!value.includes("&")) return value;
	return value.replaceAll(/&(?:#(\d+)|#x([0-9a-fA-F]+)|amp|lt|gt|quot|apos);/g, (match, dec?: string, hex?: string) => {
		if (dec !== undefined) {
			const code = Number.parseInt(dec, 10);
			return Number.isInteger(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
		}
		if (hex !== undefined) {
			const code = Number.parseInt(hex, 16);
			return Number.isInteger(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
		}
		switch (match) {
			case "&lt;":
				return "<";
			case "&gt;":
				return ">";
			case "&quot;":
				return '"';
			case "&apos;":
				return "'";
			case "&amp;":
				return "&";
			default:
				return match;
		}
	});
}

export interface JobElementInput {
	id: string;
	tool: string;
	outcome: JobOutcome | string;
	body: string;
	exitCode?: number | null;
	logPath?: string;
	elapsedMs?: number;
}

/** Frame a completed job notification in XML so model instructions and job output stay separated. */
export function renderJobElement(input: JobElementInput): string {
	const attrs = [
		`id="${escapeXml(input.id)}"`,
		`tool="${escapeXml(input.tool)}"`,
		`outcome="${escapeXml(input.outcome)}"`,
	];
	if (input.exitCode !== undefined && input.exitCode !== null) {
		attrs.push(`exit_code="${escapeXml(String(input.exitCode))}"`);
	}
	if (input.elapsedMs !== undefined) {
		attrs.push(`elapsed_ms="${escapeXml(String(Math.round(input.elapsedMs)))}"`);
	}
	if (input.logPath !== undefined && input.logPath.length > 0) {
		attrs.push(`log="${escapeXml(input.logPath)}"`);
	}
	const escapedBody = escapeXml(input.body);
	if (escapedBody.length === 0) {
		return `<job ${attrs.join(" ")}></job>`;
	}
	return `<job ${attrs.join(" ")}>\n${escapedBody}\n</job>`;
}
