# Skill Governor

A small Pi 0.84.4 resource extension for deterministic, prompt-budget-conscious
skill routing. It uses native `resources_discover`, `before_agent_start`,
`formatSkillsForPrompt`, and dynamic active-tool APIs; it does not grant
permissions, intercept file or shell operations, or evolve skills automatically.

## Behavior

- Metadata ranking is deterministic and includes manual skills. Negative-trigger
  exclusion clauses (`Do not use for ...`, `nicht für ...`) are stripped before
  positive scoring so explicit exclusions never trigger false matches (Skill++,
  2026). English/German inflection prefixes of at least three characters
  supplement exact matching; exact name matches remain stronger.
- Cloud prompts receive at most three matching descriptors selected via
  query-residual submodular diversity reranking (BPS / DSR, 2026), preventing
  overlapping sibling skills from crowding out complementary skills on
  multi-topic prompts. With no explicit `customPrompt` or `appendSystemPrompt`,
  interactive local sessions replace Pi's verbose default with a concise
  read-first ASCII prompt and admit at most one deterministic compact metadata
  record plus Pi 1.9.1+/1.10.0's `<model>` identity block when the full UTF-8
  string is at most `routing.maxLocalSystemPromptBytes` (1024 by default). The
  local record contains the complete untruncated skill name, description, and
  absolute path, followed by a short instruction to read that path when
  relevant. Control characters and XML delimiters are escaped so metadata cannot
  break its record. If that complete record would exceed the cap, it is omitted
  and `capability_route` remains available. Raising the default cap from 900 to
  1024 bytes (~256 tokens) ensures all 107 catalog skills fit both
  `<routed-skill>` and `<model>` simultaneously so local reasoning models (e.g.
  Qwen4 35B A3B / Qwen3.8) do not skip thinking turns when a skill is routed.
  Cloud prompts retain native `formatSkillsForPrompt` `<skill>` blocks. Only
  non-empty explicit custom/append prompts take precedence: after removal of
  Pi's native skill block they are preserved exactly, never truncated; an
  oversized explicit prompt receives no Governor addition. Tool schemas are
  separate provider input and outside this system-prompt byte bound.
- Matched manual skills are normally readable through Pi progressive disclosure;
  reading instructions grants no consequential authority.
- `capability_route` reports bounded (320-character) metadata. In cloud or
  headless sessions it routes skills only. In interactive local sessions it may
  restore only tools removed by this governor's current local profile; tools
  initially inactive or blocked by configuration are never candidates.
- Local profile transitions restore only the governor-owned removal delta, not a
  stale whole-tool snapshot. A restored cloud baseline is no longer treated as a
  routed addition; only still-local routed tools are removed on the next
  non-extension user input.
- `/skill-governor` is a read-only status/search/audit command. Static audit and
  `skill:lint` are deterministic checks, not a sandbox or security boundary.

## Measurement and benchmark note

On 2026-08-30, the installed Pi 0.84.4 native auto-skill prompt measured 7,924
characters (about 1,981 by coarse `chars / 4`). v2.7–v4.1 capped the compact
local prompt at 900 bytes; v4.2 raises the default to 1,024 bytes (1 KiB,
~256 tokens) so every published skill retains Pi 1.9.1+/1.10.0's `<model>`
identity block alongside `<routed-skill>` while staying far below 1,000 tokens
even on byte-fallback tokenizers (provider tool schemas remain separate).

The differential LLM benchmark was not rerun for v2.7; historic v2.4 rows are
not v2.7 release evidence.
