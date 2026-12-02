/**
 * picc-bash: Claude Code-compatible Bash tool for pi.
 *
 * Adds a `bash` tool (registered name configurable — default `"bash"`, override
 * to `"Bash"` via `config.json` or `PICC_BASH_TOOL_NAME`) with `run_in_background`,
 * a 2-minute default / 10-minute max foreground timeout (configurable via
 * `BASH_DEFAULT_TIMEOUT_MS` / `BASH_MAX_TIMEOUT_MS`), background tasks whose
 * output is persisted under the OS temp dir at
 * `${tmpdir()}/picc-bash/{sessionId}/tasks/{taskId}.output` (mirroring Claude
 * Code's `getTaskOutputPath`), plus a `TaskStop` tool.
 *
 * Like Claude Code, a foreground command that reaches its timeout is
 * auto-backgrounded (moved to a background task that keeps running) rather
 * than killed — except for plain `sleep` and when background tasks are
 * disabled via `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS`.
 *
 * The deprecated `TaskOutput` tool is intentionally NOT registered — Claude
 * Code tells models to use the `Read` tool on the output file path instead.
 * The Bash tool's `run_in_background` result already returns that path.
 *
 * Honors `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS` to omit `run_in_background`
 * from the schema.
 *
 * Like Claude Code, oversized foreground output is NOT hard-truncated. When a
 * result exceeds the persistence threshold (`BASH_MAX_OUTPUT_LENGTH`, default
 * 30_000 chars, clamped to 50_000 by `DEFAULT_MAX_RESULT_SIZE_CHARS`), the
 * full output is saved to a per-session `tool-results` file and the
 * model-facing content becomes a `<persisted-output>` envelope (a ~2KB preview
 * plus the saved file path) that the model can `Read`. An `EndTruncatingAccumulator`
 * (2^25-char cap) bounds the in-memory stream so a runaway command cannot
 * exhaust memory before that check runs.
 *
 * Tool name configuration:
 *   - Default: `"bash"` (pi ecosystem standard).
 *   - Claude Code parity: set `config.json` `toolName` to `"Bash"` (default
 *     location `~/.pi/agent/extensions/picc-bash/config.json`), or set
 *     `PICC_BASH_TOOL_NAME=Bash`. Valid values: `"bash"`, `"Bash"`.
 *
 * References:
 * - pi's built-in bash: dist/core/tools/bash.js + dist/utils/shell.js
 * - Claude Code Bash tool: tools/BashTool/BashTool.tsx
 * - Claude Code timeouts: utils/timeouts.ts
 * - Claude Code TaskStop: tools/TaskStopTool/TaskStopTool.ts (and prompt.ts)
 * - Claude Code storage path: utils/task/diskOutput.ts (`getTaskOutputDir`,
 *   `getTaskOutputPath`).
 */

