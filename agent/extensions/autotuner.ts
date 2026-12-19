/**
 * AutoTuner model gateway for Pi.
 *
 * Registers the dynamic `autotuner` provider whose catalogue comes from
 * AutoTuner's authenticated loopback control API (docs/control-api.md in the
 * AutoTuner repository). Every scanned, runnable GGUF model therefore appears
 * under provider "AutoTuner" in Pi's native `/model` selector. Selecting one
 * asks AutoTuner to perform its serialized stop/configure/start/health-check
 * transition through `POST /api/v1/switch` while Pi shows a status line, so the
 * first chat request never hangs silently for minutes. Chat traffic itself is
 * sent through AutoTuner's OpenAI proxy, which keeps the requested model active.
 *
 * Credential discovery order (first hit wins):
 *   1. AUTOTUNER_API_URL + AUTOTUNER_API_KEY (or AUTOTUNER_CONTROL_API_KEY)
 *   2. AUTOTUNER_CONTROL_API_PORT (+ key from 1)
 *   3. <AUTOTUNER_DATA_DIR|~/.autotuner>/control_api.json  (AutoTuner ≥ 5.3.9),
 *      but only while it carries a token. AutoTuner rewrites the file without a
 *      token whenever the gateway stops (app closed, API switched off, a second
 *      instance exiting), so a token-less sidecar is treated as "AutoTuner is
 *      not running right now" rather than as a veto.
 *   4. <AUTOTUNER_DATA_DIR|~/.autotuner>/autotuner_settings.json, scanned with
 *      regular expressions only. The file holds benchmark results and can be
 *      tens of megabytes, so it is never JSON-parsed here. Its persisted
 *      `control_api_enabled: false` is the only file-based veto.
 *
 * Credentials are re-read whenever Pi opens `/model` while unconfigured and on
 * every session start, so AutoTuner may be started after Pi. A model that this
 * Pi process loaded is unloaded again when Pi quits (not on /new, /resume,
 * /fork or /reload); AUTOTUNER_UNLOAD_ON_EXIT=0 keeps it running. The last
 * interactively selected or chatted model across AutoTuner, subscription
 * providers (Abos), and API providers is remembered in
 * `<PI_CODING_AGENT_DIR|~/.pi/agent>/autotuner-state.json` (gitignored). On the
 * next fresh interactive startup or `/new` (when `ctx.hasUI`, no explicit CLI
 * `--model`/`--provider`/`--models` override, and no existing session message
 * history is present), Pi restores the model that the last chat ended with:
 * non-AutoTuner subscription/API choices are restored without being hijacked by
 * a background AutoTuner server (`AUTOTUNER_AUTO_SELECT_ACTIVE=always` forces
 * adopting any running AutoTuner server); AutoTuner choices adopt an already
 * running/loading AutoTuner model when current/manual or lazily restore the
 * saved `lastModelId` (falling back to the last subscription/API model if
 * AutoTuner is closed without clearing `restoreOnStart`).
 * `AUTOTUNER_RESTORE_LAST_MODEL=0` disables automatic restoration and
 * `AUTOTUNER_AUTO_SELECT_ACTIVE=0` disables adopting running AutoTuner models.
 *
 * Token policy: AutoTuner advertises a fixed `max_tokens` (16384) that
 * reasoning and the answer would share. This provider ignores it and lets Pi
 * size `max_tokens` from the remaining context on every request, so a model
 * may use its natural context. Pi's thinking level is not enforced as a hard
 * cut either: llama-server's `thinking_budget_tokens` would close the thinking
 * block once spent, so the level's budget is rewritten into a request in the
 * system prompt and only a safety net near the end of the context stays hard.
 * AUTOTUNER_THINKING_BUDGET=hard keeps llama-server's cut, =off sends nothing.
 *
 * `/autotuner` offers an interactive switcher plus status, models, switch,
 * lora, last, settings, set, reset, stop, runtimes, refresh, health and help
 * subcommands.
 */

import type {
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
	ProviderModelConfig,
} from "@earendil-works/pi-coding-agent";
import type { AutocompleteItem } from "@earendil-works/pi-tui";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

const PROVIDER_ID = "autotuner";
const PROVIDER_NAME = "AutoTuner";
const DEFAULT_PORT = 1233;
const MIN_TOKEN_LENGTH = 16;
/** Never authenticates; only satisfies Pi's registry while unconfigured. */
const PLACEHOLDER_KEY = "autotuner-not-configured";
const STATUS_KEY = "autotuner";
const SIDECAR_FILE = "control_api.json";
const SETTINGS_FILE = "autotuner_settings.json";
const STATE_FILE = "autotuner-state.json";
const MAX_SIDECAR_BYTES = 64 * 1024;
const MAX_STATE_BYTES = 16 * 1024;
const MAX_SETTINGS_BYTES = 512 * 1024 * 1024;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_CATALOGUE_ENTRIES = 10_000;
const DISCOVERY_TIMEOUT_MS = 4_000;
const CONTROL_TIMEOUT_MS = 6_000;
const SETTINGS_TIMEOUT_MS = 35_000;
const LORA_TIMEOUT_MS = 15_000;
const RUNTIMES_TIMEOUT_MS = 15_000;
/**
 * AutoTuner waits `timeout_s` (default 900 s since 5.3.9) for llama-server's
 * /health. The client sends that value explicitly and stays slightly above it
 * so the gateway, not a socket timeout, reports a slow load.
 */
const SWITCH_TIMEOUT_S = 900;
const SWITCH_TIMEOUT_MS = (SWITCH_TIMEOUT_S + 20) * 1000;
/** Bounded so quitting Pi never hangs on a stalled llama-server shutdown. */
const UNLOAD_TIMEOUT_MS = 10_000;
/**
 * Survives `/reload`, which re-evaluates this module: the reloaded instance
 * still knows that a model was loaded by this Pi process.
 */
const LOADED_BY_PI_FLAG = "__piAutotunerLoadedByPi";
const COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const SUBCOMMANDS: AutocompleteItem[] = [
	{ value: "status", label: "status", description: "Gateway- und Modellstatus anzeigen" },
	{ value: "models", label: "models", description: "Alle erkannten Modelle mit Lauffähigkeit auflisten" },
	{ value: "switch", label: "switch", description: "switch <model-id> [--runtime <id>] [--restart]: Modell über AutoTuner laden" },
	{ value: "lora", label: "lora", description: "lora [list|on <name> [scale]|off <name>|scale <name> <val>|apply ...|clear]: LoRAs live umschalten" },
	{ value: "last", label: "last", description: "Zuletzt über AutoTuner gestartetes Modell laden" },
	{ value: "settings", label: "settings", description: "settings [model-id]: AutoTuner-Tuning, Speicher & Limits anzeigen" },
	{ value: "set", label: "set", description: "set <key=value ...> [--model <id>] [--restart]: AutoTuner-Setting setzen" },
	{ value: "reset", label: "reset", description: "reset [model-id] [--restart]: Custom-Slot auf Auto zurücksetzen" },
	{ value: "stop", label: "stop", description: "stop [--force]: API-verwalteten (oder --force: manuellen) llama-server stoppen" },
	{ value: "runtimes", label: "runtimes", description: "Verfügbare llama-server-Builds (Runtimes) auflisten" },
	{ value: "refresh", label: "refresh", description: "Zugangsdaten neu lesen und Modellliste aktualisieren" },
	{ value: "health", label: "health", description: "Erreichbarkeit des Gateways ohne Token prüfen" },
	{ value: "help", label: "help", description: "Verwendung anzeigen" },
];
const LORA_SUBCOMMANDS: AutocompleteItem[] = [
	{ value: "lora list", label: "list", description: "Geladene LoRA-Adapter und aktive Scales anzeigen" },
	{ value: "lora on", label: "on", description: "lora on <id|name> [scale]: LoRA live aktivieren (merge)" },
	{ value: "lora off", label: "off", description: "lora off <id|name>: LoRA live deaktivieren (scale 0.0)" },
	{ value: "lora scale", label: "scale", description: "lora scale <id|name> <scale>: Scale live setzen (merge)" },
	{ value: "lora apply", label: "apply", description: "lora apply <id|name>=<scale> ...: Exakten LoRA-Stack live setzen" },
	{ value: "lora clear", label: "clear", description: "Alle vorgeladenen LoRAs live auf 0.0 setzen" },
];
/**
 * Error codes emitted by AutoTuner after it already stopped the previously
 * active llama-server (v5.4.9+). Only these clear our cached active-model
 * state; pre-stop rejections leave the previous server running untouched.
 */
const POST_STOP_FAILURE_CODES = new Set([
	"launch_failed",
	"launch_exception",
	"stop_timeout",
	"switch_timeout",
	"backend_exited",
	"backend_unavailable",
	"model_stopped",
]);

// ---------------------------------------------------------------------------
// Gateway configuration

type GatewaySource = "env" | "sidecar" | "settings" | "default";

interface GatewayConfig {
	/** Loopback origin without trailing slash, e.g. http://127.0.0.1:1233 */
	root: string;
	/** Bearer token; empty when unavailable. */
	token: string;
	/** Persisted "External control API" switch when known. */
	enabled: boolean | undefined;
	source: GatewaySource;
}

interface StoredCredentials {
	baseUrl?: string;
	port?: number;
	token?: string;
	enabled?: boolean;
}

export function isConfigured(gateway: GatewayConfig): boolean {
	return gateway.token.length >= MIN_TOKEN_LENGTH && gateway.enabled !== false;
}

function validPort(value: unknown): number | undefined {
	if (value === undefined || value === null || value === "") return undefined;
	const port = Number(value);
	return Number.isInteger(port) && port >= 1024 && port <= 65535 ? port : undefined;
}

/** Accepts only plain-http loopback origins; strips credentials, query, /v1. */
export function normalizeRoot(value: string): string {
	const parsed = new URL(value);
	if (parsed.protocol !== "http:") {
		throw new Error("AutoTuner gateway URL must use http on the loopback interface");
	}
	const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
	if (host !== "127.0.0.1" && host !== "localhost" && host !== "::1") {
		throw new Error("AutoTuner gateway URL must point to a loopback address");
	}
	parsed.username = "";
	parsed.password = "";
	parsed.search = "";
	parsed.hash = "";
	parsed.pathname = parsed.pathname.replace(/\/+$/, "").replace(/\/v1$/, "");
	return parsed.toString().replace(/\/$/, "");
}

function envBool(value: string | undefined): boolean | undefined {
	if (value === undefined) return undefined;
	const normalized = value.trim().toLowerCase();
	if (["1", "true", "yes", "on"].includes(normalized)) return true;
	if (["0", "false", "no", "off"].includes(normalized)) return false;
	return undefined;
}

function dataDirectory(env: NodeJS.ProcessEnv = process.env): string {
	return env.AUTOTUNER_DATA_DIR?.trim() || join(homedir(), ".autotuner");
}

function parseSchema1Record(raw: string): Record<string, unknown> | undefined {
	let value: unknown;
	try {
		value = JSON.parse(raw);
	} catch {
		return undefined;
	}
	if (!value || typeof value !== "object") return undefined;
	const record = value as Record<string, unknown>;
	if (record.schema !== undefined && record.schema !== 1) return undefined;
	return record;
}

/** Parses the small `control_api.json` sidecar written by AutoTuner ≥ 5.3.9. */
export function parseSidecar(raw: string): StoredCredentials | undefined {
	const record = parseSchema1Record(raw);
	if (!record) return undefined;
	const result: StoredCredentials = {};
	if (typeof record.enabled === "boolean") result.enabled = record.enabled;
	const port = validPort(record.port);
	if (port !== undefined) result.port = port;
	if (typeof record.base_url === "string" && record.base_url) {
		try {
			result.baseUrl = normalizeRoot(record.base_url);
		} catch {
			// Ignore a malformed origin; the port or default still applies.
		}
	}
	if (typeof record.token === "string" && record.token.length >= MIN_TOKEN_LENGTH) {
		result.token = record.token;
	}
	return result;
}

async function readSidecar(dataDir: string): Promise<StoredCredentials | undefined> {
	const path = join(dataDir, SIDECAR_FILE);
	try {
		const info = await stat(path);
		if (!info.isFile() || info.size > MAX_SIDECAR_BYTES) return undefined;
		return parseSidecar(await readFile(path, "utf8"));
	} catch {
		return undefined;
	}
}

/**
 * Extracts the three control-API keys from AutoTuner's large settings file
 * without JSON-parsing it. Returns undefined when none of them is present.
 */
export function parseSettingsCredentials(text: string): StoredCredentials | undefined {
	const result: StoredCredentials = {};
	let found = false;
	const enabled = /"control_api_enabled"\s*:\s*(true|false)/.exec(text);
	if (enabled) {
		result.enabled = enabled[1] === "true";
		found = true;
	}
	const port = /"control_api_port"\s*:\s*(\d{4,5})\b/.exec(text);
	if (port) {
		const value = validPort(port[1]);
		if (value !== undefined) result.port = value;
		found = true;
	}
	const token = /"control_api_token"\s*:\s*("(?:[^"\\]|\\.)*")/.exec(text);
	if (token) {
		try {
			const decoded: unknown = JSON.parse(token[1]);
			if (typeof decoded === "string" && decoded.length >= MIN_TOKEN_LENGTH) {
				result.token = decoded;
			}
		} catch {
			// A malformed literal is treated as absent.
		}
		found = true;
	}
	return found ? result : undefined;
}

