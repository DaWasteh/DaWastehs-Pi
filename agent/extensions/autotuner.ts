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
 * AutoTuner model started interactively is remembered in
 * `<PI_CODING_AGENT_DIR|~/.pi/agent>/autotuner-state.json` and restored on the
 * next fresh interactive startup or `/new` (lazy-loaded on first request) until
 * the user switches back to another provider; AUTOTUNER_RESTORE_LAST_MODEL=0
 * disables automatic startup restoration.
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
 * last, settings, set, reset, stop, runtimes, refresh, health and help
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

export const PROVIDER_ID = "autotuner";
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
	{ value: "last", label: "last", description: "Zuletzt über AutoTuner gestartetes Modell laden" },
	{ value: "settings", label: "settings", description: "settings [model-id]: AutoTuner-Tuning, Speicher & Limits anzeigen" },
	{ value: "set", label: "set", description: "set <key=value ...> [--model <id>] [--restart]: AutoTuner-Setting setzen" },
	{ value: "reset", label: "reset", description: "reset [model-id] [--restart]: Custom-Slot auf Auto zurücksetzen" },
	{ value: "stop", label: "stop", description: "API-verwalteten llama-server stoppen" },
	{ value: "runtimes", label: "runtimes", description: "Verfügbare llama-server-Builds (Runtimes) auflisten" },
	{ value: "refresh", label: "refresh", description: "Zugangsdaten neu lesen und Modellliste aktualisieren" },
	{ value: "health", label: "health", description: "Erreichbarkeit des Gateways ohne Token prüfen" },
	{ value: "help", label: "help", description: "Verwendung anzeigen" },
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
]);

// ---------------------------------------------------------------------------
// Gateway configuration

export type GatewaySource = "env" | "sidecar" | "settings" | "default";