import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { constants as fsConstants, mkdir, open } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import process from "node:process";
import type { TextContent } from "@earendil-works/pi-ai";
import type {
	ExtensionAPI,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import treeKill from "tree-kill";
import { Type } from "typebox";

// ============================================================================
// Config
// ============================================================================

/** Tool names the bash tool may be registered as. */
const VALID_TOOL_NAMES = ["bash", "Bash"] as const;
type ToolName = (typeof VALID_TOOL_NAMES)[number];

/** Resolve the config.json path.
 *  Default: `~/.pi/agent/extensions/picc-bash/config.json` (stable, outside
 *  node_modules, so it survives reinstalls). Override at runtime via
 *  PICC_BASH_CONFIG_PATH. */
function resolveConfigPath(): string {
	const env = process.env.PICC_BASH_CONFIG_PATH;
	if (env) return env;
	return join(
		homedir(),
		".pi",
		"agent",
		"extensions",
		"picc-bash",
		"config.json",
	);
}

function readToolNameFromConfig(): ToolName | undefined {
	const configPath = resolveConfigPath();
	if (!existsSync(configPath)) return undefined;
	try {
		const raw = readFileSync(configPath, "utf-8");
		const parsed = JSON.parse(raw) as { toolName?: unknown };
		const val = parsed?.toolName;
		if (
			typeof val === "string" &&
			(VALID_TOOL_NAMES as readonly string[]).includes(val)
		) {
			return val as ToolName;
		}
		if (val !== undefined) {
			console.warn(
				`[picc-bash] config.json: invalid toolName "${val}" — valid values are ${VALID_TOOL_NAMES.join(", ")}. Falling back to "bash".`,
			);
		}
	} catch {
		// unreadable / malformed — fall through to default
	}
	return undefined;
}

function loadToolName(): ToolName {
	// Precedence: PICC_BASH_TOOL_NAME env var > config.json > "bash" default
	const envVal = process.env.PICC_BASH_TOOL_NAME;
	if (typeof envVal === "string") {
		if ((VALID_TOOL_NAMES as readonly string[]).includes(envVal)) {
			return envVal as ToolName;
		}
		console.warn(
			`[picc-bash] PICC_BASH_TOOL_NAME="${envVal}" is invalid — valid values are ${VALID_TOOL_NAMES.join(", ")}. Falling back to "bash".`,
		);
	}
	return readToolNameFromConfig() ?? "bash";
}

/** Module-level config object (read once at startup). */
export const config = { toolName: loadToolName() };

// ============================================================================
// Constants
// ============================================================================

/** Claude Code-compatible defaults. */
const DEFAULT_TIMEOUT_MS = 120_000; // 2 minutes
const MAX_TIMEOUT_MS = 600_000; // 10 minutes
const MAX_TASK_AGE_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
/**
 * Grace period between SIGTERM and SIGKILL when reaping background tasks on
 * session shutdown. Long enough for a cooperating process to flush, short
 * enough that teardown never feels stuck.
 */
const REAP_SIGKILL_DELAY_MS = 1_000;

// ---------------------------------------------------------------------------
// Large tool-result handling (mirrors Claude Code).
//
// Claude Code does not hard-truncate tool results. When a result exceeds its
// threshold it persists the full output to a per-session file and returns a
// small `<persisted-output>` envelope (first PREVIEW_SIZE_BYTES of preview +
// the saved file path) so the model can `Read` the full output. The threshold
// below mirrors `utils/shell/outputLimits.ts` (BASH_MAX_OUTPUT_LENGTH, default
// 30_000, capped at 150_000) clamped by `constants/toolLimits.ts`
// (DEFAULT_MAX_RESULT_SIZE_CHARS = 50_000).
// ---------------------------------------------------------------------------

/** Default per-invocation bash output persistence threshold (chars). */
const BASH_MAX_OUTPUT_DEFAULT = 30_000;
/** Hard upper bound for BASH_MAX_OUTPUT_LENGTH (chars). */
const BASH_MAX_OUTPUT_UPPER_LIMIT = 150_000;
/** Global default cap applied to every tool's persistence threshold. */
const DEFAULT_MAX_RESULT_SIZE_CHARS = 50_000;
/** Size of the preview sent to the model inside `<persisted-output>`. */
const PREVIEW_SIZE_BYTES = 2000;
/** In-memory safety-net cap for the foreground stream accumulator (chars). */
const MAX_STRING_LENGTH = 2 ** 25;

/** XML tag used to wrap persisted-output messages. */
const PERSISTED_OUTPUT_TAG = "<persisted-output>";
const PERSISTED_OUTPUT_CLOSING_TAG = "</persisted-output>";

// Commands that should NOT be auto-backgrounded on timeout.
// Mirrors claude-code/tools/BashTool/BashTool.tsx:220 — `sleep` should run in
// the foreground (it is usually deliberate pacing, not real work), so a
// timed-out `sleep` is still killed rather than moved to the background.
const DISALLOWED_AUTO_BACKGROUND_COMMANDS: readonly string[] = ["sleep"];

/** Top-level subdir under tmpdir for picc-bash output. */
const TASKS_ROOT_NAME = "picc-bash";

const isBackgroundDisabled =
	process.env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS === "1";

// ============================================================================
// Helpers (ported verbatim from Claude Code)
// ============================================================================

/**
 * Ported verbatim from claude-code/utils/format.ts. Formats milliseconds as a
 * human-readable duration string (e.g. `1234` → `"1s"`, `65000` → `"1m 5s"`).
 * Used to format the bash timeout error message exactly like Claude Code.
 */
function formatDuration(
	ms: number,
	options?: { hideTrailingZeros?: boolean; mostSignificantOnly?: boolean },
): string {
	if (ms < 60000) {
		if (ms === 0) return "0s";
		if (ms < 1) {
			const s = (ms / 1000).toFixed(1);
			return `${s}s`;
		}
		const s = Math.floor(ms / 1000).toString();
		return `${s}s`;
	}

	let days = Math.floor(ms / 86400000);
	let hours = Math.floor((ms % 86400000) / 3600000);
	let minutes = Math.floor((ms % 3600000) / 60000);
	let seconds = Math.round((ms % 60000) / 1000);

	if (seconds === 60) {
		seconds = 0;
		minutes++;
	}
	if (minutes === 60) {
		minutes = 0;
		hours++;
	}
	if (hours === 24) {
		hours = 0;
		days++;
	}

	const hide = options?.hideTrailingZeros;

	if (options?.mostSignificantOnly) {
		if (days > 0) return `${days}d`;
		if (hours > 0) return `${hours}h`;
		if (minutes > 0) return `${minutes}m`;
		return `${seconds}s`;
	}

	if (days > 0) {
		if (hide && hours === 0 && minutes === 0) return `${days}d`;
		if (hide && minutes === 0) return `${days}d ${hours}h`;
		return `${days}d ${hours}h ${minutes}m`;
	}
	if (hours > 0) {
		if (hide && minutes === 0 && seconds === 0) return `${hours}h`;
		if (hide && seconds === 0) return `${hours}h ${minutes}m`;
		return `${hours}h ${minutes}m ${seconds}s`;
	}
	if (minutes > 0) {
		if (hide && seconds === 0) return `${minutes}m`;
		return `${minutes}m ${seconds}s`;
	}
	return `${seconds}s`;
}

/**
 * Ported verbatim from claude-code/utils/format.ts. Formats a byte count as a
 * human-readable size string (e.g. `1536` → `"1.5KB"`). Used by the
 * `<persisted-output>` envelope to describe the original output size.
 */
function formatFileSize(sizeInBytes: number): string {
	const kb = sizeInBytes / 1024;
	if (kb < 1) {
		return `${sizeInBytes} bytes`;
	}
	if (kb < 1024) {
		return `${kb.toFixed(1).replace(/\.0$/, "")}KB`;
	}
	const mb = kb / 1024;
	if (mb < 1024) {
		return `${mb.toFixed(1).replace(/\.0$/, "")}MB`;
	}
	const gb = mb / 1024;
	return `${gb.toFixed(1).replace(/\.0$/, "")}GB`;
}

/**
 * Ported from claude-code/utils/shell/outputLimits.ts `getMaxOutputLength()`.
 * Reads `BASH_MAX_OUTPUT_LENGTH`, defaulting to BASH_MAX_OUTPUT_DEFAULT and
 * capping at BASH_MAX_OUTPUT_UPPER_LIMIT (mirrors validateBoundedIntEnvVar:
 * non-positive / NaN → default, > upper limit → capped).
 */
function getMaxOutputLength(): number {
	const raw = process.env.BASH_MAX_OUTPUT_LENGTH;
	if (!raw) return BASH_MAX_OUTPUT_DEFAULT;
	const parsed = Number.parseInt(raw, 10);
	if (!Number.isFinite(parsed) || parsed <= 0) {
		return BASH_MAX_OUTPUT_DEFAULT;
	}
	return Math.min(parsed, BASH_MAX_OUTPUT_UPPER_LIMIT);
}

/**
 * Ported from claude-code/utils/toolResultStorage.ts `getPersistenceThreshold`.
 * For the bash tool the declared threshold is BASH_MAX_OUTPUT_DEFAULT
 * (maxResultSizeChars: 30_000), clamped by the global default
 * DEFAULT_MAX_RESULT_SIZE_CHARS. Resolved through getMaxOutputLength() so the
 * env override participates, then clamped.
 */
function getPersistenceThreshold(): number {
	return Math.min(getMaxOutputLength(), DEFAULT_MAX_RESULT_SIZE_CHARS);
}

/**
 * Ported verbatim from claude-code/utils/stringUtils.ts. A string accumulator
 * that safely handles large outputs by truncating from the END when a size
 * limit is exceeded. This is the in-memory safety net for the foreground
 * stdout/stderr streams: it prevents a runaway command from exhausting memory
 * (and a RangeError) before the larger-output persistence check runs. Overflow
 * is marked and reported with a `\n... [output truncated - NKB removed]` note.
 */
class EndTruncatingAccumulator {
	#content: string = "";
	#isTruncated = false;
	#totalBytesReceived = 0;
	#maxSize: number;

	/** @param maxSize Maximum size in characters before truncation occurs. */
	constructor(maxSize: number = MAX_STRING_LENGTH) {
		this.#maxSize = maxSize;
	}

	/**
	 * Appends data to the accumulator. If the total size exceeds maxSize, the
	 * end is truncated to maintain the size limit.
	 */
	append(data: string | Buffer): void {
		const str = typeof data === "string" ? data : data.toString();
		this.#totalBytesReceived += str.length;

		// If already at capacity and truncated, don't modify content.
		if (this.#isTruncated && this.#content.length >= this.#maxSize) {
			return;
		}

		// Check if adding the string would exceed the limit.
		if (this.#content.length + str.length > this.#maxSize) {
			// Only append what we can fit.
			const remainingSpace = this.#maxSize - this.#content.length;
			if (remainingSpace > 0) {
				this.#content += str.slice(0, remainingSpace);
			}
			this.#isTruncated = true;
		} else {
			this.#content += str;
		}
	}

	/** Returns the accumulated string, with a truncation marker if truncated. */
	toString(): string {
		if (!this.#isTruncated) {
			return this.#content;
		}
		const truncatedBytes = this.#totalBytesReceived - this.#maxSize;
		const truncatedKB = Math.round(truncatedBytes / 1024);
		return `${this.#content}\n... [output truncated - ${truncatedKB}KB removed]`;
	}

	/** Returns whether truncation has occurred. */
	get truncated(): boolean {
		return this.#isTruncated;
	}
}

/**
 * Ported from claude-code/Task.ts:96-104. Generates a task ID with a single-
 * letter prefix identifying the task type, followed by 8 base36 characters.
 * `local_bash` → `l` prefix (matches Claude Code's TASK_ID_PREFIXES).
 *
 * Uses `crypto.randomBytes` (Node) where available; falls back to Math.random
 * for environments without `node:crypto`. Returns a 9-char string.
 */
const TASK_ID_ALPHABET = "0123456789abcdefghijklmnopqrstuvwxyz";

function generateTaskId(prefix: string): string {
	const bytes = new Uint8Array(8);
	for (let i = 0; i < 8; i++) bytes[i] = Math.floor(Math.random() * 256);
	let id = prefix;
	for (let i = 0; i < 8; i++) {
		const ch = TASK_ID_ALPHABET[bytes[i] % TASK_ID_ALPHABET.length];
		id += ch ?? "0";
	}
	return id;
}

// ============================================================================
// Types
// ============================================================================

type TaskStatus = "running" | "completed" | "failed" | "killed";

interface BackgroundTask {
	id: string;
	command: string;
	description?: string;
	status: TaskStatus;
	exitCode: number | null;
	outputPath: string;
	startedAt: number;
	completedAt?: number;
	pid?: number;
	interrupted: boolean;
}

interface BashToolDetails {
	backgroundTaskId?: string;
	timedOut?: boolean;
	timeoutMs?: number;
	aborted?: boolean;
	interrupted?: boolean;
	exitCode?: number | null;
	/**
	 * Set when the foreground output exceeded the persistence threshold and was
	 * saved to a tool-results file (mirrors Claude Code's `persistedOutputPath`).
	 */
	persistedOutputPath?: string;
	/** Total size of the persisted output in bytes (mirrors `persistedOutputSize`). */
	persistedOutputSize?: number;
}

/** Claude Code TaskStop output schema (tools/TaskStopTool/TaskStopTool.ts:14-29). */
interface TaskStopDetails {
	/** Status message about the operation. */
	message: string;
	/** The ID of the task that was stopped. */
	task_id: string;
	/** The type of the task that was stopped. */
	task_type: string;
	/** Optional: the command or description of the stopped task. */
	command?: string;
	/** Internal: true when the kill did not actually fire (task already exited). */
	alreadyExited?: boolean;
}

interface BashToolResult {
	content: TextContent[];
	details: BashToolDetails;
	isError?: boolean;
}

interface TaskStopResult {
	content: TextContent[];
	details: TaskStopDetails;
	isError?: boolean;
}

/** Helper to type-check a TextContent literal as TextContent (not string). */
function tc(text: string): TextContent {
	return { type: "text", text };
}

// ============================================================================
// Storage paths — mirror Claude Code's getTaskOutputPath
// (utils/task/diskOutput.ts:50-73).
//
// Pattern: ${tmpdir()}/picc-bash/{sessionId}/tasks/{taskId}.output
//
// The session ID is captured at FIRST CALL (memoized) so concurrent sessions
// in the same process don't clobber each other, and `/clear` regenerations
// don't strand in-flight tasks pointing at a stale directory.
// ============================================================================

let _sessionId: string | undefined;
let _tasksDir: string | undefined;

function getSessionId(ctx: ExtensionContext | undefined): string {
	if (_sessionId !== undefined) return _sessionId;
	// Prefer the live session manager; fall back to a stable per-process id
	// when called outside a session (e.g. during CLI shutdown).
	try {
		const id = ctx?.sessionManager.getSessionId();
		if (typeof id === "string" && id.length > 0) {
			_sessionId = id;
			return id;
		}
	} catch {
		// sessionManager may be unavailable during very early init
	}
	const fallback = `pid-${process.pid}`;
	_sessionId = fallback;
	return fallback;
}

function getTasksDir(ctx?: ExtensionContext): string {
	if (_tasksDir !== undefined) return _tasksDir;
	_tasksDir = join(tmpdir(), TASKS_ROOT_NAME, getSessionId(ctx), "tasks");
	return _tasksDir;
}

function getTaskOutputPath(taskId: string, ctx?: ExtensionContext): string {
	return join(getTasksDir(ctx), `${taskId}.output`);
}

/** Test helper — clears memoized paths. */
export function _resetStoragePathsForTest(): void {
	_sessionId = undefined;
	_tasksDir = undefined;
}

// ============================================================================
// Tool-results storage — mirror Claude Code's `tool-results` dir
// (utils/toolResultStorage.ts: getToolResultsDir / getToolResultPath /
// ensureToolResultsDir).
//
// Pattern: ${tmpdir()}/picc-bash/{sessionId}/tool-results/{toolCallId}.txt
//
// When a foreground result exceeds the persistence threshold, the full output
// is written here and the model-facing content becomes a `<persisted-output>`
// envelope pointing at this file.
// ============================================================================

function getToolResultsDir(ctx?: ExtensionContext): string {
	return join(tmpdir(), TASKS_ROOT_NAME, getSessionId(ctx), "tool-results");
}

function ensureToolResultsDir(ctx?: ExtensionContext): string {
	const dir = getToolResultsDir(ctx);
	if (!existsSync(dir)) {
		mkdirSync(dir, { recursive: true });
	}
	return dir;
}

/**
 * Ported from claude-code/utils/toolResultStorage.ts `generatePreview`.
 * Truncates content to maxBytes, preferring a newline boundary when one falls
 * in the last 50% of the window (so the preview doesn't end mid-line).
 */
function generatePreview(
	content: string,
	maxBytes: number,
): { preview: string; hasMore: boolean } {
	if (content.length <= maxBytes) {
		return { preview: content, hasMore: false };
	}
	const truncated = content.slice(0, maxBytes);
	const lastNewline = truncated.lastIndexOf("\n");
	const cutPoint = lastNewline > maxBytes * 0.5 ? lastNewline : maxBytes;
	return { preview: content.slice(0, cutPoint), hasMore: true };
}

/**
 * Ported from claude-code/utils/toolResultStorage.ts `buildLargeToolResultMessage`.
 * Wraps a persisted-output reference the way Claude Code does.
 */
function buildLargeToolResultMessage(args: {
	filepath: string;
	originalSize: number;
	preview: string;
	hasMore: boolean;
}): string {
	let message = `${PERSISTED_OUTPUT_TAG}\n`;
	message += `Output too large (${formatFileSize(args.originalSize)}). Full output saved to: ${args.filepath}\n\n`;
	message += `Preview (first ${formatFileSize(PREVIEW_SIZE_BYTES)}):\n`;
	message += args.preview;
	message += args.hasMore ? "\n...\n" : "\n";
	message += PERSISTED_OUTPUT_CLOSING_TAG;
	return message;
}

/**
 * Persist a large tool result to the session's tool-results dir and return the
 * file path + original size. Mirrors Claude Code's `persistToolResult` (minus
 * the analytics / JSON framing — bash output is always plain text here).
 */
function persistOutput(
	text: string,
	toolCallId: string,
	ctx?: ExtensionContext,
): { filepath: string; originalSize: number } {
	const dir = ensureToolResultsDir(ctx);
	const filepath = join(dir, `${toolCallId}.txt`);
	try {
		writeFileSync(filepath, text, "utf-8");
	} catch {
		// On failure the caller still returns the preview; the full file is a
		// best-effort artifact.
	}
	return { filepath, originalSize: text.length };
}

/**
 * Mirrors Claude Code's per-tool persistence gate (`maybePersistLargeToolResult`):
 * when a formatted bash result exceeds the persistence threshold, write the full
 * output to the session tool-results dir and build the `<persisted-output>`
 * envelope. Returns null when the result is small enough to pass through
 * inline.
 */
function persistLargeOutputIfExceeds(
	outputText: string,
	toolCallId: string,
	ctx?: ExtensionContext,
): {
	contentText: string;
	persistedOutputPath: string;
	persistedOutputSize: number;
} | null {
	if (!outputText || outputText.length <= getPersistenceThreshold()) {
		return null;
	}
	const { filepath, originalSize } = persistOutput(outputText, toolCallId, ctx);
	const { preview, hasMore } = generatePreview(outputText, PREVIEW_SIZE_BYTES);
	const contentText = buildLargeToolResultMessage({
		filepath,
		originalSize,
		preview,
		hasMore,
	});
	return {
		contentText,
		persistedOutputPath: filepath,
		persistedOutputSize: originalSize,
	};
}

// ============================================================================
// Task state (in-memory only; matches Claude Code's AppState.tasks[taskId])
//
// Claude Code stores background tasks in appState (in-memory), not on disk.
// We do the same. Output FILES still live on disk (via getTaskOutputPath) so
// the model can `Read` them. Metadata is gone after session shutdown — that's
// fine, because TaskStop only operates on running tasks spawned this session.
// ============================================================================

/** All known background tasks for this session. */
const taskCache = new Map<string, BackgroundTask>();
/** Captured session context for notifications. */
let extensionContext: ExtensionContext | undefined;
/**
 * Context captured from the most recent tool call.
 *
 * `session_start` — where `extensionContext` is normally set — only fires from
 * pi's `session.bindExtensions()`. Hosts that build a session programmatically
 * (the Claude shim, RPC mode) may never call it, leaving `extensionContext`
 * undefined for the whole session. Tool calls always receive a context, so we
 * fall back to it; that keeps background-task notifications working headlessly.
 */
let toolCallContext: ExtensionContext | undefined;
/**
 * Sender for extension-authored messages, captured from the extension API.
 * `sendMessage` is what puts a background-task completion into the transcript,
 * which is the only channel a headless host actually renders.
 */
let messageSender:
	| ((message: {
			customType: string;
			content: string;
			display: boolean;
			details?: unknown;
	  }) => void)
	| undefined;

/** The most specific context available for notifications. */
function activeContext(): ExtensionContext | undefined {
	return extensionContext ?? toolCallContext;
}

function ensureTasksDir(ctx?: ExtensionContext): string {
	const dir = getTasksDir(ctx);
	if (!existsSync(dir)) {
		mkdirSync(dir, { recursive: true });
	}
	return dir;
}

/** Best-effort cleanup of orphan output files from prior sessions. */
function cleanupOldOutputFiles(): void {
	const dir = getTasksDir(extensionContext);
	const now = Date.now();
	if (!existsSync(dir)) return;
	let entries: string[];
	try {
		entries = readdirSync(dir);
	} catch {
		return;
	}
	for (const name of entries) {
		if (!name.endsWith(".output")) continue;
		if (name === "registry.json") continue; // legacy file; safe to ignore
		const full = join(dir, name);
		try {
			const stat = statSync(full);
			// 7-day retention for orphan files (no in-memory counter).
			if (now - stat.mtimeMs > MAX_TASK_AGE_MS) {
				unlinkSync(full);
			}
		} catch {
			// Ignore stat/unlink races
		}
	}
}

function upsertTask(task: BackgroundTask): void {
	taskCache.set(task.id, task);
}

function getTask(taskId: string): BackgroundTask | undefined {
	return taskCache.get(taskId);
}

/**
 * Kill every still-running background task and clear the cache.
 *
 * `session_shutdown` is the last chance to release session-scoped resources,
 * and it must be idempotent (pi may emit it more than once, and a session can
 * be replaced rather than merely closed). Background tasks are spawned
 * `detached` on Unix, so leaving them alone leaks an entire process group per
 * task — the reported "sleep hangs forever, then the abort button doesn't
 * kill it" cluster.
 *
 * Marked `killed` *before* signalling so the child's own `exit` handler sees
 * an intentional stop and does not emit a completion notification on the way
 * out (noise during teardown).
 *
 * Returns the number of tasks reaped.
 */
function reapBackgroundTasks(reason: string): number {
	let reaped = 0;
	for (const task of taskCache.values()) {
		if (task.status !== "running") continue;
		reaped += 1;
		// Record the intent first: the exit handler bails out on `killed`.
		upsertTask({
			...task,
			status: "killed",
			exitCode: null,
			completedAt: Date.now(),
			interrupted: true,
		});
		if (task.pid === undefined) continue;
		// SIGTERM first so a cooperating process can flush; SIGKILL a moment
		// later for anything that ignores it. Timers are unref'd so a stuck
		// child can never keep the host process alive.
		killTaskProcess(task.pid, "SIGTERM");
		const escalate = setTimeout(() => {
			killTaskProcess(task.pid as number, "SIGKILL");
		}, REAP_SIGKILL_DELAY_MS);
		escalate.unref?.();
	}
	if (reaped > 0) {
		process.stderr.write(
			`[picc-bash] reaped ${reaped} background task(s) on ${reason}\n`,
		);
	}
	taskCache.clear();
	return reaped;
}

// ============================================================================
// Cross-platform process kill (tree-kill, mirrors ShellCommand.ts #doKill
// which uses `import treeKill from 'tree-kill'; treeKill(pid, 'SIGKILL')`).
// ============================================================================

/**
 * Kill a process and all its descendants. Cross-platform via tree-kill.
 * Defaults to SIGKILL; pass `'SIGTERM'` for graceful shutdown (Claude Code's
 * ShellCommand.ts uses SIGTERM for timeout/abort, SIGKILL only on retry).
 */
function killProcess(pid: number, signal: NodeJS.Signals = "SIGKILL"): void {
	try {
		treeKill(pid, signal);
	} catch {
		// Process may already be gone — treat as success (matches Claude Code).
	}
}

/**
 * Kill a background task's whole process group.
 *
 * `startBackgroundTask` spawns with `detached: true` on Unix, which makes the
 * child a process-group leader (pgid === pid). Signalling `-pgid` therefore
 * reaches every descendant in one shot, including grandchildren that a
 * PID-walking tree-kill can miss once the shell re-parents or exits. On
 * Windows there is no process group, so we keep the tree-kill path.
 */
function killTaskProcess(
	pid: number,
	signal: NodeJS.Signals = "SIGKILL",
): void {
	if (process.platform === "win32") {
		killProcess(pid, signal);
		return;
	}
	try {
		process.kill(-pid, signal);
		return;
	} catch {
		// No such group (already reaped, or not a group leader) — fall back to
		// the PID tree so a non-detached child is still cleaned up.
		killProcess(pid, signal);
	}
}

// ============================================================================
// Timeout configuration (mirrors utils/timeouts.ts)
// ============================================================================

function parsePositiveInt(value: string | undefined): number | undefined {
	if (!value) return undefined;
	const parsed = Number.parseInt(value, 10);
	if (!Number.isFinite(parsed) || parsed <= 0) return undefined;
	return parsed;
}

function getDefaultTimeoutMs(): number {
	return (
		parsePositiveInt(process.env.BASH_DEFAULT_TIMEOUT_MS) ?? DEFAULT_TIMEOUT_MS
	);
}

function getMaxTimeoutMs(): number {
	const envMax = parsePositiveInt(process.env.BASH_MAX_TIMEOUT_MS);
	const max = envMax ?? MAX_TIMEOUT_MS;
	// Max must be at least as large as the default.
	return Math.max(max, getDefaultTimeoutMs());
}

/**
 * Resolve the effective foreground timeout, clamped to [1, max].
 *
 * Mirrors claude-code/tools/BashTool/BashTool.tsx:860 —
 * `const timeoutMs = timeout || getDefaultTimeoutMs()` — so a falsy request
 * (0, null, undefined) falls back to the default rather than being an error.
 */
function resolveTimeoutMs(requested: number | undefined): number {
	const max = getMaxTimeoutMs();
	const requestedMs =
		typeof requested === "number" && requested > 0
			? requested
			: getDefaultTimeoutMs();
	if (!Number.isFinite(requestedMs) || requestedMs <= 0) {
		throw new Error(
			"Invalid timeout: must be a finite positive number of milliseconds",
		);
	}
	return Math.min(Math.max(requestedMs, 1), max);
}

/**
 * Determine whether a timed-out foreground command may be auto-backgrounded.
 *
 * Mirrors claude-code/tools/BashTool/BashTool.tsx:307-313 (`isAutobackgroundingAllowed`):
 * a command is auto-backgroundable unless its base command (first whitespace-
 * delimited token) is in DISALLOWED_AUTO_BACKGROUND_COMMANDS (e.g. `sleep`).
 * An empty command is treated as backgroundable (nothing to match).
 */
function isAutobackgroundingAllowed(command: string): boolean {
	const baseCommand = command.split(/\s+/)[0]?.trim();
	if (!baseCommand) return true;
	if (DISALLOWED_AUTO_BACKGROUND_COMMANDS.includes(baseCommand)) return false;
	// A wrapper whose only real work is sleeping looks nothing like `sleep` to
	// the base-token check, yet auto-backgrounding it turns "wait 5 minutes"
	// into a fire-and-forget task. That is a silent behaviour change at the
	// 2-minute mark, so unwrap the common cases and re-check.
	return !onlySleeps(command);
}

/**
 * Shell wrappers that just run another command, mapped to whether their
 * "command" argument is introduced by a flag (`bash -c …`) or is simply the
 * next positional token (`timeout 30 sleep 5`, `nohup sleep 5`).
 */
const COMMAND_WRAPPERS: Readonly<Record<string, "flag" | "positional">> = {
	bash: "flag",
	sh: "flag",
	zsh: "flag",
	dash: "flag",
	env: "positional",
	nohup: "positional",
	nice: "positional",
	command: "positional",
	exec: "positional",
	timeout: "positional",
};

/**
 * Wrapper flags whose *value* is the command. `bash -c "…"`, `sh -lc "…"`.
 * These consume the very token we want, so they end option scanning and
 * hand the rest back as the command.
 */
const COMMAND_VALUE_FLAGS: readonly string[] = [
	"-c",
	"-lc",
	"-ic",
	"-ec",
	"-xc",
];

/** Wrapper flags that take a value we must skip (but that value is not the command). */
const VALUE_TAKING_FLAGS: readonly string[] = [
	"-u",
	"-d",
	"-n",
	"-s",
	"-k",
	"-o",
	"-e",
	"--signal",
	"--kill-after",
];

/**
 * `timeout`'s duration argument: `30`, `5s`, `2.5m`, `1h30m`. Skipped so the
 * wrapped command is not mistaken for the duration.
 */
const DURATION_RE = /^\d+(?:\.\d+)?[smhd]?(?:\d+[smhd])*$/;

/**
 * Strip a shell wrapper down to the command it actually runs.
 *
 *   bash -c "sleep 300; echo done"  -> sleep 300; echo done
 *   timeout 300 sleep 5             -> sleep 5
 *   env FOO=1 bash -c "sleep 5"     -> sleep 5
 */
function unwrapCommand(command: string): string {
	let current = command.trim();
	for (let depth = 0; depth < 8; depth += 1) {
		const tokens = current.split(/\s+/).filter(Boolean);
		if (tokens.length < 2) return current;
		const head = tokens[0];
		const kind = COMMAND_WRAPPERS[head];
		if (kind === undefined) return current;

		let index = 1;
		while (index < tokens.length) {
			const token = tokens[index];
			if (token.startsWith("-") && token.length > 1) {
				if (COMMAND_VALUE_FLAGS.includes(token)) {
					// Everything after this flag IS the command.
					index += 1;
					break;
				}
				index += VALUE_TAKING_FLAGS.includes(token) ? 2 : 1;
				continue;
			}
			// `env FOO=1 …` assignments.
			if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(token)) {
				index += 1;
				continue;
			}
			// `timeout 30 …` duration.
			if (head === "timeout" && DURATION_RE.test(token)) {
				index += 1;
				continue;
			}
			break;
		}

		const rest = tokens.slice(index).join(" ");
		// `bash -c "…"` leaves the command quoted; drop one layer of quotes.
		const unquoted = rest.replace(/^["']|["']$/g, "");
		if (!unquoted || unquoted === current) return current;
		current = unquoted;
	}
	return current;
}

/**
 * Whether a command is *dominated* by a disallowed (sleeping) command.
 *
 * The base-token check only sees `bash -c "sleep 300; echo done"` as `bash`, so
 * such a command was auto-backgrounded at the timeout and the tool returned
 * immediately — a silent "wait" turning into "fire and forget", with the
 * trailing output never reaching the model.
 *
 * The leading command decides: a `sleep` dominates the wall-clock time of
 * everything chained after it, so the whole thing behaves like a sleep and is
 * left to hit the normal timeout. A command that does real work *first*
 * (`echo hi && sleep 30`, `npm test; sleep 5`) stays backgroundable.
 */
function onlySleeps(command: string): boolean {
	const unwrapped = unwrapCommand(command);
	const first = unwrapped.split(/;|&&|\|\||\n|\|/)[0]?.trim();
	if (!first) return false;
	const base = first.split(/\s+/)[0]?.trim();
	return (
		base !== undefined && DISALLOWED_AUTO_BACKGROUND_COMMANDS.includes(base)
	);
}

// ============================================================================
// Git Bash detection (Windows)
//
// Claude Code runs every shell command under `bash.exe` from Git for Windows
// on Windows (see claude-code's `utils/windowsPaths.ts` + `entrypoints/init.ts`).
// That works because Git Bash's MSYS2 layer translates Windows paths like
// `C:\Users\foo` into the POSIX form `/c/Users/foo` automatically, so users can
// type `ls C:\Users\foo` and `cmd.exe`-style escape-mangling is avoided.
//
// We mirror that behavior: prefer Git Bash, fall back to cmd.exe with a one-
// line stderr warning if Git Bash isn't installed. We do NOT exit the process
// the way Claude Code does — picc-bash runs inside an existing pi session, so
// killing the agent would be worse than degraded behavior.
// ============================================================================

/** Env var that overrides Git Bash detection (mirrors Claude Code's CLAUDE_CODE_GIT_BASH_PATH). */
const PICC_BASH_PATH_ENV = "PICC_BASH_PATH";

/** Canonical install paths, tried if `where.exe bash` fails. */
const CANONICAL_BASH_PATHS: readonly string[] = [
	"C:\\Program Files\\Git\\bin\\bash.exe",
	"C:\\Program Files (x86)\\Git\\bin\\bash.exe",
];

let _bashPath: string | undefined;
let _bashDetectionFailed = false;

/**
 * Resolve the absolute path to `bash.exe` on Windows.
 *
 * Order:
 *   1. `$PICC_BASH_PATH` if set and exists.
 *   2. First result of `where.exe bash` not located inside the current
 *      working directory (security: prevent hijack by a local `bash.bat`).
 *   3. Canonical install paths (`C:\Program Files\Git\bin\bash.exe`, ...).
 *
 * Returns `undefined` if nothing resolves; callers should fall back to
 * `cmd.exe` in that case and emit a one-line stderr warning.
 *
 * Result is memoized for the lifetime of the process.
 */
export function resolveBashPath(): string | undefined {
	if (_bashPath !== undefined) return _bashPath;
	if (_bashDetectionFailed) return undefined;

	const fromEnv = process.env[PICC_BASH_PATH_ENV];
	if (fromEnv && existsSync(fromEnv)) {
		_bashPath = fromEnv;
		return _bashPath;
	}
	if (fromEnv) {
		console.error(
			`[picc-bash] ${PICC_BASH_PATH_ENV}="${fromEnv}" does not exist; falling back to auto-detection.`,
		);
	}

	// 1. Canonical install paths (C:\Program Files\Git\bin\bash.exe).
	//    Tried FIRST because `where.exe bash` will otherwise return
	//    C:\Windows\System32\bash.exe — which on Windows 10/11 is the WSL
	//    launcher stub. WSL bash is real GNU bash but it does NOT have
	//    MSYS path translation, so commands like `ls C:\Users\foo` fail
	//    (backslashes get treated as escape characters, same as cmd.exe).
	for (const candidate of CANONICAL_BASH_PATHS) {
		if (existsSync(candidate) && isGitBash(candidate)) {
			_bashPath = candidate;
			return _bashPath;
		}
	}

	// 2. `where.exe bash` — accept only candidates that report MSYS.
	const fromWhere = findBashViaWhere();
	if (fromWhere && isGitBash(fromWhere)) {
		_bashPath = fromWhere;
		return _bashPath;
	}

	_bashDetectionFailed = true;
	return undefined;
}

/** Test helper — clears memoized path so tests can re-run detection. */
export function _resetBashPathForTest(): void {
	_bashPath = undefined;
	_bashDetectionFailed = false;
}

function findBashViaWhere(): string | undefined {
	if (process.platform !== "win32") return undefined;
	let raw: string;
	try {
		raw = execFileSync("where.exe", ["bash"], {
			stdio: ["ignore", "pipe", "ignore"],
			encoding: "utf8",
			windowsHide: true,
		});
	} catch {
		return undefined;
	}

	const candidates = raw
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter(Boolean);

	if (candidates.length === 0) return undefined;

	// SECURITY: skip any candidate that lives inside (or is) the current
	// working directory to avoid executing a local `bash.bat` / `bash.cmd`.
	const cwdLower = process.cwd().toLowerCase();
	for (const candidate of candidates) {
		const normalized = resolve(candidate);
		const normalizedLower = normalized.toLowerCase();
		const dirLower = normalizedLower.slice(0, normalizedLower.lastIndexOf(sep));
		if (dirLower === cwdLower || normalizedLower.startsWith(cwdLower + sep)) {
			continue;
		}
		return normalized;
	}
	return undefined;
}

/**
 * Verify that a candidate `bash.exe` is actually Git Bash (MSYS) and not
 * WSL bash or the WindowsApps stub. MSYS bash is the only variant that
 * translates Windows paths to POSIX form automatically, which is what makes
 * `ls C:\Users\foo` work in picc-bash.
 *
 * Detection: spawn `bash --version` and look for the `-pc-msys` build
 * triple in the output. WSL reports `x86_64-pc-linux-gnu`; MSYS reports
 * `x86_64-pc-msys` (or `i686-pc-msys`). A failure to spawn is treated as
 * "not Git Bash" so the caller falls back.
 */
function isGitBash(candidate: string): boolean {
	try {
		const out = execFileSync(candidate, ["--version"], {
			stdio: ["ignore", "pipe", "pipe"],
			encoding: "utf8",
			windowsHide: true,
			timeout: 3000,
		});
		return /-pc-msys/i.test(out);
	} catch {
		return false;
	}
}

/**
 * Resolve the shell executable + spawn args for the current platform.
 * On Windows, returns `bash.exe -l -c <command>` when Git Bash is detected,
 * otherwise falls back to `cmd.exe /C <command>` with a one-time stderr
 * warning. On non-Windows, returns `/bin/sh -c <command>`.
 */
function resolveShell(command: string): {
	shell: string;
	args: string[];
	degraded: boolean;
} {
	if (process.platform !== "win32") {
		return { shell: "/bin/sh", args: ["-c", command], degraded: false };
	}
	const bashPath = resolveBashPath();
	if (bashPath) {
		return { shell: bashPath, args: ["-l", "-c", command], degraded: false };
	}
	console.error(
		"[picc-bash] Git Bash (bash.exe with MSYS) not found. " +
			"Install Git for Windows (https://git-scm.com/downloads/win) or set " +
			`${PICC_BASH_PATH_ENV} to your bash.exe. ` +
			"(WSL's bash.exe was rejected because it lacks MSYS path translation.) " +
			"Falling back to cmd.exe; backslash Windows paths like C:\\Users\\foo may fail.",
	);
	return { shell: "cmd.exe", args: ["/C", command], degraded: true };
}

// ============================================================================
// Foreground execution
// ============================================================================

interface ForegroundResult {
	stdout: string;
	stderr: string;
	exitCode: number | null;
	timedOut: boolean;
	aborted: boolean;
	interrupted: boolean;
	/**
	 * Set when the command hit its timeout and was auto-backgrounded (the live
	 * child was handed to a background task instead of being killed).
	 */
	backgrounded?: boolean;
}

/**
 * Optional hook passed to `executeForeground` that fires when the foreground
 * timeout elapses. When provided, the child is NOT killed; instead the hook
 * takes ownership of the live process (e.g. re-attaches its streams to a
 * background task) and the promise resolves with `backgrounded: true`.
 */
interface ForegroundOptions {
	onTimeout?: (child: ChildProcess, stdout: string, stderr: string) => void;
}

// Claude Code treats stderr as part of stdout (merged fd for bash). For pi
// we keep two separate streams; the formatter downstream joins them like
// Claude Code's BashTool.tsx:484-507 (`mapToolResultToToolResultBlockParam`).
async function executeForeground(
	command: string,
	cwd: string,
	timeoutMs: number,
	signal: AbortSignal | undefined,
	options: ForegroundOptions = {},
): Promise<ForegroundResult> {
	return new Promise((resolve) => {
		const { shell, args } = resolveShell(command);

		const child: ChildProcess = spawn(shell, args, {
			cwd,
			env: { ...process.env },
			stdio: ["ignore", "pipe", "pipe"],
			windowsHide: true,
		});

		const stdoutAcc = new EndTruncatingAccumulator();
		const stderrAcc = new EndTruncatingAccumulator();
		let timedOut = false;
		let aborted = false;
		let interrupted = false;
		let settled = false;
		let timeoutHandle: NodeJS.Timeout | undefined;

		const snapshot = () => ({
			stdout: stdoutAcc.toString(),
			stderr: stderrAcc.toString(),
		});

		const onAbort = () => {
			// Mirrors ShellCommand.ts:155-160 (#abortHandler):
			//   On 'interrupt' (user submitted a new message), don't kill — let
			//   the caller background the process so the model can see partial
			//   output. Otherwise kill via SIGTERM.
			if (signal?.reason === "interrupt") {
				interrupted = true;
				return;
			}
			aborted = true;
			if (child.pid !== undefined) killProcess(child.pid, "SIGTERM");
		};

		const cleanup = () => {
			if (timeoutHandle) clearTimeout(timeoutHandle);
			if (signal) signal.removeEventListener("abort", onAbort);
		};

		const foregroundStdoutHandler = (chunk: Buffer) => {
			stdoutAcc.append(chunk);
		};
		const foregroundStderrHandler = (chunk: Buffer) => {
			stderrAcc.append(chunk);
		};
		const foregroundExitHandler = (code: number) => {
			if (settled) return;
			settled = true;
			cleanup();
			if (signal?.aborted && !aborted && !interrupted) {
				aborted = true;
			}
			const snap = snapshot();
			resolve({
				...snap,
				exitCode: code,
				timedOut,
				aborted,
				interrupted,
			});
		};

		child.stdout?.on("data", foregroundStdoutHandler);
		child.stderr?.on("data", foregroundStderrHandler);

		child.on("error", () => {
			if (settled) return;
			settled = true;
			cleanup();
			const snap = snapshot();
			resolve({
				...snap,
				exitCode: null,
				timedOut,
				aborted,
				interrupted,
			});
		});

		child.on("exit", foregroundExitHandler);

		if (signal) {
			if (signal.aborted) {
				onAbort();
			} else {
				signal.addEventListener("abort", onAbort, { once: true });
			}
		}

		if (timeoutMs > 0) {
			timeoutHandle = setTimeout(() => {
				if (settled) return;
				const onTimeout = options.onTimeout;
				if (onTimeout) {
					// Don't kill. Hand the live child to the caller so it can be
					// promoted to a background task (mirrors claude-code
					// ShellCommand.#handleTimeout → #onTimeoutCallback(background)).
					settled = true;
					if (timeoutHandle) clearTimeout(timeoutHandle);
					child.stdout?.removeListener("data", foregroundStdoutHandler);
					child.stderr?.removeListener("data", foregroundStderrHandler);
					const snap = snapshot();
					onTimeout(child, snap.stdout, snap.stderr);
					resolve({
						...snap,
						exitCode: null,
						timedOut: true,
						aborted: false,
						interrupted: false,
						backgrounded: true,
					});
				} else {
					timedOut = true;
					if (child.pid !== undefined) killProcess(child.pid, "SIGTERM");
				}
			}, timeoutMs);
		}
	});
}

// EOL marker used by the output formatter below. Matches BashTool.tsx const.
const EOL = "\n";

// Build the Bash tool's text content using Claude Code's pattern from
// BashTool.tsx:484-507 (`mapToolResultToToolResultBlockParam`).
function formatBashOutput(
	stdout: string,
	stderr: string,
	exitCode: number | null,
	timedOut: boolean,
	aborted: boolean,
	timeoutMs: number,
): string {
	let processedStdout = stdout;
	if (processedStdout) {
		processedStdout = processedStdout.replace(/^(\s*\n)+/, "").trimEnd();
	}
	let errorMessage = stderr.trim();
	if (aborted && !timedOut) {
		if (errorMessage) errorMessage += EOL;
		errorMessage += "<error>Command was aborted before completion</error>";
	}
	if (timedOut) {
		const msg = `Command timed out after ${formatDuration(timeoutMs)}`;
		errorMessage = errorMessage ? `${msg} ${errorMessage}` : msg;
	}
	if (exitCode !== null && exitCode !== 0 && !aborted && !timedOut) {
		errorMessage = errorMessage
			? `${errorMessage}\nExit code ${exitCode}`
			: `Exit code ${exitCode}`;
	}
	return [processedStdout, errorMessage].filter(Boolean).join(EOL);
}

// ============================================================================
// DiskTaskOutput (ported verbatim from claude-code/utils/task/diskOutput.ts)
//
// A queue-based async file writer with a 5GB disk cap. Each task gets one
// DiskTaskOutput instance whose `append()` calls never block — they push to a
// queue and a single drain loop flushes chunks via a file handle. This avoids
// the memory ballooning that comes from chaining .then() on every chunk.
//
// NOTE: We do NOT include the O_NOFOLLOW security flag (Windows doesn't
// expose it through libuv). picc-bash runs inside pi's TUI which doesn't have
// a sandbox attack surface to defend against.
// ============================================================================

const MAX_TASK_OUTPUT_BYTES = 5 * 1024 * 1024 * 1024;
const MAX_TASK_OUTPUT_BYTES_DISPLAY = "5GB";

class DiskTaskOutput {
	#path: string;
	#fileHandle: Awaited<ReturnType<typeof open>> | null = null;
	#queue: string[] = [];
	#bytesWritten = 0;
	#capped = false;
	#flushPromise: Promise<void> | null = null;
	#flushResolve: (() => void) | null = null;

	constructor(taskId: string) {
		this.#path = getTaskOutputPath(taskId);
	}

	append(content: string): void {
		if (this.#capped) return;
		// content.length (UTF-16 code units) undercounts UTF-8 bytes by at most ~3×.
		// Acceptable for a coarse disk-fill guard — avoids re-scanning every chunk.
		this.#bytesWritten += content.length;
		if (this.#bytesWritten > MAX_TASK_OUTPUT_BYTES) {
			this.#capped = true;
			this.#queue.push(
				`\n[output truncated: exceeded ${MAX_TASK_OUTPUT_BYTES_DISPLAY} disk cap]\n`,
			);
		} else {
			this.#queue.push(content);
		}
		if (!this.#flushPromise) {
			this.#flushPromise = new Promise<void>((resolve) => {
				this.#flushResolve = resolve;
			});
			void this.#drain();
		}
	}

	flush(): Promise<void> {
		return this.#flushPromise ?? Promise.resolve();
	}

	cancel(): void {
		this.#queue.length = 0;
	}

	async #drainAllChunks(): Promise<void> {
		while (true) {
			try {
				if (!this.#fileHandle) {
					await mkdir(getTasksDir(), { recursive: true });
					this.#fileHandle = await open(
						this.#path,
						process.platform === "win32"
							? "a"
							: fsConstants.O_WRONLY |
									fsConstants.O_APPEND |
									fsConstants.O_CREAT,
					);
				}
				while (true) {
					await this.#writeAllChunks();
					if (this.#queue.length === 0) break;
				}
			} finally {
				if (this.#fileHandle) {
					const fh = this.#fileHandle;
					this.#fileHandle = null;
					await fh.close();
				}
			}
			// another .append() may have raced in while we were closing — loop back.
			if (this.#queue.length) continue;
			break;
		}
	}

	#writeAllChunks(): Promise<void> {
		// No awaits: appendFile() takes the buffer synchronously and the buffer
		// captures all queued strings. Adding `await` here would pin the queue.
		const fh = this.#fileHandle;
		if (!fh) throw new Error("DiskTaskOutput: fileHandle is null");
		return fh.appendFile(this.#queueToBuffers());
	}

	#queueToBuffers(): Buffer {
		const queue = this.#queue.splice(0, this.#queue.length);
		let totalLength = 0;
		for (const str of queue) totalLength += Buffer.byteLength(str, "utf8");
		const buffer = Buffer.allocUnsafe(totalLength);
		let offset = 0;
		for (const str of queue) offset += buffer.write(str, offset, "utf8");
		return buffer;
	}

	async #drain(): Promise<void> {
		try {
			await this.#drainAllChunks();
		} catch (e) {
			// Transient fs errors (EMFILE on busy CI, EPERM on Windows pending-
			// delete): log once, retry if queue still has data, then give up.
			console.error("[picc-bash] DiskTaskOutput drain error:", e);
			if (this.#queue.length > 0) {
				try {
					await this.#drainAllChunks();
				} catch (e2) {
					console.error("[picc-bash] DiskTaskOutput drain retry failed:", e2);
				}
			}
		} finally {
			const resolve = this.#flushResolve;
			this.#flushPromise = null;
			this.#flushResolve = null;
			if (resolve) resolve();
		}
	}
}