async function readSettingsCredentials(dataDir: string): Promise<StoredCredentials | undefined> {
	const path = join(dataDir, SETTINGS_FILE);
	try {
		const info = await stat(path);
		if (!info.isFile() || info.size > MAX_SETTINGS_BYTES) return undefined;
		return parseSettingsCredentials(await readFile(path, "utf8"));
	} catch {
		return undefined;
	}
}

/** True unless AUTOTUNER_UNLOAD_ON_EXIT is set to 0/false/no/off. */
export function unloadOnExit(env: NodeJS.ProcessEnv = process.env): boolean {
	return envBool(env.AUTOTUNER_UNLOAD_ON_EXIT) !== false;
}

/** True unless AUTOTUNER_RESTORE_LAST_MODEL is set to 0/false/no/off. */
function restoreLastModelEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	return envBool(env.AUTOTUNER_RESTORE_LAST_MODEL) !== false;
}

/**
 * Controls startup adoption of an already-running/loading AutoTuner model:
 * - "smart" (default): adopt when last chat ended on AutoTuner (or no external
 *   provider was recorded yet, or the saved external provider cannot be restored).
 * - "always": always adopt a running AutoTuner server on fresh interactive startup.
 * - "off": never auto-select a running AutoTuner model (`0`/`false`/`no`/`off`).
 */
function autoSelectActiveMode(env: NodeJS.ProcessEnv = process.env): "off" | "smart" | "always" {
	const raw = env.AUTOTUNER_AUTO_SELECT_ACTIVE?.trim().toLowerCase();
	if (raw === "always" || raw === "force") return "always";
	if (envBool(raw) === false) return "off";
	return "smart";
}

interface PersistedAutoTunerState {
	schema: 1;
	/** Last AutoTuner model ID selected or used interactively (for `/autotuner last` & `[zuletzt]`). */
	lastModelId?: string;
	/**
	 * True when the last active model choice in Pi was an AutoTuner model,
	 * so fresh interactive startups and `/new` restore it automatically.
	 * Cleared when the user switches to a non-AutoTuner provider.
	 */
	restoreOnStart: boolean;
	/** Provider ID of the model the last interactive chat selected or used (AutoTuner, subscription, or API). */
	lastProvider?: string;
	/** Model ID on `lastProvider` that the last interactive chat selected or used. */
	lastSelectedModelId?: string;
	/** Last non-AutoTuner (subscription/API) provider + model ID, used as fallback when AutoTuner is offline. */
	lastExternalProvider?: string;
	lastExternalModelId?: string;
	updatedAt: number;
}

function stateFilePath(env: NodeJS.ProcessEnv = process.env): string {
	const agentDir = env.PI_CODING_AGENT_DIR?.trim() || join(homedir(), ".pi", "agent");
	return join(agentDir, STATE_FILE);
}

function resolveStatePath(envOrPath: NodeJS.ProcessEnv | string = process.env): string {
	return typeof envOrPath === "string" ? envOrPath : stateFilePath(envOrPath);
}

function nonEmptyTrimmed(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

export function parsePersistedState(raw: string): PersistedAutoTunerState | undefined {
	const record = parseSchema1Record(raw);
	if (!record) return undefined;
	const lastModelId = nonEmptyTrimmed(record.lastModelId);
	const rawLastProvider = nonEmptyTrimmed(record.lastProvider);
	const rawLastSelectedModelId = nonEmptyTrimmed(record.lastSelectedModelId);
	const lastProvider = rawLastProvider && rawLastSelectedModelId ? rawLastProvider : undefined;
	const lastSelectedModelId = rawLastProvider && rawLastSelectedModelId ? rawLastSelectedModelId : undefined;
	const rawExtProvider = nonEmptyTrimmed(record.lastExternalProvider);
	const rawExtModelId = nonEmptyTrimmed(record.lastExternalModelId);
	let lastExternalProvider = rawExtProvider && rawExtModelId ? rawExtProvider : undefined;
	let lastExternalModelId = rawExtProvider && rawExtModelId ? rawExtModelId : undefined;
	if (!lastExternalProvider && lastProvider && lastProvider !== PROVIDER_ID && lastSelectedModelId) {
		lastExternalProvider = lastProvider;
		lastExternalModelId = lastSelectedModelId;
	}
	if (!lastModelId && (!lastProvider || !lastSelectedModelId)) return undefined;
	const restoreOnStart =
		typeof record.restoreOnStart === "boolean"
			? record.restoreOnStart
			: lastProvider
				? lastProvider === PROVIDER_ID
				: true;
	const updatedAt = typeof record.updatedAt === "number" && Number.isFinite(record.updatedAt) ? record.updatedAt : 0;
	return {
		schema: 1,
		...(lastModelId ? { lastModelId } : {}),
		restoreOnStart,
		...(lastProvider && lastSelectedModelId ? { lastProvider, lastSelectedModelId } : {}),
		...(lastExternalProvider && lastExternalModelId ? { lastExternalProvider, lastExternalModelId } : {}),
		updatedAt,
	};
}

export async function readPersistedState(
	envOrPath: NodeJS.ProcessEnv | string = process.env,
): Promise<PersistedAutoTunerState | undefined> {
	const path = resolveStatePath(envOrPath);
	try {
		const info = await stat(path);
		if (!info.isFile() || info.size > MAX_STATE_BYTES) return undefined;
		return parsePersistedState(await readFile(path, "utf8"));
	} catch {
		return undefined;
	}
}

async function writePersistedState(
	next: PersistedAutoTunerState,
	envOrPath: NodeJS.ProcessEnv | string = process.env,
): Promise<void> {
	const path = resolveStatePath(envOrPath);
	const payload = `${JSON.stringify(next, null, 2)}\n`;
	try {
		await mkdir(dirname(path), { recursive: true });
		const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
		await writeFile(tmp, payload, "utf8");
		try {
			await rename(tmp, path);
		} catch {
			await writeFile(path, payload, "utf8");
			await rm(tmp, { force: true }).catch(() => undefined);
		}
	} catch {
		// Persistence is best effort; never fail a model switch on disk errors.
	}
}

export function hasExplicitCliModelOverride(argv: readonly string[] = process.argv.slice(2)): boolean {
	for (const arg of argv) {
		if (arg === "--") break;
		if (
			arg === "--model" ||
			arg === "--provider" ||
			arg === "--models" ||
			arg.startsWith("--model=") ||
			arg.startsWith("--provider=") ||
			arg.startsWith("--models=")
		) {
			return true;
		}
	}
	return false;
}

function hasExistingSessionHistory(ctx: ExtensionContext): boolean {
	try {
		const entries = ctx.sessionManager?.getEntries?.();
		if (!Array.isArray(entries) || entries.length === 0) return false;
		// Fresh Pi sessions already contain bootstrap model_change and
		// thinking_level_change entries before session_start fires; only
		// persisted messages mark an existing/resumed conversation.
		return entries.some((entry) => entry?.type === "message");
	} catch {
		return false;
	}
}

export async function resolveGateway(env: NodeJS.ProcessEnv = process.env): Promise<GatewayConfig> {
	const dataDir = dataDirectory(env);
	const envUrl = env.AUTOTUNER_API_URL?.trim() || "";
	const envToken = env.AUTOTUNER_API_KEY?.trim() || env.AUTOTUNER_CONTROL_API_KEY?.trim() || "";
	const envPort = validPort(env.AUTOTUNER_CONTROL_API_PORT?.trim());
	const envEnabled = envBool(env.AUTOTUNER_CONTROL_API_ENABLED);

	// A sidecar with a token is authoritative. Without one it only says that
	// the gateway was down when AutoTuner last wrote the file; the persisted
	// settings (token plus `control_api_enabled`) then decide, and whether the
	// gateway is reachable is reported by the request itself.
	const sidecar = await readSidecar(dataDir);
	const settings = sidecar?.token ? undefined : await readSettingsCredentials(dataDir);
	let stored: StoredCredentials | undefined;
	let storedSource: GatewaySource;
	if (sidecar?.token) {
		stored = sidecar;
		storedSource = "sidecar";
	} else if (settings?.token && settings.enabled !== false) {
		stored = { ...settings, port: settings.port ?? sidecar?.port, baseUrl: settings.port ? undefined : sidecar?.baseUrl };
		storedSource = "settings";
	} else {
		stored = sidecar ?? settings;
		storedSource = sidecar ? "sidecar" : settings ? "settings" : "default";
	}

	let root: string;
	if (envUrl) root = normalizeRoot(envUrl);
	else if (envPort !== undefined) root = `http://127.0.0.1:${envPort}`;
	else if (stored?.baseUrl) root = stored.baseUrl;
	else root = `http://127.0.0.1:${stored?.port ?? DEFAULT_PORT}`;

	const token = envToken || stored?.token || "";
	// Explicit environment credentials are an intentional override: a persisted
	// "disabled" flag must not veto them. Only AUTOTUNER_CONTROL_API_ENABLED can.
	const enabled = envEnabled ?? (envToken ? true : stored?.enabled);
	const source: GatewaySource = envToken || envUrl ? "env" : storedSource;
	return { root, token, enabled, source };
}

// ---------------------------------------------------------------------------
// HTTP client

class AutoTunerApiError extends Error {
	readonly code: string;
	readonly status: number;

	constructor(message: string, code: string, status = 0) {
		super(message);
		this.name = "AutoTunerApiError";
		this.code = code;
		this.status = status;
	}
}

interface RequestOptions {
	body?: unknown;
	signal?: AbortSignal;
	timeoutMs?: number;
	/** `/health` is the only unauthenticated route. */
	auth?: boolean;
}

function errorFromBody(status: number, body: unknown): AutoTunerApiError {
	const error =
		body && typeof body === "object" && "error" in body
			? (body as { error?: { message?: unknown; code?: unknown } }).error
			: undefined;
	const message =
		error && typeof error.message === "string" && error.message
			? error.message
			: `AutoTuner gateway answered HTTP ${status}`;
	const code = error && typeof error.code === "string" && error.code ? error.code : `http_${status}`;
	return new AutoTunerApiError(message, code, status);
}

function gatewayRequest<T = unknown>(
	gateway: Pick<GatewayConfig, "root" | "token">,
	method: "GET" | "POST" | "PATCH" | "PUT",
	path: string,
	options: RequestOptions = {},
): Promise<T> {
	const { body, signal, timeoutMs = CONTROL_TIMEOUT_MS, auth = true } = options;
	return new Promise<T>((resolve, reject) => {
		let settled = false;
		const finish = (error?: Error, value?: T) => {
			if (settled) return;
			settled = true;
			signal?.removeEventListener("abort", onAbort);
			if (error) reject(error);
			else resolve(value as T);
		};
		const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body), "utf8");
		const headers: Record<string, string> = {
			Accept: "application/json",
			Connection: "close",
		};
		if (auth) headers.Authorization = `Bearer ${gateway.token}`;
		if (payload) {
			headers["Content-Type"] = "application/json; charset=utf-8";
			headers["Content-Length"] = String(payload.length);
		}
		const request = httpRequest(`${gateway.root}${path}`, { method, headers }, (response) => {
			const chunks: Buffer[] = [];
			let size = 0;
			response.on("data", (chunk: Buffer) => {
				size += chunk.length;
				if (size > MAX_RESPONSE_BYTES) {
					request.destroy(new AutoTunerApiError("AutoTuner response is too large", "response_too_large"));
					return;
				}
				chunks.push(chunk);
			});
			response.on("end", () => {
				const status = response.statusCode ?? 0;
				const text = Buffer.concat(chunks).toString("utf8");
				let parsed: unknown = {};
				if (text.trim()) {
					try {
						parsed = JSON.parse(text);
					} catch {
						finish(new AutoTunerApiError("AutoTuner returned invalid JSON", "invalid_json", status));
						return;
					}
				}
				if (status < 200 || status >= 300) {
					finish(errorFromBody(status, parsed));
					return;
				}
				finish(undefined, parsed as T);
			});
			response.on("aborted", () =>
				finish(new AutoTunerApiError("AutoTuner response was interrupted", "interrupted")),
			);
			response.on("error", (error) => finish(toApiError(error)));
		});
		const onAbort = () => request.destroy(new AutoTunerApiError("AutoTuner request aborted", "aborted"));
		signal?.addEventListener("abort", onAbort, { once: true });
		request.setTimeout(timeoutMs, () =>
			request.destroy(
				new AutoTunerApiError(`AutoTuner did not answer within ${Math.round(timeoutMs / 1000)} s`, "timeout"),
			),
		);
		request.on("error", (error) => finish(toApiError(error)));
		if (signal?.aborted) onAbort();
		else request.end(payload);
	});
}

function toApiError(error: unknown): AutoTunerApiError {
	if (error instanceof AutoTunerApiError) return error;
	const code = (error as NodeJS.ErrnoException | undefined)?.code;
	if (code === "ECONNREFUSED" || code === "ECONNRESET" || code === "ENOTFOUND") {
		return new AutoTunerApiError("AutoTuner gateway is not reachable", "unreachable");
	}
	return new AutoTunerApiError(error instanceof Error ? error.message : String(error), "network");
}