export interface GatewayConfig {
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

export function validPort(value: unknown): number | undefined {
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

export function dataDirectory(env: NodeJS.ProcessEnv = process.env): string {
	return env.AUTOTUNER_DATA_DIR?.trim() || join(homedir(), ".autotuner");
}

/** Parses the small `control_api.json` sidecar written by AutoTuner ≥ 5.3.9. */
export function parseSidecar(raw: string): StoredCredentials | undefined {
	let value: unknown;
	try {
		value = JSON.parse(raw);
	} catch {
		return undefined;
	}
	if (!value || typeof value !== "object") return undefined;
	const record = value as Record<string, unknown>;
	if (record.schema !== undefined && record.schema !== 1) return undefined;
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
export function restoreLastModelEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	return envBool(env.AUTOTUNER_RESTORE_LAST_MODEL) !== false;
}

export interface PersistedAutoTunerState {
	schema: 1;
	/** Last AutoTuner model ID successfully started interactively. */
	lastModelId: string;
	/**
	 * True when the last active model choice in Pi was an AutoTuner model,
	 * so fresh interactive startups and `/new` restore it automatically.
	 * Cleared when the user switches to a non-AutoTuner provider.
	 */
	restoreOnStart: boolean;
	updatedAt: number;
}

export function stateFilePath(env: NodeJS.ProcessEnv = process.env): string {
	const agentDir = env.PI_CODING_AGENT_DIR?.trim() || join(homedir(), ".pi", "agent");
	return join(agentDir, STATE_FILE);
}

export function parsePersistedState(raw: string): PersistedAutoTunerState | undefined {
	let value: unknown;
	try {
		value = JSON.parse(raw);
	} catch {
		return undefined;
	}
	if (!value || typeof value !== "object") return undefined;
	const record = value as Record<string, unknown>;
	if (record.schema !== undefined && record.schema !== 1) return undefined;
	if (typeof record.lastModelId !== "string" || !record.lastModelId.trim()) return undefined;
	const restoreOnStart = typeof record.restoreOnStart === "boolean" ? record.restoreOnStart : true;
	const updatedAt = typeof record.updatedAt === "number" && Number.isFinite(record.updatedAt) ? record.updatedAt : 0;
	return { schema: 1, lastModelId: record.lastModelId.trim(), restoreOnStart, updatedAt };
}

export async function readPersistedState(env: NodeJS.ProcessEnv = process.env): Promise<PersistedAutoTunerState | undefined> {
	const path = stateFilePath(env);
	try {
		const info = await stat(path);
		if (!info.isFile() || info.size > MAX_STATE_BYTES) return undefined;
		return parsePersistedState(await readFile(path, "utf8"));
	} catch {
		return undefined;
	}
}

export async function writePersistedState(
	next: PersistedAutoTunerState,
	env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
	const path = stateFilePath(env);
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

export class AutoTunerApiError extends Error {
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

export function gatewayRequest<T = unknown>(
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

export interface GatewayLaunch {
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

export interface GatewayMemoryPool {
	total_used_gb?: number | null;
	free_capacity_gb?: number | null;
	hardware_total_gb?: number | null;
	headroom_gb?: number | null;
	overflow?: boolean | null;
}

export interface GatewayMemory {
	unified_memory?: boolean | null;
	vram?: GatewayMemoryPool | null;
	ram?: GatewayMemoryPool | null;
	unified_total_used_gb?: number | null;
	unified_capacity_gb?: number | null;
	disk_backed_moe_gb?: number | null;
}

export interface GatewayStatus {
	status: "idle" | "loading" | "ready" | string;
	active_model: string | null;
	loading_model: string | null;
	active_since: number | null;
	inflight_requests: number;
	endpoint: string;
	/** Additive fields since AutoTuner 5.3.9. */
	ready?: boolean;
	backend_url?: string | null;
	alias?: string | null;
	active_runtime?: string | null;
	default_runtime_id?: string | null;
	pid?: number | null;
	runtime?: { id?: string; label?: string; backend?: string; build?: string; build_number?: number | null; build_info?: string | null } | null;
	/** Additive tuning & memory snapshots since AutoTuner 5.3.9 / 5.7.3. */
	launch?: GatewayLaunch | null;
	memory?: GatewayMemory | null;
}

export interface GatewayRuntime {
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

export interface CatalogueModel {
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
	/** MoE / sparse-attention capabilities since AutoTuner 5.7.3. */
	is_moe?: boolean;
	expert_count?: number | null;
	expert_used_count_default?: number | null;
	expert_used_count_overridable?: boolean;
	indexer_top_k_default?: number | null;
	indexer_kpool?: number | null;
}

export interface GatewaySettingsSnapshot {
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

export function mapModel(raw: unknown): ProviderModelConfig | undefined {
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

export type ThinkingBudgetMode = "soft" | "hard" | "off";

/**
 * Answer room the safety net keeps free of reasoning at the very end of the
 * response. It only matters once a reasoning phase has consumed almost the
 * whole remaining context, where the alternative is a truncated response.
 */
export const ANSWER_RESERVE_TOKENS = 8192;

/** AUTOTUNER_THINKING_BUDGET=soft (default) | hard | off. */
export function thinkingBudgetMode(env: NodeJS.ProcessEnv = process.env): ThinkingBudgetMode {
	const value = env.AUTOTUNER_THINKING_BUDGET?.trim().toLowerCase();
	return value === "hard" || value === "off" ? value : "soft";
}

export function thinkingGuidance(budget: number, level?: string): string {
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

/**
 * Applies the thinking policy to an OpenAI-style chat payload. Returns the
 * replacement payload, or undefined when the request should go out unchanged.
 *
 * llama-server treats `thinking_budget_tokens` as a hard cut: once spent it
 * closes the thinking block and the model must answer. Local models should get
 * the reasoning room a problem needs, so the level's budget becomes a request
 * in the system prompt ("soft"). A safety net stays hard near the end of the
 * response so a runaway reasoning phase still ends in an answer instead of
 * stopReason "length". "hard" keeps pi-ai's cut; "off" sends no budget at all.
 * Thinking level "max" gets the safety net only.
 *
 * When AutoTuner v5.7.3+ reports the active launch snapshot (`activeLaunch`),
 * its saved reasoning controls remain authoritative: an explicit server-side
 * thinking-off (`thinking: false`, `reasoning_effort: "off"`, or
 * `reasoning_budget: 0`) omits both the soft guidance and the hard field; a
 * smaller VRAM-fitted `ctx_size` tightens the safety net so it triggers inside
 * the real llama-server context; and an explicit server `reasoning_budget > 0`
 * is never raised by the safety net.
 */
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
	const serverEffort = typeof activeLaunch?.reasoning_effort === "string" ? activeLaunch.reasoning_effort.trim().toLowerCase() : "";
	const serverBudget =
		typeof activeLaunch?.reasoning_budget === "number" && Number.isFinite(activeLaunch.reasoning_budget)
			? Math.floor(activeLaunch.reasoning_budget)
			: undefined;
	const serverThinkingDisabled =
		activeLaunch?.thinking === false || serverEffort === "off" || serverEffort === "none" || serverBudget === 0;
	if (serverThinkingDisabled) {
		// Respect AutoTuner's saved thinking-off setting instead of injecting
		// contradictory reasoning guidance or overriding --reasoning-budget 0.
		return rest;
	}
	const result: ChatPayload = { ...rest };
	if (level !== "max") {
		const guidance = thinkingGuidance(budget, level);
		const messages: unknown[] = Array.isArray(rest.messages) ? [...rest.messages] : [];
		const first = messages[0] as ChatMessage | undefined;
		const leadsWithSystem = first !== undefined && (first.role === "system" || first.role === "developer");
		if (leadsWithSystem && typeof first.content === "string") {
			messages[0] = { ...first, content: `${first.content}\n\n${guidance}` };
		} else if (leadsWithSystem && Array.isArray(first.content)) {
			messages[0] = { ...first, content: [...first.content, { type: "text", text: guidance }] };
		} else {
			messages.unshift({ role: "system", content: guidance });
		}
		result.messages = messages;
	}
	const rawMaxTokens = typeof rest.max_tokens === "number" && Number.isFinite(rest.max_tokens) ? rest.max_tokens : undefined;
	const launchCtx =
		typeof activeLaunch?.ctx_size === "number" && Number.isFinite(activeLaunch.ctx_size) && activeLaunch.ctx_size >= 1024
			? Math.floor(activeLaunch.ctx_size)
			: undefined;
	const ceiling =
		rawMaxTokens !== undefined && launchCtx !== undefined
			? Math.min(Math.floor(rawMaxTokens), launchCtx)
			: rawMaxTokens !== undefined
				? Math.floor(rawMaxTokens)
				: undefined;
	if (ceiling !== undefined && ceiling > ANSWER_RESERVE_TOKENS * 2) {
		const safetyNet = ceiling - ANSWER_RESERVE_TOKENS;
		// When AutoTuner configured a tighter server-side --reasoning-budget,
		// omit thinking_budget_tokens so llama-server enforces AutoTuner's own
		// budget and --reasoning-budget-message unchanged.
		if (serverBudget === undefined || serverBudget < 0 || serverBudget > safetyNet) {
			result.thinking_budget_tokens = safetyNet;
		}
	}
	return result;
}

export async function fetchModels(gateway: GatewayConfig, signal?: AbortSignal): Promise<ProviderModelConfig[]> {
	const payload = await gatewayRequest<ModelListResponse>(gateway, "GET", "/v1/models", {
		signal,
		timeoutMs: DISCOVERY_TIMEOUT_MS,
	});
	if (!Array.isArray(payload.data) || payload.data.length > MAX_CATALOGUE_ENTRIES) {
		throw new AutoTunerApiError("AutoTuner returned an invalid model catalogue", "invalid_catalogue");
	}
	return payload.data.map(mapModel).filter((model): model is ProviderModelConfig => model !== undefined);
}

export async function fetchCatalogue(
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

export async function fetchSettings(
	gateway: GatewayConfig,
	modelId?: string,
	signal?: AbortSignal,
): Promise<GatewaySettingsSnapshot> {
	const path = modelId ? `/api/v1/models/${encodeURIComponent(modelId)}/settings` : "/api/v1/settings";
	return gatewayRequest<GatewaySettingsSnapshot>(gateway, "GET", path, {
		signal,
		timeoutMs: CONTROL_TIMEOUT_MS,
	});
}

export async function updateSettings(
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
		timeoutMs: restart ? SWITCH_TIMEOUT_MS : CONTROL_TIMEOUT_MS,
	});
}

export async function resetSettings(
	gateway: GatewayConfig,
	options: { modelId?: string; restart?: boolean; signal?: AbortSignal } = {},
): Promise<GatewaySettingsSnapshot> {
	const { modelId, restart = false, signal } = options;
	const path = modelId ? `/api/v1/models/${encodeURIComponent(modelId)}/settings/reset` : "/api/v1/settings/reset";
	const body: Record<string, unknown> = restart ? { restart: true, timeout_s: SWITCH_TIMEOUT_S } : {};
	return gatewayRequest<GatewaySettingsSnapshot>(gateway, "POST", path, {
		body,
		signal,
		timeoutMs: restart ? SWITCH_TIMEOUT_MS : CONTROL_TIMEOUT_MS,
	});
}

// ---------------------------------------------------------------------------
// Presentation helpers

export function describeError(error: unknown, gateway?: GatewayConfig): string {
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

export function setupHint(gateway: GatewayConfig): string {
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

export function formatStatus(
	status: GatewayStatus,
	gateway: GatewayConfig,
	names: Map<string, string>,
	lastModelId?: string,
): string {
	const lines: string[] = [];
	const label = (id: string | null) => (id ? names.get(id) ?? id : "–");
	if (status.status === "loading") {
		lines.push(`⏳ AutoTuner lädt ${label(status.loading_model)}`);
	} else if (status.status === "ready") {
		const since =
			typeof status.active_since === "number" && status.active_since > 0
				? ` (seit ${formatDuration(Date.now() / 1000 - status.active_since)})`
				: "";
		lines.push(`● AutoTuner bereit: ${label(status.active_model)}${since}`);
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
	const memoryLine = formatMemoryLine(status.memory);
	if (memoryLine) lines.push(`Speicher ${memoryLine}`);
	if (typeof status.inflight_requests === "number" && status.inflight_requests > 0) {
		lines.push(`${status.inflight_requests} laufende Requests`);
	}
	return lines.join("\n");
}

export function formatSettings(snapshot: GatewaySettingsSnapshot): string {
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
	if (core.length > 0) lines.push(`Basis ${core.join(" · ")}`);

	const advanced: string[] = [];
	if (typeof vals.expert_used_count === "number" && vals.expert_used_count > 0) {
		advanced.push(`expert_used_count=${vals.expert_used_count}`);
	}
	if (typeof vals.indexer_top_k === "number" && vals.indexer_top_k > 0) {
		advanced.push(`indexer_top_k=${vals.indexer_top_k}`);
	}
	if (typeof vals.yarn_attn_factor === "number" && vals.yarn_attn_factor > 0) {
		advanced.push(`yarn_attn_factor=${vals.yarn_attn_factor}`);
	}
	if (typeof vals.reasoning === "string") advanced.push(`reasoning=${vals.reasoning}`);
	if (typeof vals.think_budget === "number" && vals.think_budget >= 0) {
		advanced.push(`think_budget=${vals.think_budget}`);
	}
	if (typeof vals.think_budget_message === "string" && vals.think_budget_message) {
		advanced.push(`think_budget_message="${vals.think_budget_message}"`);
	}
	if (typeof vals.reasoning_preserve === "boolean") {
		advanced.push(`reasoning_preserve=${vals.reasoning_preserve}`);
	}
	if (typeof vals.moe_cache_mib === "number" && vals.moe_cache_mib > 0) {
		advanced.push(`moe_cache_mib=${vals.moe_cache_mib}`);
	}
	if (typeof vals.moe_cache_host_mib === "number" && vals.moe_cache_host_mib > 0) {
		advanced.push(`moe_cache_host_mib=${vals.moe_cache_host_mib}`);
	}
	if (advanced.length > 0) lines.push(`Controls ${advanced.join(" · ")}`);

	const memoryLine = formatMemoryLine(snapshot.memory);
	if (memoryLine) lines.push(`Speicher ${memoryLine}`);
	if (snapshot.restarted === true) lines.push("↻ Aktives Modell mit neuen Einstellungen neu gestartet.");
	return lines.join("\n");
}

export function formatRuntimes(payload: RuntimesResponse): string[] {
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

export function formatCatalogue(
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
		const extras = [context ? `ctx ${context}` : "", model.quant ?? "", moe, qsa, model.reasoning ? "thinking" : ""]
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

export function parseSetArgs(raw: string): { modelId?: string; restart: boolean; patch: Record<string, unknown> } {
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

export function parseSwitchArgs(raw: string): { target: string; runtimeId?: string; forceRestart: boolean } {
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
	models: ProviderModelConfig[];
	/** Last model AutoTuner confirmed as active through this extension. */
	knownActive: string | undefined;
	/** Last AutoTuner model persisted across restarts. */
	lastModelId: string | undefined;
	/** Whether fresh startups and /new should restore lastModelId. */
	restoreOnStart: boolean;
	/** Guard so startup restoration does not pre-warm llama-server eagerly. */
	restoringStartupModel: boolean;
	/** Launch snapshot of the active model when reported by AutoTuner ≥ 5.3.9 / 5.7.3. */
	activeLaunch: GatewayLaunch | undefined;
	switching: SwitchJob | undefined;
	lastError: string | undefined;
	shuttingDown: boolean;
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
				if (error instanceof AutoTunerApiError && error.code === "unauthorised") {
					// AutoTuner immediately rewrites control_api.json when the token
					// is regenerated; re-read once and retry seamlessly if it changed.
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
		state.activeLaunch = undefined;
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
			state.activeLaunch = status.launch ?? undefined;
			state.lastError = undefined;
			if (ctx.hasUI) {
				state.lastModelId = activeId;
				state.restoreOnStart = true;
				await writePersistedState({
					schema: 1,
					lastModelId: activeId,
					restoreOnStart: true,
					updatedAt: Date.now(),
				});
			}
			// A model that was already active before this request (started from
			// AutoTuner's GUI or by another client) is not ours to unload on quit.
			const activeSince = typeof status.active_since === "number" ? status.active_since * 1000 : undefined;
			if (activeSince === undefined || activeSince >= startedAt - 2_000) setLoadedByPi(true);
			const seconds = Math.round((Date.now() - startedAt) / 1000);
			notifySafe(ctx, seconds >= 2 ? `✅ AutoTuner: ${label} bereit (${seconds} s)` : `✅ AutoTuner: ${label} bereit`, "info");
			return status;
		})
		.catch((error: unknown) => {
			if (error instanceof AutoTunerApiError && POST_STOP_FAILURE_CODES.has(error.code)) {
				// AutoTuner already stopped the previous llama-server before failing.
				state.knownActive = undefined;
				state.activeLaunch = undefined;
			}
			if (!(error instanceof AutoTunerApiError && error.code === "aborted")) {
				state.lastError = describeError(error, state.gateway);
				notifySafe(ctx, `❌ ${state.lastError}`, "error");
			}
			throw error;
		})
		.finally(() => {
			if (state.switching?.promise === promise) state.switching = undefined;
			setStatusSafe(ctx, undefined);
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

async function restoreLastModel(
	pi: ExtensionAPI,
	state: GatewayState,
	ctx: ExtensionContext,
	modelId: string,
): Promise<boolean> {
	let model = ctx.modelRegistry.find(PROVIDER_ID, modelId);
	if (!model && state.models.some((entry) => entry.id === modelId)) {
		try {
			await ctx.modelRegistry.refresh({ providers: [PROVIDER_ID], allowNetwork: false });
		} catch {
			// Best effort; fall through to the second lookup.
		}
		model = ctx.modelRegistry.find(PROVIDER_ID, modelId);
	}
	if (!model) return false;
	state.restoringStartupModel = true;
	try {
		return await pi.setModel(model);
	} finally {
		state.restoringStartupModel = false;
	}
}

const USAGE = [
	"Verwendung: /autotuner [status|models|switch <model-id> [--runtime <id>] [--restart]|last|settings [model-id]|set <key=value ...> [--model <id>] [--restart]|reset [model-id] [--restart]|stop|runtimes|refresh|health|help]",
	"Ohne Argument öffnet sich die Modellauswahl; /model listet dieselben Modelle unter dem Provider AutoTuner.",
].join("\n");

export default async function (pi: ExtensionAPI) {
	const persistedOnLoad = await readPersistedState();
	const state: GatewayState = {
		gateway: { root: `http://127.0.0.1:${DEFAULT_PORT}`, token: "", enabled: undefined, source: "default" },
		models: [],
		knownActive: undefined,
		lastModelId: persistedOnLoad?.lastModelId,
		restoreOnStart: persistedOnLoad?.restoreOnStart ?? false,
		restoringStartupModel: false,
		activeLaunch: undefined,
		switching: undefined,
		lastError: undefined,
		shuttingDown: false,
	};

	// Startup registration must not block Pi when AutoTuner is closed: connection
	// refusal returns instantly and discovery is capped at DISCOVERY_TIMEOUT_MS.
	await connect(pi, state);

	pi.on("session_start", async (event, ctx) => {
		if (state.shuttingDown) return;
		const persisted = await readPersistedState();
		if (persisted) {
			state.lastModelId = persisted.lastModelId;
			state.restoreOnStart = persisted.restoreOnStart;
		}
		if (!isConfigured(state.gateway) || state.models.length === 0) {
			// AutoTuner may have been started or its API enabled after Pi loaded.
			await connect(pi, state);
		}
		const reason = event?.reason;
		const shouldRestore =
			ctx.hasUI &&
			restoreLastModelEnabled() &&
			(reason === "startup" || reason === "new") &&
			state.restoreOnStart &&
			!!state.lastModelId &&
			ctx.model?.provider !== PROVIDER_ID &&
			!(reason === "startup" && hasExplicitCliModelOverride()) &&
			!hasExistingSessionHistory(ctx) &&
			isConfigured(state.gateway) &&
			state.models.length > 0;
		if (shouldRestore && state.lastModelId) {
			const restored = await restoreLastModel(pi, state, ctx, state.lastModelId);
			if (restored) {
				notifySafe(ctx, `AutoTuner: letztes Modell wiederhergestellt (${modelName(state, state.lastModelId)}).`, "info");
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
		if (event.model.provider !== PROVIDER_ID) {
			if (ctx.hasUI && event.source !== "restore" && state.restoreOnStart && state.lastModelId) {
				state.restoreOnStart = false;
				await writePersistedState({
					schema: 1,
					lastModelId: state.lastModelId,
					restoreOnStart: false,
					updatedAt: Date.now(),
				});
			}
			return;
		}
		if (state.restoringStartupModel) return;
		if (!isConfigured(state.gateway)) {
			notifySafe(ctx, setupHint(state.gateway), "warning");
			return;
		}
		// Restored sessions are not pre-warmed: a multi-gigabyte load should not
		// start merely because a session was reopened. The first request handles it.
		if (event.source === "restore") return;
		switchModel(state, ctx, event.model.id).catch(() => undefined);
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
		description: "AutoTuner: Modelle über die Control-API anzeigen, laden und wechseln",
		getArgumentCompletions(prefix) {
			const trimmed = prefix.trimStart();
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
			const argument = rest.join(" ");
			const names = new Map(state.models.map((model) => [model.id, model.name]));

			switch (subcommand.toLowerCase()) {
				case "help":
				case "?":
					ctx.ui.notify(USAGE, "info");
					return;

				case "health": {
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

				case "refresh":
				case "connect": {
					const result = await connect(pi, state);
					if (!result.configured) ctx.ui.notify(setupHint(state.gateway), "warning");
					else if (!result.reachable) ctx.ui.notify(`⚠️ ${result.error}`, "warning");
					else ctx.ui.notify(`AutoTuner: ${result.count} Modelle registriert (Gateway ${state.gateway.root}).`, "info");
					return;
				}
			}

			if (!isConfigured(state.gateway)) {
				ctx.ui.notify(setupHint(state.gateway), "warning");
				return;
			}

			switch (subcommand.toLowerCase()) {
				case "status": {
					try {
						const status = await gatewayRequest<GatewayStatus>(state.gateway, "GET", "/api/v1/status");
						if (status.status === "ready" && status.active_model) {
							state.knownActive = status.active_model;
							state.activeLaunch = status.launch ?? undefined;
						} else if (status.status === "idle") {
							state.knownActive = undefined;
							state.activeLaunch = undefined;
						}
						ctx.ui.notify(formatStatus(status, state.gateway, names, state.lastModelId), "info");
					} catch (error) {
						ctx.ui.notify(describeError(error, state.gateway), "error");
					}
					return;
				}

				case "models":
				case "list": {
					try {
						const { models, status } = await fetchCatalogue(state.gateway);
						if (models.length === 0) {
							ctx.ui.notify("AutoTuner meldet keine Modelle. Läuft der Modell-Scan noch?", "warning");
							return;
						}
						ctx.ui.notify(formatCatalogue(models, status?.active_model).join("\n"), "info");
					} catch (error) {
						ctx.ui.notify(describeError(error, state.gateway), "error");
					}
					return;
				}

				case "runtimes": {
					try {
						const payload = await gatewayRequest<RuntimesResponse>(state.gateway, "GET", "/api/v1/runtimes");
						const lines = formatRuntimes(payload);
						ctx.ui.notify(lines.length > 0 ? `${lines.join("\n")}\n● aktiv · ◆ Toolbar-Standard` : "AutoTuner meldet keine llama-server-Builds.", lines.length > 0 ? "info" : "warning");
					} catch (error) {
						ctx.ui.notify(describeError(error, state.gateway), "error");
					}
					return;
				}

				case "settings": {
					try {
						const resolvedId = resolveModelArgument(argument);
						const snapshot = await fetchSettings(state.gateway, resolvedId);
						ctx.ui.notify(formatSettings(snapshot), "info");
					} catch (error) {
						ctx.ui.notify(describeError(error, state.gateway), "error");
					}
					return;
				}

				case "set": {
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
						const resolvedId = parsed.modelId ? resolveModelArgument(parsed.modelId) : undefined;
						const snapshot = await updateSettings(state.gateway, parsed.patch, {
							modelId: resolvedId,
							restart: parsed.restart,
						});
						if (snapshot.status?.status === "ready" && snapshot.status.active_model) {
							state.knownActive = snapshot.status.active_model;
							state.activeLaunch = snapshot.status.launch ?? undefined;
						}
						ctx.ui.notify(formatSettings(snapshot), "info");
					} catch (error) {
						ctx.ui.notify(describeError(error, state.gateway), "error");
					}
					return;
				}

				case "reset": {
					const tokens = splitCommandTokens(argument);
					const restart = tokens.includes("--restart");
					const rawTarget = tokens.filter((token) => token !== "--restart").join(" ");
					try {
						const resolvedId = rawTarget ? resolveModelArgument(rawTarget) : undefined;
						const snapshot = await resetSettings(state.gateway, { modelId: resolvedId, restart });
						if (snapshot.status?.status === "ready" && snapshot.status.active_model) {
							state.knownActive = snapshot.status.active_model;
							state.activeLaunch = snapshot.status.launch ?? undefined;
						}
						ctx.ui.notify(formatSettings(snapshot), "info");
					} catch (error) {
						ctx.ui.notify(describeError(error, state.gateway), "error");
					}
					return;
				}

				case "stop": {
					try {
						await gatewayRequest<GatewayStatus>(state.gateway, "POST", "/api/v1/stop", { timeoutMs: SWITCH_TIMEOUT_MS });
						state.knownActive = undefined;
						state.activeLaunch = undefined;
						setLoadedByPi(false);
						ctx.ui.notify("AutoTuner: API-verwalteter llama-server gestoppt.", "info");
					} catch (error) {
						ctx.ui.notify(describeError(error, state.gateway), "error");
					}
					return;
				}

				case "last": {
					const targetId = state.lastModelId ?? (await readPersistedState())?.lastModelId;
					if (!targetId) {
						ctx.ui.notify("AutoTuner: Noch kein zuletzt gestartetes Modell gespeichert.", "warning");
						return;
					}
					await switchAndActivate(targetId);
					return;
				}

				case "switch":
				case "load":
				case "use": {
					const { target: rawTarget, runtimeId, forceRestart } = parseSwitchArgs(argument);
					if (!rawTarget) {
						ctx.ui.notify("Verwendung: /autotuner switch <model-id> [--runtime <id>] [--restart]", "warning");
						return;
					}
					const targetId = resolveModelArgument(rawTarget) ?? rawTarget;
					await switchAndActivate(targetId, { runtimeId, forceRestart });
					return;
				}

				case "":
					break;

				default:
					ctx.ui.notify(`Unbekanntes Unterkommando "${subcommand}".\n${USAGE}`, "warning");
					return;
			}

			// Interactive switcher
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
			await switchAndActivate(selected.id);

			function resolveModelArgument(raw: string): string | undefined {
				const trimmed = raw.trim();
				if (!trimmed) return undefined;
				const match =
					state.models.find((model) => model.id === trimmed) ??
					state.models.find((model) => model.id.toLowerCase() === trimmed.toLowerCase() || model.name.toLowerCase() === trimmed.toLowerCase());
				return match?.id ?? trimmed;
			}

			async function switchAndActivate(modelId: string, options: SwitchOptions = {}): Promise<void> {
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
		},
	});
}