// ============================================================================
// Background task lifecycle
// ============================================================================

// 'l' = local_bash (matches Claude Code's TASK_ID_PREFIXES.local_bash).
function newTaskId(): string {
	return generateTaskId("l");
}

interface BackgroundExistingForegroundTaskArgs {
	child: ChildProcess;
	/** Output already captured in memory before the timeout fired. */
	stdout: string;
	stderr: string;
	id: string;
	command: string;
	description: string | undefined;
	ctx: ExtensionContext;
}

/**
 * Promote an already-running foreground child to a background task instead of
 * killing it on timeout.
 *
 * Mirrors claude-code's `ShellCommand.background(taskId)` (`utils/ShellCommand.ts:349-366`)
 * plus the foreground→background hand-off in
 * `BashTool.tsx` (`backgroundExistingForegroundTask`). Unlike `startBackgroundTask` —
 * which spawns a brand-new process — this reuses the live foreground child so no
 * work or already-emitted output is lost:
 *   - seeds the task output file and pre-loads the already-captured stdout/stderr
 *   - re-points the child's streams at the task's `DiskTaskOutput`
 *   - registers the `BackgroundTask` and re-wires exit/error handlers so the
 *     usual completion notification fires when the process finishes
 *
 * The caller has already detached the foreground stream listeners (see
 * `executeForeground`'s timeout path); this function attaches the task ones.
 */