// ---------------------------------------------------------------------------
// Gateway payloads

interface GatewayLoraAdapter {
	id: number;
	path?: string;
	filename?: string;
	name?: string;
	scale: number;
	active?: boolean;
}

interface GatewayLoraSnapshot {
	model_id?: string | null;
	backend_url?: string | null;
	adapters: GatewayLoraAdapter[];
	count: number;
	active_count: number;
}

interface GatewayLaunch {
	ctx_size?: number | null;
	gpu_layers?: number | null;
	threads?: number | null;
	batch_threads?: number | null;
	batch?: number | null;
	ubatch?: number | null;
	kv_type_k?: string | null;
	kv_type_v?: string | null;
	flash_attention?: string | null;
	spec_type?: string | null;
	draft_n_max?: number | null;
	draft_n_min?: number | null;
	draft_ngl?: number | null;
	draft_p_min?: number | null;
	ple_shard?: string | null;
	lora_adapters?: GatewayLoraAdapter[] | null;
	lora_init_without_apply?: boolean | null;
	main_gpu?: number | null;
	tensor_split?: string | null;
	parallel?: number | null;
	thinking?: boolean | null;
	profile?: string | null;
	performance_target?: string | null;
	mode?: string | null;
	load_mode?: string | null;
	n_cpu_moe?: number | null;
	port?: number | null;
	/** Additive fields since AutoTuner 5.7.3. */
	expert_used_count?: number | null;
	expert_used_count_default?: number | null;
	indexer_top_k?: number | null;
	indexer_top_k_default?: number | null;
	indexer_kpool?: number | null;
	yarn_attn_factor?: number | null;
	reasoning_effort?: string | null;
	reasoning_format?: string | null;
	reasoning_budget?: number | null;
	reasoning_budget_message?: string | null;
	reasoning_preserve?: boolean | null;
	moe_cache_mib?: number | null;
	moe_cache_host_mib?: number | null;
	moe_cache_cpu_share?: number | null;
	swa_full?: boolean | null;
	backend_sampling?: boolean | null;
	kv_unified?: string | null;
	chat_agent?: string | null;
	no_warmup?: boolean | null;
	sleep_idle_seconds?: number | null;
	rope_scaling?: boolean | null;
	rope_scale_factor?: number | null;
}

interface GatewayMemoryPool {
	total_used_gb?: number | null;
	free_capacity_gb?: number | null;
	hardware_total_gb?: number | null;
	headroom_gb?: number | null;
	overflow?: boolean | null;
}

interface GatewayMemory {
	unified_memory?: boolean | null;
	vram?: GatewayMemoryPool | null;
	ram?: GatewayMemoryPool | null;
	unified_total_used_gb?: number | null;
	unified_capacity_gb?: number | null;
	disk_backed_moe_gb?: number | null;
}

interface GatewayStatusModel {
	id?: string | null;
	name?: string | null;
	path?: string | null;
	draft_model_path?: string | null;
	ple_shard_path?: string | null;
	engram_quant?: string | null;
	engram_source?: string | null;
	engram_file?: string | null;
	lora_adapters?: GatewayLoraAdapter[] | null;
}

interface GatewayStatus {
	status: "idle" | "loading" | "ready" | string;
	active_model: string | null;
	loading_model: string | null;
	active_since: number | null;
	inflight_requests: number;
	endpoint: string;
	/** Additive fields since AutoTuner 5.3.9 / 5.7.9 / 5.8.0. */
	ready?: boolean;
	managed_by?: "api" | "manual" | null;
	backend_url?: string | null;
	alias?: string | null;
	active_runtime?: string | null;
	default_runtime_id?: string | null;
	pid?: number | null;
	model?: GatewayStatusModel | null;
	runtime?: { id?: string; label?: string; backend?: string; build?: string; build_number?: number | null; build_info?: string | null } | null;
	/** Additive tuning & memory snapshots since AutoTuner 5.3.9 / 5.7.3. */
	launch?: GatewayLaunch | null;
	memory?: GatewayMemory | null;
}

interface GatewayRuntime {
	id: string;
	label?: string;
	backend?: string;
	build?: string | null;
	build_number?: number | null;
	build_info?: string | null;
	is_default?: boolean;
	available?: boolean;
	unavailable_reason?: string;
}

interface RuntimesResponse {
	runtimes?: unknown;
	default_runtime_id?: string | null;
	active_runtime?: string | null;
}

interface CatalogueModel {
	id: string;
	name: string;
	context_window: number;
	max_tokens: number;
	reasoning: boolean;
	input: string[];
	path: string;
	runnable: boolean;
	unavailable_reason: string;
	size_bytes?: number | null;
	quant?: string | null;
	params_b?: number | null;
	family?: string | null;
	architecture?: string | null;
	default_runtime_id?: string | null;
	/** MoE / sparse-attention / LoRA capabilities since AutoTuner 5.7.3 / 5.7.9. */
	is_moe?: boolean;
	expert_count?: number | null;
	expert_used_count_default?: number | null;
	expert_used_count_overridable?: boolean;
	indexer_top_k_default?: number | null;
	indexer_kpool?: number | null;
	lora_count?: number | null;
}

interface GatewaySettingsSnapshot {
	model_id: string;
	model_name?: string;
	architecture?: string | null;
	profile?: string;
	runtime_id?: string | null;
	performance_target?: string;
	profile_slot?: string;
	mode?: "auto" | "manual" | string;
	pins?: Record<string, unknown>;
	values?: Record<string, unknown>;
	launch_options?: Record<string, unknown>;
	memory?: GatewayMemory | null;
	capabilities?: Record<string, unknown>;
	command_preview?: string[];
	restarted?: boolean;
	status?: GatewayStatus;
}

interface CatalogueResponse extends Partial<GatewayStatus> {
	models?: unknown;
}

interface ModelListResponse {
	data?: unknown;
}

function mapModel(raw: unknown): ProviderModelConfig | undefined {
	if (!raw || typeof raw !== "object") return undefined;
	const model = raw as Partial<CatalogueModel>;
	if (typeof model.id !== "string" || !model.id) return undefined;
	const contextWindow =
		typeof model.context_window === "number" && Number.isFinite(model.context_window)
			? Math.max(1024, Math.floor(model.context_window))
			: 8192;
	const advertised = Array.isArray(model.input)
		? model.input.filter((value): value is "text" | "image" => value === "text" || value === "image")
		: [];
	return {
		id: model.id,
		name: typeof model.name === "string" && model.name ? model.name : model.id,
		// Mirror AutoTuner's scanner verdict so Pi renders reasoning_content as
		// thinking blocks. AutoTuner's saved reasoning launch setting stays
		// authoritative for whether the model thinks: no reasoning_effort is sent.
		reasoning: model.reasoning === true,
		input: advertised.length > 0 ? advertised : ["text"],
		cost: COST,
		contextWindow,
		// AutoTuner's catalogue carries a fixed max_tokens of 16384 that reasoning
		// and the answer would share; three local test runs ended in stopReason
		// "length" with 16384 tokens of pure thinking. The whole context is the
		// ceiling instead: pi-ai clamps max_tokens to the remaining context (minus
		// a 4096-token safety margin) on every request.
		maxTokens: contextWindow,
		compat: {
			supportsStore: false,
			supportsDeveloperRole: false,
			supportsReasoningEffort: false,
			supportsUsageInStreaming: true,
			supportsStrictMode: false,
			maxTokensField: "max_tokens",
			// pi-ai resolves the thinking level's budget (settings.thinkingBudgets)
			// into this llama-server field; before_provider_request then applies
			// the thinking policy (soft request by default, see applyThinkingPolicy).
			thinkingTokenBudgetField: "thinking_budget_tokens",
		},
	};
}

// ---------------------------------------------------------------------------
// Thinking policy

type ThinkingBudgetMode = "soft" | "hard" | "off";

/**
 * Answer room the safety net keeps free of reasoning at the very end of the
 * response. It only matters once a reasoning phase has consumed almost the
 * whole remaining context, where the alternative is a truncated response.
 */
export const ANSWER_RESERVE_TOKENS = 8192;

/** AUTOTUNER_THINKING_BUDGET=soft (default) | hard | off. */
function thinkingBudgetMode(env: NodeJS.ProcessEnv = process.env): ThinkingBudgetMode {
	const value = env.AUTOTUNER_THINKING_BUDGET?.trim().toLowerCase();
	return value === "hard" || value === "off" ? value : "soft";
}

function thinkingGuidance(budget: number, level?: string): string {
	const named = level
		? `Pi's thinking level is "${level}", a soft budget of about ${budget} reasoning tokens.`
		: `The soft budget for this request is about ${budget} reasoning tokens.`;
	return `Reasoning guidance: ${named} Aim to stay within it, but take the reasoning room a problem genuinely needs; this guidance never cuts your reasoning or your answer off.`;
}

interface ChatPayload {
	messages?: unknown;
	max_tokens?: unknown;
	thinking_budget_tokens?: unknown;
}

interface ChatMessage {
	role?: unknown;
	content?: unknown;
}

function extractServerBudget(activeLaunch?: GatewayLaunch): number | undefined {
	return typeof activeLaunch?.reasoning_budget === "number" && Number.isFinite(activeLaunch.reasoning_budget)
		? Math.floor(activeLaunch.reasoning_budget)
		: undefined;
}

function isServerThinkingDisabled(activeLaunch?: GatewayLaunch, serverBudget?: number): boolean {
	const serverEffort =
		typeof activeLaunch?.reasoning_effort === "string" ? activeLaunch.reasoning_effort.trim().toLowerCase() : "";
	return activeLaunch?.thinking === false || serverEffort === "off" || serverEffort === "none" || serverBudget === 0;
}

function injectThinkingGuidance(rawMessages: unknown, guidance: string): unknown[] {
	const messages: unknown[] = Array.isArray(rawMessages) ? [...rawMessages] : [];
	const first = messages[0] as ChatMessage | undefined;
	const leadsWithSystem = first !== undefined && (first.role === "system" || first.role === "developer");
	if (leadsWithSystem && typeof first.content === "string") {
		messages[0] = { ...first, content: `${first.content}\n\n${guidance}` };
	} else if (leadsWithSystem && Array.isArray(first.content)) {
		messages[0] = { ...first, content: [...first.content, { type: "text", text: guidance }] };
	} else {
		messages.unshift({ role: "system", content: guidance });
	}
	return messages;
}

function computeSafetyNetBudget(
	rawMaxTokens: unknown,
	activeLaunch?: GatewayLaunch,
	serverBudget?: number,
): number | undefined {
	const maxTok = typeof rawMaxTokens === "number" && Number.isFinite(rawMaxTokens) ? Math.floor(rawMaxTokens) : undefined;
	if (maxTok === undefined) return undefined;
	const launchCtx =
		typeof activeLaunch?.ctx_size === "number" && Number.isFinite(activeLaunch.ctx_size) && activeLaunch.ctx_size >= 1024
			? Math.floor(activeLaunch.ctx_size)
			: undefined;
	const ceiling = launchCtx !== undefined ? Math.min(maxTok, launchCtx) : maxTok;
	if (ceiling <= ANSWER_RESERVE_TOKENS * 2) return undefined;
	const safetyNet = ceiling - ANSWER_RESERVE_TOKENS;
	return serverBudget === undefined || serverBudget < 0 || serverBudget > safetyNet ? safetyNet : undefined;
}

export function applyThinkingPolicy(
	payload: unknown,
	mode: ThinkingBudgetMode,
	level?: string,
	activeLaunch?: GatewayLaunch,
): unknown {
	if (!payload || typeof payload !== "object") return undefined;
	const request = payload as ChatPayload;
	if (typeof request.thinking_budget_tokens !== "number" || mode === "hard") return undefined;
	const { thinking_budget_tokens: budget, ...rest } = request;
	if (mode === "off") return rest;
	const serverBudget = extractServerBudget(activeLaunch);
	if (isServerThinkingDisabled(activeLaunch, serverBudget)) return rest;
	const result: ChatPayload = { ...rest };
	if (level !== "max") {
		result.messages = injectThinkingGuidance(rest.messages, thinkingGuidance(budget, level));
	}
	const safetyNet = computeSafetyNetBudget(rest.max_tokens, activeLaunch, serverBudget);
	if (safetyNet !== undefined) result.thinking_budget_tokens = safetyNet;
	return result;
}

async function fetchModels(gateway: GatewayConfig, signal?: AbortSignal): Promise<ProviderModelConfig[]> {
	const payload = await gatewayRequest<ModelListResponse>(gateway, "GET", "/v1/models", {
		signal,
		timeoutMs: DISCOVERY_TIMEOUT_MS,
	});
	if (!Array.isArray(payload.data) || payload.data.length > MAX_CATALOGUE_ENTRIES) {
		throw new AutoTunerApiError("AutoTuner returned an invalid model catalogue", "invalid_catalogue");
	}
	return payload.data.map(mapModel).filter((model): model is ProviderModelConfig => model !== undefined);
}

