# Pi configuration (`~/.pi`)

Personal configuration for the [Pi coding agent](https://pi.dev): a custom
theme, seven local TypeScript extensions, lazily routed procedural skills, and a
few installed pi packages.

![Header](image.png)

## Layout

```text
~/.pi/
├── README.md                  # this file
├── PLAN.md                    # current complex-task state
├── agent/
│   ├── settings.json          # global settings (provider, model, packages, theme)
│   ├── pix.json               # pix extension state/config
│   ├── heimdall.example.json  # portable example; real heimdall.json is OS-local
│   ├── agents/                # custom roles; model routing lives in settings.json
│   ├── prompts/plan.md        # lazy /plan workflow template
│   ├── skills/                # global reusable Pi skills
│   ├── pi-hermes-memory/
│   │   └── skills/            # Hermes-extracted global reusable Pi skills
│   ├── projects-memory/
│   │   └── <project>/skills/  # project-scoped reusable Pi skills
│   ├── npm/
│   │   ├── package.json       # installed pi package manifest
│   │   └── package-lock.json  # installed pi package lockfile
│   ├── package.json           # editor-only devDependencies (see "Editor setup")
│   ├── tsconfig.json          # editor-only TS config (see "Editor setup")
│   ├── extensions/            # auto-discovered local extensions (*.ts)
│   │   ├── alarm-sound.ts
│   │   ├── autotuner.ts       # AutoTuner model gateway (provider + /autotuner)
│   │   ├── pi-autoupdate.ts
│   │   ├── post-edit-validation.ts
│   │   ├── subagent/config.json # native child concurrency/depth defaults
│   │   ├── skill-governor/    # metadata router and deterministic audit
│   │   ├── stargate-header.ts
│   │   └── token-speed.ts
│   ├── skill-governor/config.json
│   └── themes/stargate-sg1.json
```

Extensions placed in `~/.pi/agent/extensions/*.ts` are auto-discovered for all
projects and can be hot-reloaded with `/reload`.

## Local extensions

### `pi-autoupdate.ts`

Wraps Pi's own update mechanism so updates can be triggered from inside a
session (by you or by the model).

It delegates to the `pi` CLI rather than calling `npm` directly, because Pi
packages are not global npm installs — they live under `~/.pi/agent/npm/`,
`.pi/npm/`, and `~/.pi/agent/git/…` and are managed by `pi update`.

Command:

- `/update` — update Pi and all packages
- `/update self` — update Pi only
- `/update extensions` — update packages only
- `/update models` — refresh model catalogs (`pi update --models`)
- `/update check` — report whether a Pi (self) update is available

Tool (`pi_update`, callable by the model):

- `scope`: `"all"` (default), `"self"`, or `"extensions"`
- `check`: only check the Pi version, don't install
- `confirm`: deprecated compatibility field; ignored (authority is derived from the direct request)
- `force`: reinstall Pi even if current (only with `scope: "self"`)

A direct natural-language request such as “Pi und die Extensions aktualisieren”
authorizes exactly that scope for one model-tool call without a second popup.
“Nur Pi” and “nur die Extensions” cannot silently escalate to the other scope;
forced reinstall additionally requires explicit wording. Quoted examples,
meta-questions, conditional requests, and negations grant no authority. An
unrequested model update is blocked automatically—even if the model requests a
confirmation popup. Typing a valid `/update ...` command is itself explicit
authority; typos show usage instead of defaulting to a full update.

Version-pinned npm specs and pinned git refs are skipped automatically by
`pi update`, so the extension does not special-case them.

On Windows, package updates pause pi-intercom's detached broker and hold its
respawn lock while npm replaces packages. Cancellation propagates through
network checks and child processes; the broker working-directory patch is
re-applied before the lock is released, including after partial failures or
user cancellation. Since v3.4, the check also recognizes pi-intercom's upstream
`getIntercomDirPath(agentDir)` cwd and leaves its environment-aware behavior
unchanged. Legacy `extensionDir` launchers are still repaired; unknown or
ambiguous assignments fail visibly instead of being silently accepted.
It also preserves a Windows compatibility patch for
`pi-subagents`: async workflows use an independent UUID for their runtime
directory because Pi 0.84 tool-call IDs may contain the Windows-invalid `|`
character. The tracked `agent/npm/patches/postinstall.cjs` applies this fix
while Pi installs package dependencies, before the package is first loaded;
the update extension re-checks it only during an explicitly requested later
update. Since v2.6, the check also recognizes pi-subagents' native conditional
UUID assignment, so current safe releases no longer emit a false compatibility
warning. v3.1 also repairs pi-subagents' host-tool discovery when an extension
wraps a builtin (see below). Both install and explicit update use the same
tracked repair; unknown discovery implementations are reported as failures
rather than silently overwritten. Merely starting Pi performs no package-source
or OS-config mutation.

Since v3.5, the same install/update hook also repairs host-module declarations
in managed npm extension manifests: Pi's runtime modules belong in
`peerDependencies` with a `"*"` range, not `dependencies` or
`optionalDependencies`. This fixes the Hermes `pi-tui` and rpiv `typebox`
startup warnings and normalizes existing host-peer ranges. The repair covers
scoped and unscoped extension packages in user/project npm roots, is idempotent,
and leaves ordinary libraries, shared transitive installations, unrelated
runtime dependencies and optional-peer metadata untouched. The lockfile retains
upstream package metadata; `npm ci` reapplies the repair via postinstall before
first load. `/update` reapplies it after package replacement; `/update self`
does not touch extension manifests. There is no longer any llama-provider port
patch or `llamaServerUrl` rewrite.

#### Upstream-publish-bug resilience

Occasionally a package is published to npm with an unresolved `workspace:*`
dependency (a pnpm/yarn monorepo protocol that plain npm cannot resolve). When
that happens, `pi update`'s internal `npm install …@latest` fails with
`EUNSUPPORTEDPROTOCOL`, which aborts the **entire** package update — so one
broken upstream release blocks every other package too.

Before running `pi update`, the extension pre-flights the latest version of
each declared npm package against the public registry. Any package whose latest
version still carries a `workspace:` dependency is treated as "do not update":
the extension updates the remaining packages individually (`pi update
npm:<pkg>`) and skips the broken one, keeping its currently-installed (good)
version. This is self-healing — once the author publishes a fixed version the
pre-flight finds nothing broken and the normal bulk update resumes. The
pre-flight is fail-open (offline / custom-registry / errors never block
updates). It was added after `@xynogen/pix-optimizer@1.1.14` shipped
`"@xynogen/pix-data": "workspace:*"`.

### `alarm-sound.ts`

Plays the configured MP3 when Pi finishes, `ask_user_question` waits for input,
or any extension opens a yes/no confirmation. Permission selectors such as
MCP/RTK allow-or-deny dialogs are detected as well; ordinary menus do not ring.
The wrapper is shared across extensions and deduplicates an already-running
alarm. Use `/alarm-sounds on|off|test|status` to control, test, or diagnose it.

### `autotuner.ts`

Switches local models through [AutoTuner](https://github.com/DaWasteh/Auto-Tuner)
instead of talking to `llama-server` directly. AutoTuner's opt-in control API
(**⋯ → Settings → External control API**, loopback port 1233 by default) owns the
serialized stop/configure/start/health-check transition and keeps every saved
per-model launch setting; the extension only asks for a model ID.

- **Provider `autotuner` in `/model`.** The extension registers the provider
  with the models AutoTuner scanned (`GET /v1/models`), so every runnable GGUF
  appears under provider **AutoTuner** in Pi's native selector. Opening `/model`
  refreshes the catalogue through Pi's `refreshModels` hook; Pi's offline
  startup refresh returns the known list without touching the network.
- **Pre-switch with a status line.** Selecting an AutoTuner model in `/model`
  sends `POST /api/v1/switch` immediately and shows a `⏳ AutoTuner lädt …` status until
  llama-server answers `/health`, then notifies how long the load took. The
  `before_provider_request` hook repeats that idempotent switch whenever the
  request's model differs from the last confirmed one, so a restored session or
  a `/model provider/id` argument never hangs silently for minutes. Restored
  sessions are not pre-warmed on their own; the first request loads the model.
- **`/autotuner`.** Without arguments it opens an interactive switcher built
  from `GET /api/v1/models`, marking the active model (●), runnable ones (○),
  non-runnable entries (✗) with AutoTuner's reason, and MoE/QSA capability
  badges when advertised (AutoTuner ≥ 5.7.3). `status`, `models`,
  `switch <id> [--runtime <id>] [--restart] [--lora <name[@scale]>|--no-lora]`,
  `lora [list|on|off|scale|apply|clear|forget [id]]`, `last`, `settings [id]`,
  `set <key=value ...> [--model <id>] [--restart]`, `reset [id] [--restart]`,
  `stop [--force]`, `runtimes`, `refresh`, `health`, and `help` are the subcommands; a
  successful switch also activates the model in Pi. `last` reloads the last
  AutoTuner model started interactively, and the interactive switcher tags it
  with `[zuletzt]` while idle. `runtimes` lists the
  llama-server builds AutoTuner knows (● active, ◆ toolbar default, ✗
  unavailable with reason); normal `/model` and bare `/autotuner switch <id>`
  never pass a `runtime_id` so the toolbar selection stays under user control.
  `status` also prints AutoTuner's active tuning snapshot and VRAM/RAM memory
  breakdown when available. Each switch states AutoTuner's documented 900-second
  health wait explicitly (`timeout_s`) and the client waits slightly longer, so
  a slow load is reported by the gateway's `switch_timeout` rather than a socket
  error.
- **Interactive 2nd LoRA launch menu & per-model LoRA memory (v4.3).** Whenever
  a local AutoTuner model has compatible LoRAs, starting it through
  `/autotuner`, `/autotuner switch <id>`, `/autotuner last`, or Pi's native
  `/model` selector opens a **2nd interactive menu** asking which LoRA(s) to
  activate (0, 1, or multiple LoRAs via `☐`/`☑` toggle rows). Models with no
  compatible LoRAs, headless runs, and `AUTOTUNER_LORA_PROMPT=0` skip the menu
  cleanly; pressing `Esc` cancels the launch cleanly (reverting `/model` to the
  previous model without calling `/api/v1/switch` or mutating state).
  - **Per-model LoRA memory at index 0 (never skipped):** Starting a model with
    one or more LoRAs saves that stack under `modelLoras[modelId]` in gitignored
    `~/.pi/agent/autotuner-state.json` (and live `/autotuner lora` scale/toggle
    changes keep it synced). On the next start of that model, the 2nd menu is
    still shown—never skipped—with **`★ Letzte LoRA(s) verwenden: ...`** placed
    at **index 0 (auto-selected)** so a single `Enter` confirms the previous
    stack, followed by `○ Ohne LoRAs starten` (a one-off launch without LoRAs
    that preserves the remembered stack) and `✎ Letzte Auswahl anpassen` (for
    models with 2+ LoRAs). Use `/autotuner lora forget [model-id]` to clear a
    model's remembered stack, or pass `--lora <name[@scale]>` / `--no-lora` to
    `/autotuner switch` for scripted launches.
  - **Live local sidecar discovery & smart active-server reuse:** In addition to
    AutoTuner's `available_loras` catalogue, the extension inspects the model's
    local sidecar folders (`loras/`, `lora/`, `adapters/`, `adapter/`) via a
    bounded GGUF v3 header parser (checking architecture and parameter-size
    compatibility), so newly downloaded LoRAs appear immediately without waiting
    for an AutoTuner GUI refresh. When the requested model is already running
    with the exact requested LoRAs, it reuses the server with zero restarts
    (preserving `managed_by: "manual"` servers); when all requested LoRAs are
    already preloaded, it hot-swaps live via `POST /api/v1/lora-adapters`
    without restarting `llama-server`.
- **Credentials.** Environment (`AUTOTUNER_API_URL` + `AUTOTUNER_API_KEY`, or
  `AUTOTUNER_CONTROL_API_PORT`/`AUTOTUNER_CONTROL_API_KEY`) wins, then the
  `control_api.json` sidecar AutoTuner ≥ 5.3.9 writes next to its settings,
  then a regex scan of `autotuner_settings.json`. That file holds benchmark
  results and is tens of megabytes here, so it is never JSON-parsed; AutoTuner's
  reference extension refused files above 2 MiB and could not find the token on
  this machine at all. Since v2.9 the sidecar is authoritative only while it
  carries a token: AutoTuner rewrites it as `enabled: false` without a token
  whenever the gateway stops (app closed, API switched off, a second instance
  exiting), and that used to hide the credentials that were still persisted in
  the settings file. Now the settings file decides in that case and the request
  itself reports "nicht erreichbar"; only a persisted `control_api_enabled:
  false` (or `AUTOTUNER_CONTROL_API_ENABLED=0`) is a veto.
- **AutoTuner may start after Pi.** Credentials are re-read whenever `/model`
  opens while the provider is unconfigured and on every session start, and the
  provider is re-registered with the real token right after the refresh, so no
  Pi restart or `/autotuner refresh` is needed once AutoTuner is running.
- **Unified last-model memory across AutoTuner, subscriptions (Abos), and API (v4.2).**
  Because Pi 1.9/1.10 passes `persist: false` for normal `/model` `Enter`,
  `/model <name>`, model cycling (`Ctrl+P`), and extension `pi.setModel()` calls,
  `autotuner.ts` records the last interactively selected or chatted model across
  **all** providers (`autotuner`, subscriptions like `google-ai-ultra` /
  `openai-codex` / `github-copilot`, and API providers) in gitignored
  `~/.pi/agent/autotuner-state.json` (keeping tracked `agent/settings.json` clean).
  On fresh interactive startup or `/new` (when `ctx.hasUI` and no explicit
  `--model`/`--provider`/`--models` CLI override or existing session message
  history is present):
  - If the last chat ended on a subscription/API model, Pi restores that exact
    model without being hijacked by a background/benchmark AutoTuner server
    (set `AUTOTUNER_AUTO_SELECT_ACTIVE=always` to force adopting any running
    AutoTuner server unconditionally).
  - If the last chat ended on AutoTuner, Pi adopts an already-running/loading
    AutoTuner model when current/manual (without triggering a duplicate
    `/api/v1/switch` or claiming ownership of `managed_by: "manual"` GUI
    servers) or lazily restores `lastModelId` when AutoTuner is idle. If
    AutoTuner is closed/offline on startup, Pi falls back gracefully to your
    last subscription/API model without clearing `restoreOnStart: true`.
  - Chatting on an adopted manual AutoTuner model (`before_agent_start`) also
    persists it for future startups; `AUTOTUNER_RESTORE_LAST_MODEL=0` disables
    automatic restoration and `AUTOTUNER_AUTO_SELECT_ACTIVE=0` disables active
    AutoTuner adoption. Manual GUI servers remain protected on quit and plain
    `/autotuner stop` (use `/autotuner stop --force` for explicit teardown).
- **Unload on quit.** A model that this Pi process loaded through the gateway is
  stopped again (`POST /api/v1/stop`, bounded to 10 s) when Pi quits. Session
  switches (`/new`, `/resume`, `/fork`, `/reload`) keep it, a model that was
  already running before Pi asked for it (started from AutoTuner's GUI or by
  another client) is never touched, AutoTuner's `model_busy` answer for in-flight
  requests is respected, and `AUTOTUNER_UNLOAD_ON_EXIT=0` disables the behaviour.
- **Reasoning.** Pi-level `reasoning` mirrors AutoTuner's scanner verdict so
  `reasoning_content` renders as thinking blocks. No `reasoning_effort` is
  sent because AutoTuner's saved reasoning launch setting decides whether the
  model thinks at all. Chat traffic goes through AutoTuner's OpenAI proxy on
  port 1233; llama-server itself keeps listening on 1234.
- **No artificial token limits (v3.3).** AutoTuner's catalogue advertises a
  fixed `max_tokens` of 16,384 that reasoning and the answer would share; three
  local test runs ended with 16,384 tokens of pure thinking and "Response was
  truncated before completion." The provider now uses the whole context window
  as the ceiling and pi-ai sizes `max_tokens` from the remaining context on
  every request, so a model may use its natural context. Pi's thinking level is
  not a hard cut either: llama-server's `thinking_budget_tokens` closes the
  thinking block once spent, so the level's budget (`thinkingBudgets` in
  settings) is rewritten into a request at the end of the system prompt
  ("aim to stay within about N reasoning tokens, take the room a problem
  genuinely needs"). Only a safety net stays hard: 8,192 tokens before the end
  of the response the thinking block is closed so a runaway reasoning phase
  still ends in an answer instead of a truncated one. Level `max` gets the
  safety net only. `AUTOTUNER_THINKING_BUDGET=hard` keeps llama-server's hard
  cut at the level's budget, `=off` sends no budget field at all.

When the API is off or AutoTuner is closed, the provider registers empty and
stays quiet; `/autotuner status`, `/autotuner health`, and a startup warning
(only while an AutoTuner model is the active model) explain what to enable or
that the gateway is not reachable. `AUTOTUNER_DATA_DIR` moves the
settings and sidecar lookup for portable installs.

### `stargate-header.ts`

Replaces the startup header with an open Stargate Command console banner
(chevron crown, rounded gate ring with an event-horizon beam, A-frame stand).
Width-adaptive and re-rendered live on theme, model, skill, and extension
changes.

Commands:

- `/header` — toggle between full and quiet mode
- `/refresh-header` — re-scan skills and extensions

### `token-speed.ts`

Custom footer showing context usage with a progress bar, measured generation
speed (tokens/second), the active thinking level, and estimated thinking and
output token counts, with the model and git branch right-aligned.

### `post-edit-validation.ts`

Uses Pi 0.84.4's native `tool_result` event to collect successful `write` and
`edit` paths, then validates the final batch at `turn_end` after parallel tools
settle. Checks are deterministic and check-only: JSON parsing, skill audit,
TypeScript `--noEmit` through the trusted agent compiler when a config exists,
Node syntax, and optional Python/PowerShell/shell parsing. It never executes an
edited test/module, package install, formatter-write, generic full suite, or
network operation.

All in-process checks run; grouped TypeScript checks take priority within an
eight-command external-validator ceiling. Any overflow is an explicit failure
listing unvalidated files, never silent success. Success is silent. A failure is
persisted and delivered to the next model turn as bounded structured negative
feedback. At most two automatic repair-feedback rounds are sent per user turn;
further failures stop the loop and remain visible as status/evidence.

Since v2.8 the validator is honest about its own limits: a validator killed by
its 30-second timeout is a failure, not a pass, and a non-zero exit with no
output at all (Pi's `exec` never throws for a missing executable) is treated as
an unavailable runtime and skipped. External validators run three at a time
instead of serially. JSON-with-comments files (`tsconfig*.json`,
`jsconfig.json`, `.vscode/*.json`, `*.jsonc`) are not parsed strictly.
TypeScript diagnostics list the edited files first and label diagnostics from
other files as possibly pre-existing, capped at eight lines, so the repair loop
cannot be hijacked by unrelated project errors. Only a real `SKILL.md` triggers
the skill audit, `.sh` files use Git Bash explicitly on Windows, and the
feedback message truncates per validator so its round-limit instruction and
closing tag always survive.

### `skill-governor/`

A lean metadata router, not an authority or sandbox. It ranks every current-scope
skill—including manual skills—without loading bodies. Cloud prompts receive at
most three matching descriptions; interactive local models receive one to keep
the system-prompt string under the measured budget. A selected manual skill is
made normally readable; reading instructions grants no additional authority.

The small `capability_route` tool searches hidden skill metadata and, only in an
interactive local profile, tools that this Governor itself removed. It never
enables a tool that was already inactive or blocked. Returned descriptions are
bounded to 320 characters. Interactive llama.cpp/AutoTuner/Ollama/LM
Studio/vLLM/SGLang sessions initially expose only configured core tools plus
`capability_route`; cloud and headless sessions keep their configured tools and
Pi's full prompt. `/skill-governor` provides read-only status, search, and file
audit. There is no automatic LLM evolution, candidate store, active-skill read
blockade, shell parser, or confirmation UI, and the Governor never asks the
user anything: it only reduces what a local model sees and routes lazily.

v2.8 tightened the lexical router after a review reproduced false routings with
the real 85-skill catalogue: a bare substring of a skill name no longer scores
("ok" inside "smoke", "ui" inside "comfyui"), two-character tokens cannot route
a skill on their own, and generic verbs such as "fix", "repair", or "mach
weiter" are stop words. Local detection recognizes the `autotuner` provider and
anchors loopback origins (`127.0.0.1`, `localhost`, `0.0.0.0`, `[::1]`, `[::]`)
so `http://localhost.example.com` is not local. `config.json` is validated
field by field, `maxSkillsLocal` fills the byte budget with as many compact
descriptors as fit, and the governor-owned tool delta is persisted as a session
entry so `/reload` no longer loses the ability to restore hidden tools on the
next cloud switch. Since v4.2, the local prompt byte bound is **1,024 bytes**
(1 KiB, ~256 tokens) so every published skill retains **both** its complete
untruncated `<routed-skill>` metadata block **and** Pi 1.9.1+/1.10.0's `<model>`
identity block simultaneously (preventing local reasoning models like Qwen4 35B
A3B / Qwen3.8 from skipping thinking turns when a skill is routed). Routing also
strips negative-trigger exclusion clauses (`Do not use for ...` / `nicht für ...`)
before positive lexical scoring (`Skill++`, 2026) and applies query-residual
submodular diversity reranking (`BPS`/`DSR`, 2026) for multi-skill cloud
selection (`maxSkills: 3`). Package extensions that run later (Hermes memory
policy, pix-optimizer modes) append their fragments afterwards and own that cost.

With installed Pi 0.84.4 and the current `.pi` scope, the native automatic-skill
prompt measured 7,924 characters (about 1,981 via coarse `chars / 4`). Ordinary
local sessions now replace that boilerplate with a read-first prompt, one
compact untruncated metadata record, and `<model>` identity only when the
complete UTF-8 string remains at most 1,024 bytes (leaving ample margin below
1,000 tokens even for byte-based tokenizers; skill bodies remain lazy). An
explicit CLI `customPrompt`/`appendSystemPrompt` has higher precedence and is
never truncated; tool schemas and chat framing are separate provider input. The
old v2.4 model benchmark was not rerun or relabeled as v2.7 evidence.

Since v3.8, `resources_discover` checks directory existence before returning
global, Hermes, or project-memory skill paths and compares the home directory
case-insensitively on Windows, preventing false `skill path does not exist`
startup warnings when launching Pi from `%USERPROFILE%` or projects without
project-scoped skills.

## Complex work and session branches

Invoke `/plan [objective]` for work with at least three dependent steps or a
likely compaction/session boundary. The lazy prompt creates or resumes root
`PLAN.md`, keeps exactly one step active, and records verified decisions,
checks, and blockers. Small tasks skip the file.

Use Pi's native `/tree` to explore an alternative from the last sound decision;
update `PLAN.md` and inspect `git status` first because conversation branches do
not restore shared files. `/fork` or `/clone` creates a separate session, not a
filesystem worktree. Concurrent writers therefore require isolated worktrees;
otherwise keep one writer.

## Installed packages

Declared in `settings.json` (and/or user settings). See each package upstream
for details:

- `pi-mcp-adapter`, `pi-web-access` — MCP and web tools
- `pi-hermes-memory` — durable memory policy/store
- `pi-subagents`, `pi-intercom` — child-agent and peer-session coordination
- `@juicesharp/rpiv-{todo,i18n,ask-user-question}` — task/UI helpers
- `@casualjim/pi-heimdall` — platform sandbox integration
- `@gaodes/pi-graphify`, `@xynogen/pix-optimizer` — graph and prompt/context helpers
- `pi-prompt-template-model` — prompt-template model selection
- `pi-goal-x` — explicitly requested persistent goals

The current installed package manifest is also tracked in
`agent/npm/package.json` / `agent/npm/package-lock.json` so the repository
reflects the package set managed by `pi update`.

## Heimdall sandbox and OS-local state

Heimdall's sandbox uses Linux `bubblewrap`. Since `@casualjim/pi-heimdall` 0.3.32,
Heimdall stores user config universally in `~/.config/heimdall/config.json` (and
defaults `sandbox.enabled` to `false` in `~/.config/heimdall/default.jsonc`),
migrating and deleting legacy `agent/heimdall.json` automatically. The bundled
`pi-autoupdate.ts` extension detects whether the installed Heimdall uses the
universal config directory or legacy `agent/heimdall.json` and keeps it aligned
with the current OS:

- Linux: `sandbox.enabled = true`
- Windows: `sandbox.enabled = false`
- macOS: `sandbox.enabled = false` until Heimdall supports a macOS sandbox

This prevents Windows/Linux/macOS checkouts from constantly dirtying Git with an
OS-specific config flip. `agent/heimdall.example.json` documents the portable
shape of the config.

Other local runtime files are ignored too, including generated Heimdall defaults,
`agent/models-store.json`, mission indexes, run history, intercom/session state,
SQLite lock databases (including WAL/SHM sidecars), Hermes memory databases, and
project `MEMORY.md` files. Credential files, private keys, certificates, tokens,
and environment files are excluded defensively as well.

## Published skills

Reusable Pi skills are intentionally tracked because they can help other users
even on different systems:

- `agent/skills/**/SKILL.md` — global skills
- `agent/pi-hermes-memory/skills/**/SKILL.md` — Hermes-extracted global skills
- `agent/projects-memory/*/skills/**/SKILL.md` — project-scoped skills

Only the skill files are published; private memory files and session databases
remain ignored.

A project skill is only ever routed when its `projects-memory/<key>` folder
equals the basename of the git top level (or the working directory) of the
session. v2.8 audited all 85 skills against that rule and the machine's real
paths: 20 skills lived under keys that could never match (the retired
`DaWasteh ComfyUI Nodes` clone, `Goa'uld Translator`, `llama-mcp-server`,
`PyTank`, `GitHub`) and were moved to `DaWastehs-ComfyUI-Bundle`,
`Goauld Translator`, `llama-mcp`, `Python-Games-Collection`, or the global
skills. Five completed one-off migrations and tool-less skills were retired to
the ignored `agent/skill-governor/retired/` folder. Stale roots (`H:/ComfyUI`,
`C:\LAB`, the `DaWasteh - Neu` workflow folder) were corrected, and the
identical 500-byte governance paragraph plus the two boilerplate description
tails ("Manual-only: invoke only for…", "Do not use for unrelated project
work…") were shortened in 61 files. The tails were 30 % of all description
bytes, produced measurable routing noise for everyday words, and pushed six
skills over the local 900-byte budget. Skill bodies are still lazy and
untouched otherwise; merging the overlapping live-avatar and YuE skills remains
a manual editorial task.

## Theme

`stargate-sg1` — an amber/orange SGC terminal palette. Selected via
`"theme": "stargate-sg1"` in `settings.json`. The theme file references a
remote `$schema`; VS Code may warn that the schema URL is "untrusted" and skip
download. That is cosmetic and does not affect Pi, which validates themes
itself.

## Settings

Key fields in `agent/settings.json`:

- `defaultProvider` / `defaultModel` — the provider and model used on startup
- `packages` — installed pi packages
- `theme` — active theme name
- `compaction` — context compaction thresholds
- `thinkingBudgets` / `defaultThinkingLevel` — reasoning token budgets per level
- `subagents` — central role-to-model routing and local fallback policy

Compaction reserves 32,768 tokens and keeps the most recent 32,768. The former
131,072-token keep window exceeded Pi's 128,000-token llama fallback threshold
once the reserve was subtracted, so it could not reliably free context. Durable
task state belongs in `PLAN.md`, not an oversized recent-message tail. Thinking
budgets use Pi's documented 1,024 / 4,096 / 10,240 / 32,768 progression instead
of the former 2,048 / 8,192 / 32,768 / 65,536 allocation.

### Local model profile

The router recognizes local provider IDs/loopback URLs rather than hard-coding
unavailable model aliases. Public checkpoint/API names verified for this release
are `Qwen/Qwen3.8-27B`, `Qwen/Qwen3.8-Flash-Next`,
`google/gemma-4-31B-it`, and Mistral's `mistral-medium-3-5`; llama.cpp model IDs
remain whatever `/v1/models` actually exposes. Qwen aliases currently present in
`modelThinkingLevels` use medium reasoning. Other aliases are not invented while
the local server is offline.

All local families share the same short tool discipline: schema-valid arguments,
real tool results as ground truth, and correction of validator errors before a
success claim. No source reviewed for v2.7 established a reliable
family-specific prompt advantage, so separate Gemma/Mistral/Qwen prose profiles
would add unsupported complexity.

Local models are selected exclusively through the independent `autotuner`
provider (see `autotuner.ts`). v3.5 removes the redundant `pi-llama-cpp` Pi
extension, its direct-provider thinking aliases, `llamaServerUrl`, and the
updater's fallback-port patch. This removes the unreachable-server startup
warning and the second model/control path. AutoTuner's model catalog, loading,
readiness checks, proxy, runtime selection and thinking budgets are unchanged.
**llama.cpp itself remains required** and continues to be managed by AutoTuner.

### Optional optimizer mode: Ponytail (off by default since v4.4)

`pix.json` starts sessions with pix-optimizer's **Ponytail** mode set to
`"off"` by default. Previously (`"ponytail": "full"`), pix-optimizer prepended
its "lazy senior developer" prompt (*"The best code is the code you never
write … write the minimum code that works … Prefer deletion to addition. Prefer
boring code to clever code."*) to **every** turn on both Cloud and Local
models. Because its safety carve-outs only protected validation, error
handling, security, and accessibility—not visual/UI craft, layout aesthetics,
typography, color hierarchy, or graphical polish—the same LLM produced
noticeably plainer, more utilitarian UIs in Pi than in Antigravity or Claude
Code.

Ponytail remains installed and can still be toggled on demand via `/pix`
(**Optimizer** tab, persisted in `pix.json` → `optimizer`) whenever strict
YAGNI minimalism is explicitly wanted for pure backend refactoring. For
user-facing visual, web, desktop GUI, and game-HUD work, Pi now auto-routes
the dedicated `agent/skills/visual-design-golden-rules/SKILL.md` skill.

### Subagent model hierarchy

The parent orchestrator starts on **GPT-6 Astra High**. v3.0 removes Spark
from automatic routing and uses central role settings rather than per-run model
pins. This is an operator-selected quality/context policy, not a measured model
quality or pricing benchmark.

| Tier | Intended work | Roles |
| --- | --- | --- |
| GPT-6 Astra High | Leadership, actionable plans, architecture decisions, critical review | `teamleiter`, `planner`, `oracle` (alias `advisor`), `reviewer`, parent |
| GPT-5.6 Sol High | Reproduction, regression analysis and difficult root causes | `bugtester` |
| GPT-5.6 Terra Medium | Implementation, focused repairs, substantial research and general delegation | `worker`, `mechanic`, `researcher`, `delegate`, unclassified native roles |
| GPT-5.6 Luna Low | Focused repository recon and primary-source web evidence | `scout`, `web-searcher` |

The active Codex registry on this installation reports **272,000 context tokens**
for Astra and all three 5.6 models, versus Spark's **128,000**. These are context
windows, not guaranteed input allowances: prompts, tool definitions, history and
output need room too. No context-limit overrides or priority `fast` tier are
configured. Spark remains selectable manually for tiny self-contained work, but
is neither the default nor a fallback.

Workers and evidence roles start fresh with a compact goal/cwd/ref/files/acceptance
handoff rather than automatically inheriting the entire parent conversation.
`oracle` keeps its fork preference for decision consistency; an explicit fork is
still available when history matters. Large-context models still need bounded
retrieval and checkpoints. Parent `modelThinkingLevels` preferences remain
separate from explicit child-role thinking.

`planner` is now a real read-only agent, not just a settings entry. The old
`context-builder` entry never defined an executable role and was removed; use
`scout`. Custom roles use Pi's base prompt plus their short specialist contracts,
keep project instructions and have no mandatory RTK prefix. The web-searcher has
no shell or file-write tools, can selectively use `source_check`, and searches
with `workflow: "none"` to avoid interactive curator waits. It must not invent
access dates or label versioned archives as the latest documentation. Bugtester
may execute bounded read-only/test commands; its `bash` access is **not a sandbox**. Mechanic stays a single scoped writer with regression tests.
Publication and unresolved architecture/product decisions remain with the parent.

The teamleiter handles small tasks directly, plans up to two useful independent
analysis paths, or synthesizes completed reports with original-source checks.
**Only the root parent launches employees** through a native async workflow with
unique stable child `key` fields and central role routing. Await evidence before
handing it to the teamleiter; a launch acknowledgement is not a completed report.
The teamleiter has neither shell nor subagent tools. Runtime limits live in
`agent/extensions/subagent/config.json`: four concurrent children **per workflow**,
twelve cumulative launches **per run tree**, two active top-level async runs
**per session**, depth one. These are defaults, not machine-wide quotas;
explicit workflow limits can override defaults and inherited stricter ceilings
remain authoritative. Existing runtime deadlines, supervision and tool checks
are retained.

#### v3.1: builtin wrappers and child tool discovery

pi-subagents 0.67.0 filtered the host registry by `sourceInfo.source` being
`builtin` or `auto`. Heimdall registers a same-name `bash` wrapper even when its
sandbox is disabled, and Pi correctly reports that tool's extension provenance.
The filter therefore omitted a working shell: scouts failed before launch with
`host runtime does not provide permitted required repository tools [bash]`;
other shell-using roles could silently lose it. A second bug applied that
builtin-only host list to every declared tool, silently stripping `web_search`,
`fetch_content`, `source_check` and `get_search_content` from web children.

The compatibility repair in `agent/npm/patches/postinstall.cjs` checks **registered
canonical builtin names**, not provenance, and limits host pruning to those
builtin names. Declared extension tools survive that filter but still need their
provider loaded in the child. It does not invent absent builtins, forward parent
implementations, enable undeclared extension tools, remove `excludeTools`/capability
ceilings, or disable strict required-child-tool validation. Heimdall,
model routing, the flat team and concurrency/depth limits remain unchanged.
Regression tests cover both omissions, wrapped/SDK tools, absent builtins,
declared extension/coordination tools, idempotence, CRLF and unsupported upstream
layouts. Both source repairs are validated before modifying the package.

After applying the repair, run **`/reload` in each already-running parent Pi
session** before launching more children; changing files does not replace its
cached modules. A restart is the alternative. Fresh installs run the patch via
postinstall, and explicit package updates reapply it. To repair an existing
installation without updating any package, run `node agent/npm/patches/postinstall.cjs`
from this repository and then reload.

Release validation: 72 tests and typecheck pass; skill lint reports no errors.
A lockfile-integrity-verified pristine 0.67.0 package patches successfully and
remains unchanged on the second pass. Native async scout shell/read and web
fetch/menu smoke tests pass, and independent Astra review found no blockers.
The runtime dependency audit still reports **two pre-existing findings**:
`hono` 4.13.1 (moderate) and `smol-toml` 1.7.0 (high). The v3.0 lockfile produces
the same findings; this scoped repair does not remediate them. The editor-only
production audit reports zero findings.

#### v4.4: Visual & Graphical Design Skill Upgrade, Default Ponytail Off, Pi 1.11.0 Alignment & Fallow Cleanup

- **Root-cause fix for degraded visual/UI output in Pi (`agent/pix.json`, `agent/prompts/plan.md`, `agent/agents/{planner,mechanic}.md`)**:
  - Set `optimizer.ponytail` in `agent/pix.json` from `"full"` to `"off"` by default. Previously, `@xynogen/pix-optimizer` prepended its global *"lazy senior developer / minimum code that works / prefer boring code"* fragment on every Cloud and Local turn without exempting visual/UI craft, actively suppressing typography, palette, spacing, layout, and graphical polish compared to Antigravity or Claude Code on the exact same model. Ponytail remains available on demand via `/pix` → **Optimizer**.
  - Protected visual/UI quality on user-facing surfaces in `agent/prompts/plan.md`, `agent/agents/planner.md`, and `agent/agents/mechanic.md` so focused plans and bugfixes preserve aesthetic craft, visual hierarchy, contrast, and existing styling.
- **New global visual design skill & refined visual/GUI/PBR skills (`108` tracked skills total)**:
  - Added `agent/skills/visual-design-golden-rules/SKILL.md` (`auto`, `low` risk, 100/100 audit score, fits under the 900 B / 1,024 B local compact prompt caps): provides cohesive aesthetic direction, semantic surface/color tokens, typography & spacing rhythm, dark/light contrast & interactive states, and DPI-aware desktop/canvas/game-HUD craft for both English and German prompts.
  - Updated `agent/skills/html-golden-rules/SKILL.md` (`v3`) to clarify that preferring native semantic controls governs DOM/keyboard semantics—not shipping raw unstyled browser-default UIs—while keeping markup-only tasks free of unrequested `<style>`/`<script>`.
  - Updated `agent/skills/2d-pixel-engine-golden-rules/SKILL.md` (`v3`) with crisp integer/nearest-neighbor scaling, foreground/background value separation, HUD readability, and decoupled render-only visual feedback.
  - Updated `agent/skills/cross-platform-macos-compat/SKILL.md` (`v3`) to replace the bare *"Do not hard-code Windows fonts"* prohibition with a clean cross-platform UI/monospace font fallback stack, DPI-aware layouts, and cohesive theme styling.
  - Narrowed `agent/pi-hermes-memory/skills/author-quiet-periodic-pbr-textures/SKILL.md` (`v3`) to quiet repeating terrain/snow maps so general PBR/hero-prop texture requests are not accidentally flattened into low-contrast featureless surfaces.
- **Fallow static-analysis, security & code-hygiene cleanup**:
  - Cut unused exports to `0.0%` (`0` of `58`) and resolved Fallow's #1 refactoring target (`agent/extensions/skill-governor/index.ts`, `33% → 0%` dead code) by importing `skillGovernor` and `isSpawnMissingOutput` statically in `agent/tests/skill-governor.test.mjs` and `agent/tests/v36-regressions.test.mjs`.
  - Eliminated the sole production code clone (`dup:af7595b4` in `agent/extensions/pi-autoupdate.ts`) via `unpackExecResult`, switched `readLocalGgufLoraHeader` in `agent/extensions/autotuner.ts` from `Buffer.allocUnsafe` to zero-filled `Buffer.alloc` (`CWE-1188`), and removed all 5 dynamic `new RegExp` `CWE-1333` security candidates across `agent/extensions/skill-governor/policy.ts`, `agent/extensions/skill-governor/index.ts`, and `agent/benchmarks/skill-governor/cases.mjs` (reducing `fallow security` from `9` → `3` allowlisted `spawn`/`fetch` helpers).
  - Kept `hasNativePiSubagentsToolPlan` in `agent/npm/patches/postinstall.cjs` modular and low-complexity (`hasNativeCeilingFilter`, `hasNativeExclusionFilter`).
- **Pi `1.11.0` & `pi-subagents 0.91.0` alignment & hygiene**:
  - Aligned `agent/package.json`/`agent/package-lock.json` SDK devDependencies to Pi `1.11.0`, captured the installed runtime package snapshot (`pi-subagents@0.91.0`, `pi-hermes-memory@0.14.2`, `pi-goal-x@0.39.4`, `lastChangelogVersion: "1.11.0"`, `google-ai-ultra/gemini-helium`), and gitignored volatile `agent/duckduckgo-cooldown.json`.
  - Updated `agent/npm/patches/postinstall.cjs` (`hasNativePiSubagentsToolPlan`) to recognize `pi-subagents 0.91.0`'s `ceilingAllows` + `expandSubagentTools` planner alongside `0.70–0.90`, updated `agent/tests/installed-extensions.smoke.mjs` to exercise `subagent_agents({})` instead of removed `subagent({ action: "list" })`, and aligned `pi-model-routing` (`v10`) and `validate-local-pi-extensions` (`v7`).
  - Added unit tests in `agent/tests/skill-governor.test.mjs` and `agent/tests/subagent-package-layout.test.mjs` covering `visual-design-golden-rules` routing/audit, narrowed PBR routing, `pix.json` default `ponytail: "off"`, and `pi-subagents 0.91.0` planner recognition.

#### v4.3: Interactive LoRA Launch Menu, Per-Model LoRA Memory & Live Sidecar Discovery

- **Interactive 2nd LoRA launch menu across `/autotuner` and `/model` (`agent/extensions/autotuner.ts`)**:
  - Opening `/autotuner`, `/autotuner switch <id>`, `/autotuner last`, or selecting an AutoTuner model via `/model` (`model_select` `source: "set"`) now opens a 2nd interactive menu (`promptSingleLora` / `promptMultiLoras`) whenever compatible LoRAs exist, supporting zero, single, or multi-LoRA checkbox selection (`☐`/`☑` rows with `▶ Mit N LoRAs starten: ...` at index 0 once toggled). Models without LoRAs, headless contexts, and `AUTOTUNER_LORA_PROMPT=0` bypass the prompt cleanly; pressing `Esc` cancels cleanly (and reverts `pi.setModel(event.previousModel)` under `suppressModelSelect` on `/model` without calling `/api/v1/switch` or modifying state).
  - **Per-model LoRA memory (`modelLoras` in gitignored `~/.pi/agent/autotuner-state.json`, schema 1, capped at 64 KiB / 200 models):** Whenever a model launches with specific LoRAs (or is tuned live via `/autotuner lora on|scale|apply`), that exact stack and scale set is remembered per `modelId`. Re-launching the model **never skips** the 2nd menu and puts **`★ Letzte LoRA(s) verwenden: ...`** at **index 0 (auto-selected)** for one-`Enter` reuse, alongside `○ Ohne LoRAs starten` (preserves remembered LoRAs on one-off runs) and `✎ Letzte Auswahl anpassen` (pre-selects the saved stack for editing). Added `/autotuner lora forget [model-id]` (with tab completion) and `/autotuner switch <id> --lora <name[@scale]> | --no-lora`.
  - **Live local GGUF v3 sidecar discovery & smart active-server reuse/hot-swap:** Merges AutoTuner's `available_loras` with local `<model_dir>/{loras,lora,adapters,adapter}/*.gguf` files validated via a bounded 64 KiB GGUF v3 header parser (verifying `adapter`/`lora` metadata, architecture, and parameter-size compatibility including space-separated MoE names like `"Qwen4 35B A3B"`), so newly dropped LoRAs are selectable immediately before an AutoTuner GUI refresh. Re-selecting an already-running model reuses the server with zero restarts on exact LoRA matches (protecting `managed_by: "manual"` servers) or hot-swaps preloaded adapters live via `POST /api/v1/lora-adapters` + non-restarting `PATCH /api/v1/models/<id>/settings`.
- **Skills & validation**:
  - Updated `agent/skills/pi-model-routing/SKILL.md` (`version: 9`) to document the interactive 2nd LoRA menu and per-model `modelLoras` memory.
  - Added 4 comprehensive test suites in `agent/tests/autotuner.test.mjs` covering single/multi-LoRA menus, index-0 memory, one-off no-LoRA preservation, live scale sync, `lora forget`, `/model` `Esc` revert and no-double-prompt guard, CLI `--lora`/`--no-lora`, smart reuse & hot-swap, and binary GGUF v3 sidecar filtering.
  - **Validation:** `tsc --noEmit`, **116 unit tests**, `skill:lint` (**107 skills, 0 errors**), local & global Pi **1.10.0** `npm run test:installed` (**21 entry points, 50 tools, 0 errors**), isolated CLI load of all 7 local extensions, idempotent `postinstall.cjs`, `fallow` (`0%` dead code & zero clones in `autotuner.ts`), and live read-only verification against AutoTuner **v5.8.4** (confirming live discovery of all 13 Pi LoRAs across all 7 model families without disrupting the running server or `autotuner-state.json`) all pass. `npm audit` remains unchanged from v4.2 (only upstream transitive advisories in `@earendil-works/pi-coding-agent`, `pi-web-access`, and `pi-prompt-template-model`; no forced downgrades).

#### v4.2: Unified Last-Model Memory (AutoTuner + Subscriptions + API), Pi 1.10.0 Alignment & 2026 Skill Research Upgrade

- **Unified last-used model persistence across AutoTuner, subscriptions (Abos), and API (`agent/extensions/autotuner.ts`)**:
  - Extended gitignored `~/.pi/agent/autotuner-state.json` (backward-compatible `schema: 1`) with `lastProvider`, `lastSelectedModelId`, `lastExternalProvider`, and `lastExternalModelId`, persisting immediately on interactive `model_select` (covering Pi 1.9/1.10's `persist: false` `/model` Enter, `/model <name>`, and `Ctrl+P` model switches), `switchModel` completion, and interactive `before_agent_start` (capturing chats on adopted manual AutoTuner models).
  - Fixed v4.1's startup hijack bug: when the last chat ended on a subscription/API model (e.g. `google-ai-ultra/gemini-4-neon`, `openai-codex/...`, or an API provider), fresh startup and `/new` now restore that exact model instead of being hijacked by a background/manual AutoTuner server (`AUTOTUNER_AUTO_SELECT_ACTIVE=always` restores forced adoption if explicitly wanted).
  - Added graceful offline fallback: when the last chat ended on AutoTuner (`restoreOnStart: true`) and AutoTuner is closed on next startup, Pi falls back to `lastExternalProvider`/`lastExternalModelId` without clearing `restoreOnStart: true` or `lastModelId`.
  - Captured `statePath` at extension initialization and added module-level + `beforeEach` isolation in `agent/tests/autotuner.test.mjs`, eliminating a test leak that had overwritten the developer's live `~/.pi/agent/autotuner-state.json` with test fixture `"qwen3.8-27b"`.
- **Pi 1.10.0 SDK & package alignment**:
  - Aligned `agent/package.json` / `agent/package-lock.json` (`@earendil-works/pi-ai`, `@earendil-works/pi-coding-agent`, `@earendil-works/pi-tui`) to **`1.10.0`** and tracked current installed runtime packages (`@casualjim/pi-heimdall` `^0.3.37`, `pi-goal-x` `^0.37.1`, `pi-hermes-memory` `^0.13.1`, `pi-web-access` `^0.49.0`, `lastChangelogVersion: "1.10.0"`).
- **2026 AI research & Cloud/Local skill upgrades (`agent/extensions/skill-governor/`, `agent/benchmarks/skill-governor/lint.mjs`, all 107 skills)**:
  - Raised `maxLocalSystemPromptBytes` from `900` to **`1024`** bytes (`1 KiB`, ~256 tokens) in `policy.ts` and `agent/skill-governor/config.json` and enforced it in `lint.mjs` + `v36-regressions.test.mjs` so **all 107 skills** fit both `<routed-skill>` and Pi 1.9.1+/1.10.0's `<model>` identity section simultaneously (36 skills previously dropped `<model>`, causing local reasoning models to skip thinking turns).
  - Added negative-trigger exclusion clause stripping (`positiveDescriptionText` — `Skill++`, Oct 2026) so `"Do not use for ..."` / `"nicht für ..."` exclusions never trigger false-positive routing matches, plus query-residual submodular diversity reranking (`BPS`/`DSR`, Aug–Sept 2026) so multi-topic Cloud prompts select complementary skills ahead of redundant near-duplicate siblings.
  - Added `agent/pi-hermes-memory/skills/` to `lint.mjs` and brought all 6 Hermes-extracted skills under full governance (`skill-governor-tier`, `skill-governor-risk`, `disable-model-invocation` on high-risk maintenance/release skills, negative triggers, task precedence, Windows PowerShell portability, and typo fixes).
  - Updated `pi-model-routing`, `amd-dual-gpu-inference`, `mcp-server-golden-rules`, `github-actions-pages-release-workflow`, `validate-local-pi-extensions`, `pi-windows-intercom-update-lock`, 4 Half-Life 3 skills (`exit 0`), and 4 long-description project skills for Pi 1.10.0, AutoTuner v5.8.x, PowerShell 5.1 portability, and seamless Cloud + Local execution.

#### v4.1: Auto-Detect Active / Manually Started AutoTuner Models & Control API Hardening

- **Startup & `/new` adoption of already-running AutoTuner models (`agent/extensions/autotuner.ts`)**:
  - `session_start` queries `GET /api/v1/status` before falling back to saved `lastModelId` or cloud defaults: if AutoTuner already has a `ready` or `loading` model — including manually GUI-launched servers exposed by **AutoTuner v5.8.0** with `managed_by: "manual"` — Pi automatically adopts it via `pi.setModel(...)` with zero redundant `/api/v1/switch`, preserves user `autotuner-state.json` preferences, and populates `knownActive`, `activeLaunch`, and live LoRA status immediately (`AUTOTUNER_AUTO_SELECT_ACTIVE=0` opts out; headless, resumed/forked, existing-history, and explicit CLI `--model`/`--provider` sessions stay untouched).
- **Manual-server ownership & stop protection**:
  - `switchModel` never marks `managed_by: "manual"` servers as Pi-owned, so quitting Pi never unloads a manually launched server.
  - `/autotuner stop` reports `409 manual_server_protected` safely without clearing active state; added `/autotuner stop --force` for explicit teardown.
  - Raised gateway timeouts (`settings` 35 s, `lora` 15 s, `runtimes` 15 s), retried `refreshModels` credential discovery on `unreachable` (port changes), added `loading` status bar updates, and handled `model_stopped` / `backend_unreachable`.

#### v4.0: Live LoRA Hot-Swap via AutoTuner v5.7.9 & Fallow Codebase Cleanup

Add first-class zero-reload **LoRA hot-swap** support to `agent/extensions/autotuner.ts` (aligned with **AutoTuner v5.7.9**'s `GET/POST /api/v1/lora-adapters` Control API) and resolve codebase health, duplication, dead-code, and static-analysis findings surfaced by **Fallow**:

- **Live LoRA Hot-Swap & Engram visibility (`agent/extensions/autotuner.ts`)**:
  - New `/autotuner lora` subcommand family (`lora` interactive picker, `lora list`, `lora on <id|name> [scale]`, `lora off <id|name>`, `lora scale <id|name> <val>`, `lora apply <id|name>=<scale> ...`, `lora clear`) proxying exclusively through AutoTuner's authenticated loopback gateway (`/api/v1/lora-adapters`) — zero direct `llama-server` coupling, zero base-model reloads.
  - Surfaces live active LoRAs in Pi's status bar (`🎛 LoRA: ...`), `/autotuner status` (alongside `Engram` quantization/source from AutoTuner v5.7.9), `/autotuner settings`, and `/autotuner models` (`N LoRAs`), with full autocomplete for `lora` subcommands and German error diagnostics that preserve `knownActive` when a LoRA call fails.
- **Fallow static-analysis & maintainability cleanup**:
  - Refactored `agent/extensions/autotuner.ts` hotspots (`handler`, `formatSettings`, `applyThinkingPolicy`) into modular helpers, deduplicated schema-1 JSON parsing (`parseSchema1Record`) and active-status sync, and unexported internal-only symbols (cutting dead exports across `.pi` from `44.9%` → `5.3%` and improving Fallow health score from `71 B` → `79 B`).
  - Deduplicated the three package-patch loops in `agent/extensions/pi-autoupdate.ts` (`ensurePackagePatch`), replaced the dynamic `RegExp` in `isSafeNpmPackageName` with a static literal, removed dead helpers (`inferRiskFromName`, `snapshotTree`), and hardened `agent/benchmarks/skill-governor/run.mjs` (`runGit` with literal `"git"` and `shell: false`, resolving Fallow's medium CWE-78 candidate).
- **Validation**: All unit tests (`107` tests incl. live LoRA hot-swap suite), `tsc --noEmit`, `npm run test:installed`, and `skill:lint` pass.

#### v3.9: Pi 1.9.1 alignment, security audit fixes, and local prompt/dialog polish

Validate and align all local extensions, tests, editor/SDK declarations, theme
schema, and runtime packages with **Pi 1.9.1** and the current installed
extension snapshot (`@casualjim/pi-heimdall` **0.3.35**, `@juicesharp/rpiv-*`
**2.16.0**, `@xynogen/pix-optimizer` **1.4.0**, `pi-goal-x` **0.36.1**,
`pi-intercom` **0.19.0**, `pi-subagents` **0.90.0**).

- **Pi 1.9.1 SDK & security audit alignment**:
  - Align `agent/package.json` and `agent/package-lock.json` devDependencies
    (`@earendil-works/pi-ai`, `@earendil-works/pi-coding-agent`,
    `@earendil-works/pi-tui`) from `1.6.0` to `1.9.1`, eliminating all 4
    critical/high editor advisories (only 2 upstream low `minimatch` advisories
    from `@earendil-works/pi-coding-agent@1.9.1` remain; `npm audit --omit=dev`
    is clean).
  - Apply non-breaking `npm --prefix agent/npm audit fix`, upgrading
    `cross-spawn` (`7.0.6` → `7.1.2`, resolving the critical Windows command
    injection advisory) and nested `css-what` (`8.0.0` → `8.1.0`). Only
    upstream-pinned moderate advisories (`css-what` via `pi-web-access` →
    `linkedom` and `minimatch` via `pi-prompt-template-model`) remain without
    breaking downgrades.
- **Pi 1.9.x extension enhancements**:
  - Update `agent/extensions/skill-governor/index.ts` to append Pi 1.9.1's
    `<model>` identity block to compact local system prompts when it fits
    inside the 900-byte budget—without ever evicting routed skills or
    duplicating `<model>` on explicit custom/appended prompts.
  - Update `agent/extensions/alarm-sound.ts` (`selectionNeedsAttention`) to
    honor Pi 1.6.1+'s `dialogOptions.blockedKind === "permission"` directly
    while keeping normal menus (`"question"` / unspecified) quiet.
- **Validation**: **106 unit tests**, `tsc --noEmit` (Pi `1.9.1`),
  `skill:lint` (101 skills, 0 errors), isolated CLI loading of all 7 local
  extensions, idempotent `postinstall.cjs`, `stargate-sg1.json` theme schema
  validation, and `npm run test:installed` against both local and global Pi
  `1.9.1` (21 entry points, 50 tools, 0 errors/warnings) all pass.

#### v3.7: Align AutoTuner gateway client with AutoTuner v5.7.x Control API

Align `agent/extensions/autotuner.ts` with all Control API additions and
semantics introduced in AutoTuner **v5.4.9–v5.7.5**:

- **Settings read/write/reset & explicit switch flags (`/autotuner`)**:
  - Extend `gatewayRequest` to `GET`/`POST`/`PATCH`/`PUT` and add
    `/autotuner settings [model-id]`, `/autotuner set <key=value ...> [--model <id>] [--restart]`,
    and `/autotuner reset [model-id] [--restart]` backed by
    `/api/v1/models/<id>/settings` (and `/api/v1/settings` shorthands).
  - Support optional `--runtime <id>` and `--restart` (`force_restart`) on
    `/autotuner switch` while keeping default `/model` and bare `/autotuner switch`
    switches free of `runtime_id`.
- **Richer v5.7.3+ status, catalogue, runtime, and error diagnostics**:
  - Surface MoE (`MoE used/total`) and sparse-attention (`QSA top-k`) badges in
    `/autotuner models`, mark unavailable builds with `✗` + reason in
    `/autotuner runtimes`, and render active tuning + VRAM/RAM memory breakdowns
    in `/autotuner status`.
  - Add clear German diagnostics for v5.4.9–v5.7.5 error codes
    (`unsupported_setting`, `hardware_pending`, `shutting_down`,
    `runtime_unavailable`, `config_failed`, `settings_unavailable`,
    `launch_failed`, `backend_exited`, `stop_timeout`).
- **Thinking policy, switch failure state, and token-regeneration resilience**:
  - Respect AutoTuner's active launch snapshot in `applyThinkingPolicy`: clamp
    the safety net to VRAM-fitted `launch.ctx_size` (e.g. 419k on 1M-native
    Qwen4), honor explicit server-side thinking-off (`thinking: false`,
    `reasoning_effort: "off"`, `reasoning_budget: 0`) without injecting
    contradictory guidance, and never raise an explicit server `reasoning_budget`.
  - Distinguish v5.4.9+ pre-stop rejections (previous model stays active) from
    post-stop failures (clear cached active model so the next request switches
    cleanly), and automatically recover in `refreshModels` when AutoTuner
    regenerates its bearer token in `control_api.json`.
- **Validation**: **104 unit tests**, `tsc --noEmit`, `skill:lint` (0 errors),
  `npm run test:installed` (21 entry points, 50 tools, 0 errors), and live
  read-only verification against AutoTuner v5.7.4 all pass.

#### v3.6: Pi 1.6.0 compatibility, updater repairs, and local/cloud skill polish

Align all local extensions, tests, editor/SDK declarations, theme schema, and
skills with **Pi 1.6.0** and the current installed extension packages
(`pi-subagents` **0.89.2**, `pi-web-access` **0.48.0**, `pi-mcp-adapter`
**7.0.1**, `pi-hermes-memory` **0.11.0**, `pi-intercom` **0.18.1**,
`@casualjim/pi-heimdall` **0.3.32**, `@xynogen/pix-optimizer` **1.3.14**,
`@juicesharp/rpiv-*` **2.15.0**, `pi-goal-x` **0.34.1**).

- **Updater & postinstall (`/update`, `pi-autoupdate.ts`, `postinstall.cjs`)**:
  - Recognize `pi-subagents` 0.89.2's `workflowResumeLaunch?.presetRunId ?? randomUUID()`
    assignment as filesystem-safe instead of throwing an unsupported-assignment
    error during `postinstall` or `/update`.
  - Recognize `@xynogen/pix-optimizer` 1.3.14's native
    `@xynogen/pix-runtime/binaries` (`resolveTool("rtk")`) resolver instead of
    failing the legacy `which`-probe check.
  - Align Heimdall sandbox handling with `@casualjim/pi-heimdall` 0.3.32's
    universal `~/.config/heimdall/config.json` path (avoiding recreation of the
    migrated/deleted legacy `agent/heimdall.json`).
  - Fix Pi 1.5+/1.6.0 `StringEnum` scope narrowing in `pi_update` and add
    `/update models` (`pi update --models`).
- **Post-edit validation (`post-edit-validation.ts`)**:
  - Keep the PowerShell literal-path parser fix (`powerShellParseArgs`) so paths
    with spaces, quotes, or metacharacters parse safely without unbound `$args`.
  - Recognize Pi 1.5+/1.6.0's `spawn <cmd> ENOENT` stderr signature as an
    unavailable optional runtime instead of injecting false validation failures.
  - Cap validator output via Pi 1.5+'s `maxBuffer` (2 MiB), treat `truncated`
    results as explicit failures, and skip files deleted before `turn_end`.
- **Skill Governor, footer, header, alarm & theme**:
  - Handle Pi 1.2+'s `BeforeAgentStartEvent` union (`"user"` vs `"custom"`) in
    `skill-governor/index.ts` so extension-triggered turns compile cleanly and
    never route spurious skills.
  - Map Pi's `max` thinking level to `thinkingMax` in `token-speed.ts`, ignore
    aborted `agent_settled` runs in `alarm-sound.ts`, use `getAgentDir()` in
    `stargate-header.ts`, and update `themes/stargate-sg1.json` to the Pi 1.2+
    schema (`https://pi.dev/schemas/theme.schema.json`) with fullscreen
    scrollbar/search and `thinkingMax` tokens.
- **Skills & hygiene**:
  - Add missing governance metadata and negative triggers to the 7 new project
    skills (`GitHub/refresh-windows-app-builds` and 6 `Half-Life 3` skills).
  - Tighten descriptions on 3 oversized project skills so all **101** skills fit
    within the 900-byte local prompt cap even on 60-character working paths.
  - Refresh `pi-model-routing`, `amd-dual-gpu-inference`, `pandaking-system`,
    `mcp-server-golden-rules`, `github-actions-pages-release-workflow`,
    `troubleshoot-github-pages-readme-instead-of-app`, and
    `validate-local-pi-extensions` for Pi 1.6.0 and local AutoTuner + cloud AI.
  - Ignore volatile runtime markers (`agent/mcp-last-seen-version.json`,
    `agent/mcp-onboarding.json`, `agent/pi-subagents/`, `agent/pi-web-access/`)
    and strip machine-local `deviceId` from tracked `agent/settings.json`.
- **Security & validation**:
  - `npm --prefix agent/npm audit fix` resolves 11 of 12 transitive runtime
    advisories (eliminating 1 critical `proxy-addr`, 4 high `body-parser`,
    `brace-expansion`, `undici`, `zod`, and 6 moderate findings); only upstream
    `minimatch` inside `pi-prompt-template-model` remains (requires breaking
    downgrade, intentionally not forced). `agent` devDependencies audit clean
    (0 vulnerabilities).
  - **101 unit tests**, `tsc --noEmit` against Pi **1.6.0**, `skill:lint`
    (**101 skills, 0 errors**), isolated loading of all 7 local extensions, and
    `npm run test:installed` against both the local SDK and global Pi **1.6.0**
    (**21 entry points, 51 tools, 0 errors/warnings**) all pass.

#### v3.5: AutoTuner-only local models and warning-free host peers

Remove `pi-llama-cpp` from Pi settings, the runtime manifest and lockfile;
remove its stale settings/thinking aliases and all updater port-1234 patches.
The separate AutoTuner provider remains intact; no llama.cpp binary or
AutoTuner configuration is removed.

Fix the Hermes `@earendil-works/pi-tui` and rpiv todo/questionnaire `typebox`
manifest warnings with a shared tracked postinstall/update repair. Host modules
are wildcard peers, not bundled runtime dependencies. Ordinary library
manifests are not rewritten. Preserve Windows intercom maintenance locking,
recovery-before-unlock, cancellation, subagent compatibility checks, pix,
Hermes notification and Heimdall repairs.

Capture the already-installed `pi-mcp-adapter` **3.3.0**, `pi-subagents`
**0.73.1**, `pi-web-access` **0.34.0**, and Pi settings **0.99.1**. Align
editor/test SDK dependencies to Pi **0.99.1**. Include the pending Math
Predictor calculator-only skill with the manual/high-risk governance metadata
required by skill lint; its procedure is unchanged.

Validation: **92 unit tests**, typecheck and skill lint (zero errors) pass.
Both the local SDK and global Pi **0.99.1** load all **21 extension entry
points**, expose **49 tools**, and pass startup/reload/shutdown with **no
extension package warnings or lifecycle errors**. An isolated lockfile-driven
`npm ci` runs the real postinstall hook and a second pass changes nothing.
Fresh updater tool and slash-command tests use a stub Pi executable: they
repair global/project manifests without restoring llama settings, while self
updates leave manifests alone. No real package upgrade or live GPU/model run
is performed as a test; the AutoTuner tests use a recording fake gateway.
The SDK smoke can emit pi-subagents' separate conservative host-verification
notice (it keeps delegation available); this is not an extension load failure.

Additional npm audit: the runtime tree still has five findings (three moderate,
two high: brace-expansion, fast-uri, ip-address, undici and its pi-subagents
parent); the editor tree has one high brace-expansion finding. No forced
package downgrade or unrelated security migration is included in this release.
Run `/reload` or restart Pi to unload the removed provider and refresh package
warnings; `node agent/npm/patches/postinstall.cjs` repairs an existing checkout
without upgrading any package.

#### v3.4: Recognize pi-intercom's upstream update-safe launcher

The npm update completed successfully, but `/update` reported failure during
its post-update and recovery checks. pi-intercom **0.15.0** already uses a safe
runtime working directory through `getIntercomDirPath(agentDir)`; our check
only recognized `getIntercomDirPath()` or the old `extensionDir` assignment.
The updater now recognizes both safe forms without rewriting them, preserving
upstream's environment-specific agent directory. Legacy launchers are still
patched idempotently, and unknown or multiple cwd assignments fail closed.
Windows broker pause, lock heartbeat, cancellation and recovery-before-unlock
remain unchanged.

This release also includes all pending package/configuration changes:
`@casualjim/pi-heimdall` **0.3.10**, `pi-goal-x` **0.31.9**, `pi-intercom`
**0.15.0**, `pi-llama-cpp` **0.15.0**, `pi-mcp-adapter` **3.0.0**,
`pi-subagents` **0.72.1**, `pi-web-access` **0.32.0**, their lockfile updates,
and Pi's recorded changelog version **0.87.1**.

Validation: **86 unit tests** and typecheck pass. Seven new regressions cover
upstream/legacy cwd forms, CRLF, spacing, idempotence, misleading comments,
unknown implementations and ambiguous assignments. The real freshly loaded
`/update` handler completed successfully on Windows with Pi **0.87.1**, all
post-update checks passed, and the maintenance lock was released. Installed
extension smoke passed for **22 entry points / 49 tools**, including
startup/reload/shutdown and read-only coordination tools. Its standalone SDK
harness emitted a non-blocking pi-subagents host-verification warning; no
LLM calls or child-agent launches were exercised. Both production dependency
audits report **zero vulnerabilities**. Skill lint: **0 errors, 25 warnings**.

Run **`/reload`** in existing Pi sessions to load the repaired updater; restart
Pi to ensure all newly installed package versions are loaded.

#### v3.3: Natural context for AutoTuner models

Three local model tests (Agnes 3.0 Flash, Qwen3.8-27B via the AutoTuner
provider) ended in "Response was truncated before completion." during
thinking. Cause: AutoTuner's catalogue reports a fixed `max_tokens` of 16,384
per model, the extension passed it on as the response ceiling, and no thinking
budget reached llama-server, so every response was 16,384 tokens of reasoning
with no answer or tool call (stopReason `length`).

The provider now ignores AutoTuner's `max_tokens` and uses the context window
as the ceiling; pi-ai already clamps `max_tokens` to the remaining context per
request. Pi's thinking level is delivered as a soft request in the system
prompt instead of llama-server's hard `thinking_budget_tokens` cut, with a hard
safety net only 8,192 tokens before the end of the response.
`AUTOTUNER_THINKING_BUDGET=hard|off` selects the old cut or no budget at all.
Details under **Local models through AutoTuner**.

Validation: 79 unit tests and typecheck pass; the request shape was verified
against a recording fake server (pi-ai sends `max_tokens` clamped to the
context plus the level budget, the hook rewrites it). No live llama-server run
in this release. Unrelated Half-Life/Godot skill and settings edits remain
outside this release.

#### v3.2: Pi 0.86.1 and compiled extension packages

Validated against the latest published Pi **0.86.1** and pi-subagents **0.70.0**.
The updater's “pi-subagents was not found” message was a detection bug, not a
missing installation: since 0.68 the npm package ships compiled `.js` instead
of `.ts`. Update and postinstall now share the same resolver, prefer executable
JavaScript, support legacy TypeScript checkouts, and never mistake `.d.ts` or
source maps for executable files. A present package with an unknown layout or
UUID implementation fails visibly instead of being reported as absent/safe.

Current upstream resolves tool availability inside the child. The compatibility
check recognizes that implementation and leaves it untouched; it does not
reintroduce the obsolete host filter. Legacy 0.67 repairs remain supported.
Tests cover both layouts, JS precedence, missing files, CRLF, idempotence,
unsupported implementations, and preservation of ceilings/exclusions.

Editor/test dependencies are pinned to Pi 0.86.1 (previously the local lockfile
still tested 0.84.4). Both the local SDK and the globally installed Pi passed
`npm run test:installed`: all **22 extension entry points** (seven local,
fifteen from fourteen external packages), **47 registered tools**, startup,
reload, shutdown, read-only subagent/todo/goal/intercom calls, and the actual
compiled child tool planner. **78 unit tests and typecheck pass.** This is not
an end-to-end test of every remote provider, interactive dialog, or LLM child
launch; the integration smoke makes no LLM calls and launches no agents.

The two previous npm audit findings are fixed with compatible transitive
updates: `hono` **4.13.8** and `smol-toml` **1.8.0**. Both tracked dependency
sets audit clean. Release-snapshot skill lint has no errors; unrelated local
Half-Life/Godot skill edits are excluded from this release.

Restart Pi after its core update; `/reload` suffices for extension-only changes.
Windows `EPERM` cleanup warnings about an old native console/clipboard DLL can
occur while older Pi processes still hold it open. They do not mean the newly
installed version failed to load; avoid deleting loaded DLLs or killing other
sessions merely to silence cleanup warnings.

#### Migration and validation

Live validation caught two nesting failures: an agent omitted the required
`runs.all` keys; after correction, its nested async runner disappeared before
returning results. The owner chose the **flat native team** rather than relying
on that failing lifecycle path. v3.0 does not claim to fix upstream nested async
execution; it does not use it. If nesting is reintroduced later, validate its
full completion lifecycle first, not just successful launch. The v3.0 nesting
investigation used no CLI/foreground fallback or package-source patch; v3.1's
separate discovery repair above does not change nesting.

A legacy `~/.agents/teamleiter.md` was shadowing the tracked user role. The local
migration preserves it as `teamleiter.md.pre-v3.bak` (not discovered as Markdown).
Other installations should inspect `subagent_agents({ agent: "teamleiter" })`
and reconcile stale project/legacy copies, not maintain two divergent prompts.
That machine-local backup is not part of this repository.

No automatic model fallbacks are configured: an unavailable local alias can fail
preflight even when the cloud primary is healthy, and silently downgrading critical
work is undesirable. Only configure exact registered, available candidates whose
quality is acceptable. Escalation after a task/test failure is a parent decision,
not automatic replay. Missing optional Codex/Claude/Cursor CLIs do not affect the
native roles and are never implicit failure recovery.

Reload/restart Pi after updating; verify `/subagents-models`, `/subagents-doctor`
and resolved agent paths. `npm test` protects routing and role contracts; the
release also exercises native role launches, tool use and independent review.
The v3.0 audited runtime was Pi 0.85.1 with pi-subagents 0.66.0. v3.1 targets
pi-subagents 0.67.0 on the same Pi host and captures the already-installed
pi-mcp-adapter 2.33.0 / pi-web-access 0.29.0 package snapshot.

## Editor setup

Out of the box, opening this folder in VS Code shows errors such as
`Cannot find module '@earendil-works/pi-coding-agent'`, `Cannot find name
'process'`, and several "implicitly has an 'any' type" warnings.

These are editor-only. Pi loads extensions through
[jiti](https://github.com/unjs/jiti), which resolves TypeScript and the pi
packages at runtime with its own bundled copies — the extensions run fine
regardless of what the editor reports.

To give the TypeScript language server the types it needs, install the
editor-only dependencies once:

```bash
cd ~/.pi/agent
npm install
```

On Windows:

```bat
cd %USERPROFILE%\.pi\agent
npm install
```

This installs `@types/node` (fixes `process` and `node:*`), the pi packages
(`@earendil-works/pi-coding-agent`, `@earendil-works/pi-tui`,
`@earendil-works/pi-ai`), the modern `typebox` package, and TypeScript. The
`tsconfig.json` ties it together. Once types resolve, the implicit-any errors
disappear too, because the callback parameter types are inferred from the pi
API.

For a clean checkout, also restore the tracked Pi runtime manifest; its
postinstall hook applies required package compatibility patches before loading.
The legacy-peer flag matches Pi's managed installer and avoids installing stale
host-provided `@earendil-works/pi-*` peers into the extension directory:

```bash
npm --prefix npm install --legacy-peer-deps
```

Validate both the local extensions and runtime dependency set with:

```bash
npm run typecheck
npm test
npm run test:installed   # explicit check of the real installed extension set
npm run skill:lint
npm audit --omit=dev
npm --prefix npm audit --omit=dev
```

`test:installed` uses the real package configuration and emits normal session
start/reload/shutdown events (packages may maintain their runtime state). It
makes no LLM calls and launches no child agents. Pass an absolute Pi SDK entry
path to test a global host instead of the editor copy:
`npm run test:installed -- /path/to/pi-coding-agent/dist/index.js`.

These are `devDependencies` and are not used by Pi at runtime. If you prefer not
to add a local `node_modules`, the errors are safe to ignore.

## Updating

Update everything (Pi and packages) from a shell:

```bash
pi update --all
```

Or from inside a session with the bundled command:

```text
/update
```