function backgroundExistingForegroundTask(
	args: BackgroundExistingForegroundTaskArgs,
): BackgroundTask {
	const { child, stdout, stderr, id, command, description, ctx } = args;
	const outputPath = getTaskOutputPath(id, ctx);
	ensureTasksDir(ctx);
	writeFileSync(outputPath, "", "utf-8");

	const task: BackgroundTask = {
		id,
		command,
		description,
		status: "running",
		exitCode: null,
		outputPath,
		startedAt: Date.now(),
		pid: child.pid ?? undefined,
		interrupted: false,
	};
	upsertTask(task);

	const disk = new DiskTaskOutput(id);
	// Pre-load output captured during the foreground phase so the task file is
	// complete from the moment the model Reads it.
	if (stdout) disk.append(stdout);
	if (stderr) disk.append(stderr);

	child.stdout?.on("data", (chunk: Buffer) => {
		disk.append(chunk.toString("utf-8"));
	});
	child.stderr?.on("data", (chunk: Buffer) => {
		disk.append(chunk.toString("utf-8"));
	});

	child.on("exit", (code) => {
		const currentTask = getTask(id);
		// TaskStop has already recorded the intentional stop. Do not let the
		// child-process exit replace it with a failure or emit a noisy warning.
		if (currentTask?.status === "killed") return;
		const status: TaskStatus = code === 0 ? "completed" : "failed";
		const updated: BackgroundTask = {
			...(currentTask ?? task),
			status,
			exitCode: code,
			completedAt: Date.now(),
		};
		upsertTask(updated);
		notifyTaskComplete(updated);
	});

	child.on("error", () => {
		const currentTask = getTask(id);
		if (currentTask?.status === "killed") return;
		const updated: BackgroundTask = {
			...(currentTask ?? task),
			status: "failed",
			completedAt: Date.now(),
			interrupted: true,
		};
		upsertTask(updated);
		notifyTaskComplete(updated);
	});

	return task;
}