async function fetchCatalogue(
	gateway: GatewayConfig,
	signal?: AbortSignal,
): Promise<{ models: CatalogueModel[]; status: GatewayStatus | undefined }> {
	const payload = await gatewayRequest<CatalogueResponse>(gateway, "GET", "/api/v1/models", {
		signal,
		timeoutMs: DISCOVERY_TIMEOUT_MS,
	});
	if (!Array.isArray(payload.models) || payload.models.length > MAX_CATALOGUE_ENTRIES) {
		throw new AutoTunerApiError("AutoTuner returned an invalid model catalogue", "invalid_catalogue");
	}
	const models = payload.models.filter(
		(entry): entry is CatalogueModel =>
			!!entry && typeof entry === "object" && typeof (entry as CatalogueModel).id === "string",
	);
	const status = typeof payload.status === "string" ? (payload as GatewayStatus) : undefined;
	return { models, status };
}

async function fetchStatus(gateway: GatewayConfig, signal?: AbortSignal): Promise<GatewayStatus> {
	return gatewayRequest<GatewayStatus>(gateway, "GET", "/api/v1/status", {
		signal,
		timeoutMs: DISCOVERY_TIMEOUT_MS,
	});
}

async function fetchSettings(
	gateway: GatewayConfig,
	modelId?: string,
	signal?: AbortSignal,
): Promise<GatewaySettingsSnapshot> {
	const path = modelId ? `/api/v1/models/${encodeURIComponent(modelId)}/settings` : "/api/v1/settings";
	return gatewayRequest<GatewaySettingsSnapshot>(gateway, "GET", path, {
		signal,
		timeoutMs: SETTINGS_TIMEOUT_MS,
	});
}

async function updateSettings(
	gateway: GatewayConfig,
	patch: Record<string, unknown>,
	options: { modelId?: string; restart?: boolean; signal?: AbortSignal } = {},
): Promise<GatewaySettingsSnapshot> {
	const { modelId, restart = false, signal } = options;
	const path = modelId ? `/api/v1/models/${encodeURIComponent(modelId)}/settings` : "/api/v1/settings";
	const body: Record<string, unknown> = { ...patch };
	if (restart) {
		body.restart = true;
		body.timeout_s = SWITCH_TIMEOUT_S;
	}
	return gatewayRequest<GatewaySettingsSnapshot>(gateway, "PATCH", path, {
		body,
		signal,
		timeoutMs: restart ? SWITCH_TIMEOUT_MS : SETTINGS_TIMEOUT_MS,
	});
}

async function resetSettings(
	gateway: GatewayConfig,
	options: { modelId?: string; restart?: boolean; signal?: AbortSignal } = {},
): Promise<GatewaySettingsSnapshot> {
	const { modelId, restart = false, signal } = options;
	const path = modelId ? `/api/v1/models/${encodeURIComponent(modelId)}/settings/reset` : "/api/v1/settings/reset";
	const body: Record<string, unknown> = restart ? { restart: true, timeout_s: SWITCH_TIMEOUT_S } : {};
	return gatewayRequest<GatewaySettingsSnapshot>(gateway, "POST", path, {
		body,
		signal,
		timeoutMs: restart ? SWITCH_TIMEOUT_MS : SETTINGS_TIMEOUT_MS,
	});
}

async function fetchLoraAdapters(gateway: GatewayConfig, signal?: AbortSignal): Promise<GatewayLoraSnapshot> {
	return gatewayRequest<GatewayLoraSnapshot>(gateway, "GET", "/api/v1/lora-adapters", {
		signal,
		timeoutMs: LORA_TIMEOUT_MS,
	});
}

async function updateLoraAdapters(
	gateway: GatewayConfig,
	body: unknown,
	signal?: AbortSignal,
): Promise<GatewayLoraSnapshot> {
	return gatewayRequest<GatewayLoraSnapshot>(gateway, "POST", "/api/v1/lora-adapters", {
		body,
		signal,
		timeoutMs: LORA_TIMEOUT_MS,
	});
}

// ---------------------------------------------------------------------------
// Presentation helpers

function describeError(error: unknown, gateway?: GatewayConfig): string {
	if (error instanceof AutoTunerApiError) {
		switch (error.code) {
			case "unreachable":
				return `AutoTuner-Gateway ${gateway?.root ?? ""} ist nicht erreichbar. Läuft AutoTuner und ist die External control API aktiviert?`.replace(
					"  ",
					" ",
				);
			case "unauthorised":
				return "AutoTuner lehnt den Token ab. Token in AutoTuner regeneriert? Dann /autotuner refresh.";
			case "model_busy":
				return "Das aktive Modell bearbeitet noch Requests; der Wechsel wird nach deren Ende wiederholt.";
			case "autotuner_busy":
				return "AutoTuner ist durch einen exklusiven Benchmark- oder OCR-Lauf belegt; den Wechsel später erneut versuchen.";
			case "hardware_pending":
				return "AutoTuner erkennt noch die Hardware/GPUs; bitte kurz warten und erneut versuchen.";
			case "shutting_down":
				return "AutoTuner wird gerade beendet.";
			case "runtime_unavailable":
				return `Die angeforderte llama-server-Runtime ist nicht verfügbar: ${error.message}`;
			case "unsupported_setting":
				return `Einstellung wird von diesem Modell oder llama-server-Build nicht unterstützt: ${error.message}`;
			case "settings_unavailable":
				return "Die AutoTuner-Settings-API ist nicht verfügbar (erfordert AutoTuner ≥ v5.7.3).";
			case "no_active_model":
				return "Kein aktives Modell im AutoTuner geladen. Erst ein Modell starten (/autotuner switch <id>).";
			case "no_loras_loaded":
				return "Auf dem aktiven Server sind keine LoRA-Adapter vorgeladen. In AutoTuner unter Launch options → LoRA konfigurieren (z. B. mit --lora-init-without-apply) und neu starten.";
			case "lora_not_found":
				return `LoRA-Adapter nicht auf dem aktiven Server geladen: ${error.message}`;
			case "ambiguous_lora":
				return `Mehrdeutiger LoRA-Name: ${error.message}`;
			case "lora_unsupported":
				return "Der aktive llama-server-Build unterstützt /lora-adapters nicht.";
			case "lora_apply_failed":
				return `Live-LoRA-Umschaltung fehlgeschlagen: ${error.message}`;
			case "backend_unreachable":
				return `Aktiver llama-server war nicht erreichbar: ${error.message}`;
			case "manual_server_protected":
				return "Manuell in der AutoTuner-GUI gestarteter Server ist geschützt (zum Stoppen: /autotuner stop --force).";
			case "model_stopped":
				return `Der Modellstart wurde in AutoTuner abgebrochen: ${error.message}`;
			case "config_failed":
				return `AutoTuner konnte keine Konfiguration für das Modell berechnen: ${error.message}`;
			case "launch_failed":
				return `AutoTuner konnte das Modell nicht starten: ${error.message}`;
			case "backend_exited":
				return `llama-server hat sich beim Laden beendet: ${error.message}`;
			case "stop_timeout":
				return "Der bisherige llama-server hat sich nicht rechtzeitig beendet (stop_timeout).";
			case "switch_timeout":
				return `AutoTuner hat den Modellstart nicht innerhalb von ${SWITCH_TIMEOUT_S} s abgeschlossen (Timeout).`;
			default:
				return `${error.message} [${error.code}]`;
		}
	}
	return error instanceof Error ? error.message : String(error);
}

function setupHint(gateway: GatewayConfig): string {
	if (gateway.enabled === false) {
		return "AutoTuner: Die External control API ist deaktiviert. In AutoTuner ⋯ → Settings → External control API einschalten, dann /autotuner refresh.";
	}
	return "AutoTuner: Kein API-Token gefunden. In AutoTuner ⋯ → Settings → External control API aktivieren (oder AUTOTUNER_API_URL/AUTOTUNER_API_KEY setzen), dann /autotuner refresh.";
}

function formatDuration(seconds: number): string {
	if (!Number.isFinite(seconds) || seconds < 0) return "?";
	if (seconds < 90) return `${Math.round(seconds)} s`;
	if (seconds < 5400) return `${Math.round(seconds / 60)} min`;
	return `${(seconds / 3600).toFixed(1)} h`;
}

function formatContext(tokens: number | undefined): string {
	if (!tokens || !Number.isFinite(tokens)) return "";
	return tokens >= 1024 ? `${Math.round(tokens / 1024)}k` : String(tokens);
}

function formatGb(value: number | null | undefined): string {
	return typeof value === "number" && Number.isFinite(value) ? value.toFixed(1) : "?";
}

function formatMemoryLine(memory: GatewayMemory | null | undefined): string | undefined {
	if (!memory) return undefined;
	const parts: string[] = [];
	if (memory.unified_memory) {
		parts.push(
			`Unified ${formatGb(memory.unified_total_used_gb)}/${formatGb(memory.unified_capacity_gb)} GB${memory.vram?.overflow || memory.ram?.overflow ? " ⚠ Overflow" : ""}`,
		);
	} else {
		if (memory.vram && typeof memory.vram.total_used_gb === "number") {
			const cap = memory.vram.free_capacity_gb ?? memory.vram.hardware_total_gb;
			parts.push(`VRAM ${formatGb(memory.vram.total_used_gb)}/${formatGb(cap)} GB${memory.vram.overflow ? " ⚠ Overflow" : ""}`);
		}
		if (memory.ram && typeof memory.ram.total_used_gb === "number" && memory.ram.total_used_gb > 0) {
			const cap = memory.ram.free_capacity_gb ?? memory.ram.hardware_total_gb;
			parts.push(`RAM ${formatGb(memory.ram.total_used_gb)}/${formatGb(cap)} GB${memory.ram.overflow ? " ⚠ Overflow" : ""}`);
		}
	}
	if (typeof memory.disk_backed_moe_gb === "number" && memory.disk_backed_moe_gb > 0) {
		parts.push(`SSD-MoE ${formatGb(memory.disk_backed_moe_gb)} GB`);
	}
	return parts.length > 0 ? parts.join(" · ") : undefined;
}

function formatLaunchLine(launch: GatewayLaunch | null | undefined): string | undefined {
	if (!launch) return undefined;
	const parts: string[] = [];
	if (typeof launch.ctx_size === "number" && launch.ctx_size > 0) parts.push(`ctx ${formatContext(launch.ctx_size)}`);
	if (launch.kv_type_k || launch.kv_type_v) {
		const kv = launch.kv_type_k && launch.kv_type_v && launch.kv_type_k !== launch.kv_type_v ? `${launch.kv_type_k}/${launch.kv_type_v}` : (launch.kv_type_k ?? launch.kv_type_v);
		if (kv) parts.push(`KV ${kv}`);
	}
	if (launch.performance_target) parts.push(`Target ${launch.performance_target}`);
	if (typeof launch.expert_used_count === "number" && launch.expert_used_count > 0) {
		parts.push(`Experts ${launch.expert_used_count}`);
	}
	if (typeof launch.indexer_top_k === "number" && launch.indexer_top_k > 0) {
		parts.push(`QSA ${launch.indexer_top_k}`);
	}
	if (typeof launch.yarn_attn_factor === "number" && launch.yarn_attn_factor > 0) {
		parts.push(`YaRN ${launch.yarn_attn_factor}`);
	}
	if (launch.thinking === false || launch.reasoning_effort === "off") {
		parts.push("Thinking off");
	} else if (launch.reasoning_effort && launch.reasoning_effort !== "auto") {
		parts.push(`Reasoning ${launch.reasoning_effort}`);
	}
	if (typeof launch.reasoning_budget === "number" && launch.reasoning_budget >= 0) {
		parts.push(`Budget ${launch.reasoning_budget}`);
	}
	return parts.length > 0 ? parts.join(" · ") : undefined;
}

