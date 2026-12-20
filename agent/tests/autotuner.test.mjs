import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { beforeEach } from "node:test";

const TOKEN = "test-token-0123456789abcdef";

/** Minimal stand-in for AutoTuner's control API (docs/control-api.md). */
async function startFakeGateway(options = {}) {
	const calls = [];
	const state = {
		active: options.active ?? null,
		activeSince: options.active ? Date.now() / 1000 - 120 : null,
		managedBy: options.managedBy ?? (options.active ? "api" : null),
		loading: options.loading ?? null,
		switchDelayMs: options.switchDelayMs ?? 0,
		failSwitchWith: options.failSwitchWith,
		token: options.token ?? TOKEN,
		launch: options.launch ?? null,
		memory: options.memory ?? null,
		model: options.model ?? null,
		loras: options.loras ?? [],
		settingsValues: options.settingsValues ?? {
			ctx: 262144,
			cache_k: "q8_0",
			cache_v: "q8_0",
			ngl: 999,
			n_cpu_moe: 0,
			expert_used_count: 8,
			indexer_top_k: 0,
			yarn_attn_factor: -1.0,
			reasoning: "auto",
			think_budget: -1,
			think_budget_message: "",
			reasoning_preserve: true,
			load_mode: "mmap",
		},
		settingsMode: "auto",
		settingsSlot: "auto",
		runtimes: options.runtimes ?? [
			{ id: "b10786-vulkan-llama-cpp", label: "b10786_vulkan_llama.cpp", backend: "vulkan", build: "b10786", available: true, unavailable_reason: "" },
			{ id: "b10786-hip-llama-cpp", label: "b10786_hip_llama.cpp", backend: "hip", build: "b10786", available: true, unavailable_reason: "" },
		],
		models: options.models ?? [
			{ id: "qwen3.8-27b", name: "Qwen3.8 27B", context_window: 32768, max_tokens: 8192, reasoning: true, input: ["text"], path: "I:\\models\\q.gguf", runnable: true, unavailable_reason: "" },
			{ id: "gemma-4-31b", name: "Gemma 4 31B", context_window: 131072, max_tokens: 16384, reasoning: false, input: ["text", "image"], path: "I:\\models\\g.gguf", runnable: true, unavailable_reason: "" },
			{ id: "mmproj-only", name: "Vision projector", context_window: 4096, max_tokens: 1024, reasoning: false, input: ["text"], path: "I:\\models\\m.gguf", runnable: false, unavailable_reason: "multimodal projector, not a chat model" },
		],
	};
	const status = () => ({
		status: state.loading ? "loading" : state.active ? "ready" : "idle",
		active_model: state.active,
		loading_model: state.loading,
		active_since: state.active ? state.activeSince : null,
		managed_by: state.loading || state.active ? state.managedBy : null,
		inflight_requests: 0,
		endpoint: `http://127.0.0.1:${server.address().port}`,
		...(state.active && state.launch ? { launch: state.launch } : {}),
		...(state.active && state.memory ? { memory: state.memory } : {}),
		...(state.active && (state.model || state.loras.length > 0)
			? { model: { ...(state.model ?? {}), lora_adapters: state.loras } }
			: {}),
	});
	const settingsSnapshot = (modelId, restarted) => {
		const target = state.models.find((m) => m.id === modelId) ?? state.models.find((m) => m.id === state.active) ?? state.models[0];
		return {
			model_id: target.id,
			model_name: target.name,
			mode: state.settingsMode,
			profile_slot: state.settingsSlot,
			performance_target: "throughput",
			runtime_id: "b10786-hip-llama-cpp",
			values: { ...state.settingsValues },
			memory: state.memory ?? {
				unified_memory: false,
				vram: { total_used_gb: 24.5, free_capacity_gb: 47.5, overflow: false },
				ram: { total_used_gb: 2.0, free_capacity_gb: 32.0, overflow: false },
				disk_backed_moe_gb: 0,
			},
			...(restarted !== undefined ? { restarted, ...(restarted ? { status: status() } : {}) } : {}),
		};
	};
	const send = (res, code, body) => {
		const text = JSON.stringify(body);
		res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Content-Length": Buffer.byteLength(text), Connection: "close" });
		res.end(text);
	};
	const error = (res, code, message, errorCode) => send(res, code, { error: { message, type: "autotuner_control_error", code: errorCode } });
	const server = createServer((req, res) => {
		const chunks = [];
		req.on("data", (chunk) => chunks.push(chunk));
		req.on("end", () => {
			const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
			calls.push({ method: req.method, path: req.url, auth: req.headers.authorization, body });
			if (req.url === "/health") return send(res, 200, { status: "ok", service: "autotuner-control-api", version: options.version ?? "5.3.9" });
			if (req.headers.authorization !== `Bearer ${state.token}`) return error(res, 401, "A valid AutoTuner bearer token is required.", "unauthorised");
			if (req.url === "/v1/models") {
				return send(res, 200, { object: "list", data: state.models.filter((m) => m.runnable).map(({ path, runnable, unavailable_reason, ...rest }) => rest) });
			}
			if (req.url === "/api/v1/models") return send(res, 200, { models: state.models, ...status() });
			if (req.url === "/api/v1/status") return send(res, 200, status());
			if (req.url === "/api/v1/runtimes") {
				return send(res, 200, {
					runtimes: state.runtimes,
					default_runtime_id: "b10786-vulkan-llama-cpp",
					active_runtime: state.active ? "b10786-hip-llama-cpp" : null,
				});
			}
			if (req.url === "/api/v1/settings" || /^\/api\/v1\/models\/[^/]+\/settings$/.test(req.url)) {
				const match = /^\/api\/v1\/models\/([^/]+)\/settings$/.exec(req.url);
				const mid = match ? decodeURIComponent(match[1]) : body.model_id;
				if (req.method === "GET") return send(res, 200, settingsSnapshot(mid));
				if (req.method === "PATCH" || req.method === "POST" || req.method === "PUT") {
					if (body.indexer_top_k === 999999) {
						return error(res, 409, "indexer_top_k override is not supported.", "unsupported_setting");
					}
					const { restart, timeout_s: _timeout, model_id: _m, ...patch } = body;
					Object.assign(state.settingsValues, patch);
					state.settingsMode = "manual";
					state.settingsSlot = "custom_1";
					if (restart && state.active) {
						state.activeSince = Date.now() / 1000;
						return send(res, 200, settingsSnapshot(mid, true));
					}
					return send(res, 200, settingsSnapshot(mid, restart ? false : undefined));
				}
			}
			if ((req.url === "/api/v1/settings/reset" || /^\/api\/v1\/models\/[^/]+\/settings\/reset$/.test(req.url)) && req.method === "POST") {
				const match = /^\/api\/v1\/models\/([^/]+)\/settings\/reset$/.exec(req.url);
				const mid = match ? decodeURIComponent(match[1]) : body.model_id;
				state.settingsMode = "auto";
				state.settingsSlot = "auto";
				return send(res, 200, settingsSnapshot(mid, body.restart ? Boolean(state.active) : undefined));
			}
			if (req.url === "/api/v1/switch" && req.method === "POST") {
				const model = state.models.find((m) => m.id === body.model_id);
				if (!model) return error(res, 404, `Unknown AutoTuner model ID: ${body.model_id}`, "model_not_found");
				if (!model.runnable) return error(res, 409, model.unavailable_reason, "model_not_runnable");
				if (state.failSwitchWith) return error(res, 409, "busy", state.failSwitchWith);
				if (state.active === model.id && !body.force_restart && !body.runtime_id && !body.settings) return send(res, 200, status());
				state.loading = model.id;
				state.managedBy = "api";
				setTimeout(() => {
					state.active = model.id;
					state.activeSince = Date.now() / 1000;
					state.loading = null;
					if (Array.isArray(body.settings?.lora_adapters)) {
						state.loras = body.settings.lora_adapters.map((entry, idx) => {
							const rawPath = String(entry.path ?? "");
							const parts = rawPath.split(/[\\/]/);
							const filename = parts[parts.length - 1] || rawPath;
							const scale = Number(entry.scale ?? 1);
							const enabled = entry.enabled !== false;
							const effScale = enabled ? scale : 0;
							return {
								id: idx,
								path: rawPath,
								filename,
								name: filename.replace(/\.gguf$/i, ""),
								scale: effScale,
								active: Math.abs(effScale) > 1e-9,
							};
						});
					}
					send(res, 200, status());
				}, state.switchDelayMs);
				return;
			}
			if (req.url === "/api/v1/lora-adapters") {
				if (!state.active) return error(res, 409, "No active model is running.", "no_active_model");
				if (req.method === "GET") {
					const activeCount = state.loras.filter((a) => a.active).length;
					return send(res, 200, { model_id: state.active, adapters: state.loras, count: state.loras.length, active_count: activeCount });
				}
				if (req.method === "POST") {
					if (state.loras.length === 0) return error(res, 409, "No LoRA adapters were preloaded.", "no_loras_loaded");
					if (body.disable_all) {
						state.loras = state.loras.map((a) => ({ ...a, scale: 0, active: false }));
					} else if (Array.isArray(body.adapters)) {
						const next = body.merge ? state.loras.map((a) => ({ ...a })) : state.loras.map((a) => ({ ...a, scale: 0, active: false }));
						for (const item of body.adapters) {
							const idx = next.findIndex(
								(a) =>
									(item.id !== undefined && a.id === item.id) ||
									(typeof item.name === "string" &&
										(a.name.toLowerCase().includes(item.name.toLowerCase()) ||
											a.filename.toLowerCase().includes(item.name.toLowerCase()))),
							);
							if (idx < 0) return error(res, 404, `LoRA adapter ${item.name ?? item.id} is not loaded.`, "lora_not_found");
							const sc = Number(item.scale ?? 1);
							next[idx] = { ...next[idx], scale: sc, active: Math.abs(sc) > 1e-9 };
						}
						state.loras = next;
					}
					const activeCount = state.loras.filter((a) => a.active).length;
					return send(res, 200, { model_id: state.active, adapters: state.loras, count: state.loras.length, active_count: activeCount });
				}
			}
			if (req.url === "/api/v1/stop" && req.method === "POST") {
				if (state.managedBy === "manual" && !body.force) {
					return error(
						res,
						409,
						"A manually started AutoTuner server is running; pass force=true to stop it via Control API.",
						"manual_server_protected",
					);
				}
				state.active = null;
				state.activeSince = null;
				state.managedBy = null;
				return send(res, 200, status());
			}
			return error(res, 404, "Endpoint not found.", "not_found");
		});
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	return {
		calls,
		state,
		root: `http://127.0.0.1:${server.address().port}`,
		close: () => new Promise((resolve) => server.close(resolve)),
	};
}

function fakePi() {
	const handlers = new Map();
	const commands = new Map();
	const providers = [];
	const setModelCalls = [];
	return {
		handlers,
		commands,
		providers,
		setModelCalls,
		api: {
			on(name, handler) {
				handlers.set(name, handler);
			},
			registerCommand(name, definition) {
				commands.set(name, definition);
			},
			registerProvider(name, config) {
				providers.push({ name, config });
			},
			async setModel(model) {
				setModelCalls.push(model);
				return true;
			},
		},
	};
}

function fakeContext(overrides = {}) {
	const notifications = [];
	const statuses = [];
	const registry = new Map();
	return {
		notifications,
		statuses,
		registry,
		ctx: {
			cwd: "C:/Users/Sebas/.pi",
			hasUI: true,
			mode: "tui",
			model: undefined,
			modelRegistry: {
				find(provider, id) {
					return registry.get(`${provider}/${id}`);
				},
				async refresh() {
					return { aborted: false, errors: new Map() };
				},
			},
			ui: {
				notify(message, level) {
					notifications.push({ message, level });
				},
				setStatus(key, text) {
					statuses.push({ key, text });
				},
				async select() {
					throw new Error("Unexpected selection");
				},
				async confirm() {
					throw new Error("Unexpected confirmation");
				},
			},
			...overrides,
		},
	};
}

async function withEnv(values, run) {
	const previous = {};
	for (const [key, value] of Object.entries(values)) {
		previous[key] = process.env[key];
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	try {
		return await run();
	} finally {
		for (const [key, value] of Object.entries(previous)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
}

const ENV_KEYS = ["AUTOTUNER_API_URL", "AUTOTUNER_API_KEY", "AUTOTUNER_CONTROL_API_KEY", "AUTOTUNER_CONTROL_API_PORT", "AUTOTUNER_CONTROL_API_ENABLED", "AUTOTUNER_DATA_DIR", "AUTOTUNER_RESTORE_LAST_MODEL", "AUTOTUNER_AUTO_SELECT_ACTIVE", "AUTOTUNER_LORA_PROMPT", "PI_CODING_AGENT_DIR"];
// Every test isolates both the AutoTuner data directory and Pi's agent dir so
// the developer's real ~/.autotuner and ~/.pi/agent/autotuner-state.json never
// influence (or get modified by) tests.
const EMPTY_DATA_DIR = await mkdtemp(join(tmpdir(), "autotuner-ext-empty-data-"));
const EMPTY_AGENT_DIR = await mkdtemp(join(tmpdir(), "autotuner-ext-empty-agent-"));
const ORIGINAL_DATA_DIR = process.env.AUTOTUNER_DATA_DIR;
const ORIGINAL_AGENT_DIR = process.env.PI_CODING_AGENT_DIR;
process.env.AUTOTUNER_DATA_DIR = EMPTY_DATA_DIR;
process.env.PI_CODING_AGENT_DIR = EMPTY_AGENT_DIR;
process.on("exit", () => {
	if (ORIGINAL_DATA_DIR === undefined) delete process.env.AUTOTUNER_DATA_DIR;
	else process.env.AUTOTUNER_DATA_DIR = ORIGINAL_DATA_DIR;
	if (ORIGINAL_AGENT_DIR === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = ORIGINAL_AGENT_DIR;
	for (const dir of [EMPTY_DATA_DIR, EMPTY_AGENT_DIR]) {
		try {
			rmSync(dir, { recursive: true, force: true });
		} catch {
			// best effort
		}
	}
});
const cleanEnv = { ...Object.fromEntries(ENV_KEYS.map((key) => [key, undefined])), AUTOTUNER_DATA_DIR: EMPTY_DATA_DIR, PI_CODING_AGENT_DIR: EMPTY_AGENT_DIR };
beforeEach(async () => {
	await rm(join(EMPTY_AGENT_DIR, "autotuner-state.json"), { force: true });
});

test("credential discovery prefers the sidecar, scans the large settings file without JSON.parse, and honours disabled flags", async () => {
	const { parseSettingsCredentials, parseSidecar, resolveGateway, isConfigured, normalizeRoot } = await import("../extensions/autotuner.ts");
	const dir = await mkdtemp(join(tmpdir(), "autotuner-ext-"));
	try {
		// Legacy layout: only the multi-megabyte settings file exists. It is
		// larger than any JSON.parse guard and still yields the credentials.
		const filler = `"performance_run_results": ${JSON.stringify(Array.from({ length: 40_000 }, (_, i) => ({ run: i, score: "x".repeat(60) })))}`;
		const settings = `{\n${filler},\n"control_api_enabled": true,\n"control_api_port": 1240,\n"control_api_token": "${TOKEN}",\n"base_port": 1234\n}`;
		assert.ok(settings.length > 2 * 1024 * 1024, "fixture must exceed the former 2 MiB guard");
		await writeFile(join(dir, "autotuner_settings.json"), settings, "utf8");
		const fromSettings = await withEnv({ ...cleanEnv, AUTOTUNER_DATA_DIR: dir }, () => resolveGateway());
		assert.deepEqual(fromSettings, { root: "http://127.0.0.1:1240", token: TOKEN, enabled: true, source: "settings" });
		assert.equal(isConfigured(fromSettings), true);

		// Regex scan semantics on the raw text.
		assert.equal(parseSettingsCredentials('{"a":1}'), undefined);
		assert.deepEqual(parseSettingsCredentials('{"control_api_enabled": false, "control_api_token": "short"}'), { enabled: false });
		const escapedToken = 'esc"aped-0123456789abcdef';
		assert.deepEqual(parseSettingsCredentials('{"control_api_token": ' + JSON.stringify(escapedToken) + "}"), { token: escapedToken });

		// AutoTuner rewrites the sidecar without a token whenever the gateway
		// stops (app closed, API switched off). That must not hide credentials
		// that are still persisted in the settings file: reachability decides.
		await writeFile(join(dir, "control_api.json"), JSON.stringify({ schema: 1, enabled: false, base_url: "http://127.0.0.1:1233", port: 1233, version: "5.4.1", pid: 25548, started_at: "" }), "utf8");
		const stale = await withEnv({ ...cleanEnv, AUTOTUNER_DATA_DIR: dir }, () => resolveGateway());
		assert.deepEqual(stale, { root: "http://127.0.0.1:1240", token: TOKEN, enabled: true, source: "settings" });
		assert.equal(isConfigured(stale), true);

		// The persisted "disabled" flag in the settings file is still a veto.
		await writeFile(join(dir, "autotuner_settings.json"), settings.replace('"control_api_enabled": true', '"control_api_enabled": false'), "utf8");
		const disabled = await withEnv({ ...cleanEnv, AUTOTUNER_DATA_DIR: dir }, () => resolveGateway());
		assert.equal(disabled.enabled, false);
		assert.equal(disabled.token, "");
		assert.equal(isConfigured(disabled), false);
		await writeFile(join(dir, "autotuner_settings.json"), settings, "utf8");

		await writeFile(join(dir, "control_api.json"), JSON.stringify({ schema: 1, enabled: true, base_url: "http://localhost:1250/v1/", port: 1250, token: TOKEN }), "utf8");
		const enabled = await withEnv({ ...cleanEnv, AUTOTUNER_DATA_DIR: dir }, () => resolveGateway());
		assert.deepEqual(enabled, { root: "http://localhost:1250", token: TOKEN, enabled: true, source: "sidecar" });
		assert.equal(parseSidecar('{"schema": 2, "token": "' + TOKEN + '"}'), undefined, "unknown schema versions are ignored");
		assert.equal(parseSidecar("not json"), undefined);

		// Environment overrides take precedence over any file.
		const env = await withEnv({ ...cleanEnv, AUTOTUNER_DATA_DIR: dir, AUTOTUNER_API_URL: "http://127.0.0.1:1299/v1", AUTOTUNER_API_KEY: "env-token-0123456789abcdef" }, () => resolveGateway());
		assert.deepEqual(env, { root: "http://127.0.0.1:1299", token: "env-token-0123456789abcdef", enabled: true, source: "env" });
		const forcedOff = await withEnv({ ...cleanEnv, AUTOTUNER_DATA_DIR: dir, AUTOTUNER_CONTROL_API_ENABLED: "0" }, () => resolveGateway());
		assert.equal(isConfigured(forcedOff), false);

		assert.throws(() => normalizeRoot("https://127.0.0.1:1233"), /must use http/);
		assert.throws(() => normalizeRoot("http://192.168.0.5:1233"), /loopback/);
		assert.equal(normalizeRoot("http://user:pw@localhost:1233/v1?x=1#f"), "http://localhost:1233");
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("provider registration maps the catalogue, keeps the list offline, and refreshes it online", async () => {
	const gateway = await startFakeGateway();
	try {
		const { api, providers } = fakePi();
		const module = await import("../extensions/autotuner.ts");
		await withEnv({ ...cleanEnv, AUTOTUNER_API_URL: gateway.root, AUTOTUNER_API_KEY: TOKEN }, () => module.default(api));

		const registration = providers.at(-1);
		assert.equal(registration.name, "autotuner");
		assert.equal(registration.config.baseUrl, `${gateway.root}/v1`);
		assert.equal(registration.config.apiKey, TOKEN);
		assert.equal(registration.config.authHeader, true);
		assert.equal(registration.config.api, "openai-completions");
		assert.deepEqual(
			registration.config.models.map((model) => [model.id, model.reasoning, model.input, model.contextWindow, model.maxTokens]),
			[
				// maxTokens is the whole context: AutoTuner's fixed max_tokens (8192 / 16384 here) is not a ceiling.
				["qwen3.8-27b", true, ["text"], 32768, 32768],
				["gemma-4-31b", false, ["text", "image"], 131072, 131072],
			],
		);
		assert.equal(registration.config.models[0].compat.supportsReasoningEffort, false);
		assert.equal(registration.config.models[0].compat.maxTokensField, "max_tokens");
		// pi-ai resolves the thinking level's budget into this field; the request hook turns it into a soft request.
		assert.equal(registration.config.models[0].compat.thinkingTokenBudgetField, "thinking_budget_tokens");

		// Offline refresh (Pi startup) returns the known list without network access.
		const callsBefore = gateway.calls.length;
		const offline = await registration.config.refreshModels({ allowNetwork: false, signal: new AbortController().signal, async publish() { return true; } });
		assert.equal(offline.length, 2);
		assert.equal(gateway.calls.length, callsBefore);

		// Online refresh (the /model selector) fetches the current catalogue.
		gateway.state.models.push({ id: "new-model", name: "New", context_window: 8192, max_tokens: 2048, reasoning: false, input: ["text"], path: "n", runnable: true, unavailable_reason: "" });
		const online = await registration.config.refreshModels({ allowNetwork: true, signal: new AbortController().signal, async publish() { return true; } });
		assert.deepEqual(online.map((model) => model.id), ["qwen3.8-27b", "gemma-4-31b", "new-model"]);

		// A failing online refresh throws so the selector shows the reason and keeps the old list.
		await gateway.close();
		await assert.rejects(
			registration.config.refreshModels({ allowNetwork: true, signal: new AbortController().signal, async publish() { return true; } }),
			(error) => error.name === "AutoTunerApiError" && error.code === "unreachable",
		);
	} finally {
		await gateway.close().catch(() => undefined);
	}
});

test("startup without credentials registers an empty provider and never contacts the gateway", async () => {
	const dir = await mkdtemp(join(tmpdir(), "autotuner-ext-empty-"));
	try {
		const { api, providers, handlers } = fakePi();
		const module = await import("../extensions/autotuner.ts");
		await withEnv({ ...cleanEnv, AUTOTUNER_DATA_DIR: dir }, () => module.default(api));
		const registration = providers.at(-1);
		assert.deepEqual(registration.config.models, []);
		assert.equal(registration.config.apiKey, "autotuner-not-configured");
		assert.deepEqual([...handlers.keys()], ["session_start", "model_select", "before_agent_start", "before_provider_request", "session_shutdown"]);

		// Selecting an AutoTuner model without credentials yields a setup hint instead of a request.
		const { ctx, notifications } = fakeContext();
		await handlers.get("model_select")({ type: "model_select", model: { provider: "autotuner", id: "x" }, previousModel: undefined, source: "set" }, ctx);
		assert.equal(notifications.length, 1);
		assert.match(notifications[0].message, /External control API/);
		// Foreign providers are ignored entirely.
		await handlers.get("model_select")({ type: "model_select", model: { provider: "openai-codex", id: "gpt-5.6-sol" }, previousModel: undefined, source: "set" }, ctx);
		assert.equal(notifications.length, 1);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("model_select pre-switches through the control API and before_provider_request waits for it", async () => {
	const gateway = await startFakeGateway({ switchDelayMs: 40 });
	try {
		const { api, handlers } = fakePi();
		const module = await import("../extensions/autotuner.ts");
		await withEnv({ ...cleanEnv, AUTOTUNER_API_URL: gateway.root, AUTOTUNER_API_KEY: TOKEN }, () => module.default(api));
		const { ctx, notifications, statuses } = fakeContext({ model: { provider: "autotuner", id: "qwen3.8-27b" } });

		// Restored sessions are not pre-warmed.
		await handlers.get("model_select")({ type: "model_select", model: { provider: "autotuner", id: "qwen3.8-27b" }, previousModel: undefined, source: "restore" }, ctx);
		assert.equal(gateway.calls.filter((call) => call.path === "/api/v1/switch").length, 0);

		await handlers.get("model_select")({ type: "model_select", model: { provider: "autotuner", id: "qwen3.8-27b" }, previousModel: undefined, source: "set" }, ctx);
		assert.equal(statuses.at(-1).text.includes("Qwen3.8 27B"), true, "status line names the model while loading");

		// The provider request waits for the in-flight switch and leaves the payload untouched.
		const payload = { model: "qwen3.8-27b", messages: [] };
		const result = await handlers.get("before_provider_request")({ type: "before_provider_request", payload }, ctx);
		assert.equal(result, undefined);
		const switches = gateway.calls.filter((call) => call.path === "/api/v1/switch");
		assert.equal(switches.length, 1);
		assert.deepEqual(switches[0].body, { model_id: "qwen3.8-27b", timeout_s: 900 }, "the client states the documented 900 s health wait explicitly");
		assert.equal(switches[0].auth, `Bearer ${TOKEN}`);
		assert.equal(gateway.state.active, "qwen3.8-27b");
		assert.ok(notifications.some((entry) => entry.level === "info" && /bereit/.test(entry.message)));
		assert.equal(statuses.at(-1).text, undefined, "status line is cleared after the switch");

		// A second request for the already-active model needs no further gateway call.
		await handlers.get("before_provider_request")({ type: "before_provider_request", payload }, ctx);
		assert.equal(gateway.calls.filter((call) => call.path === "/api/v1/switch").length, 1);

		// Switching to another model on the next request goes through the gateway again (idempotent server side).
		ctx.model = { provider: "autotuner", id: "gemma-4-31b" };
		await handlers.get("before_provider_request")({ type: "before_provider_request", payload: { model: "gemma-4-31b" } }, ctx);
		assert.equal(gateway.state.active, "gemma-4-31b");

		// Requests for other providers are ignored.
		ctx.model = { provider: "openai-codex", id: "gpt-5.6-sol" };
		const before = gateway.calls.length;
		await handlers.get("before_provider_request")({ type: "before_provider_request", payload: { model: "gpt-5.6-sol" } }, ctx);
		assert.equal(gateway.calls.length, before);

		// Gateway errors are reported once and do not throw out of the hook.
		ctx.model = { provider: "autotuner", id: "mmproj-only" };
		await handlers.get("before_provider_request")({ type: "before_provider_request", payload: { model: "mmproj-only" } }, ctx);
		assert.ok(notifications.some((entry) => entry.level === "error" && /model_not_runnable|projector/.test(entry.message)));
	} finally {
		await gateway.close();
	}
});

test("before_provider_request turns Pi's hard thinking budget into a soft request and keeps only a safety net", async () => {
	const gateway = await startFakeGateway({ active: "qwen3.8-27b" });
	try {
		const { api, handlers } = fakePi();
		const module = await import("../extensions/autotuner.ts");
		await withEnv({ ...cleanEnv, AUTOTUNER_API_URL: gateway.root, AUTOTUNER_API_KEY: TOKEN }, () => module.default(api));
		const { ctx } = fakeContext({ model: { provider: "autotuner", id: "qwen3.8-27b" }, thinkingLevel: "medium" });
		const hook = handlers.get("before_provider_request");
		const request = (extra) => ({
			model: "qwen3.8-27b",
			messages: [
				{ role: "system", content: "You are Pi." },
				{ role: "user", content: "hi" },
			],
			max_tokens: 250000,
			...extra,
		});

		// Soft by default: the level's budget moves into the system prompt, the hard field becomes a safety net.
		const payload = request({ thinking_budget_tokens: 10240 });
		const soft = await withEnv({ AUTOTUNER_THINKING_BUDGET: undefined }, () => hook({ type: "before_provider_request", payload }, ctx));
		assert.equal(soft.thinking_budget_tokens, 250000 - module.ANSWER_RESERVE_TOKENS);
		assert.equal(soft.messages[0].role, "system");
		assert.match(soft.messages[0].content, /^You are Pi\.\n\nReasoning guidance: Pi's thinking level is "medium", a soft budget of about 10240 reasoning tokens\./);
		assert.match(soft.messages[0].content, /never cuts your reasoning or your answer off/);
		assert.deepEqual(soft.messages[1], { role: "user", content: "hi" });
		assert.equal(soft.max_tokens, 250000);
		assert.equal(payload.thinking_budget_tokens, 10240, "the original payload is not mutated");
		assert.equal(payload.messages[0].content, "You are Pi.");

		// No answer room to protect: a short response ceiling gets the request but no hard field.
		const short = await hook({ type: "before_provider_request", payload: request({ thinking_budget_tokens: 4096, max_tokens: 12000 }) }, ctx);
		assert.equal("thinking_budget_tokens" in short, false);
		assert.match(short.messages[0].content, /about 4096 reasoning tokens/);

		// Without a system message the guidance becomes one; level "max" gets the safety net only.
		const noSystem = await hook({ type: "before_provider_request", payload: { model: "qwen3.8-27b", messages: [{ role: "user", content: "hi" }], max_tokens: 250000, thinking_budget_tokens: 32768 } }, ctx);
		assert.equal(noSystem.messages[0].role, "system");
		assert.match(noSystem.messages[0].content, /^Reasoning guidance:/);
		ctx.thinkingLevel = "max";
		const max = await hook({ type: "before_provider_request", payload: request({ thinking_budget_tokens: 32768 }) }, ctx);
		assert.equal(max.messages[0].content, "You are Pi.");
		assert.equal(max.thinking_budget_tokens, 250000 - module.ANSWER_RESERVE_TOKENS);
		ctx.thinkingLevel = "medium";

		// Thinking off (pi-ai sends no budget) goes out unchanged.
		assert.equal(await hook({ type: "before_provider_request", payload: request() }, ctx), undefined);

		// AUTOTUNER_THINKING_BUDGET=hard keeps llama-server's cut, =off removes the field without a request.
		const hard = await withEnv({ AUTOTUNER_THINKING_BUDGET: "hard" }, () => hook({ type: "before_provider_request", payload: request({ thinking_budget_tokens: 10240 }) }, ctx));
		assert.equal(hard, undefined);
		const off = await withEnv({ AUTOTUNER_THINKING_BUDGET: "off" }, () => hook({ type: "before_provider_request", payload: request({ thinking_budget_tokens: 10240 }) }, ctx));
		assert.equal("thinking_budget_tokens" in off, false);
		assert.equal(off.messages[0].content, "You are Pi.");

	} finally {
		await gateway.close();
	}
});

test("/autotuner command reports status, lists the catalogue, switches with Pi activation, and stops", async () => {
	const gateway = await startFakeGateway({ active: "gemma-4-31b" });
	try {
		const { api, commands, setModelCalls } = fakePi();
		const module = await import("../extensions/autotuner.ts");
		await withEnv({ ...cleanEnv, AUTOTUNER_API_URL: gateway.root, AUTOTUNER_API_KEY: TOKEN }, () => module.default(api));
		const command = commands.get("autotuner");
		assert.ok(command);
		assert.deepEqual(command.getArgumentCompletions("st").map((item) => item.value), ["status", "stop"]);
		assert.deepEqual(command.getArgumentCompletions("switch qw").map((item) => item.value), ["switch qwen3.8-27b"]);

		const { ctx, notifications, registry } = fakeContext();
		const qwen = { provider: "autotuner", id: "qwen3.8-27b", name: "Qwen3.8 27B" };
		registry.set("autotuner/qwen3.8-27b", qwen);

		await command.handler("status", ctx);
		assert.match(notifications.at(-1).message, /bereit: Gemma 4 31B/);
		assert.match(notifications.at(-1).message, /Gateway http:\/\/127\.0\.0\.1:\d+ · Quelle env/);

		await command.handler("models", ctx);
		const listing = notifications.at(-1).message.split("\n");
		assert.equal(listing.length, 3);
		assert.match(listing[0], /^○ Qwen3.8 27B \(ctx 32k, thinking\)$/);
		assert.match(listing[1], /^● Gemma 4 31B \(ctx 128k\)$/);
		assert.match(listing[2], /^✗ Vision projector \(ctx 4k\) — multimodal projector/);

		await command.handler("switch qwen3.8-27b", ctx);
		assert.equal(gateway.state.active, "qwen3.8-27b");
		assert.deepEqual(setModelCalls, [qwen]);

		// The interactive menu routes the selection the same way.
		ctx.ui.select = async (title, options) => {
			assert.match(title, /AutoTuner/);
			return options.find((option) => option.includes("Gemma"));
		};
		registry.set("autotuner/gemma-4-31b", { provider: "autotuner", id: "gemma-4-31b" });
		await command.handler("", ctx);
		assert.equal(gateway.state.active, "gemma-4-31b");
		assert.equal(setModelCalls.length, 2);

		// Not runnable entries are explained instead of switched.
		ctx.ui.select = async (_title, options) => options.find((option) => option.startsWith("✗"));
		await command.handler("", ctx);
		assert.match(notifications.at(-1).message, /kann nicht als Server laufen: multimodal projector/);
		assert.equal(gateway.state.active, "gemma-4-31b");

		await command.handler("stop", ctx);
		assert.equal(gateway.state.active, null);
		assert.match(notifications.at(-1).message, /gestoppt/);

		await command.handler("health", ctx);
		assert.match(notifications.at(-1).message, /ok \(v5\.3\.9\)/);

		await command.handler("runtimes", ctx);
		const runtimes = notifications.at(-1).message.split("\n");
		assert.match(runtimes[0], /^◆ b10786_vulkan_llama\.cpp \(vulkan, b10786\) — b10786-vulkan-llama-cpp$/);
		assert.match(runtimes[1], /^○ b10786_hip_llama\.cpp \(hip, b10786\) — b10786-hip-llama-cpp$/);

		await command.handler("bogus", ctx);
		assert.match(notifications.at(-1).message, /Unbekanntes Unterkommando/);
	} finally {
		await gateway.close();
	}
});

test("/autotuner refresh re-reads credentials, re-registers the provider, and explains disabled gateways", async () => {
	const gateway = await startFakeGateway();
	const dir = await mkdtemp(join(tmpdir(), "autotuner-ext-refresh-"));
	try {
		const { api, commands, providers } = fakePi();
		const module = await import("../extensions/autotuner.ts");
		await withEnv({ ...cleanEnv, AUTOTUNER_DATA_DIR: dir }, async () => {
			await module.default(api);
			assert.equal(providers.at(-1).config.apiKey, "autotuner-not-configured");
			const command = commands.get("autotuner");
			const { ctx, notifications } = fakeContext();

			await command.handler("status", ctx);
			assert.match(notifications.at(-1).message, /Kein API-Token/);

			await writeFile(join(dir, "control_api.json"), JSON.stringify({ schema: 1, enabled: true, base_url: gateway.root, port: Number(new URL(gateway.root).port), token: TOKEN }), "utf8");
			await command.handler("refresh", ctx);
			assert.match(notifications.at(-1).message, /2 Modelle registriert/);
			assert.equal(providers.at(-1).config.apiKey, TOKEN);
			assert.equal(providers.at(-1).config.models.length, 2);

			await writeFile(join(dir, "control_api.json"), JSON.stringify({ schema: 1, enabled: false }), "utf8");
			await command.handler("refresh", ctx);
			assert.match(notifications.at(-1).message, /deaktiviert/);
			assert.deepEqual(providers.at(-1).config.models, []);
		});
	} finally {
		await gateway.close();
		await rm(dir, { recursive: true, force: true });
	}
});

test("AutoTuner started after Pi is picked up by the /model refresh and by session_start without a restart", async () => {
	const gateway = await startFakeGateway();
	const dir = await mkdtemp(join(tmpdir(), "autotuner-ext-late-"));
	try {
		const { api, providers, handlers } = fakePi();
		const module = await import("../extensions/autotuner.ts");
		await withEnv({ ...cleanEnv, AUTOTUNER_DATA_DIR: dir }, async () => {
			await module.default(api);
			const initial = providers.at(-1);
			assert.equal(initial.config.apiKey, "autotuner-not-configured");
			const refresh = (allowNetwork) => initial.config.refreshModels({ allowNetwork, signal: new AbortController().signal, async publish() { return true; } });

			// Still unconfigured: the selector shows nothing and nothing is contacted.
			assert.deepEqual(await refresh(true), []);
			assert.equal(gateway.calls.length, 0);

			// AutoTuner starts and publishes its sidecar; opening /model now lists the models.
			await writeFile(join(dir, "control_api.json"), JSON.stringify({ schema: 1, enabled: true, base_url: gateway.root, port: Number(new URL(gateway.root).port), token: TOKEN }), "utf8");
			assert.deepEqual((await refresh(false)), [], "offline refreshes never read credentials or the network");
			const models = await refresh(true);
			assert.deepEqual(models.map((model) => model.id), ["qwen3.8-27b", "gemma-4-31b"]);
			// The registration is replaced right after the refresh so chat requests carry the real token.
			await new Promise((resolve) => setTimeout(resolve, 10));
			assert.equal(providers.at(-1).config.apiKey, TOKEN);
			assert.equal(providers.at(-1).config.models.length, 2);
		});

		// A fresh Pi process whose startup found nothing reconnects on session_start.
		const second = fakePi();
		await rm(join(dir, "control_api.json"), { force: true });
		await withEnv({ ...cleanEnv, AUTOTUNER_DATA_DIR: dir }, async () => {
			await module.default(second.api);
			assert.equal(second.providers.at(-1).config.apiKey, "autotuner-not-configured");
			await writeFile(join(dir, "control_api.json"), JSON.stringify({ schema: 1, enabled: true, base_url: gateway.root, port: Number(new URL(gateway.root).port), token: TOKEN }), "utf8");
			const { ctx } = fakeContext();
			await second.handlers.get("session_start")({ type: "session_start", reason: "new" }, ctx);
			assert.equal(second.providers.at(-1).config.apiKey, TOKEN);
			assert.equal(second.providers.at(-1).config.models.length, 2);
		});
	} finally {
		await gateway.close();
		await rm(dir, { recursive: true, force: true });
	}
});

test("quitting Pi unloads only a model this process loaded, never on session switches or when opted out", async () => {
	const gateway = await startFakeGateway({ active: "gemma-4-31b" });
	globalThis.__piAutotunerLoadedByPi = false;
	try {
		const { api, handlers } = fakePi();
		const module = await import("../extensions/autotuner.ts");
		await withEnv({ ...cleanEnv, AUTOTUNER_API_URL: gateway.root, AUTOTUNER_API_KEY: TOKEN }, () => module.default(api));
		const { ctx } = fakeContext({ model: { provider: "autotuner", id: "gemma-4-31b" } });
		const stops = () => gateway.calls.filter((call) => call.path === "/api/v1/stop").length;

		// Gemma was already running (started from AutoTuner's GUI): using it does not make it ours.
		await handlers.get("before_provider_request")({ type: "before_provider_request", payload: { model: "gemma-4-31b" } }, ctx);
		assert.equal(gateway.state.active, "gemma-4-31b");
		await withEnv({ AUTOTUNER_UNLOAD_ON_EXIT: undefined }, () => handlers.get("session_shutdown")({ type: "session_shutdown", reason: "quit" }));
		assert.equal(stops(), 0);
		assert.equal(gateway.state.active, "gemma-4-31b");

		// Pi loads Qwen itself.
		ctx.model = { provider: "autotuner", id: "qwen3.8-27b" };
		await handlers.get("before_provider_request")({ type: "before_provider_request", payload: { model: "qwen3.8-27b" } }, ctx);
		assert.equal(gateway.state.active, "qwen3.8-27b");
		assert.equal(globalThis.__piAutotunerLoadedByPi, true);

		// /new, /resume, /fork and /reload keep the model; so does the opt-out.
		for (const reason of ["new", "resume", "fork", "reload"]) {
			await handlers.get("session_shutdown")({ type: "session_shutdown", reason });
		}
		await withEnv({ AUTOTUNER_UNLOAD_ON_EXIT: "0" }, () => handlers.get("session_shutdown")({ type: "session_shutdown", reason: "quit" }));
		assert.equal(stops(), 0);
		assert.equal(gateway.state.active, "qwen3.8-27b");

		// A real quit frees the GPU.
		await withEnv({ AUTOTUNER_UNLOAD_ON_EXIT: undefined }, () => handlers.get("session_shutdown")({ type: "session_shutdown", reason: "quit" }));
		assert.equal(stops(), 1);
		assert.equal(gateway.state.active, null);
		assert.equal(globalThis.__piAutotunerLoadedByPi, false);

		// With AutoTuner already gone, quitting stays silent and quick.
		globalThis.__piAutotunerLoadedByPi = true;
		await gateway.close();
		await withEnv({ AUTOTUNER_UNLOAD_ON_EXIT: undefined }, () => handlers.get("session_shutdown")({ type: "session_shutdown", reason: "quit" }));
	} finally {
		globalThis.__piAutotunerLoadedByPi = false;
		await gateway.close().catch(() => undefined);
	}
});

test("AutoTuner v5.7.x settings read/patch/reset, MoE/QSA catalogue, unavailable runtimes, and switch flags", async () => {
	const gateway = await startFakeGateway({
		version: "5.7.5",
		active: "qwen4-35b-a3b",
		models: [
			{
				id: "qwen4-35b-a3b",
				name: "Qwen4-35B-A3B",
				context_window: 1048576,
				max_tokens: 16384,
				reasoning: true,
				input: ["text", "image"],
				path: "I:\\models\\qwen4.gguf",
				runnable: true,
				unavailable_reason: "",
				quant: "UD-Q6_K_XL",
				is_moe: true,
				expert_count: 128,
				expert_used_count_default: 8,
				expert_used_count_overridable: true,
				indexer_top_k_default: 4096,
				indexer_kpool: 64,
			},
		],
		runtimes: [
			{ id: "b13044-hip-llama-cpp", label: "b13044_hip_llama.cpp", backend: "hip", build: "b13044", available: true, unavailable_reason: "" },
			{ id: "broken-build", label: "broken_build", backend: "vulkan", build: null, available: false, unavailable_reason: "No runnable llama-server found in this build." },
		],
		launch: {
			ctx_size: 429303,
			kv_type_k: "q4_0",
			kv_type_v: "q4_0",
			performance_target: "safe",
			expert_used_count: 12,
			indexer_top_k: 4096,
			yarn_attn_factor: 1.15,
			thinking: true,
			reasoning_effort: "high",
			reasoning_budget: -1,
		},
		memory: {
			unified_memory: false,
			vram: { total_used_gb: 36.2, free_capacity_gb: 47.5, overflow: false },
			ram: { total_used_gb: 5.2, free_capacity_gb: 22.0, overflow: false },
			disk_backed_moe_gb: 0,
		},
	});
	try {
		const { api, commands, setModelCalls } = fakePi();
		const module = await import("../extensions/autotuner.ts");
		await withEnv({ ...cleanEnv, AUTOTUNER_API_URL: gateway.root, AUTOTUNER_API_KEY: TOKEN }, () => module.default(api));
		const command = commands.get("autotuner");
		const { ctx, notifications, registry } = fakeContext();
		registry.set("autotuner/qwen4-35b-a3b", { provider: "autotuner", id: "qwen4-35b-a3b", name: "Qwen4-35B-A3B" });

		// Catalogue shows MoE and QSA metadata cleanly.
		await command.handler("models", ctx);
		assert.match(notifications.at(-1).message, /MoE 8\/128/);
		assert.match(notifications.at(-1).message, /QSA 4096/);

		// Runtimes marks unavailable builds with ✗ and prints the reason.
		await command.handler("runtimes", ctx);
		assert.match(notifications.at(-1).message, /✗ broken_build \(vulkan\) — broken-build \(No runnable llama-server found in this build\.\)/);

		// Status includes tuning & memory breakdown from AutoTuner v5.7.3+.
		await command.handler("status", ctx);
		assert.match(notifications.at(-1).message, /Tuning ctx 419k · KV q4_0 · Target safe · Experts 12 · QSA 4096 · YaRN 1\.15 · Reasoning high/);
		assert.match(notifications.at(-1).message, /Speicher VRAM 36\.2\/47\.5 GB · RAM 5\.2\/22\.0 GB/);

		// Settings read, PATCH update (with coercion & quoted string), unsupported_setting error, and reset.
		await command.handler("settings qwen4-35b-a3b", ctx);
		assert.match(notifications.at(-1).message, /Mode auto · Slot auto · Target throughput/);
		assert.match(notifications.at(-1).message, /Speicher VRAM 36\.2\/47\.5 GB/);

		await command.handler('set expert_used_count=12 yarn_attn_factor=1.15 think_budget=4096 think_budget_message="Wrap up now." --model qwen4-35b-a3b --restart', ctx);
		const patchCall = gateway.calls.findLast((c) => c.method === "PATCH");
		assert.equal(patchCall.path, "/api/v1/models/qwen4-35b-a3b/settings");
		assert.deepEqual(patchCall.body, {
			expert_used_count: 12,
			yarn_attn_factor: 1.15,
			think_budget: 4096,
			think_budget_message: "Wrap up now.",
			restart: true,
			timeout_s: 900,
		});
		assert.match(notifications.at(-1).message, /Mode manual · Slot custom_1/);
		assert.match(notifications.at(-1).message, /neu gestartet/);

		await command.handler("set indexer_top_k=999999", ctx);
		assert.equal(notifications.at(-1).level, "error");
		assert.match(notifications.at(-1).message, /nicht unterstützt/);

		await command.handler("reset qwen4-35b-a3b --restart", ctx);
		const resetCall = gateway.calls.findLast((c) => c.path.endsWith("/settings/reset"));
		assert.equal(resetCall.path, "/api/v1/models/qwen4-35b-a3b/settings/reset");
		assert.equal(resetCall.body.restart, true);
		assert.match(notifications.at(-1).message, /Mode auto · Slot auto/);

		// Switch supports optional --runtime and --restart without changing default switches.
		await command.handler("switch qwen4-35b-a3b --runtime b13044-hip-llama-cpp --restart", ctx);
		const switchCall = gateway.calls.findLast((c) => c.path === "/api/v1/switch");
		assert.deepEqual(switchCall.body, {
			model_id: "qwen4-35b-a3b",
			timeout_s: 900,
			runtime_id: "b13044-hip-llama-cpp",
			force_restart: true,
		});
		assert.equal(setModelCalls.length, 1);

		// Completions include settings and reset model IDs.
		assert.deepEqual(command.getArgumentCompletions("settings qw").map((i) => i.value), ["settings qwen4-35b-a3b"]);
		assert.deepEqual(command.getArgumentCompletions("reset qw").map((i) => i.value), ["reset qwen4-35b-a3b"]);
	} finally {
		await gateway.close();
	}
});

test("thinking policy respects VRAM-fitted ctx_size and AutoTuner thinking controls, and post-stop switch failures clear active cache", async () => {
	const module = await import("../extensions/autotuner.ts");
	const basePayload = {
		model: "qwen4-35b-a3b",
		messages: [{ role: "system", content: "You are Pi." }, { role: "user", content: "hi" }],
		max_tokens: 1_000_000,
		thinking_budget_tokens: 10240,
	};

	// VRAM-fitted ctx_size (e.g. 429303 on a 1M native model) clamps the safety net inside the real llama-server context.
	const clamped = module.applyThinkingPolicy(basePayload, "soft", "medium", { ctx_size: 429303, thinking: true, reasoning_effort: "auto", reasoning_budget: -1 });
	assert.equal(clamped.thinking_budget_tokens, 429303 - module.ANSWER_RESERVE_TOKENS);

	// AutoTuner explicit thinking-off (thinking: false or reasoning_effort: "off" or reasoning_budget: 0) strips budget and injects no contradictory guidance.
	for (const offLaunch of [{ thinking: false }, { reasoning_effort: "off" }, { reasoning_budget: 0 }]) {
		const res = module.applyThinkingPolicy(basePayload, "soft", "medium", offLaunch);
		assert.equal("thinking_budget_tokens" in res, false);
		assert.equal(res.messages[0].content, "You are Pi.");
	}

	// AutoTuner explicit server-side reasoning_budget tighter than the safety net is not overridden.
	const capped = module.applyThinkingPolicy(basePayload, "soft", "medium", { ctx_size: 262144, reasoning_budget: 4096 });
	assert.equal("thinking_budget_tokens" in capped, false);
	assert.match(capped.messages[0].content, /about 10240 reasoning tokens/);

	// Pre-stop rejection (v5.4.9+) keeps knownActive; post-stop failure clears it so the next request switches cleanly.
	const gateway = await startFakeGateway({ active: "qwen3.8-27b" });
	try {
		const { api, handlers } = fakePi();
		await withEnv({ ...cleanEnv, AUTOTUNER_API_URL: gateway.root, AUTOTUNER_API_KEY: TOKEN }, () => module.default(api));
		const { ctx } = fakeContext({ model: { provider: "autotuner", id: "qwen3.8-27b" } });
		const hook = handlers.get("before_provider_request");
		await hook({ type: "before_provider_request", payload: { model: "qwen3.8-27b" } }, ctx);
		assert.equal(gateway.calls.filter((c) => c.path === "/api/v1/switch").length, 1);

		// Post-stop failure (launch_failed) clears knownActive.
		gateway.state.failSwitchWith = "launch_failed";
		ctx.model = { provider: "autotuner", id: "gemma-4-31b" };
		await hook({ type: "before_provider_request", payload: { model: "gemma-4-31b" } }, ctx);
		gateway.state.failSwitchWith = undefined;

		// Switching back to qwen3.8-27b now performs a real switch instead of assuming it was still active.
		ctx.model = { provider: "autotuner", id: "qwen3.8-27b" };
		await hook({ type: "before_provider_request", payload: { model: "qwen3.8-27b" } }, ctx);
		assert.equal(gateway.calls.filter((c) => c.path === "/api/v1/switch").length, 3);
	} finally {
		await gateway.close();
	}
});

test("refreshModels recovers seamlessly when AutoTuner regenerates its bearer token in control_api.json", async () => {
	const NEW_TOKEN = "regenerated-token-0123456789abcdef";
	const gateway = await startFakeGateway();
	const dir = await mkdtemp(join(tmpdir(), "autotuner-ext-regen-"));
	try {
		await writeFile(join(dir, "control_api.json"), JSON.stringify({ schema: 1, enabled: true, base_url: gateway.root, port: Number(new URL(gateway.root).port), token: TOKEN }), "utf8");
		const { api, providers } = fakePi();
		const module = await import("../extensions/autotuner.ts");
		await withEnv({ ...cleanEnv, AUTOTUNER_DATA_DIR: dir }, async () => {
			await module.default(api);
			assert.equal(providers.at(-1).config.apiKey, TOKEN);

			// User regenerates token in AutoTuner Settings; sidecar is rewritten immediately.
			gateway.state.token = NEW_TOKEN;
			await writeFile(join(dir, "control_api.json"), JSON.stringify({ schema: 1, enabled: true, base_url: gateway.root, port: Number(new URL(gateway.root).port), token: NEW_TOKEN }), "utf8");

			const refreshed = await providers.at(-1).config.refreshModels({ allowNetwork: true, signal: new AbortController().signal, async publish() { return true; } });
			assert.equal(refreshed.length, 2);
			await new Promise((resolve) => setTimeout(resolve, 10));
			assert.equal(providers.at(-1).config.apiKey, NEW_TOKEN);
		});
	} finally {
		await gateway.close();
		await rm(dir, { recursive: true, force: true });
	}
});

test("remembers last AutoTuner model across restarts and /new, supports /autotuner last, and yields when switching to cloud", async () => {
	const gateway = await startFakeGateway();
	const agentDir = await mkdtemp(join(tmpdir(), "autotuner-ext-state-"));
	try {
		const module = await import("../extensions/autotuner.ts");
		const env = { ...cleanEnv, AUTOTUNER_API_URL: gateway.root, AUTOTUNER_API_KEY: TOKEN, PI_CODING_AGENT_DIR: agentDir };
		const qwen = { provider: "autotuner", id: "qwen3.8-27b", name: "Qwen3.8 27B" };
		const gemma = { provider: "autotuner", id: "gemma-4-31b", name: "Gemma 4 31B" };

		// Helper parses & validates persisted state and CLI override flags safely.
		assert.equal(module.parsePersistedState("not json"), undefined);
		assert.equal(module.parsePersistedState('{"schema":2,"lastModelId":"x"}'), undefined);
		assert.equal(module.parsePersistedState('{"schema":1,"lastModelId":""}'), undefined);
		assert.equal(module.hasExplicitCliModelOverride(["--model", "gpt-6-astra"]), true);
		assert.equal(module.hasExplicitCliModelOverride(["--provider=openai-codex"]), true);
		assert.equal(module.hasExplicitCliModelOverride(["--models", "a,b"]), true);
		assert.equal(module.hasExplicitCliModelOverride(["--", "--model", "ignored"]), false);
		assert.equal(module.hasExplicitCliModelOverride([]), false);

		// Session 1: User starts Qwen via /autotuner switch; state is persisted.
		await withEnv(env, async () => {
			const first = fakePi();
			await module.default(first.api);
			const { ctx, registry } = fakeContext();
			registry.set("autotuner/qwen3.8-27b", qwen);
			await first.commands.get("autotuner").handler("switch qwen3.8-27b", ctx);
			const saved = await module.readPersistedState();
			assert.equal(saved?.lastModelId, "qwen3.8-27b");
			assert.equal(saved?.restoreOnStart, true);
		});

		// Session 2: Fresh Pi startup restores Qwen lazily when AutoTuner is idle (no eager /api/v1/switch call).
		await withEnv(env, async () => {
			gateway.state.active = null;
			gateway.state.managedBy = null;
			const switchesBefore = gateway.calls.filter((c) => c.path === "/api/v1/switch").length;
			const second = fakePi();
			// Emulate real Pi: pi.setModel emits model_select synchronously/async.
			second.api.setModel = async (model) => {
				second.setModelCalls.push(model);
				await second.handlers.get("model_select")({ type: "model_select", model, previousModel: undefined, source: "set" }, ctx);
				return true;
			};
			await module.default(second.api);
			const { ctx, notifications, registry } = fakeContext({
				model: { provider: "openai-codex", id: "gpt-6-astra" },
				// Real fresh Pi 1.8 sessions already carry bootstrap model/thinking entries before session_start.
				sessionManager: {
					getEntries: () => [
						{ type: "model_change", provider: "openai-codex", modelId: "gpt-6-astra" },
						{ type: "thinking_level_change", thinkingLevel: "high" },
					],
				},
			});
			registry.set("autotuner/qwen3.8-27b", qwen);
			await second.handlers.get("session_start")({ type: "session_start", reason: "startup" }, ctx);
			assert.deepEqual(second.setModelCalls, [qwen]);
			assert.equal(gateway.calls.filter((c) => c.path === "/api/v1/switch").length, switchesBefore, "startup restore must not eagerly pre-warm llama-server");
			assert.ok(notifications.some((entry) => entry.level === "info" && /wiederhergestellt.*Qwen3\.8 27B/.test(entry.message)));

			// /new also restores the last AutoTuner model cleanly.
			second.setModelCalls.length = 0;
			await second.handlers.get("session_start")({ type: "session_start", reason: "new" }, ctx);
			assert.deepEqual(second.setModelCalls, [qwen]);

			// Resumed sessions, sessions with existing history, headless sessions, and opt-out are never overridden.
			second.setModelCalls.length = 0;
			await second.handlers.get("session_start")({ type: "session_start", reason: "resume" }, ctx);
			await second.handlers.get("session_start")({ type: "session_start", reason: "startup" }, { ...ctx, hasUI: false });
			await second.handlers.get("session_start")({ type: "session_start", reason: "startup" }, { ...ctx, sessionManager: { getEntries: () => [{ type: "message" }] } });
			await withEnv({ AUTOTUNER_RESTORE_LAST_MODEL: "0" }, () =>
				second.handlers.get("session_start")({ type: "session_start", reason: "startup" }, ctx),
			);
			assert.deepEqual(second.setModelCalls, []);

			// Switching explicitly back to a cloud model clears restoreOnStart while retaining lastModelId.
			await second.handlers.get("model_select")({ type: "model_select", model: { provider: "openai-codex", id: "gpt-6-astra" }, previousModel: qwen, source: "set" }, ctx);
			const afterCloud = await module.readPersistedState();
			assert.equal(afterCloud?.lastModelId, "qwen3.8-27b");
			assert.equal(afterCloud?.restoreOnStart, false);
		});

		// Session 3: After switching to cloud, startup stays on cloud, but /autotuner status, picker, and `last` still know Qwen.
		await withEnv(env, async () => {
			gateway.state.active = null;
			const third = fakePi();
			await module.default(third.api);
			const { ctx, notifications, registry } = fakeContext({
				model: { provider: "openai-codex", id: "gpt-6-astra" },
				// Real fresh Pi 1.8 sessions already carry bootstrap model/thinking entries before session_start.
				sessionManager: {
					getEntries: () => [
						{ type: "model_change", provider: "openai-codex", modelId: "gpt-6-astra" },
						{ type: "thinking_level_change", thinkingLevel: "high" },
					],
				},
			});
			registry.set("autotuner/qwen3.8-27b", qwen);
			registry.set("autotuner/gemma-4-31b", gemma);
			await third.handlers.get("session_start")({ type: "session_start", reason: "startup" }, ctx);
			assert.deepEqual(third.setModelCalls, [], "startup stays on cloud default after user switched away from AutoTuner");

			const command = third.commands.get("autotuner");
			await command.handler("status", ctx);
			assert.match(notifications.at(-1).message, /Zuletzt Qwen3\.8 27B/);

			let seenChoices = [];
			ctx.ui.select = async (_title, choices) => {
				seenChoices = choices;
				return undefined;
			};
			await command.handler("", ctx);
			assert.ok(seenChoices.some((line) => line.includes("Qwen3.8 27B") && line.includes("[zuletzt]")));

			await command.handler("last", ctx);
			assert.equal(gateway.state.active, "qwen3.8-27b");
			assert.deepEqual(third.setModelCalls, [qwen]);
			const afterLast = await module.readPersistedState();
			assert.equal(afterLast?.restoreOnStart, true);
		});
	} finally {
		await gateway.close();
		await rm(agentDir, { recursive: true, force: true });
	}
});

test("live LoRA hot-swap via /autotuner lora updates scales, status bar, and keeps knownActive on LoRA errors", async () => {
	const gateway = await startFakeGateway({
		active: "qwen3.8-27b",
		model: { engram_quant: "Q8_0", engram_source: "external" },
		loras: [
			{ id: 0, filename: "Qwen4-35B-A3B-Cyber-LoRA.gguf", name: "Qwen4-35B-A3B-Cyber-LoRA", path: "I:\\models\\Alibaba\\Qwen4\\loras\\Qwen4-35B-A3B-Cyber-LoRA.gguf", scale: 0, active: false },
			{ id: 1, filename: "Qwen4-35B-A3B-AntiSlop-v2.gguf", name: "Qwen4-35B-A3B-AntiSlop-v2", path: "I:\\models\\Alibaba\\Qwen4\\loras\\Qwen4-35B-A3B-AntiSlop-v2.gguf", scale: 0, active: false },
		],
	});
	try {
		const { api, commands, handlers } = fakePi();
		const module = await import("../extensions/autotuner.ts");
		assert.deepEqual(module.parseLoraArgs("on Cyber-LoRA 0.75"), {
			kind: "patch",
			body: { adapters: [{ name: "Cyber-LoRA", scale: 0.75 }], merge: true },
		});
		assert.deepEqual(module.parseLoraArgs("clear"), { kind: "patch", body: { disable_all: true } });

		await withEnv({ ...cleanEnv, AUTOTUNER_API_URL: gateway.root, AUTOTUNER_API_KEY: TOKEN }, async () => {
			await module.default(api);
			const command = commands.get("autotuner");
			const { ctx, notifications, statuses } = fakeContext({ model: { provider: "autotuner", id: "qwen3.8-27b" } });

			// 1. Status surfaces Engram quant + preloaded LoRAs
			await command.handler("status", ctx);
			assert.match(notifications.at(-1).message, /Engram Q8_0 \(external\)/);
			assert.match(notifications.at(-1).message, /LoRA 2 vorgeladen/);

			// 2. Enable Cyber-LoRA live @ 0.80 -> updates status bar & preserves zero switch calls
			await command.handler("lora on Cyber-LoRA 0.8", ctx);
			assert.equal(gateway.state.loras[0].scale, 0.8);
			assert.equal(gateway.state.loras[1].scale, 0);
			assert.match(statuses.at(-1)?.text ?? "", /LoRA: Qwen4-35B-A3B-Cyber-LoRA@0\.80/);

			// 3. Merge second LoRA live without disabling first
			await command.handler("lora scale AntiSlop 0.5", ctx);
			assert.equal(gateway.state.loras[0].scale, 0.8);
			assert.equal(gateway.state.loras[1].scale, 0.5);
			assert.match(statuses.at(-1)?.text ?? "", /2 aktiv/);

			// 4. Unknown LoRA returns error without clearing knownActive (no spurious /api/v1/switch on next request!)
			await command.handler("lora on does-not-exist", ctx);
			assert.equal(notifications.at(-1).level, "error");
			assert.match(notifications.at(-1).message, /LoRA-Adapter nicht auf dem aktiven Server geladen/);
			const switchesBefore = gateway.calls.filter((c) => c.path === "/api/v1/switch").length;
			await handlers.get("before_provider_request")({ payload: { model: "qwen3.8-27b", messages: [] } }, ctx);
			assert.equal(gateway.calls.filter((c) => c.path === "/api/v1/switch").length, switchesBefore);

			// 5. Interactive picker toggles a LoRA off live
			ctx.ui.select = async (_title, choices) => choices[0];
			await command.handler("lora", ctx);
			assert.equal(gateway.state.loras[0].scale, 0);
			assert.equal(gateway.state.loras[1].scale, 0.5);

			// 6. Clear disables all LoRAs and clears status bar
			await command.handler("lora clear", ctx);
			assert.equal(gateway.state.loras[0].active, false);
			assert.equal(gateway.state.loras[1].active, false);
			assert.equal(statuses.at(-1)?.text, undefined);

		// 7. Tab completion suggests lora subcommands
			const comps = command.getArgumentCompletions("lora o");
			assert.ok(comps?.some((c) => c.value === "lora on"));
			assert.ok(comps?.some((c) => c.value === "lora off"));
		});
	} finally {
		await gateway.close();
	}
});

test("session_start auto-detects and adopts manually launched active/loading AutoTuner models without claiming ownership", async () => {
	const gemma = { provider: "autotuner", id: "gemma-4-31b", name: "Gemma 4 31B" };
	const qwen = { provider: "autotuner", id: "qwen3.8-27b", name: "Qwen3.8 27B" };
	const loras = [
		{ id: 0, filename: "gemma-craft.gguf", name: "gemma-craft", path: "I:\\models\\loras\\gemma-craft.gguf", scale: 0.7, active: true },
	];
	const gateway = await startFakeGateway({
		active: "gemma-4-31b",
		managedBy: "manual",
		launch: { ctx_size: 131072, thinking: false, reasoning_effort: "off" },
		loras,
	});
	const agentDir = await mkdtemp(join(tmpdir(), "autotuner-ext-manual-"));
	globalThis.__piAutotunerLoadedByPi = false;
	try {
		const module = await import("../extensions/autotuner.ts");
		const env = { ...cleanEnv, AUTOTUNER_API_URL: gateway.root, AUTOTUNER_API_KEY: TOKEN, PI_CODING_AGENT_DIR: agentDir };
		await writeFile(
			join(agentDir, "autotuner-state.json"),
			JSON.stringify({ schema: 1, lastModelId: "qwen3.8-27b", restoreOnStart: false, updatedAt: Date.now() }),
			"utf8",
		);

		await withEnv(env, async () => {
			// 1. Fresh startup adopts running manual model even though restoreOnStart=false and lastModelId differs.
			const piRun = fakePi();
			let currentCtx;
			piRun.api.setModel = async (model) => {
				piRun.setModelCalls.push(model);
				if (currentCtx) currentCtx.model = model;
				await piRun.handlers.get("model_select")({ type: "model_select", model, previousModel: undefined, source: "set" }, currentCtx);
				return true;
			};
			await module.default(piRun.api);
			const stateCtx = fakeContext({
				model: { provider: "openai-codex", id: "gpt-6-astra" },
				sessionManager: { getEntries: () => [{ type: "model_change" }, { type: "thinking_level_change" }] },
			});
			currentCtx = stateCtx.ctx;
			stateCtx.registry.set("autotuner/gemma-4-31b", gemma);
			stateCtx.registry.set("autotuner/qwen3.8-27b", qwen);

			const switchesBefore = gateway.calls.filter((c) => c.path === "/api/v1/switch").length;
			await piRun.handlers.get("session_start")({ type: "session_start", reason: "startup" }, stateCtx.ctx);
			assert.deepEqual(piRun.setModelCalls, [gemma]);
			assert.equal(gateway.calls.filter((c) => c.path === "/api/v1/switch").length, switchesBefore);
			assert.equal(globalThis.__piAutotunerLoadedByPi, false);
			assert.ok(stateCtx.notifications.some((n) => n.level === "info" && /laufendes Modell erkannt.*Gemma 4 31B.*manuell gestartet/.test(n.message)));
			assert.match(stateCtx.statuses.at(-1)?.text ?? "", /LoRA: gemma-craft@0\.70/);

			// Persisted user choice (restoreOnStart=false, lastModelId=qwen) must not be clobbered by adoption.
			const persisted = await module.readPersistedState();
			assert.equal(persisted?.lastModelId, "qwen3.8-27b");
			assert.equal(persisted?.restoreOnStart, false);

			// First provider request uses populated knownActive & activeLaunch with zero /switch calls.
			const modified = await piRun.handlers.get("before_provider_request")(
				{ type: "before_provider_request", payload: { model: "gemma-4-31b", messages: [{ role: "user", content: "hi" }], max_tokens: 65536, thinking_budget_tokens: 4096 } },
				stateCtx.ctx,
			);
			assert.equal(gateway.calls.filter((c) => c.path === "/api/v1/switch").length, switchesBefore);
			assert.equal("thinking_budget_tokens" in modified, false);

			// /autotuner stop warns and preserves manual server; /autotuner stop --force stops it.
			const cmd = piRun.commands.get("autotuner");
			await cmd.handler("stop", stateCtx.ctx);
			assert.equal(gateway.state.active, "gemma-4-31b");
			assert.equal(stateCtx.notifications.at(-1).level, "warning");
			assert.match(stateCtx.notifications.at(-1).message, /geschützt.*stop --force/);

			// Opt-out and session guards prevent auto-select.
			piRun.setModelCalls.length = 0;
			stateCtx.ctx.model = { provider: "openai-codex", id: "gpt-6-astra" };
			await withEnv({ AUTOTUNER_AUTO_SELECT_ACTIVE: "0" }, () =>
				piRun.handlers.get("session_start")({ type: "session_start", reason: "startup" }, stateCtx.ctx),
			);
			await piRun.handlers.get("session_start")({ type: "session_start", reason: "resume" }, stateCtx.ctx);
			await piRun.handlers.get("session_start")({ type: "session_start", reason: "startup" }, { ...stateCtx.ctx, hasUI: false });
			await piRun.handlers.get("session_start")({ type: "session_start", reason: "startup" }, { ...stateCtx.ctx, sessionManager: { getEntries: () => [{ type: "message" }] } });
			assert.deepEqual(piRun.setModelCalls, []);

			// Quitting Pi must not unload a manually started server.
			await piRun.handlers.get("session_shutdown")({ type: "session_shutdown", reason: "quit" });
			assert.equal(gateway.calls.filter((c) => c.path === "/api/v1/stop" && !c.body?.force).length, 1);
			assert.equal(gateway.state.active, "gemma-4-31b");

			// Explicit --force stops the manual server.
			await cmd.handler("stop --force", stateCtx.ctx);
			assert.equal(gateway.state.active, null);
		});

		// 2. Loading manual model is also adopted and does not set loadedByPi when it finishes loading.
		gateway.state.active = null;
		gateway.state.loading = "qwen3.8-27b";
		gateway.state.managedBy = "manual";
		const piLoading = fakePi();
		await withEnv(env, async () => {
			await piLoading.handlers; // ensure clean
			await module.default(piLoading.api);
			const { ctx, notifications, statuses, registry } = fakeContext({ model: { provider: "openai-codex", id: "gpt-6-astra" } });
			registry.set("autotuner/qwen3.8-27b", qwen);
			await piLoading.handlers.get("session_start")({ type: "session_start", reason: "new" }, ctx);
			assert.deepEqual(piLoading.setModelCalls, [qwen]);
			assert.match(notifications.at(-1).message, /lädt bereits Qwen3\.8 27B · manuell gestartet/);
			assert.match(statuses.at(-1)?.text ?? "", /AutoTuner lädt Qwen3\.8 27B/);
		});
	} finally {
		globalThis.__piAutotunerLoadedByPi = false;
		await gateway.close();
		await rm(agentDir, { recursive: true, force: true });
	}
});

test("refreshModels recovers seamlessly when AutoTuner changes port in control_api.json (unreachable retry)", async () => {
	const gw1 = await startFakeGateway();
	const gw2 = await startFakeGateway();
	const dir = await mkdtemp(join(tmpdir(), "autotuner-ext-port-"));
	try {
		await writeFile(join(dir, "control_api.json"), JSON.stringify({ schema: 1, enabled: true, base_url: gw1.root, port: Number(new URL(gw1.root).port), token: TOKEN }), "utf8");
		const { api, providers } = fakePi();
		const module = await import("../extensions/autotuner.ts");
		await withEnv({ ...cleanEnv, AUTOTUNER_DATA_DIR: dir }, async () => {
			await module.default(api);
			await gw1.close();
			await writeFile(join(dir, "control_api.json"), JSON.stringify({ schema: 1, enabled: true, base_url: gw2.root, port: Number(new URL(gw2.root).port), token: TOKEN }), "utf8");
			const refreshed = await providers.at(-1).config.refreshModels({ allowNetwork: true, signal: new AbortController().signal, async publish() { return true; } });
			assert.equal(refreshed.length, 2);
			await new Promise((resolve) => setTimeout(resolve, 10));
			assert.equal(providers.at(-1).config.baseUrl, `${gw2.root}/v1`);
		});
	} finally {
		await gw1.close().catch(() => undefined);
		await gw2.close().catch(() => undefined);
		await rm(dir, { recursive: true, force: true });
	}
});

test("unified last-model memory persists and restores subscription (Abo), API, and AutoTuner choices without background hijacking", async () => {
	const neon = { provider: "google-ai-ultra", id: "gemini-4-neon", name: "Gemini 4 Neon" };
	const hydrogen = { provider: "google-ai-ultra", id: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" };
	const glm = { provider: "zai", id: "glm-5.2", name: "GLM-5.2" };
	const qwen = { provider: "autotuner", id: "qwen3.8-27b", name: "Qwen3.8 27B" };
	const gemma = { provider: "autotuner", id: "gemma-4-31b", name: "Gemma 4 31B" };
	const gateway = await startFakeGateway({ active: "gemma-4-31b", managedBy: "manual" });
	const agentDir = await mkdtemp(join(tmpdir(), "autotuner-ext-unified-"));
	try {
		const module = await import("../extensions/autotuner.ts");
		const env = { ...cleanEnv, AUTOTUNER_API_URL: gateway.root, AUTOTUNER_API_KEY: TOKEN, PI_CODING_AGENT_DIR: agentDir };

		// parsePersistedState accepts subscription/API-only state even when no AutoTuner model was ever used.
		const parsedAbo = module.parsePersistedState(
			JSON.stringify({ schema: 1, restoreOnStart: false, lastProvider: "google-ai-ultra", lastSelectedModelId: "gemini-4-neon", updatedAt: 100 }),
		);
		assert.deepEqual(parsedAbo, {
			schema: 1,
			restoreOnStart: false,
			lastProvider: "google-ai-ultra",
			lastSelectedModelId: "gemini-4-neon",
			lastExternalProvider: "google-ai-ultra",
			lastExternalModelId: "gemini-4-neon",
			updatedAt: 100,
		});

		await withEnv(env, async () => {
			// 1. User selects a subscription (Abo) model via /model (persist: false in Pi 1.10).
			const first = fakePi();
			await module.default(first.api);
			const c1 = fakeContext({ model: hydrogen });
			await first.handlers.get("model_select")({ type: "model_select", model: neon, previousModel: hydrogen, source: "set" }, c1.ctx);
			const savedAbo = await module.readPersistedState();
			assert.equal(savedAbo?.lastProvider, "google-ai-ultra");
			assert.equal(savedAbo?.lastSelectedModelId, "gemini-4-neon");
			assert.equal(savedAbo?.lastExternalProvider, "google-ai-ultra");
			assert.equal(savedAbo?.lastExternalModelId, "gemini-4-neon");
			assert.equal(savedAbo?.restoreOnStart, false);

			// 2. Next fresh startup and /new restore Gemini 4 Neon even though Pi booted on Hydrogen
			//    AND AutoTuner has a background manual model (Gemma) running!
			const second = fakePi();
			let c2;
			second.api.setModel = async (model) => {
				second.setModelCalls.push(model);
				if (c2) c2.ctx.model = model;
				await second.handlers.get("model_select")({ type: "model_select", model, previousModel: hydrogen, source: "set" }, c2.ctx);
				return true;
			};
			await module.default(second.api);
			c2 = fakeContext({
				model: hydrogen,
				sessionManager: { getEntries: () => [{ type: "model_change" }, { type: "thinking_level_change" }] },
			});
			c2.registry.set("google-ai-ultra/gemini-4-neon", neon);
			c2.registry.set("google-ai-ultra/gemini-4-hydrogen", hydrogen);
			c2.registry.set("zai/glm-5.2", glm);
			c2.registry.set("autotuner/gemma-4-31b", gemma);
			c2.registry.set("autotuner/qwen3.8-27b", qwen);

			await second.handlers.get("session_start")({ type: "session_start", reason: "startup" }, c2.ctx);
			assert.deepEqual(second.setModelCalls, [neon], "must restore subscription model and not hijack to background AutoTuner");
			assert.equal(c2.ctx.model, neon);

			// /new also preserves Gemini 4 Neon even with AutoTuner running in the background.
			second.setModelCalls.length = 0;
			c2.ctx.model = hydrogen;
			await second.handlers.get("session_start")({ type: "session_start", reason: "new" }, c2.ctx);
			assert.deepEqual(second.setModelCalls, [neon]);

			// Explicit AUTOTUNER_AUTO_SELECT_ACTIVE=always still overrides when requested.
			second.setModelCalls.length = 0;
			c2.ctx.model = hydrogen;
			await withEnv({ AUTOTUNER_AUTO_SELECT_ACTIVE: "always" }, () =>
				second.handlers.get("session_start")({ type: "session_start", reason: "startup" }, c2.ctx),
			);
			assert.deepEqual(second.setModelCalls, [gemma]);

			// 3. Cycling to an API model (zai/glm-5.2) persists and restores on next startup.
			await second.handlers.get("model_select")({ type: "model_select", model: glm, previousModel: neon, source: "cycle" }, c2.ctx);
			second.setModelCalls.length = 0;
			c2.ctx.model = hydrogen;
			await second.handlers.get("session_start")({ type: "session_start", reason: "startup" }, c2.ctx);
			assert.deepEqual(second.setModelCalls, [glm]);

			// 4. Selecting an AutoTuner model via model_select persists immediately (even before switch completes),
			//    and chatting via before_agent_start on an adopted manual model persists it as the last model.
			const third = fakePi();
			await module.default(third.api);
			const c3 = fakeContext({ model: gemma });
			await third.handlers.get("model_select")({ type: "model_select", model: qwen, previousModel: glm, source: "set" }, c3.ctx);
			const savedImmediate = await module.readPersistedState();
			assert.equal(savedImmediate?.lastProvider, "autotuner");
			assert.equal(savedImmediate?.lastSelectedModelId, "qwen3.8-27b");
			assert.equal(savedImmediate?.lastModelId, "qwen3.8-27b");
			assert.equal(savedImmediate?.restoreOnStart, true);
			assert.equal(savedImmediate?.lastExternalProvider, "zai");
			assert.equal(savedImmediate?.lastExternalModelId, "glm-5.2");

			// Wait for the background switch kicked off by model_select to finish cleanly before next step.
			await third.handlers.get("before_provider_request")({ type: "before_provider_request", payload: { model: "qwen3.8-27b", messages: [] } }, c3.ctx);

			// Chatting on an adopted manual AutoTuner model (gemma) via before_agent_start records it too.
			c3.ctx.model = gemma;
			await third.handlers.get("before_agent_start")({ type: "before_agent_start", messageType: "user", prompt: "hi", systemPrompt: "base" }, c3.ctx);
			const afterChat = await module.readPersistedState();
			assert.equal(afterChat?.lastProvider, "autotuner");
			assert.equal(afterChat?.lastModelId, "gemma-4-31b");
			assert.equal(afterChat?.restoreOnStart, true);
		});

		// 5. When lastProvider is autotuner (restoreOnStart=true) and AutoTuner is closed/offline on startup,
		//    Pi falls back to lastExternalProvider/lastExternalModelId (zai/glm-5.2) without erasing restoreOnStart.
		await gateway.close();
		await withEnv(env, async () => {
			const offline = fakePi();
			let c4;
			offline.api.setModel = async (model) => {
				offline.setModelCalls.push(model);
				if (c4) c4.ctx.model = model;
				await offline.handlers.get("model_select")({ type: "model_select", model, previousModel: hydrogen, source: "set" }, c4.ctx);
				return true;
			};
			await module.default(offline.api);
			c4 = fakeContext({
				model: hydrogen,
				sessionManager: { getEntries: () => [{ type: "model_change" }] },
			});
			c4.registry.set("zai/glm-5.2", glm);
			await offline.handlers.get("session_start")({ type: "session_start", reason: "startup" }, c4.ctx);
			assert.deepEqual(offline.setModelCalls, [glm], "offline AutoTuner should fall back to last API/Abo model");
			const persistedAfterFallback = await module.readPersistedState();
			assert.equal(persistedAfterFallback?.restoreOnStart, true, "offline fallback must preserve restoreOnStart for when AutoTuner returns");
			assert.equal(persistedAfterFallback?.lastModelId, "gemma-4-31b");
		});
	} finally {
		await gateway.close().catch(() => undefined);
		await rm(agentDir, { recursive: true, force: true });
	}
});


/** Builds a minimal valid binary GGUF v3 file with the given string/float KV metadata. */
function buildFakeGguf(kvs, nTensors = 64) {
	const chunks = [];
	const pushU32 = (v) => {
		const b = Buffer.alloc(4);
		b.writeUInt32LE(v, 0);
		chunks.push(b);
	};
	const pushU64 = (v) => {
		const b = Buffer.alloc(8);
		b.writeBigUInt64LE(BigInt(v), 0);
		chunks.push(b);
	};
	const pushStr = (s) => {
		const utf = Buffer.from(s, "utf8");
		pushU64(utf.length);
		chunks.push(utf);
	};
	chunks.push(Buffer.from("GGUF", "ascii"));
	pushU32(3);
	pushU64(nTensors);
	pushU64(kvs.length);
	for (const { key, type, value } of kvs) {
		pushStr(key);
		if (type === "string") {
			pushU32(8);
			pushStr(value);
		} else if (type === "f32") {
			pushU32(6);
			const b = Buffer.alloc(4);
			b.writeFloatLE(value, 0);
			chunks.push(b);
		}
	}
	return Buffer.concat(chunks);
}

test("interactive 2nd LoRA menu skips models without LoRAs, remembers per-model LoRAs at index 0, and preserves memory on one-off no-LoRA launches", async () => {
	const museLora = {
		path: "I:\\models\\Meta Superintelligence Labs\\loras\\Muse-Glimmer-1.5-30B-Pi-Agent-v4-LoRA-F16.gguf",
		filename: "Muse-Glimmer-1.5-30B-Pi-Agent-v4-LoRA-F16.gguf",
		name: "Muse-Glimmer-1.5-30B-Pi-Agent-v4-LoRA-F16",
		architecture: "muse-glimmer",
		alpha: 32,
		rank: 32,
		size_bytes: 209_641_216,
	};
	const gateway = await startFakeGateway({
		models: [
			{
				id: "muse-30b",
				name: "Muse-Glimmer-1.5-30B",
				context_window: 131072,
				max_tokens: 16384,
				reasoning: true,
				input: ["text"],
				path: "I:\\models\\Meta Superintelligence Labs\\Muse-Glimmer-1.5-30B.gguf",
				runnable: true,
				unavailable_reason: "",
				architecture: "muse-glimmer",
				available_loras: [museLora],
				lora_count: 1,
			},
			{
				id: "gemma-4-31b",
				name: "Gemma 4 31B",
				context_window: 131072,
				max_tokens: 16384,
				reasoning: false,
				input: ["text", "image"],
				path: "I:\\models\\Google\\gemma-4-31b.gguf",
				runnable: true,
				unavailable_reason: "",
				available_loras: [],
				lora_count: 0,
			},
		],
	});
	const agentDir = await mkdtemp(join(tmpdir(), "autotuner-ext-lora-menu-"));
	try {
		const module = await import("../extensions/autotuner.ts");
		const env = { ...cleanEnv, AUTOTUNER_API_URL: gateway.root, AUTOTUNER_API_KEY: TOKEN, PI_CODING_AGENT_DIR: agentDir };
		const muse = { provider: "autotuner", id: "muse-30b", name: "Muse-Glimmer-1.5-30B" };
		const gemma = { provider: "autotuner", id: "gemma-4-31b", name: "Gemma 4 31B" };

		await withEnv(env, async () => {
			const piRun = fakePi();
			await module.default(piRun.api);
			const cmd = piRun.commands.get("autotuner");
			const { ctx, registry } = fakeContext();
			registry.set("autotuner/muse-30b", muse);
			registry.set("autotuner/gemma-4-31b", gemma);

			// 1. Model with 0 available LoRAs skips the 2nd menu completely (only 1 select call).
			const prompts = [];
			ctx.ui.select = async (title, choices) => {
				prompts.push({ title, choices });
				return choices.find((c) => c.includes("Gemma 4 31B"));
			};
			await cmd.handler("", ctx);
			assert.equal(prompts.length, 1);
			assert.equal(gateway.state.active, "gemma-4-31b");

			// 2. First launch of a model with 1 LoRA opens the 2nd menu and lets user enable the Pi LoRA.
			prompts.length = 0;
			ctx.ui.select = async (title, choices) => {
				prompts.push({ title, choices });
				if (prompts.length === 1) return choices.find((c) => c.includes("Muse-Glimmer-1.5-30B"));
				return choices[1]; // "● Mit LoRA starten: ..."
			};
			await cmd.handler("", ctx);
			assert.equal(prompts.length, 2);
			assert.match(prompts[1].title, /LoRAs für Muse-Glimmer-1\.5-30B wählen/);
			assert.equal(prompts[1].choices[0], "○ Ohne LoRAs starten");
			assert.match(prompts[1].choices[1], /^● Mit LoRA starten: Muse-Glimmer-1\.5-30B-Pi-Agent-v4-LoRA-F16\.gguf \(Pi, r32, 200 MB\)$/);
			const firstMuseSwitch = gateway.calls.findLast((c) => c.path === "/api/v1/switch");
			assert.deepEqual(firstMuseSwitch.body.settings, {
				lora_adapters: [{ path: museLora.path, scale: 1, enabled: true }],
				lora_init_without_apply: false,
			});

			// Persisted state remembers Muse's Pi LoRA.
			const savedAfterFirst = await module.readPersistedState();
			assert.deepEqual(savedAfterFirst?.modelLoras?.["muse-30b"], [
				{ filename: museLora.filename, path: museLora.path, scale: 1 },
			]);

			// 3. Re-launching Muse (via /autotuner last) MUST NOT skip the 2nd menu and puts "★ Letzte LoRA verwenden" at index 0.
			gateway.state.active = null;
			gateway.state.loras = [];
			prompts.length = 0;
			ctx.ui.select = async (title, choices) => {
				prompts.push({ title, choices });
				return choices[0]; // single Enter accepts auto-selected top option
			};
			await cmd.handler("last", ctx);
			assert.equal(prompts.length, 1);
			assert.equal(prompts[0].choices[0], `★ Letzte LoRA verwenden: ${museLora.filename}`);
			assert.equal(prompts[0].choices[1], "○ Ohne LoRAs starten");
			const reuseSwitch = gateway.calls.findLast((c) => c.path === "/api/v1/switch");
			assert.deepEqual(reuseSwitch.body.settings.lora_adapters, [{ path: museLora.path, scale: 1, enabled: true }]);

			// 4. One-off "○ Ohne LoRAs starten" disables LoRAs for that run while preserving remembered modelLoras.
			gateway.state.active = null;
			gateway.state.loras = [];
			prompts.length = 0;
			ctx.ui.select = async (title, choices) => {
				prompts.push({ title, choices });
				return choices[1]; // "○ Ohne LoRAs starten"
			};
			await cmd.handler("last", ctx);
			const noLoraSwitch = gateway.calls.findLast((c) => c.path === "/api/v1/switch");
			assert.deepEqual(noLoraSwitch.body.settings, { lora_adapters: [], lora_init_without_apply: false });
			const savedAfterNoLora = await module.readPersistedState();
			assert.deepEqual(savedAfterNoLora?.modelLoras?.["muse-30b"], [
				{ filename: museLora.filename, path: museLora.path, scale: 1 },
			]);

			// 5. AUTOTUNER_LORA_PROMPT=0 disables the 2nd menu cleanly.
			gateway.state.active = null;
			prompts.length = 0;
			ctx.ui.select = async () => {
				throw new Error("2nd menu must not appear when AUTOTUNER_LORA_PROMPT=0");
			};
			await withEnv({ AUTOTUNER_LORA_PROMPT: "0" }, () => cmd.handler("last", ctx));
			assert.equal(gateway.state.active, "muse-30b");
		});
	} finally {
		await gateway.close();
		await rm(agentDir, { recursive: true, force: true });
	}
});

test("multi-LoRA menu supports selecting multiple LoRAs, editing saved stacks, syncing live scales, and lora forget", async () => {
	const loras = [
		{ path: "I:\\models\\Alibaba\\Qwen4\\loras\\Qwen4-35B-A3B-Pi-Agent-v5-LoRA-F16.gguf", filename: "Qwen4-35B-A3B-Pi-Agent-v5-LoRA-F16.gguf", size_bytes: 27_131_520 },
		{ path: "I:\\models\\Alibaba\\Qwen4\\loras\\Qwen4-35B-A3B-Pi-Hermes-Concise-LoRA-f16.gguf", filename: "Qwen4-35B-A3B-Pi-Hermes-Concise-LoRA-f16.gguf", size_bytes: 100_301_984 },
		{ path: "I:\\models\\Alibaba\\Qwen4\\loras\\Qwen4-35B-A3B-pi-adapted-lora-F16.gguf", filename: "Qwen4-35B-A3B-pi-adapted-lora-F16.gguf", size_bytes: 13_768_288 },
	];
	const gateway = await startFakeGateway({
		models: [
			{
				id: "qwen4-35b",
				name: "Qwen4-35B-A3B",
				context_window: 262144,
				max_tokens: 16384,
				reasoning: true,
				input: ["text"],
				path: "I:\\models\\Alibaba\\Qwen4\\Qwen4-35B-A3B.gguf",
				runnable: true,
				unavailable_reason: "",
				available_loras: loras,
				lora_count: loras.length,
			},
		],
	});
	const agentDir = await mkdtemp(join(tmpdir(), "autotuner-ext-multi-lora-"));
	try {
		const module = await import("../extensions/autotuner.ts");
		const env = { ...cleanEnv, AUTOTUNER_API_URL: gateway.root, AUTOTUNER_API_KEY: TOKEN, PI_CODING_AGENT_DIR: agentDir };
		const qwen4 = { provider: "autotuner", id: "qwen4-35b", name: "Qwen4-35B-A3B" };

		await withEnv(env, async () => {
			const piRun = fakePi();
			await module.default(piRun.api);
			const cmd = piRun.commands.get("autotuner");
			const { ctx, notifications, registry } = fakeContext();
			registry.set("autotuner/qwen4-35b", qwen4);

			// 1. Toggle 2 LoRAs on, then start from choices[0] ("▶ Mit 2 LoRAs starten: ...").
			let step = 0;
			let startChoice = "";
			ctx.ui.select = async (_title, choices) => {
				step++;
				if (step === 1) return choices.find((c) => c.startsWith("☐ Qwen4-35B-A3B-Pi-Agent-v5"));
				if (step === 2) return choices.find((c) => c.startsWith("☐ Qwen4-35B-A3B-Pi-Hermes-Concise"));
				startChoice = choices[0];
				return choices[0];
			};
			await cmd.handler("switch qwen4-35b", ctx);
			assert.match(startChoice, /^▶ Mit 2 LoRAs starten: Qwen4-35B-A3B-Pi-Agent-v5-LoRA-F16\.gguf, Qwen4-35B-A3B-Pi-Hermes-Concise-LoRA-f16\.gguf$/);
			const sw1 = gateway.calls.findLast((c) => c.path === "/api/v1/switch");
			assert.equal(sw1.body.settings.lora_adapters.length, 2);

			// 2. Live scale adjustment updates remembered modelLoras scale for future launches.
			await cmd.handler("lora scale Pi-Agent-v5 0.75", ctx);
			const savedScaled = await module.readPersistedState();
			assert.deepEqual(savedScaled?.modelLoras?.["qwen4-35b"], [
				{ filename: loras[0].filename, path: loras[0].path, scale: 0.75 },
				{ filename: loras[1].filename, path: loras[1].path, scale: 1 },
			]);

			// 3. Re-launching offers "★ Letzte LoRAs verwenden" at index 0 with @0.75 and "✎ Letzte Auswahl anpassen (2 vorselektieren)".
			gateway.state.active = null;
			gateway.state.loras = [];
			const seenMenus = [];
			step = 0;
			ctx.ui.select = async (_title, choices) => {
				seenMenus.push(choices);
				step++;
				if (step === 1) return choices[2]; // "✎ Letzte Auswahl anpassen (2 vorselektieren)"
				if (step === 2) return choices.find((c) => c.startsWith("☑ Qwen4-35B-A3B-Pi-Hermes-Concise")); // uncheck 2nd LoRA
				return choices[0]; // "▶ Mit 1 LoRA starten: ..."
			};
			await cmd.handler("switch qwen4-35b", ctx);
			assert.equal(
				seenMenus[0][0],
				`★ Letzte LoRAs verwenden: ${loras[0].filename}@0.75, ${loras[1].filename}`,
			);
			assert.equal(seenMenus[0][1], "○ Ohne LoRAs starten");
			assert.equal(seenMenus[0][2], "✎ Letzte Auswahl anpassen (2 vorselektieren)");
			assert.ok(seenMenus[1].some((c) => c.startsWith("☑ Qwen4-35B-A3B-Pi-Agent-v5") && c.includes("@0.75")));
			assert.match(seenMenus[2][0], /^▶ Mit 1 LoRA starten: Qwen4-35B-A3B-Pi-Agent-v5-LoRA-F16\.gguf@0\.75$/);

			// 4. Next launch uses singular "★ Letzte LoRA verwenden:" at index 0.
			gateway.state.active = null;
			let singularTop = "";
			ctx.ui.select = async (_title, choices) => {
				singularTop = choices[0];
				return undefined; // cancel
			};
			await cmd.handler("switch qwen4-35b", ctx);
			assert.equal(singularTop, `★ Letzte LoRA verwenden: ${loras[0].filename}@0.75`);

			// 5. /autotuner lora forget clears remembered LoRAs and tab completion suggests model IDs.
			const comps = cmd.getArgumentCompletions("lora forget qw");
			assert.deepEqual(comps?.map((c) => c.value), ["lora forget qwen4-35b"]);
			await cmd.handler("lora forget qwen4-35b", ctx);
			assert.match(notifications.at(-1).message, /Gemerkte Start-LoRAs.*gelöscht/);
			const afterForget = await module.readPersistedState();
			assert.equal(afterForget?.modelLoras?.["qwen4-35b"], undefined);
		});
	} finally {
		await gateway.close();
		await rm(agentDir, { recursive: true, force: true });
	}
});

test("/model (model_select) opens 2nd LoRA menu, reverts cleanly on Esc, and switchAndActivateModel never double-prompts", async () => {
	const lora = {
		path: "I:\\models\\ornith-ai\\loras\\ornith-1.5-9b-pi-lora-f16.gguf",
		filename: "ornith-1.5-9b-pi-lora-f16.gguf",
		size_bytes: 3_937_184,
	};
	const gateway = await startFakeGateway({
		models: [
			{
				id: "ornith-9b",
				name: "Ornith-1.5-9B",
				context_window: 65536,
				max_tokens: 16384,
				reasoning: true,
				input: ["text"],
				path: "I:\\models\\ornith-ai\\ornith-1.5-9b.gguf",
				runnable: true,
				unavailable_reason: "",
				available_loras: [lora],
				lora_count: 1,
			},
		],
	});
	const agentDir = await mkdtemp(join(tmpdir(), "autotuner-ext-model-select-lora-"));
	try {
		const module = await import("../extensions/autotuner.ts");
		const env = { ...cleanEnv, AUTOTUNER_API_URL: gateway.root, AUTOTUNER_API_KEY: TOKEN, PI_CODING_AGENT_DIR: agentDir };
		const neon = { provider: "google-ai-ultra", id: "gemini-4-neon", name: "Gemini 4 Neon" };
		const ornith = { provider: "autotuner", id: "ornith-9b", name: "Ornith-1.5-9B" };

		await withEnv(env, async () => {
			const piRun = fakePi();
			let currentCtx;
			// Emulate real Pi where pi.setModel emits model_select.
			piRun.api.setModel = async (model) => {
				const prev = currentCtx?.model;
				piRun.setModelCalls.push(model);
				if (currentCtx) currentCtx.model = model;
				await piRun.handlers.get("model_select")({ type: "model_select", model, previousModel: prev, source: "set" }, currentCtx);
				return true;
			};
			await module.default(piRun.api);
			const stateCtx = fakeContext({ model: neon });
			currentCtx = stateCtx.ctx;
			stateCtx.registry.set("autotuner/ornith-9b", ornith);

			// Persist an initial external choice first.
			await piRun.handlers.get("model_select")({ type: "model_select", model: neon, previousModel: undefined, source: "set" }, stateCtx.ctx);

			// 1. Esc in /model LoRA menu cancels launch, reverts to previousModel, sends 0 /switch, keeps persisted state intact.
			stateCtx.ctx.ui.select = async () => undefined;
			const switchesBefore = gateway.calls.filter((c) => c.path === "/api/v1/switch").length;
			await piRun.handlers.get("model_select")({ type: "model_select", model: ornith, previousModel: neon, source: "set" }, stateCtx.ctx);
			assert.equal(gateway.calls.filter((c) => c.path === "/api/v1/switch").length, switchesBefore);
			assert.deepEqual(piRun.setModelCalls, [neon]);
			assert.equal(stateCtx.ctx.model, neon);
			const afterCancel = await module.readPersistedState();
			assert.equal(afterCancel?.lastProvider, "google-ai-ultra");
			assert.equal(afterCancel?.lastSelectedModelId, "gemini-4-neon");
			assert.equal(afterCancel?.modelLoras, undefined);

			// 2. Selecting the LoRA in /model activates it via /api/v1/switch and remembers it.
			stateCtx.ctx.ui.select = async (_title, choices) => choices[1]; // "● Mit LoRA starten: ..."
			stateCtx.ctx.model = ornith;
			await piRun.handlers.get("model_select")({ type: "model_select", model: ornith, previousModel: neon, source: "set" }, stateCtx.ctx);
			await piRun.handlers.get("before_provider_request")({ type: "before_provider_request", payload: { model: "ornith-9b", messages: [] } }, stateCtx.ctx);
			const sw = gateway.calls.findLast((c) => c.path === "/api/v1/switch");
			assert.deepEqual(sw.body.settings.lora_adapters, [{ path: lora.path, scale: 1, enabled: true }]);
			const afterSelect = await module.readPersistedState();
			assert.equal(afterSelect?.modelLoras?.["ornith-9b"]?.[0]?.filename, lora.filename);

			// 3. /autotuner switch triggers the LoRA prompt only ONCE even when pi.setModel emits model_select.
			gateway.state.active = null;
			gateway.state.loras = [];
			let selectCount = 0;
			stateCtx.ctx.ui.select = async (_title, choices) => {
				selectCount++;
				return choices[0]; // "★ Letzte LoRA verwenden: ..."
			};
			await piRun.commands.get("autotuner").handler("switch ornith-9b", stateCtx.ctx);
			assert.equal(selectCount, 1);

			// 4. Ctrl+P model cycle applies remembered LoRA without opening a modal.
			gateway.state.active = null;
			gateway.state.loras = [];
			stateCtx.ctx.ui.select = async () => {
				throw new Error("cycle must not open LoRA menu");
			};
			await piRun.handlers.get("model_select")({ type: "model_select", model: ornith, previousModel: neon, source: "cycle" }, stateCtx.ctx);
			await piRun.handlers.get("before_provider_request")({ type: "before_provider_request", payload: { model: "ornith-9b", messages: [] } }, stateCtx.ctx);
			const cycleSwitch = gateway.calls.findLast((c) => c.path === "/api/v1/switch");
			assert.deepEqual(cycleSwitch.body.settings.lora_adapters, [{ path: lora.path, scale: 1, enabled: true }]);
		});
	} finally {
		await gateway.close();
		await rm(agentDir, { recursive: true, force: true });
	}
});

test("CLI --lora/--no-lora flags, smart active-server reuse & hot-swap, and local loras/ GGUF sidecar discovery", async () => {
	const modelDir = await mkdtemp(join(tmpdir(), "autotuner-ext-sidecar-loras-"));
	const lorasDir = join(modelDir, "loras");
	await mkdir(lorasDir, { recursive: true });
	const validLoraPath = join(lorasDir, "Muse-Glimmer-1.5-30B-Pi-Agent-v4-LoRA-F16.gguf");
	const spaceBaseLoraPath = join(lorasDir, "Qwen4-35B-A3B-AtomicChat-Pi-LoRA-F16.gguf");
	const wrongArchPath = join(lorasDir, "Muse-Glimmer-1.5-30B-wrong-arch.gguf");
	const wrongSizePath = join(lorasDir, "Muse-Glimmer-1.5-7B-Pi-LoRA-F16.gguf");
	const baseModelPath = join(lorasDir, "Muse-Glimmer-1.5-30B-not-a-lora.gguf");
	await writeFile(
		validLoraPath,
		buildFakeGguf([
			{ key: "general.type", type: "string", value: "adapter" },
			{ key: "adapter.type", type: "string", value: "lora" },
			{ key: "general.architecture", type: "string", value: "muse-glimmer" },
			{ key: "general.base_model.0.name", type: "string", value: "Muse-Glimmer-1.5-30B" },
			{ key: "adapter.lora.alpha", type: "f32", value: 32.0 },
		]),
	);
	await writeFile(
		spaceBaseLoraPath,
		buildFakeGguf([
			{ key: "general.type", type: "string", value: "adapter" },
			{ key: "adapter.type", type: "string", value: "lora" },
			{ key: "general.architecture", type: "string", value: "qwen4exp" },
			{ key: "general.base_model.0.name", type: "string", value: "Qwen4 35B A3B" },
			{ key: "adapter.lora.alpha", type: "f32", value: 16.0 },
		]),
	);
	await writeFile(
		wrongArchPath,
		buildFakeGguf([
			{ key: "general.type", type: "string", value: "adapter" },
			{ key: "adapter.type", type: "string", value: "lora" },
			{ key: "general.architecture", type: "string", value: "qwen35" },
			{ key: "adapter.lora.alpha", type: "f32", value: 16.0 },
		]),
	);
	await writeFile(
		wrongSizePath,
		buildFakeGguf([
			{ key: "general.type", type: "string", value: "adapter" },
			{ key: "adapter.type", type: "string", value: "lora" },
			{ key: "general.architecture", type: "string", value: "muse-glimmer" },
			{ key: "adapter.lora.alpha", type: "f32", value: 32.0 },
		]),
	);
	await writeFile(
		baseModelPath,
		buildFakeGguf([
			{ key: "general.type", type: "string", value: "model" },
			{ key: "general.architecture", type: "string", value: "muse-glimmer" },
		]),
	);

	const gateway = await startFakeGateway({
		models: [
			{
				id: "muse-30b",
				name: "Muse-Glimmer-1.5-30B",
				context_window: 131072,
				max_tokens: 16384,
				reasoning: true,
				input: ["text"],
				path: join(modelDir, "Muse-Glimmer-1.5-30B-UD-Q5_K_XL.gguf"),
				runnable: true,
				unavailable_reason: "",
				architecture: "muse-glimmer",
				available_loras: [],
				lora_count: 0,
			},
			{
				id: "qwen4-35b-a3b",
				name: "Qwen4-35B-A3B",
				context_window: 262144,
				max_tokens: 16384,
				reasoning: true,
				input: ["text"],
				path: join(modelDir, "Qwen4-35B-A3B-GSQ-RCO-IQ3_S.gguf"),
				runnable: true,
				unavailable_reason: "",
				architecture: "qwen4exp",
				available_loras: [],
				lora_count: 0,
			},
		],
	});
	const agentDir = await mkdtemp(join(tmpdir(), "autotuner-ext-sidecar-state-"));
	try {
		const module = await import("../extensions/autotuner.ts");
		const env = { ...cleanEnv, AUTOTUNER_API_URL: gateway.root, AUTOTUNER_API_KEY: TOKEN, PI_CODING_AGENT_DIR: agentDir };
		const muse = { provider: "autotuner", id: "muse-30b", name: "Muse-Glimmer-1.5-30B" };

		await withEnv(env, async () => {
			const piRun = fakePi();
			await module.default(piRun.api);
			const cmd = piRun.commands.get("autotuner");
			const { ctx, notifications, registry } = fakeContext();
			registry.set("autotuner/muse-30b", muse);

			// 1. Local sidecar discovery finds ONLY the valid matching GGUF LoRA even when API available_loras is empty.
			let offered = [];
			ctx.ui.select = async (_title, choices) => {
				offered = choices;
				return choices[1]; // "● Mit LoRA starten: ..."
			};
			await cmd.handler("switch muse-30b", ctx);
			assert.equal(offered.length, 2);
			assert.match(offered[1], /Muse-Glimmer-1\.5-30B-Pi-Agent-v4-LoRA-F16\.gguf/);
			const firstSwitch = gateway.calls.findLast((c) => c.path === "/api/v1/switch");
			assert.deepEqual(firstSwitch.body.settings.lora_adapters, [{ path: validLoraPath, scale: 1, enabled: true }]);

			// 2. Smart active-server reuse: same model + exact same active LoRA performs 0 /switch calls (even if managed_by=manual).
			gateway.state.managedBy = "manual";
			const switchesBeforeReuse = gateway.calls.filter((c) => c.path === "/api/v1/switch").length;
			ctx.ui.select = async (_title, choices) => choices[0]; // "★ Letzte LoRA verwenden: ..."
			await cmd.handler("switch muse-30b", ctx);
			assert.equal(gateway.calls.filter((c) => c.path === "/api/v1/switch").length, switchesBeforeReuse);
			assert.match(notifications.at(-1).message, /bereits aktiv/);

			// 3. Smart live hot-swap: --lora with a different scale on an already-preloaded LoRA uses POST /api/v1/lora-adapters with 0 /switch calls!
			await cmd.handler("switch muse-30b --lora Pi-Agent-v4@0.85", ctx);
			assert.equal(gateway.calls.filter((c) => c.path === "/api/v1/switch").length, switchesBeforeReuse);
			assert.equal(gateway.state.loras[0].scale, 0.85);
			assert.match(notifications.at(-1).message, /LoRAs live aktualisiert/);
			const savedScale = await module.readPersistedState();
			assert.equal(savedScale?.modelLoras?.["muse-30b"]?.[0]?.scale, 0.85);

			// 4. --no-lora disables the live LoRA via hot-swap (0 /switch calls) while keeping saved modelLoras intact.
			await cmd.handler("switch muse-30b --no-lora", ctx);
			assert.equal(gateway.calls.filter((c) => c.path === "/api/v1/switch").length, switchesBeforeReuse);
			assert.equal(gateway.state.loras[0].active, false);
			const savedAfterCliNoLora = await module.readPersistedState();
			assert.equal(savedAfterCliNoLora?.modelLoras?.["muse-30b"]?.[0]?.scale, 0.85);

			// 5. Conflicting --lora and --no-lora flags report a warning without switching.
			await cmd.handler("switch muse-30b --lora Pi-Agent-v4 --no-lora", ctx);
			assert.equal(notifications.at(-1).level, "warning");
			assert.match(notifications.at(-1).message, /--no-lora/);

			// 6. Space-separated MoE base_model name ("Qwen4 35B A3B") matches hyphenated filename ("Qwen4-35B-A3B-...").
			let qwenOffered = [];
			ctx.ui.select = async (_title, choices) => {
				qwenOffered = choices;
				return undefined;
			};
			await cmd.handler("switch qwen4-35b-a3b", ctx);
			assert.equal(qwenOffered.length, 2);
			assert.match(qwenOffered[1], /Qwen4-35B-A3B-AtomicChat-Pi-LoRA-F16\.gguf/);
		});
	} finally {
		await gateway.close();
		await rm(modelDir, { recursive: true, force: true });
		await rm(agentDir, { recursive: true, force: true });
	}
});