async function startBackgroundTask(
	command: string,
	description: string | undefined,
	cwd: string,
	ctx: ExtensionContext,
): Promise<BackgroundTask> {
	const id = newTaskId();
	const outputPath = getTaskOutputPath(id, ctx);
	// Eagerly seed the output file so the model can `Read` it immediately
	// even before any data arrives (matches Claude Code's initTaskOutput
	// which uses O_EXCL — we use a plain writeFileSync).
	ensureTasksDir(ctx);
	writeFileSync(outputPath, "", "utf-8");

	const { shell, args } = resolveShell(command);

	const child: ChildProcess = spawn(shell, args, {
		cwd,
		env: { ...process.env },
		stdio: ["ignore", "pipe", "pipe"],
		detached: process.platform !== "win32", // Unix: own process group so we can kill the tree
		windowsHide: true,
	});

	const task: BackgroundTask = {
		id,
		command,
		description,
		status: "running",
		exitCode: null,
		outputPath,
		startedAt: Date.now(),
		pid: child.pid ?? undefined,
		interrupted: false,
	};
	upsertTask(task);

	const disk = new DiskTaskOutput(id);
	child.stdout?.on("data", (chunk: Buffer) => {
		disk.append(chunk.toString("utf-8"));
	});
	child.stderr?.on("data", (chunk: Buffer) => {
		disk.append(chunk.toString("utf-8"));
	});

	child.on("exit", (code) => {
		// No `[Exit code: N]` trailer in the output file — Claude Code doesn't
		// write exit codes to the task file. Exit code lives only on the
		// structured `details.exitCode` returned to the model.
		const currentTask = getTask(id);
		// Preserve TaskStop's intentional stop, as in the timeout-promoted path.
		if (currentTask?.status === "killed") return;
		const status: TaskStatus = code === 0 ? "completed" : "failed";
		const updated: BackgroundTask = {
			...(currentTask ?? task),
			status,
			exitCode: code,
			completedAt: Date.now(),
		};
		upsertTask(updated);
		notifyTaskComplete(updated);
	});

	child.on("error", () => {
		const currentTask = getTask(id);
		if (currentTask?.status === "killed") return;
		const updated: BackgroundTask = {
			...(currentTask ?? task),
			status: "failed",
			completedAt: Date.now(),
			interrupted: true,
		};
		upsertTask(updated);
		notifyTaskComplete(updated);
	});

	return task;
}