function formatLoraSummary(adapters: GatewayLoraAdapter[] | null | undefined): string | undefined {
	if (!Array.isArray(adapters) || adapters.length === 0) return undefined;
	const active = adapters.filter((a) => a.active ?? Math.abs(a.scale) > 1e-9);
	if (active.length === 0) return `${adapters.length} vorgeladen (inaktiv, 0.0)`;
	const labels = active.map((a) => `${a.name ?? a.filename ?? `#${a.id}`}@${a.scale.toFixed(2)}`);
	return `${labels.join(", ")} (${active.length}/${adapters.length} aktiv)`;
}

function formatLoraStatusBar(adapters: GatewayLoraAdapter[] | null | undefined): string | undefined {
	if (!Array.isArray(adapters) || adapters.length === 0) return undefined;
	const active = adapters.filter((a) => a.active ?? Math.abs(a.scale) > 1e-9);
	if (active.length === 0) return undefined;
	const first = active[0];
	const name = first.name ?? first.filename ?? `#${first.id}`;
	return active.length === 1 ? `🎛 LoRA: ${name}@${first.scale.toFixed(2)}` : `🎛 LoRA: ${active.length} aktiv (${name} …)`;
}

function formatLoraTable(snap: GatewayLoraSnapshot): string {
	const list = Array.isArray(snap.adapters) ? snap.adapters : [];
	if (list.length === 0) return "Auf dem aktiven Server sind keine LoRA-Adapter geladen.";
	const lines = list.map((a) => {
		const isActive = a.active ?? Math.abs(a.scale) > 1e-9;
		const marker = isActive ? "●" : "○";
		const label = a.filename ?? a.name ?? `adapter-${a.id}`;
		return `${marker} #${a.id} ${label}  scale=${a.scale.toFixed(2)}${isActive ? " [aktiv]" : " [vorgeladen]"}`;
	});
	lines.push(`${snap.active_count}/${snap.count} aktiv · Live-Hot-Swap ohne Modell-Neustart`);
	return lines.join("\n");
}

function formatStatus(
	status: GatewayStatus,
	gateway: GatewayConfig,
	names: Map<string, string>,
	lastModelId?: string,
): string {
	const lines: string[] = [];
	const label = (id: string | null) => (id ? names.get(id) ?? id : "–");
	const originTag = status.managed_by === "manual" ? " · manuell" : "";
	if (status.status === "loading") {
		lines.push(`⏳ AutoTuner lädt ${label(status.loading_model)}${originTag}`);
	} else if (status.status === "ready") {
		const since =
			typeof status.active_since === "number" && status.active_since > 0
				? ` (seit ${formatDuration(Date.now() / 1000 - status.active_since)})`
				: "";
		lines.push(`● AutoTuner bereit: ${label(status.active_model)}${since}${originTag}`);
	} else {
		lines.push("○ AutoTuner: kein Modell aktiv");
		if (lastModelId) lines.push(`Zuletzt ${label(lastModelId)}`);
	}
	lines.push(`Gateway ${gateway.root} · Quelle ${gateway.source}`);
	if (status.backend_url) lines.push(`llama-server ${status.backend_url}${status.alias ? ` · Alias ${status.alias}` : ""}`);
	const runtimeLabel = status.runtime?.label ?? status.active_runtime;
	if (runtimeLabel) lines.push(`Build ${runtimeLabel}${status.runtime?.backend ? ` (${status.runtime.backend})` : ""}`);
	const launchLine = formatLaunchLine(status.launch);
	if (launchLine) lines.push(`Tuning ${launchLine}`);
	if (status.model?.engram_quant) {
		const src = status.model.engram_source ? ` (${status.model.engram_source})` : "";
		lines.push(`Engram ${status.model.engram_quant}${src}`);
	}
	const loraLine = formatLoraSummary(status.model?.lora_adapters ?? status.launch?.lora_adapters);
	if (loraLine) lines.push(`LoRA ${loraLine}`);
	const memoryLine = formatMemoryLine(status.memory);
	if (memoryLine) lines.push(`Speicher ${memoryLine}`);
	if (typeof status.inflight_requests === "number" && status.inflight_requests > 0) {
		lines.push(`${status.inflight_requests} laufende Requests`);
	}
	return lines.join("\n");
}

function formatCoreSettings(vals: Record<string, unknown>): string | undefined {
	const core: string[] = [];
	if (typeof vals.ctx === "number") core.push(`ctx ${formatContext(vals.ctx)}`);
	if (typeof vals.cache_k === "string" || typeof vals.cache_v === "string") {
		const k = String(vals.cache_k ?? "");
		const v = String(vals.cache_v ?? "");
		core.push(`KV ${k && v && k !== v ? `${k}/${v}` : k || v}`);
	}
	if (typeof vals.ngl === "number") core.push(`ngl ${vals.ngl}`);
	if (typeof vals.n_cpu_moe === "number" && vals.n_cpu_moe > 0) core.push(`n_cpu_moe ${vals.n_cpu_moe}`);
	if (typeof vals.load_mode === "string" && vals.load_mode) core.push(`load ${vals.load_mode}`);
	return core.length > 0 ? `Basis ${core.join(" · ")}` : undefined;
}

const ADVANCED_POSITIVE_NUM_KEYS = [
	"expert_used_count",
	"indexer_top_k",
	"yarn_attn_factor",
	"moe_cache_mib",
	"moe_cache_host_mib",
] as const;

function formatAdvancedSettings(vals: Record<string, unknown>): string | undefined {
	const advanced: string[] = [];
	for (const key of ADVANCED_POSITIVE_NUM_KEYS) {
		const val = vals[key];
		if (typeof val === "number" && val > 0) advanced.push(`${key}=${val}`);
	}
	if (typeof vals.reasoning === "string") advanced.push(`reasoning=${vals.reasoning}`);
	if (typeof vals.think_budget === "number" && vals.think_budget >= 0) advanced.push(`think_budget=${vals.think_budget}`);
	if (typeof vals.think_budget_message === "string" && vals.think_budget_message) {
		advanced.push(`think_budget_message="${vals.think_budget_message}"`);
	}
	if (typeof vals.reasoning_preserve === "boolean") advanced.push(`reasoning_preserve=${vals.reasoning_preserve}`);
	return advanced.length > 0 ? `Controls ${advanced.join(" · ")}` : undefined;
}

function formatSettings(snapshot: GatewaySettingsSnapshot): string {
	const lines: string[] = [];
	const title = snapshot.model_name || snapshot.model_id;
	const headerBits = [
		snapshot.mode ? `Mode ${snapshot.mode}` : "",
		snapshot.profile_slot ? `Slot ${snapshot.profile_slot}` : "",
		snapshot.performance_target ? `Target ${snapshot.performance_target}` : "",
		snapshot.runtime_id ? `Build ${snapshot.runtime_id}` : "",
	].filter(Boolean);
	lines.push(`⚙ ${title}${headerBits.length > 0 ? ` (${headerBits.join(" · ")})` : ""}`);
	const vals = snapshot.values ?? {};
	const coreLine = formatCoreSettings(vals);
	if (coreLine) lines.push(coreLine);
	const advLine = formatAdvancedSettings(vals);
	if (advLine) lines.push(advLine);
	const loraSummary = formatLoraSummary(snapshot.launch_options?.lora_adapters as GatewayLoraAdapter[] | undefined);
	if (loraSummary) lines.push(`LoRA ${loraSummary}`);
	const memoryLine = formatMemoryLine(snapshot.memory);
	if (memoryLine) lines.push(`Speicher ${memoryLine}`);
	if (snapshot.restarted === true) lines.push("↻ Aktives Modell mit neuen Einstellungen neu gestartet.");
	return lines.join("\n");
}

function formatRuntimes(payload: RuntimesResponse): string[] {
	const runtimes = Array.isArray(payload.runtimes)
		? payload.runtimes.filter((entry): entry is GatewayRuntime => !!entry && typeof entry === "object" && typeof (entry as GatewayRuntime).id === "string")
		: [];
	return runtimes.map((runtime) => {
		const unavailable = runtime.available === false;
		const marker = unavailable
			? "✗"
			: runtime.id === payload.active_runtime
				? "●"
				: runtime.id === payload.default_runtime_id
					? "◆"
					: "○";
		const extras = [runtime.backend ?? "", runtime.build ?? ""].filter(Boolean).join(", ");
		const reason = unavailable && runtime.unavailable_reason ? ` (${runtime.unavailable_reason})` : "";
		return `${marker} ${runtime.label ?? runtime.id}${extras ? ` (${extras})` : ""} — ${runtime.id}${reason}`;
	});
}

function formatCatalogue(
	models: CatalogueModel[],
	activeId: string | null | undefined,
	lastId?: string,
): string[] {
	return models.map((model) => {
		const marker = model.id === activeId ? "●" : model.runnable ? "○" : "✗";
		const context = formatContext(model.context_window);
		const moe =
			model.is_moe && typeof model.expert_used_count_default === "number" && model.expert_used_count_default > 0 && typeof model.expert_count === "number" && model.expert_count > 0
				? `MoE ${model.expert_used_count_default}/${model.expert_count}`
				: "";
		const qsa = typeof model.indexer_top_k_default === "number" && model.indexer_top_k_default > 0 ? `QSA ${model.indexer_top_k_default}` : "";
		const loras = typeof model.lora_count === "number" && model.lora_count > 0 ? `${model.lora_count} LoRAs` : "";
		const extras = [context ? `ctx ${context}` : "", model.quant ?? "", moe, qsa, loras, model.reasoning ? "thinking" : ""]
			.filter(Boolean)
			.join(", ");
		const lastTag = lastId && model.id === lastId && model.id !== activeId ? " [zuletzt]" : "";
		const reason = !model.runnable && model.unavailable_reason ? ` — ${model.unavailable_reason}` : "";
		return `${marker} ${model.name}${extras ? ` (${extras})` : ""}${lastTag}${reason}`;
	});
}

/** Tokenizes CLI-style arguments while respecting single/double quotes. */
function splitCommandTokens(input: string): string[] {
	const tokens: string[] = [];
	let current = "";
	let quote: "'" | '"' | null = null;
	for (let i = 0; i < input.length; i++) {
		const ch = input[i];
		if (quote) {
			if (ch === "\\" && quote === '"' && i + 1 < input.length) {
				current += input[++i];
			} else if (ch === quote) {
				quote = null;
			} else {
				current += ch;
			}
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
		} else if (/\s/.test(ch)) {
			if (current.length > 0) {
				tokens.push(current);
				current = "";
			}
		} else {
			current += ch;
		}
	}
	if (current.length > 0) tokens.push(current);
	return tokens;
}

function coerceSettingValue(raw: string): unknown {
	const lower = raw.toLowerCase();
	if (lower === "true") return true;
	if (lower === "false") return false;
	if (lower === "null") return null;
	if (/^-?\d+$/.test(raw)) {
		const num = Number(raw);
		if (Number.isSafeInteger(num)) return num;
	}
	if (/^-?\d+\.\d+$/.test(raw)) {
		const num = Number(raw);
		if (Number.isFinite(num)) return num;
	}
	return raw;
}

function parseSetArgs(raw: string): { modelId?: string; restart: boolean; patch: Record<string, unknown> } {
	const tokens = splitCommandTokens(raw);
	let modelId: string | undefined;
	let restart = false;
	const patch: Record<string, unknown> = {};
	for (let i = 0; i < tokens.length; i++) {
		const token = tokens[i];
		if (token === "--restart") {
			restart = true;
		} else if (token === "--model" && i + 1 < tokens.length) {
			modelId = tokens[++i];
		} else if (token.startsWith("--model=")) {
			modelId = token.slice("--model=".length);
		} else {
			const eq = token.indexOf("=");
			if (eq <= 0) {
				throw new Error(`Ungültiges Argument "${token}". Erwartet key=value (z. B. expert_used_count=12 think_budget=4096 --restart).`);
			}
			const key = token.slice(0, eq).trim();
			const value = token.slice(eq + 1);
			if (!key) {
				throw new Error(`Leerer Einstellungsname in "${token}".`);
			}
			patch[key] = coerceSettingValue(value);
		}
	}
	return { modelId, restart, patch };
}

function parseSwitchArgs(raw: string): { target: string; runtimeId?: string; forceRestart: boolean } {
	const tokens = splitCommandTokens(raw);
	const positionals: string[] = [];
	let runtimeId: string | undefined;
	let forceRestart = false;
	for (let i = 0; i < tokens.length; i++) {
		const token = tokens[i];
		if (token === "--restart" || token === "--force-restart") {
			forceRestart = true;
		} else if ((token === "--runtime" || token === "--runtime-id") && i + 1 < tokens.length) {
			runtimeId = tokens[++i];
		} else if (token.startsWith("--runtime=")) {
			runtimeId = token.slice("--runtime=".length);
		} else if (token.startsWith("--runtime-id=")) {
			runtimeId = token.slice("--runtime-id=".length);
		} else {
			positionals.push(token);
		}
	}
	return { target: positionals.join(" "), runtimeId: runtimeId?.trim() || undefined, forceRestart };
}

function parseLoraSelector(raw: string, scale: number): Record<string, unknown> {
	const cleaned = raw.trim();
	if (/^\d+$/.test(cleaned)) return { id: Number(cleaned), scale };
	return { name: cleaned, scale };
}

function parseFiniteScale(raw: string, label: string): number {
	const value = Number(raw);
	if (!Number.isFinite(value) || value < -10 || value > 10) {
		throw new Error(`Ungültiger Scale-Wert "${raw}" für ${label} (erwartet Zahl zwischen -10 und 10).`);
	}
	return value;
}

type LoraAction =
	| { kind: "list" }
	| { kind: "interactive" }
	| { kind: "patch"; body: Record<string, unknown> };

export function parseLoraArgs(raw: string): LoraAction {
	const tokens = splitCommandTokens(raw);
	if (tokens.length === 0) return { kind: "interactive" };
	const verb = tokens[0].toLowerCase();
	if (verb === "list" || verb === "status") return { kind: "list" };
	if (verb === "clear" || verb === "none" || verb === "reset") {
		return { kind: "patch", body: { disable_all: true } };
	}
	if (verb === "on") {
		if (!tokens[1]) throw new Error("Verwendung: /autotuner lora on <id|name> [scale]");
		const scale = tokens[2] !== undefined ? parseFiniteScale(tokens[2], tokens[1]) : 1.0;
		return { kind: "patch", body: { adapters: [parseLoraSelector(tokens[1], scale)], merge: true } };
	}
	if (verb === "off") {
		if (!tokens[1]) throw new Error("Verwendung: /autotuner lora off <id|name>");
		if (tokens[1].toLowerCase() === "all") return { kind: "patch", body: { disable_all: true } };
		return { kind: "patch", body: { adapters: [parseLoraSelector(tokens[1], 0.0)], merge: true } };
	}
	if (verb === "scale") {
		if (!tokens[1] || tokens[2] === undefined) {
			throw new Error("Verwendung: /autotuner lora scale <id|name> <scale>");
		}
		const scale = parseFiniteScale(tokens[2], tokens[1]);
		return { kind: "patch", body: { adapters: [parseLoraSelector(tokens[1], scale)], merge: true } };
	}
	if (verb === "apply") {
		const pairs = tokens.slice(1);
		if (pairs.length === 0) {
			throw new Error("Verwendung: /autotuner lora apply <id|name>=<scale> [...]");
		}
		const adapters = pairs.map((tok) => {
			const eq = tok.lastIndexOf("=");
			if (eq <= 0) return parseLoraSelector(tok, 1.0);
			const sel = tok.slice(0, eq);
			const sc = parseFiniteScale(tok.slice(eq + 1), sel);
			return parseLoraSelector(sel, sc);
		});
		return { kind: "patch", body: { adapters, merge: false } };
	}
	throw new Error(
		`Unbekanntes LoRA-Unterkommando "${tokens[0]}". Erwartet: list, on <name> [scale], off <name>, scale <name> <val>, apply <name>=<scale> ..., clear.`,
	);
}

// ---------------------------------------------------------------------------
// Extension state and behaviour

interface SwitchJob {
	modelId: string;
	runtimeId?: string;
	forceRestart?: boolean;
	promise: Promise<GatewayStatus>;
	controller: AbortController;
}

interface GatewayState {
	gateway: GatewayConfig;
	/** Resolved state file path captured at extension startup so async writes stay isolated. */
	statePath: string;
	models: ProviderModelConfig[];
	/** Last model AutoTuner confirmed as active through this extension. */
	knownActive: string | undefined;
	/** Whether the active/loading server is owned by the API or manual GUI launch. */
	activeManagedBy: "api" | "manual" | undefined;
	/** Last AutoTuner model persisted across restarts. */
	lastModelId: string | undefined;
	/** Whether fresh startups and /new should restore an AutoTuner model. */
	restoreOnStart: boolean;
	/** Last interactively selected/used provider across AutoTuner, subscriptions, and API. */
	lastProvider: string | undefined;
	/** Model ID on `lastProvider` that was last selected/used interactively. */
	lastSelectedModelId: string | undefined;
	/** Last non-AutoTuner (subscription/API) provider + model ID for offline AutoTuner fallback. */
	lastExternalProvider: string | undefined;
	lastExternalModelId: string | undefined;
	/** Timestamp (ms) of the last persisted interactive model choice. */
	updatedAt: number;
	/** Deduplication key for persisted state writes so repeated turns avoid disk churn. */
	persistedSignature: string | undefined;
	/** Whether the current session was launched with explicit CLI `--model`/`--provider`/`--models`. */
	hasCliModelOverride: boolean;
	/** Guard so startup restoration does not pre-warm llama-server or clobber saved state. */
	restoringStartupModel: boolean;
	/** Launch snapshot of the active model when reported by AutoTuner ≥ 5.3.9 / 5.7.3. */
	activeLaunch: GatewayLaunch | undefined;
	/** Latest known live LoRA adapters on the active server (AutoTuner ≥ 5.7.9). */
	activeLoras: GatewayLoraAdapter[] | undefined;
	switching: SwitchJob | undefined;
	lastError: string | undefined;
	shuttingDown: boolean;
}

function buildPersistedSignature(state: Pick<
	GatewayState,
	"lastProvider" | "lastSelectedModelId" | "lastModelId" | "lastExternalProvider" | "lastExternalModelId" | "restoreOnStart"
>): string | undefined {
	if (!state.lastProvider || !state.lastSelectedModelId) return undefined;
	return [
		state.lastProvider,
		state.lastSelectedModelId,
		state.lastModelId ?? "",
		state.lastExternalProvider ?? "",
		state.lastExternalModelId ?? "",
		state.restoreOnStart ? "1" : "0",
	].join("\0");
}

function applyPersistedState(state: GatewayState, persisted: PersistedAutoTunerState): void {
	state.lastModelId = persisted.lastModelId;
	state.restoreOnStart = persisted.restoreOnStart;
	state.lastProvider = persisted.lastProvider;
	state.lastSelectedModelId = persisted.lastSelectedModelId;
	state.lastExternalProvider = persisted.lastExternalProvider;
	state.lastExternalModelId = persisted.lastExternalModelId;
	state.updatedAt = persisted.updatedAt;
	state.persistedSignature = buildPersistedSignature(state);
}

async function persistInteractiveModelChoice(state: GatewayState, provider: string, modelId: string): Promise<void> {
	const cleanProvider = provider.trim();
	const cleanModelId = modelId.trim();
	if (!cleanProvider || !cleanModelId) return;
	state.lastProvider = cleanProvider;
	state.lastSelectedModelId = cleanModelId;
	if (cleanProvider === PROVIDER_ID) {
		state.lastModelId = cleanModelId;
		state.restoreOnStart = true;
	} else {
		state.restoreOnStart = false;
		state.lastExternalProvider = cleanProvider;
		state.lastExternalModelId = cleanModelId;
	}
	const sig = buildPersistedSignature(state);
	if (sig && state.persistedSignature === sig) return;
	const now = Date.now();
	state.updatedAt = now;
	state.persistedSignature = sig;
	await writePersistedState(
		{
			schema: 1,
			...(state.lastModelId ? { lastModelId: state.lastModelId } : {}),
			restoreOnStart: state.restoreOnStart,
			lastProvider: state.lastProvider,
			lastSelectedModelId: state.lastSelectedModelId,
			...(state.lastExternalProvider && state.lastExternalModelId
				? { lastExternalProvider: state.lastExternalProvider, lastExternalModelId: state.lastExternalModelId }
				: {}),
			updatedAt: now,
		},
		state.statePath,
	);
}

function loadedByPi(): boolean {
	return (globalThis as Record<string, unknown>)[LOADED_BY_PI_FLAG] === true;
}

function setLoadedByPi(value: boolean): void {
	(globalThis as Record<string, unknown>)[LOADED_BY_PI_FLAG] = value;
}

function modelName(state: GatewayState, modelId: string): string {
	return state.models.find((model) => model.id === modelId)?.name ?? modelId;
}

function registerGateway(pi: ExtensionAPI, state: GatewayState): void {
	const configured = isConfigured(state.gateway);
	pi.registerProvider(PROVIDER_ID, {
		name: PROVIDER_NAME,
		baseUrl: `${state.gateway.root}/v1`,
		apiKey: configured ? state.gateway.token : PLACEHOLDER_KEY,
		authHeader: true,
		api: "openai-completions",
		models: state.models,
		async refreshModels(context) {
			// Pi calls this on startup and after every provider registration with
			// allowNetwork=false; the /model selector calls it with network access.
			if (!context.allowNetwork || context.signal.aborted) return state.models;
			let reregister = false;
			if (!isConfigured(state.gateway)) {
				// AutoTuner may have been started (or its API enabled) after Pi:
				// re-read the credentials whenever the selector opens.
				try {
					state.gateway = await resolveGateway();
				} catch {
					return state.models;
				}
				if (!isConfigured(state.gateway)) return state.models;
				reregister = true;
			}
			// Throwing keeps the previously registered list and surfaces the reason
			// in the selector instead of silently emptying the provider.
			let models: ProviderModelConfig[];
			try {
				models = await fetchModels(state.gateway, context.signal);
			} catch (error) {
				if (
					error instanceof AutoTunerApiError &&
					(error.code === "unauthorised" || (error.code === "unreachable" && state.gateway.source !== "env"))
				) {
					// AutoTuner immediately rewrites control_api.json when the token
					// or port changes; re-read once and retry seamlessly if it changed.
					const refreshed = await resolveGateway().catch(() => undefined);
					if (
						refreshed &&
						isConfigured(refreshed) &&
						(refreshed.token !== state.gateway.token || refreshed.root !== state.gateway.root)
					) {
						state.gateway = refreshed;
						reregister = true;
						models = await fetchModels(state.gateway, context.signal);
					} else {
						throw error;
					}
				} else {
					throw error;
				}
			}
			state.models = models;
			state.lastError = undefined;
			if (reregister) {
				// The live registration still carries the previous/placeholder key.
				// Re-register after this refresh has published its list, not in the middle of it.
				setTimeout(() => registerGateway(pi, state), 0);
			}
			return models;
		},
	});
}

/**
 * Re-reads credentials, refreshes the catalogue when possible, and
 * re-registers the provider. Never throws; the outcome is returned.
 */
async function connect(
	pi: ExtensionAPI,
	state: GatewayState,
	signal?: AbortSignal,
): Promise<{ configured: boolean; reachable: boolean; count: number; error?: string }> {
	try {
		state.gateway = await resolveGateway();
	} catch (error) {
		state.lastError = describeError(error);
		registerGateway(pi, state);
		return { configured: false, reachable: false, count: 0, error: state.lastError };
	}
	if (!isConfigured(state.gateway)) {
		state.models = [];
		state.knownActive = undefined;
		state.activeManagedBy = undefined;
		state.activeLaunch = undefined;
		state.activeLoras = undefined;
		state.lastError = undefined;
		registerGateway(pi, state);
		return { configured: false, reachable: false, count: 0 };
	}
	try {
		state.models = await fetchModels(state.gateway, signal);
		state.lastError = undefined;
		registerGateway(pi, state);
		return { configured: true, reachable: true, count: state.models.length };
	} catch (error) {
		state.lastError = describeError(error, state.gateway);
		registerGateway(pi, state);
		return { configured: true, reachable: false, count: state.models.length, error: state.lastError };
	}
}

interface SwitchOptions {
	runtimeId?: string;
	forceRestart?: boolean;
	settings?: Record<string, unknown>;
}

/**
 * Asks AutoTuner to activate a model. Idempotent on the server when no
 * settings/forceRestart are passed: an already active model answers
 * immediately, a model that is loading joins the wait.
 */
function syncActiveFromStatus(state: GatewayState, status?: GatewayStatus | null, ctx?: ExtensionContext): void {
	if (!status) return;
	if (status.status === "ready" && status.active_model) {
		state.knownActive = status.active_model;
		state.activeManagedBy = status.managed_by ?? undefined;
		state.activeLaunch = status.launch ?? undefined;
		state.activeLoras = status.model?.lora_adapters ?? status.launch?.lora_adapters ?? undefined;
		if (ctx) setStatusSafe(ctx, formatLoraStatusBar(state.activeLoras));
	} else if (status.status === "loading" && status.loading_model) {
		state.knownActive = undefined;
		state.activeManagedBy = status.managed_by ?? undefined;
		state.activeLaunch = undefined;
		state.activeLoras = undefined;
		if (ctx) setStatusSafe(ctx, `⏳ AutoTuner lädt ${modelName(state, status.loading_model)} …`);
	} else if (status.status === "idle") {
		state.knownActive = undefined;
		state.activeManagedBy = undefined;
		state.activeLaunch = undefined;
		state.activeLoras = undefined;
		if (ctx) setStatusSafe(ctx, undefined);
	}
}

function switchModel(
	state: GatewayState,
	ctx: ExtensionContext,
	modelId: string,
	options: SwitchOptions = {},
): Promise<GatewayStatus> {
	const { runtimeId, forceRestart = false, settings } = options;
	if (
		!forceRestart &&
		!settings &&
		state.switching?.modelId === modelId &&
		(state.switching.runtimeId ?? "") === (runtimeId ?? "")
	) {
		return state.switching.promise;
	}
	if (state.switching) state.switching.controller.abort();
	const controller = new AbortController();
	const label = modelName(state, modelId);
	const startedAt = Date.now();
	setStatusSafe(ctx, `⏳ AutoTuner lädt ${label} …`);
	const body: Record<string, unknown> = { model_id: modelId, timeout_s: SWITCH_TIMEOUT_S };
	if (runtimeId) body.runtime_id = runtimeId;
	if (forceRestart) body.force_restart = true;
	if (settings && Object.keys(settings).length > 0) body.settings = settings;
	const promise = gatewayRequest<GatewayStatus>(state.gateway, "POST", "/api/v1/switch", {
		body,
		signal: controller.signal,
		timeoutMs: SWITCH_TIMEOUT_MS,
	})
		.then(async (status) => {
			const activeId = status.active_model ?? modelId;
			state.knownActive = activeId;
			state.activeManagedBy = status.managed_by ?? undefined;
			state.activeLaunch = status.launch ?? undefined;
			state.activeLoras = status.model?.lora_adapters ?? status.launch?.lora_adapters ?? undefined;
			state.lastError = undefined;
			if (ctx.hasUI) {
				await persistInteractiveModelChoice(state, PROVIDER_ID, activeId);
			}
			// A model that was already active before this request (started from
			// AutoTuner's GUI or by another client) is not ours to unload on quit.
			const activeSince = typeof status.active_since === "number" ? status.active_since * 1000 : undefined;
			const startedByThisCall = activeSince === undefined || activeSince >= startedAt - 2_000;
			if (status.managed_by !== "manual" && startedByThisCall) setLoadedByPi(true);
			const seconds = Math.round((Date.now() - startedAt) / 1000);
			notifySafe(ctx, seconds >= 2 ? `✅ AutoTuner: ${label} bereit (${seconds} s)` : `✅ AutoTuner: ${label} bereit`, "info");
			return status;
		})
		.catch((error: unknown) => {
			if (error instanceof AutoTunerApiError && POST_STOP_FAILURE_CODES.has(error.code)) {
				// AutoTuner already stopped the previous llama-server before failing.
				state.knownActive = undefined;
				state.activeManagedBy = undefined;
				state.activeLaunch = undefined;
				state.activeLoras = undefined;
			}
			if (!(error instanceof AutoTunerApiError && error.code === "aborted")) {
				state.lastError = describeError(error, state.gateway);
				notifySafe(ctx, `❌ ${state.lastError}`, "error");
			}
			throw error;
		})
		.finally(() => {
			if (state.switching?.promise === promise) state.switching = undefined;
			setStatusSafe(ctx, formatLoraStatusBar(state.activeLoras));
		});
	state.switching = { modelId, runtimeId, forceRestart, promise, controller };
	return promise;
}

function notifySafe(ctx: ExtensionContext, message: string, level: "info" | "warning" | "error"): void {
	try {
		ctx.ui.notify(message, level);
	} catch {
		// The context may be gone after a session switch; nothing to report.
	}
}

function setStatusSafe(ctx: ExtensionContext, text: string | undefined): void {
	try {
		ctx.ui.setStatus(STATUS_KEY, text);
	} catch {
		// See notifySafe.
	}
}

async function activateInPi(pi: ExtensionAPI, ctx: ExtensionCommandContext, modelId: string): Promise<boolean> {
	let model = ctx.modelRegistry.find(PROVIDER_ID, modelId);
	if (!model) {
		try {
			await ctx.modelRegistry.refresh({ providers: [PROVIDER_ID], allowNetwork: true });
		} catch {
			// Fall through to the second lookup; the caller reports failure.
		}
		model = ctx.modelRegistry.find(PROVIDER_ID, modelId);
	}
	if (!model) return false;
	return pi.setModel(model);
}

async function restoreModelInPi(
	pi: ExtensionAPI,
	state: GatewayState,
	ctx: ExtensionContext,
	provider: string,
	modelId: string,
): Promise<boolean> {
	if (ctx.model?.provider === provider && ctx.model?.id === modelId) return true;
	let model = ctx.modelRegistry.find(provider, modelId);
	if (!model && (provider !== PROVIDER_ID || state.models.some((entry) => entry.id === modelId))) {
		try {
			await ctx.modelRegistry.refresh({ providers: [provider], allowNetwork: false });
		} catch {
			// Best effort; fall through to the second lookup.
		}
		model = ctx.modelRegistry.find(provider, modelId);
	}
	if (!model) return false;
	state.restoringStartupModel = true;
	try {
		return await pi.setModel(model);
	} catch {
		return false;
	} finally {
		state.restoringStartupModel = false;
	}
}

const USAGE = [
	"Verwendung: /autotuner [status|models|switch <model-id> [--runtime <id>] [--restart]|lora [list|on <name> [scale]|off <name>|scale <name> <val>|apply ...|clear]|last|settings [model-id]|set <key=value ...> [--model <id>] [--restart]|reset [model-id] [--restart]|stop [--force]|runtimes|refresh|health|help]",
	"Ohne Argument öffnet sich die Modellauswahl; /model listet dieselben Modelle unter dem Provider AutoTuner.",
].join("\n");

function resolveModelArgument(state: GatewayState, raw: string): string | undefined {
	const trimmed = raw.trim();
	if (!trimmed) return undefined;
	const lower = trimmed.toLowerCase();
	const match =
		state.models.find((model) => model.id === trimmed) ??
		state.models.find((model) => model.id.toLowerCase() === lower || model.name.toLowerCase() === lower);
	return match?.id ?? trimmed;
}

async function switchAndActivateModel(
	pi: ExtensionAPI,
	state: GatewayState,
	ctx: ExtensionCommandContext,
	modelId: string,
	options: SwitchOptions = {},
): Promise<void> {
	try {
		await switchModel(state, ctx, modelId, options);
	} catch {
		return; // already reported by switchModel
	}
	if (!state.models.some((model) => model.id === modelId)) {
		await connect(pi, state);
	}
	const activated = await activateInPi(pi, ctx, modelId);
	if (!activated) {
		ctx.ui.notify(
			`AutoTuner hat ${modelName(state, modelId)} geladen, aber Pi kennt das Modell nicht. /autotuner refresh und dann /model ausführen.`,
			"warning",
		);
	}
}

async function handleLoraCommand(
	state: GatewayState,
	ctx: ExtensionCommandContext,
	argument: string,
): Promise<void> {
	let action: LoraAction;
	try {
		action = parseLoraArgs(argument);
	} catch (error) {
		ctx.ui.notify(error instanceof Error ? error.message : String(error), "warning");
		return;
	}
	try {
		if (action.kind === "patch") {
			const updated = await updateLoraAdapters(state.gateway, action.body);
			state.activeLoras = updated.adapters;
			setStatusSafe(ctx, formatLoraStatusBar(updated.adapters));
			ctx.ui.notify(`⚡ LoRA live umgeschaltet:\n${formatLoraTable(updated)}`, "info");
			return;
		}
		const snap = await fetchLoraAdapters(state.gateway);
		state.activeLoras = snap.adapters;
		setStatusSafe(ctx, formatLoraStatusBar(snap.adapters));
		if (action.kind === "list" || !ctx.hasUI || snap.adapters.length === 0) {
			ctx.ui.notify(formatLoraTable(snap), snap.adapters.length > 0 ? "info" : "warning");
			return;
		}
		const choices = snap.adapters.map((a) => {
			const isActive = a.active ?? Math.abs(a.scale) > 1e-9;
			return `${isActive ? "●" : "○"} #${a.id} ${a.filename ?? a.name ?? `adapter-${a.id}`} (scale ${a.scale.toFixed(2)}) — ${isActive ? "deaktivieren (0.0)" : "aktivieren (1.0)"}`;
		});
		const disableAllLabel = "✕ Alle LoRAs deaktivieren (scale 0.0)";
		choices.push(disableAllLabel);
		const picked = await ctx.ui.select("LoRA live umschalten (ohne Modell-Neustart)", choices);
		if (!picked) return;
		const patchBody =
			picked === disableAllLabel
				? { disable_all: true }
				: (() => {
						const adapter = snap.adapters[choices.indexOf(picked)];
						if (!adapter) return undefined;
						const nextScale = (adapter.active ?? Math.abs(adapter.scale) > 1e-9) ? 0.0 : 1.0;
						return { adapters: [{ id: adapter.id, scale: nextScale }], merge: true };
					})();
		if (!patchBody) return;
		const updated = await updateLoraAdapters(state.gateway, patchBody);
		state.activeLoras = updated.adapters;
		setStatusSafe(ctx, formatLoraStatusBar(updated.adapters));
		ctx.ui.notify(`⚡ LoRA live umgeschaltet:\n${formatLoraTable(updated)}`, "info");
	} catch (error) {
		ctx.ui.notify(describeError(error, state.gateway), "error");
	}
}

async function handleInteractiveModelPicker(
	pi: ExtensionAPI,
	state: GatewayState,
	ctx: ExtensionCommandContext,
): Promise<void> {
	if (!ctx.hasUI) {
		ctx.ui.notify(USAGE, "info");
		return;
	}
	let catalogue: CatalogueModel[];
	let activeId: string | null | undefined;
	try {
		const result = await fetchCatalogue(state.gateway);
		catalogue = result.models;
		activeId = result.status?.active_model ?? state.knownActive;
	} catch (error) {
		ctx.ui.notify(describeError(error, state.gateway), "error");
		return;
	}
	if (catalogue.length === 0) {
		ctx.ui.notify("AutoTuner meldet keine Modelle. Läuft der Modell-Scan noch?", "warning");
		return;
	}
	const choices = formatCatalogue(catalogue, activeId, state.lastModelId);
	const choice = await ctx.ui.select("AutoTuner-Modell wählen", choices);
	if (!choice) return;
	const selected = catalogue[choices.indexOf(choice)];
	if (!selected) return;
	if (!selected.runnable) {
		ctx.ui.notify(
			`${selected.name} kann nicht als Server laufen${selected.unavailable_reason ? `: ${selected.unavailable_reason}` : "."}`,
			"warning",
		);
		return;
	}
	await switchAndActivateModel(pi, state, ctx, selected.id);
}

async function handleSetCommand(
	state: GatewayState,
	ctx: ExtensionCommandContext,
	argument: string,
): Promise<void> {
	let parsed: { modelId?: string; restart: boolean; patch: Record<string, unknown> };
	try {
		parsed = parseSetArgs(argument);
	} catch (error) {
		ctx.ui.notify(error instanceof Error ? error.message : String(error), "warning");
		return;
	}
	if (Object.keys(parsed.patch).length === 0) {
		ctx.ui.notify("Verwendung: /autotuner set <key=value ...> [--model <id>] [--restart]", "warning");
		return;
	}
	try {
		const resolvedId = parsed.modelId ? resolveModelArgument(state, parsed.modelId) : undefined;
		const snapshot = await updateSettings(state.gateway, parsed.patch, {
			modelId: resolvedId,
			restart: parsed.restart,
		});
		syncActiveFromStatus(state, snapshot.status, ctx);
		ctx.ui.notify(formatSettings(snapshot), "info");
	} catch (error) {
		ctx.ui.notify(describeError(error, state.gateway), "error");
	}
}

async function handleResetCommand(
	state: GatewayState,
	ctx: ExtensionCommandContext,
	argument: string,
): Promise<void> {
	const tokens = splitCommandTokens(argument);
	const restart = tokens.includes("--restart");
	const rawTarget = tokens.filter((token) => token !== "--restart").join(" ");
	try {
		const resolvedId = rawTarget ? resolveModelArgument(state, rawTarget) : undefined;
		const snapshot = await resetSettings(state.gateway, { modelId: resolvedId, restart });
		syncActiveFromStatus(state, snapshot.status, ctx);
		ctx.ui.notify(formatSettings(snapshot), "info");
	} catch (error) {
		ctx.ui.notify(describeError(error, state.gateway), "error");
	}
}

async function dispatchAutotunerSubcommand(
	pi: ExtensionAPI,
	state: GatewayState,
	ctx: ExtensionCommandContext,
	sub: string,
	argument: string,
): Promise<void> {
	const names = new Map(state.models.map((model) => [model.id, model.name]));
	if (sub === "help" || sub === "?") {
		ctx.ui.notify(USAGE, "info");
		return;
	}
	if (sub === "health") {
		try {
			const health = await gatewayRequest<{ status?: string; version?: string }>(state.gateway, "GET", "/health", {
				auth: false,
			});
			ctx.ui.notify(
				`AutoTuner-Gateway ${state.gateway.root}: ${health.status ?? "?"}${health.version ? ` (v${health.version})` : ""}`,
				"info",
			);
		} catch (error) {
			ctx.ui.notify(describeError(error, state.gateway), "error");
		}
		return;
	}
	if (sub === "refresh" || sub === "connect") {
		const result = await connect(pi, state);
		if (!result.configured) ctx.ui.notify(setupHint(state.gateway), "warning");
		else if (!result.reachable) ctx.ui.notify(`⚠️ ${result.error}`, "warning");
		else ctx.ui.notify(`AutoTuner: ${result.count} Modelle registriert (Gateway ${state.gateway.root}).`, "info");
		return;
	}
	if (!isConfigured(state.gateway)) {
		ctx.ui.notify(setupHint(state.gateway), "warning");
		return;
	}
	const handlers: Record<string, () => Promise<void>> = {
		status: async () => {
			try {
				const status = await gatewayRequest<GatewayStatus>(state.gateway, "GET", "/api/v1/status");
				syncActiveFromStatus(state, status, ctx);
				ctx.ui.notify(formatStatus(status, state.gateway, names, state.lastModelId), "info");
			} catch (error) {
				ctx.ui.notify(describeError(error, state.gateway), "error");
			}
		},
		models: async () => {
			try {
				const { models, status } = await fetchCatalogue(state.gateway);
				syncActiveFromStatus(state, status, ctx);
				if (models.length === 0) {
					ctx.ui.notify("AutoTuner meldet keine Modelle. Läuft der Modell-Scan noch?", "warning");
					return;
				}
				ctx.ui.notify(formatCatalogue(models, status?.active_model, state.lastModelId).join("\n"), "info");
			} catch (error) {
				ctx.ui.notify(describeError(error, state.gateway), "error");
			}
		},
		runtimes: async () => {
			try {
				const payload = await gatewayRequest<RuntimesResponse>(state.gateway, "GET", "/api/v1/runtimes", {
					timeoutMs: RUNTIMES_TIMEOUT_MS,
				});
				const lines = formatRuntimes(payload);
				ctx.ui.notify(
					lines.length > 0 ? `${lines.join("\n")}\n● aktiv · ◆ Toolbar-Standard` : "AutoTuner meldet keine llama-server-Builds.",
					lines.length > 0 ? "info" : "warning",
				);
			} catch (error) {
				ctx.ui.notify(describeError(error, state.gateway), "error");
			}
		},
		lora: () => handleLoraCommand(state, ctx, argument),
		settings: async () => {
			try {
				const snapshot = await fetchSettings(state.gateway, resolveModelArgument(state, argument));
				ctx.ui.notify(formatSettings(snapshot), "info");
			} catch (error) {
				ctx.ui.notify(describeError(error, state.gateway), "error");
			}
		},
		set: () => handleSetCommand(state, ctx, argument),
		reset: () => handleResetCommand(state, ctx, argument),
		stop: async () => {
			const force = splitCommandTokens(argument).includes("--force");
			try {
				await gatewayRequest<GatewayStatus>(state.gateway, "POST", "/api/v1/stop", {
					body: force ? { force: true } : {},
					timeoutMs: SWITCH_TIMEOUT_MS,
				});
				const postStop = await fetchStatus(state.gateway).catch(() => undefined);
				if (postStop?.status === "ready" && postStop.active_model && postStop.managed_by === "manual") {
					syncActiveFromStatus(state, postStop, ctx);
					setLoadedByPi(false);
					const label = modelName(state, postStop.active_model);
					ctx.ui.notify(
						`AutoTuner: Kein API-verwalteter Server aktiv — manuell gestartetes Modell (${label}) bleibt aktiv (zum Stoppen: /autotuner stop --force).`,
						"info",
					);
					return;
				}
				state.knownActive = undefined;
				state.activeManagedBy = undefined;
				state.activeLaunch = undefined;
				state.activeLoras = undefined;
				setStatusSafe(ctx, undefined);
				setLoadedByPi(false);
				ctx.ui.notify(
					force ? "AutoTuner: llama-server gestoppt." : "AutoTuner: API-verwalteter llama-server gestoppt.",
					"info",
				);
			} catch (error) {
				if (error instanceof AutoTunerApiError && error.code === "manual_server_protected") {
					const current = await fetchStatus(state.gateway).catch(() => undefined);
					syncActiveFromStatus(state, current, ctx);
					setLoadedByPi(false);
					const activeId = current?.active_model ?? current?.loading_model ?? state.knownActive;
					const label = activeId ? modelName(state, activeId) : "aktuell";
					ctx.ui.notify(
						`AutoTuner: Manuell gestartetes Modell (${label}) ist geschützt und bleibt aktiv (zum Stoppen: /autotuner stop --force).`,
						"warning",
					);
					return;
				}
				ctx.ui.notify(describeError(error, state.gateway), "error");
			}
		},
		last: async () => {
			const targetId = state.lastModelId ?? (await readPersistedState(state.statePath))?.lastModelId;
			if (!targetId) {
				ctx.ui.notify("AutoTuner: Noch kein zuletzt gestartetes Modell gespeichert.", "warning");
				return;
			}
			await switchAndActivateModel(pi, state, ctx, targetId);
		},
		switch: async () => {
			const { target: rawTarget, runtimeId, forceRestart } = parseSwitchArgs(argument);
			if (!rawTarget) {
				ctx.ui.notify("Verwendung: /autotuner switch <model-id> [--runtime <id>] [--restart]", "warning");
				return;
			}
			await switchAndActivateModel(pi, state, ctx, resolveModelArgument(state, rawTarget) ?? rawTarget, {
				runtimeId,
				forceRestart,
			});
		},
		"": () => handleInteractiveModelPicker(pi, state, ctx),
	};
	const aliases: Record<string, string> = { list: "models", load: "switch", use: "switch", loras: "lora" };
	const fn = handlers[aliases[sub] ?? sub];
	if (!fn) {
		ctx.ui.notify(`Unbekanntes Unterkommando "${sub}".\n${USAGE}`, "warning");
		return;
	}
	await fn();
}

export default async function (pi: ExtensionAPI) {
	const statePath = stateFilePath();
	const persistedOnLoad = await readPersistedState(statePath);
	const state: GatewayState = {
		gateway: { root: `http://127.0.0.1:${DEFAULT_PORT}`, token: "", enabled: undefined, source: "default" },
		statePath,
		models: [],
		knownActive: undefined,
		activeManagedBy: undefined,
		lastModelId: undefined,
		restoreOnStart: false,
		lastProvider: undefined,
		lastSelectedModelId: undefined,
		lastExternalProvider: undefined,
		lastExternalModelId: undefined,
		updatedAt: 0,
		persistedSignature: undefined,
		hasCliModelOverride: false,
		restoringStartupModel: false,
		activeLaunch: undefined,
		activeLoras: undefined,
		switching: undefined,
		lastError: undefined,
		shuttingDown: false,
	};
	if (persistedOnLoad) applyPersistedState(state, persistedOnLoad);

	// Startup registration must not block Pi when AutoTuner is closed: connection
	// refusal returns instantly and discovery is capped at DISCOVERY_TIMEOUT_MS.
	await connect(pi, state);

	pi.on("session_start", async (event, ctx) => {
		if (state.shuttingDown) return;
		const reason = event?.reason;
		state.hasCliModelOverride = reason === "startup" ? hasExplicitCliModelOverride() : false;
		const persisted = await readPersistedState(state.statePath);
		if (persisted) applyPersistedState(state, persisted);
		if (!isConfigured(state.gateway) || state.models.length === 0) {
			// AutoTuner may have been started or its API enabled after Pi loaded.
			await connect(pi, state);
		}
		const liveStatus = isConfigured(state.gateway)
			? await fetchStatus(state.gateway).catch(() => undefined)
			: undefined;
		syncActiveFromStatus(state, liveStatus, ctx);
		const liveModelId =
			liveStatus?.status === "ready" && liveStatus.active_model
				? liveStatus.active_model
				: liveStatus?.status === "loading" && liveStatus.loading_model
					? liveStatus.loading_model
					: undefined;
		if (liveModelId && !state.models.some((model) => model.id === liveModelId)) {
			// Newly scanned manual model may have started after Pi booted.
			await connect(pi, state);
			syncActiveFromStatus(state, liveStatus, ctx);
		}
		const canRestoreSessionModel =
			ctx.hasUI &&
			(reason === "startup" || reason === "new") &&
			!state.hasCliModelOverride &&
			!hasExistingSessionHistory(ctx);
		const canUseAutotuner = isConfigured(state.gateway) && state.models.length > 0;
		const autoMode = autoSelectActiveMode();
		const adoptLiveAutotuner = async (): Promise<boolean> => {
			if (!canUseAutotuner || !liveModelId) return false;
			const adopted = await restoreModelInPi(pi, state, ctx, PROVIDER_ID, liveModelId);
			if (!adopted) return false;
			const label = modelName(state, liveModelId);
			const manualHint = liveStatus?.managed_by === "manual" ? " · manuell gestartet" : "";
			const msg =
				liveStatus?.status === "loading"
					? `⏳ AutoTuner lädt bereits ${label}${manualHint} — aktiv ausgewählt.`
					: `● AutoTuner: laufendes Modell erkannt (${label}${manualHint}).`;
			notifySafe(ctx, msg, "info");
			return true;
		};

		if (canRestoreSessionModel) {
			if (autoMode === "always" && (await adoptLiveAutotuner())) return;

			if (
				restoreLastModelEnabled() &&
				!state.restoreOnStart &&
				state.lastProvider &&
				state.lastProvider !== PROVIDER_ID &&
				state.lastSelectedModelId
			) {
				if (await restoreModelInPi(pi, state, ctx, state.lastProvider, state.lastSelectedModelId)) {
					return;
				}
				// Saved subscription/API provider is currently unavailable (e.g. logged out);
				// fall back to a running AutoTuner model if available.
				if (autoMode !== "off" && (await adoptLiveAutotuner())) return;
			} else if (state.restoreOnStart || state.lastProvider === PROVIDER_ID) {
				if (canUseAutotuner) {
					if (autoMode !== "off" && liveModelId) {
						const liveStartedMs =
							typeof liveStatus?.active_since === "number" ? liveStatus.active_since * 1000 : undefined;
						const adoptLive =
							!state.lastModelId ||
							liveModelId === state.lastModelId ||
							liveStatus?.status === "loading" ||
							liveStatus?.managed_by === "manual" ||
							(liveStartedMs !== undefined && liveStartedMs >= state.updatedAt);
						if (adoptLive && (await adoptLiveAutotuner())) return;
					}
					if (restoreLastModelEnabled() && state.lastModelId) {
						const already = ctx.model?.provider === PROVIDER_ID && ctx.model.id === state.lastModelId;
						if (await restoreModelInPi(pi, state, ctx, PROVIDER_ID, state.lastModelId)) {
							if (!already) {
								notifySafe(
									ctx,
									`AutoTuner: letztes Modell wiederhergestellt (${modelName(state, state.lastModelId)}).`,
									"info",
								);
							}
							return;
						}
					}
				} else if (restoreLastModelEnabled() && state.lastExternalProvider && state.lastExternalModelId) {
					// AutoTuner is currently closed/unreachable: fall back to the last subscription/API
					// model without clearing `restoreOnStart: true` for future AutoTuner sessions.
					await restoreModelInPi(pi, state, ctx, state.lastExternalProvider, state.lastExternalModelId);
					return;
				}
			} else if (!state.lastProvider && autoMode !== "off" && (await adoptLiveAutotuner())) {
				return;
			}
		}

		if (ctx.model?.provider !== PROVIDER_ID || !ctx.hasUI) return;
		if (!isConfigured(state.gateway)) {
			notifySafe(ctx, setupHint(state.gateway), "warning");
		} else if (state.lastError) {
			notifySafe(ctx, `⚠️ ${state.lastError}`, "warning");
		}
	});

	pi.on("model_select", async (event, ctx) => {
		if (state.restoringStartupModel) return;
		if (ctx.hasUI && event.source !== "restore") {
			await persistInteractiveModelChoice(state, event.model.provider, event.model.id);
		}
		if (event.model.provider !== PROVIDER_ID) return;
		if (!isConfigured(state.gateway)) {
			notifySafe(ctx, setupHint(state.gateway), "warning");
			return;
		}
		// Restored sessions are not pre-warmed: a multi-gigabyte load should not
		// start merely because a session was reopened. The first request handles it.
		if (event.source === "restore") return;
		switchModel(state, ctx, event.model.id).catch(() => undefined);
	});

	pi.on("before_agent_start", async (event, ctx) => {
		if (ctx.hasUI && event.messageType !== "custom" && !state.hasCliModelOverride && ctx.model?.provider && ctx.model?.id) {
			await persistInteractiveModelChoice(state, ctx.model.provider, ctx.model.id);
		}
		return undefined;
	});

	pi.on("before_provider_request", async (event, ctx) => {
		const payload = event.payload as { model?: unknown } | undefined;
		if (ctx.model?.provider !== PROVIDER_ID || !isConfigured(state.gateway)) return undefined;
		const modelId = typeof payload?.model === "string" ? payload.model : ctx.model.id;
		if (state.switching?.modelId === modelId) {
			await state.switching.promise.catch(() => undefined);
		} else if (state.knownActive !== modelId) {
			// The proxy would switch on its own, but this keeps the status line
			// visible during a long load and reports failures before the request.
			await switchModel(state, ctx, modelId).catch(() => undefined);
		}
		return applyThinkingPolicy(event.payload, thinkingBudgetMode(), ctx.thinkingLevel, state.activeLaunch);
	});

	pi.on("session_shutdown", async (event) => {
		state.shuttingDown = true;
		state.switching?.controller.abort();
		// Only a real exit frees the GPU; /new, /resume, /fork and /reload keep
		// the model because the next session (or extension instance) still uses it.
		if (event?.reason !== "quit" || !loadedByPi() || !unloadOnExit() || !isConfigured(state.gateway)) return;
		try {
			await gatewayRequest(state.gateway, "POST", "/api/v1/stop", { timeoutMs: UNLOAD_TIMEOUT_MS });
			setLoadedByPi(false);
		} catch {
			// AutoTuner may already be closed, the server may not be API-managed, or
			// another client still has requests in flight (model_busy). Nothing to do.
		}
	});

	pi.registerCommand("autotuner", {
		description: "AutoTuner: Modelle & LoRAs über die Control-API anzeigen, laden und live umschalten",
		getArgumentCompletions(prefix) {
			const trimmed = prefix.trimStart();
			const loraSub = /^loras?\s+/i.exec(trimmed);
			if (loraSub) {
				const partial = trimmed.slice(loraSub[0].length).toLowerCase();
				const items = LORA_SUBCOMMANDS.filter((item) => item.label.startsWith(partial));
				return items.length > 0 ? items : null;
			}
			const modelSub = /^(switch|settings|reset)\s+/i.exec(trimmed);
			if (modelSub) {
				const verb = modelSub[1].toLowerCase();
				const partial = trimmed.slice(modelSub[0].length).toLowerCase();
				const items = state.models
					.filter((model) => model.id.toLowerCase().startsWith(partial) || model.name.toLowerCase().startsWith(partial))
					.map((model) => ({ value: `${verb} ${model.id}`, label: model.id, description: model.name }));
				return items.length > 0 ? items : null;
			}
			const items = SUBCOMMANDS.filter((item) => item.value.startsWith(trimmed.toLowerCase()));
			return items.length > 0 ? items : null;
		},
		handler: async (args, ctx) => {
			const [subcommand = "", ...rest] = args.trim().split(/\s+/).filter(Boolean);
			await dispatchAutotunerSubcommand(pi, state, ctx, subcommand.toLowerCase(), rest.join(" "));
		},
	});
}