/**
 * Announce a background-task completion.
 *
 * `ctx.ui.notify` is a *display* channel: it is a no-op in headless hosts (the
 * Claude shim, RPC mode), so relying on it alone meant nobody — not the host
 * and not the model — ever learned the task had finished. That is the
 * "backgrounded command hangs forever" symptom.
 *
 * So we also push a custom message into the session transcript. That surfaces
 * in the host's chat and gives the model a chance to react. The UI toast is
 * kept for interactive pi sessions, where it is still the right affordance.
 */
function notifyTaskComplete(task: BackgroundTask): void {
	const desc = task.description ?? task.command.slice(0, 60);
	const ok = task.status === "completed";
	const msg = ok
		? `Background task "${desc}" completed (exit ${task.exitCode})`
		: `Background task "${desc}" ${task.status} (exit ${task.exitCode ?? "?"})`;

	// 1. Transcript: the channel a headless host actually renders.
	if (messageSender) {
		try {
			messageSender({
				customType: "picc-bash-task-complete",
				content: `${msg}. Output: ${task.outputPath}`,
				display: true,
				details: {
					taskId: task.id,
					status: task.status,
					exitCode: task.exitCode,
					outputPath: task.outputPath,
					command: task.command,
					description: task.description,
				},
			});
		} catch {
			// Sending is best-effort; never let a notification break teardown.
		}
	}

	// 2. UI toast: interactive sessions only (no-op in headless).
	const ctx = activeContext();
	if (!ctx) return;
	try {
		ctx.ui.notify(msg, ok ? "info" : "warning");
	} catch {
		// UI may not be available in non-interactive modes.
	}
}

// ============================================================================
// Extension
// ============================================================================

export default function (pi: ExtensionAPI) {
	// Capture the transcript sender once. `sendMessage` is how a background-task
	// completion reaches a headless host (and the model); see
	// `notifyTaskComplete`.
	if (typeof pi.sendMessage === "function") {
		messageSender = (message) => {
			// No `deliverAs: "nextTurn"` and no `triggerTurn`: the former parks
			// the message until a turn that may never arrive, the latter starts
			// a new model run. We want it appended to the transcript *now* — pi
			// emits message_start/message_end for it, which is what the host
			// renders and what the model sees on its next call.
			pi.sendMessage(message);
		};
	}

	pi.on("session_start", (_event, ctx) => {
		extensionContext = ctx;
		// Reap stale output files from prior sessions (best-effort).
		cleanupOldOutputFiles();
	});

	pi.on("session_shutdown", (event) => {
		// Reap before dropping the context: a detached background task leaks a
		// whole process group if it outlives the session.
		reapBackgroundTasks(event?.reason ?? "shutdown");
		extensionContext = undefined;
		toolCallContext = undefined;
		cleanupOldOutputFiles();
	});

	// ---- Bash (foreground + background) -------------------------------------

	// Description text (verbatim from claude-code/tools/BashTool/BashTool.tsx:62-91,
	// BashTool.tsx:228-244 + tools/BashTool/prompt.ts).
	const BASH_DESCRIPTION_TEXT = `Clear, concise description of what this command does in active voice. Never use words like "complex" or "risk" in the description - just describe what it does.

For simple commands (git, npm, standard CLI tools), keep it brief (5-10 words):
- ls \u2192 "List files in current directory"
- git status \u2192 "Show working tree status"
- npm install \u2192 "Install package dependencies"

For commands that are harder to parse at a glance (piped commands, obscure flags, etc.), add enough context to clarify what it does:
- find . -name "*.tmp" -exec rm {} \\; \u2192 "Find and delete all .tmp files recursively"
- git reset --hard origin/main \u2192 "Discard all local changes and match remote main"
- curl -s url | jq '.data[]' \u2192 "Fetch JSON from URL and extract data array elements"`;

	const bashProperties = {
		command: Type.String({ description: "The command to execute" }),
		timeout: Type.Optional(
			Type.Number({
				description: `Optional timeout in milliseconds (max ${getMaxTimeoutMs()})`,
			}),
		),
		description: Type.Optional(
			Type.String({
				description: BASH_DESCRIPTION_TEXT,
			}),
		),
		...(isBackgroundDisabled
			? {}
			: {
					run_in_background: Type.Optional(
						Type.Boolean({
							description:
								"Set to true to run this command in the background. Use read to read the output later.",
						}),
					),
				}),
	} as const;

	// Long-form Bash instructions, verbatim from
	// claude-code/tools/BashTool/prompt.ts `getSimplePrompt()` (line 354+),
	// including the commit/PR sections. Surfaced via `description`.
	const BASH_TOOL_DESCRIPTION = `Executes a given bash command and returns its output.

The working directory persists between commands, but shell state does not. The shell environment is initialized from the user's profile (bash or zsh).

IMPORTANT: Avoid using this tool to run \`find\`, \`grep\`, \`cat\`, \`head\`, \`tail\`, \`sed\`, \`awk\`, or \`echo\` commands, unless explicitly instructed or after you have verified that a dedicated tool cannot accomplish your task. Instead, use the appropriate dedicated tool as this will provide a much better experience for the user:

- File search: Use Glob (NOT find or ls)
- Content search: Use grep (NOT grep or rg)
- Read files: Use read (NOT cat/head/tail)
- Edit files: Use edit (NOT sed/awk)
- Write files: Use write (NOT echo >/cat <<EOF)
- Communication: Output text directly (NOT echo/printf)
While the bash tool can do similar things, it's better to use the built-in tools as they provide a better user experience and make it easier to review tool calls and give permission.

# Instructions
- If your command will create new directories or files, first use this tool to run \`ls\` to verify the parent directory exists and is the correct location.
- Always quote file paths that contain spaces with double quotes in your command (e.g., cd "path with spaces/file.txt")
- Try to maintain your current working directory throughout the session by using absolute paths and avoiding usage of \`cd\`. You may use \`cd\` if the User explicitly requests it. In particular, never prepend \`cd <current-directory>\` to a \`git\` command — \`git\` already operates on the current working tree, and the compound triggers a permission prompt.
- You may specify an optional timeout in milliseconds (up to 600000ms / 10 minutes). By default, your command will timeout after 120000ms (2 minutes).
- You can use the \`run_in_background\` parameter to run the command in the background. Only use this if you don't need the result immediately and are OK being notified when the command completes later. You do not need to check the output right away - you'll be notified when it finishes. You do not need to use '&' at the end of the command when using this parameter.
- When issuing multiple commands:
- If the commands are independent and can run in parallel, make multiple bash tool calls in a single message. Example: if you need to run "git status" and "git diff", send a single message with two bash tool calls in parallel.
- If the commands depend on each other and must run sequentially, use a single bash call with '&&' to chain them together.
- Use ';' only when you need to run commands sequentially but don't care if earlier commands fail.
- DO NOT use newlines to separate commands (newlines are ok in quoted strings).
- For git commands:
- Prefer to create a new commit rather than amending an existing commit.
- Before running destructive operations (e.g., git reset --hard, git push --force, git checkout --), consider whether there is a safer alternative that achieves the same goal. Only use destructive operations when they are truly the best approach.
- Never skip hooks (--no-verify) or bypass signing (--no-gpg-sign, -c commit.gpgsign=false) unless the user has explicitly asked for it. If a hook fails, investigate and fix the underlying issue.
- Avoid unnecessary \`sleep\` commands:
- Do not sleep between commands that can run immediately — just run them.
- If your command is long running and you would like to be notified when it finishes — use \`run_in_background\`. No sleep needed.
- Do not retry failing commands in a sleep loop — diagnose the root cause.
- If waiting for a background task you started with \`run_in_background\`, you will be notified when it completes — do not poll.
- If you must poll an external process, use a check command (e.g. \`gh run view\`) rather than sleeping first.
- If you must sleep, keep the duration short to avoid blocking the user.


# Committing changes with git

Only create commits when requested by the user. If unclear, ask first. When the user asks you to create a new git commit, follow these steps carefully:

You can call multiple tools in a single response. When multiple independent pieces of information are requested and all commands are likely to succeed, run multiple tool calls in parallel for optimal performance. The numbered steps below indicate which commands should be batched in parallel.

Git Safety Protocol:
- NEVER update the git config
- NEVER run destructive git commands (push --force, reset --hard, checkout ., restore ., clean -f, branch -D) unless the user explicitly requests these actions. Taking unauthorized destructive actions is unhelpful and can result in lost work, so it's best to ONLY run these commands when given direct instructions 
- NEVER skip hooks (--no-verify, --no-gpg-sign, etc) unless the user explicitly requests it
- NEVER run force push to main/master, warn the user if they request it
- CRITICAL: Always create NEW commits rather than amending, unless the user explicitly requests a git amend. When a pre-commit hook fails, the commit did NOT happen — so --amend would modify the PREVIOUS commit, which may result in destroying work or losing previous changes. Instead, after hook failure, fix the issue, re-stage, and create a NEW commit
- When staging files, prefer adding specific files by name rather than using "git add -A" or "git add .", which can accidentally include sensitive files (.env, credentials) or large binaries
- NEVER commit changes unless the user explicitly asks you to. It is VERY IMPORTANT to only commit when explicitly asked, otherwise the user will feel that you are being too proactive

1. Run the following bash commands in parallel, each using the bash tool:
  - Run a git status command to see all untracked files. IMPORTANT: Never use the -uall flag as it can cause memory issues on large repos.
  - Run a git diff command to see both staged and unstaged changes that will be committed.
  - Run a git log command to see recent commit messages, so that you can follow this repository's commit message style.
2. Analyze all staged changes (both previously staged and newly added) and draft a commit message:
  - Summarize the nature of the changes (eg. new feature, enhancement to an existing feature, bug fix, refactoring, test, docs, etc.). Ensure the message accurately reflects the changes and their purpose (i.e. "add" means a wholly new feature, "update" means an enhancement to an existing feature, "fix" means a bug fix, etc.).
  - Do not commit files that likely contain secrets (.env, credentials.json, etc). Warn the user if they specifically request to commit those files
  - Draft a concise (1-2 sentences) commit message that focuses on the "why" rather than the "what"
  - Ensure it accurately reflects the changes and their purpose
3. Run the following commands in parallel:
  - Add relevant untracked files to the staging area.
  - Create the commit with a message ending with:
   Co-Authored-By: Pi Agent <noreply@pi.dev>
  - Run git status after the commit completes to verify success.
   Note: git status depends on the commit completing, so run it sequentially after the commit.
4. If the commit fails due to pre-commit hook: fix the issue and create a NEW commit

Important notes:
- NEVER run additional commands to read or explore code, besides git bash commands
- NEVER use the TaskCreate or Agent tools
- DO NOT push to the remote repository unless the user explicitly asks you to do so
- IMPORTANT: Never use git commands with the -i flag (like git rebase -i or git add -i) since they require interactive input which is not supported.
- IMPORTANT: Do not use --no-edit with git rebase commands, as the --no-edit flag is not a valid option for git rebase.
- If there are no changes to commit (i.e., no untracked files and no modifications), do not create an empty commit
- In order to ensure good formatting, ALWAYS pass the commit message via a HEREDOC, a la this example:
<example>
git commit -m "$(cat <<'EOF'
   Commit message here.

   Co-Authored-By: Pi Agent <noreply@pi.dev>
   EOF
   )"
</example>

# Creating pull requests
Use the gh command via the bash tool for ALL GitHub-related tasks including working with issues, pull requests, checks, and releases. If given a Github URL use the gh command to get the information needed.

IMPORTANT: When the user asks you to create a pull request, follow these steps carefully:

1. Run the following bash commands in parallel using the bash tool, in order to understand the current state of the branch since it diverged from the main branch:
  - Run a git status command to see all untracked files (never use -uall flag)
  - Run a git diff command to see both staged and unstaged changes that will be committed
  - Check if the current branch tracks a remote branch and is up to date with the remote, so you know if you need to push to the remote
  - Run a git log command and \`git diff [base-branch]...HEAD\` to understand the full commit history for the current branch (from the time it diverged from the base branch)
2. Analyze all changes that will be included in the pull request, making sure to look at all relevant commits (NOT just the latest commit, but ALL commits that will be included in the pull request!!!), and draft a pull request title and summary:
  - Keep the PR title short (under 70 characters)
  - Use the description/body for details, not the title
3. Run the following commands in parallel:
  - Create new branch if needed
  - Push to remote with -u flag if needed
  - Create PR using gh pr create with the format below. Use a HEREDOC to pass the body to ensure correct formatting.
<example>
gh pr create --title "the pr title" --body "$(cat <<'EOF'
## Summary
<1-3 bullet points>

## Test plan
[Bulleted markdown checklist of TODOs for testing the pull request...]

🤖 Generated with [Pi Agent](https://pi.dev/)
EOF
)"
</example>

Important:
- DO NOT use the TaskCreate or Agent tools
- Return the PR URL when you're done, so the user can see it

# Other common operations
- View comments on a Github PR: gh api repos/foo/bar/pulls/123/comments`;
	const BASH_PROMPT_SNIPPET =
		"Executes a given bash command and returns its output.";

	// Single-line guideline replacing the old multi-line getBashPromptGuidelines()
	// (the long-form instructions now live in BASH_PROMPT_SNIPPET above).
	const BASH_PROMPT_GUIDELINE =
		"Prefer dedicated tools over bash when one fits (read, edit, write, Glob, grep) — reserve bash for shell-only operations.";

	pi.registerTool({
		name: config.toolName,
		label: config.toolName,
		// Claude Code's Bash tool shows a different description here vs the
		// schema description: per BashTool.tsx:268-273 the runtime description
		// is `description || "Run shell command"`. We emulate that by giving
		// the dynamic form via promptGuidelines (the long-form instructions)
		// and keeping a short, Claude-Code-style description for the model.
		description: BASH_TOOL_DESCRIPTION,
		promptSnippet: BASH_PROMPT_SNIPPET,
		promptGuidelines: [BASH_PROMPT_GUIDELINE],
		parameters: Type.Object(bashProperties),
		// Custom call rendering: the built-in bash tool shows `(timeout Ns)`
		// because its timeout is in SECONDS. picc-bash's timeout is in ms
		// (Claude Code compatible), so without this the TUI falls back to raw
		// JSON.stringify(args) and shows e.g. "timeout": 600000 — which reads
		// as "(timeout 600000s)". Render it the Claude Code way instead: the same
		// formatDuration(ms, { hideTrailingZeros }) call ShellTimeDisplay.tsx makes,
		// so 600000ms -> (timeout 10m). The suffix is shown only when a timeout was
		// explicitly provided (omitted when the default applies), matching the
		// built-in bash convention.
		renderCall(args, theme, context) {
			const command = typeof args.command === "string" ? args.command : "";
			let text = theme.fg("toolTitle", theme.bold(`$ ${command}`));
			const requested = (args as { timeout?: unknown }).timeout;
			if (typeof requested === "number" && requested > 0) {
				const timeoutMs = Math.min(Math.max(requested, 1), getMaxTimeoutMs());
				text += theme.fg(
					"muted",
					` (timeout ${formatDuration(timeoutMs, { hideTrailingZeros: true })})`,
				);
			}
			const t =
				(context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
			t.setText(text);
			return t;
		},

		async execute(toolCallId, params, signal, _onUpdate, ctx) {
			// `session_start` only fires when the host calls
			// `session.bindExtensions()`. Headless hosts may not, so remember the
			// context a tool call hands us — it is what background-task
			// notifications need to render.
			toolCallContext = ctx;
			const { command, timeout, description } = params;
			const runInBackground = isBackgroundDisabled
				? false
				: Boolean(
						(params as { run_in_background?: boolean }).run_in_background,
					);

			if (runInBackground) {
				const task = await startBackgroundTask(
					command,
					description,
					ctx.cwd,
					ctx,
				);
				// Mirror Claude Code BashTool.tsx:612-618 — include the output
				// path in the tool result so the model can Read it directly.
				const text = `Command running in background with ID: ${task.id}. Output is being written to: ${task.outputPath}`;
				const result: BashToolResult = {
					content: [tc(text)],
					details: { backgroundTaskId: task.id },
				};
				return result;
			}

			let effectiveTimeout: number;
			try {
				effectiveTimeout = resolveTimeoutMs(timeout);
			} catch (err) {
				// Surface an invalid timeout as an error result. pi's runtime
				// only marks a result as an error when execute() throws, so
				// re-throw with the validation message.
				throw err instanceof Error ? err : new Error(String(err));
			}

			// Auto-background on timeout (mirrors claude-code
			// BashTool.tsx:880 `shouldAutoBackground`): enabled unless background
			// tasks are disabled, and only for commands allowed to background
			// (i.e. not `sleep`).
			const shouldAutoBackground =
				!isBackgroundDisabled && isAutobackgroundingAllowed(command);

			let backgroundedTask: BackgroundTask | undefined;
			const result = await executeForeground(
				command,
				ctx.cwd,
				effectiveTimeout,
				signal,
				{
					onTimeout: shouldAutoBackground
						? (child, capturedStdout, capturedStderr) => {
								backgroundedTask = backgroundExistingForegroundTask({
									child,
									stdout: capturedStdout,
									stderr: capturedStderr,
									id: newTaskId(),
									command,
									description,
									ctx,
								});
							}
						: undefined,
				},
			);

			// If the timed-out command was promoted to a background task, return
			// the same shape as an explicit `run_in_background` result (no error):
			// the model reads the output file and is notified on completion.
			if (result.backgrounded && backgroundedTask) {
				const text = `Command running in background with ID: ${backgroundedTask.id}. Output is being written to: ${backgroundedTask.outputPath}`;
				const bgResult: BashToolResult = {
					content: [tc(text)],
					details: { backgroundTaskId: backgroundedTask.id },
				};
				return bgResult;
			}

			// Build tool-result text per Claude Code's mapToolResultToToolResultBlockParam
			// (BashTool.tsx:484-507): [processedStdout, errorMessage, backgroundInfo].join('\n').
			const outputText = formatBashOutput(
				result.stdout,
				result.stderr,
				result.exitCode,
				result.timedOut,
				result.aborted,
				effectiveTimeout,
			);

			const baseDetails: BashToolDetails = {};
			if (result.exitCode !== null && result.exitCode !== 0) {
				baseDetails.exitCode = result.exitCode;
			}
			if (result.timedOut) {
				baseDetails.timedOut = true;
				baseDetails.timeoutMs = effectiveTimeout;
			}
			if (result.interrupted) {
				baseDetails.interrupted = true;
			} else if (result.aborted) {
				baseDetails.aborted = true;
			}

			// Large output: persist the full result to the session tool-results dir
			// and replace the model-facing content with a `<persisted-output>`
			// envelope (Claude Code parity — toolResultStorage.ts
			// `maybePersistLargeToolResult` / `buildLargeToolResultMessage`).
			const fullText = outputText || "(no output)";
			const persisted = persistLargeOutputIfExceeds(fullText, toolCallId, ctx);
			const finalText = persisted ? persisted.contentText : fullText;
			if (persisted) {
				baseDetails.persistedOutputPath = persisted.persistedOutputPath;
				baseDetails.persistedOutputSize = persisted.persistedOutputSize;
			}

			const hasError =
				result.timedOut ||
				result.aborted ||
				(result.exitCode !== null && result.exitCode !== 0);
			// pi's agent runtime flags a tool result as an error ONLY when
			// execute() throws (see executePreparedToolCall in pi-agent-core: a
			// resolved promise always yields isError:false and any `isError`
			// property on the returned object is ignored). pi's own built-in
			// bash tool therefore throws an Error whose message is the full
			// output plus a status line on abort / timeout / non-zero exit.
			// Mirror that: `finalText` already contains the exit-code / timeout /
			// abort text (and the `<persisted-output>` envelope when oversized),
			// so it becomes the error message. The model still receives the full
			// output, but the result is now correctly rendered as a failure.
			if (hasError) {
				throw new Error(finalText);
			}
			return {
				content: [tc(finalText)],
				details: baseDetails,
			};
		},
	});

	// ---- TaskStop ------------------------------------------------------------
	//
	// Canonical name is TaskStop (matching Claude Code's TASK_STOP_TOOL_NAME).
	//
	// Schema, description, prompt, and success message are aligned with Claude
	// Code (tools/TaskStopTool/TaskStopTool.ts:14-29, 142; prompt.ts:3-9).
	// Claude Code's stopTask() resolves a task by id, validates it is running,
	// calls taskImpl.kill(taskId, setAppState) (which dispatches to
	// LocalShellTask.kill for local_bash tasks), then returns the success
	// message. picc-bash mirrors this against its own task registry:
	// lookup → running check → killProcess(pid) → upsert.

	const taskStopSchema = Type.Object({
		task_id: Type.Optional(
			Type.String({ description: "The ID of the background task to stop." }),
		),
		shell_id: Type.Optional(
			Type.String({
				description: "Deprecated: use task_id instead.",
			}),
		),
	});

	const TASK_STOP_DESCRIPTION = `- Stops a running background task by its ID
- Takes a task_id parameter identifying the task to stop
- Returns a success or failure status
- Use this tool when you need to terminate a long-running task`;

	const taskStopHandler = async (
		_toolCallId: string,
		params: { task_id?: string; shell_id?: string },
	): Promise<TaskStopResult> => {
		// Support both task_id and shell_id (deprecated KillShell compat).
		const id = params.task_id ?? params.shell_id;
		if (!id) {
			const payload: TaskStopDetails = {
				message: "Missing required parameter: task_id",
				task_id: "",
				task_type: "local_bash",
			};
			// pi's runtime marks a tool result as an error only when execute()
			// throws; a resolved object's `isError` is ignored. Throw so the failure is
			// rendered/reported as an error (message carries the JSON payload).
			throw new Error(JSON.stringify(payload));
		}

		const task = getTask(id);
		if (!task) {
			const payload: TaskStopDetails = {
				message: `No task found with ID: ${id}`,
				task_id: id,
				task_type: "local_bash",
			};
			// pi's runtime marks a tool result as an error only when execute()
			// throws; a resolved object's `isError` is ignored. Throw so the failure is
			// rendered/reported as an error (message carries the JSON payload).
			throw new Error(JSON.stringify(payload));
		}

		if (task.status !== "running") {
			const payload: TaskStopDetails = {
				message: `Task ${id} is not running (status: ${task.status})`,
				task_id: id,
				task_type: "local_bash",
				command: task.command,
				alreadyExited: true,
			};
			// pi's runtime marks a tool result as an error only when execute()
			// throws; a resolved object's `isError` is ignored. Throw so the failure is
			// rendered/reported as an error (message carries the JSON payload).
			throw new Error(JSON.stringify(payload));
		}

		if (task.pid !== undefined) {
			// Kill the whole process group on Unix: the task was spawned
			// `detached`, so signalling only the leader can leave grandchildren
			// (e.g. `sh -c "…"` children) running.
			killTaskProcess(task.pid);
		}

		const updated: BackgroundTask = {
			...task,
			status: "killed",
			exitCode: null,
			completedAt: Date.now(),
			interrupted: true,
		};
		upsertTask(updated);

		// Claude Code's success message format (TaskStopTool.ts:131-136):
		// `Successfully stopped task: <id> (<command>)`. We emit the full
		// payload as JSON-stringified text in `content`, matching Claude Code's
		// `mapToolResultToToolResultBlockParam` (`jsonStringify(output)`).
		const payload: TaskStopDetails = {
			message: `Successfully stopped task: ${updated.id} (${updated.command})`,
			task_id: updated.id,
			task_type: "local_bash",
			command: updated.command,
		};
		return {
			content: [tc(JSON.stringify(payload))],
			details: payload,
		};
	};

	const TASK_STOP_PROMPT = "";

	pi.registerTool({
		name: "TaskStop",
		label: "Stop Task",
		description: TASK_STOP_DESCRIPTION,
		promptSnippet: "Kill a running background task by task_id",
		promptGuidelines: [TASK_STOP_PROMPT],
		parameters: taskStopSchema,
		execute: taskStopHandler,
	});
}
