import { readFile, readdir } from "node:fs/promises";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { auditSkillText, parseFrontmatterField } from "../../extensions/skill-governor/policy.ts";

const REPO = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
const AGENT = join(REPO, "agent");
const roots = [
  { scope: "global", group: "global", root: join(AGENT, "skills") },
  { scope: "global", group: "hermes", root: join(AGENT, "pi-hermes-memory", "skills") },
  { scope: "project", group: "project", root: join(AGENT, "projects-memory") },
];
const LOCAL_BASE_SAMPLE = "You are Pi, a coding agent. Obey exact user requirements and repository evidence. Before edits, read applicable AGENTS.md, CLAUDE.md, and PLAN.md. Use schema-valid active-tool calls; trust real results. Make the smallest complete safe change. Fix validator errors before success. Use capability_route for hidden skills/tools.\ncwd: H:\\LAB\\DaWastehs-ComfyUI-Bundle\\subproject-directory-example";
const LOCAL_MODEL_SAMPLE = "\n<model>\nYou are powered by the model Qwen3.8 27B UD Q4_K_XL (id: qwen3.8-27b-ud-q4_k_xl--070c07e1dd, provider: autotuner).\n</model>";
const MAX_LOCAL_SKILL_BYTES = 900;
const MAX_LOCAL_WITH_MODEL_BYTES = 1024;

async function collect(root) {
  const found = [];
  async function walk(dir) {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (err) {
      if (err?.code === "ENOENT") return;
      throw err;
    }
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await walk(path);
      else if (entry.name === "SKILL.md") found.push(path);
    }
  }
  await walk(root);
  return found.sort();
}

const rows = [];
const errors = [];
for (const source of roots) {
  for (const path of await collect(source.root)) {
    const text = await readFile(path, "utf8");
    const name = parseFrontmatterField(text, "name") ?? basename(dirname(path));
    const description = parseFrontmatterField(text, "description") ?? "";
    const tier = parseFrontmatterField(text, "skill-governor-tier");
    const risk = parseFrontmatterField(text, "skill-governor-risk");
    const disabled = parseFrontmatterField(text, "disable-model-invocation") === "true";
    const project = source.scope === "project" ? relative(source.root, path).split(/[\\/]/)[0] : "";
    const audit = auditSkillText(text, { scope: source.scope, maxChars: tier === "auto" ? 6000 : 12000 });
    const pathLabel = relative(REPO, path).replaceAll("\\", "/");
    const descriptor = `\n<routed-skill>\nname: ${name}\ndescription: ${description}\npath: ${resolve(path)}\nRead this path when relevant.\n</routed-skill>`;
    const localSkillBytes = Buffer.byteLength(LOCAL_BASE_SAMPLE + descriptor, "utf8");
    const localWithModelBytes = Buffer.byteLength(LOCAL_BASE_SAMPLE + descriptor + LOCAL_MODEL_SAMPLE, "utf8");
    if (!tier || !["auto", "manual", "quarantine", "retired"].includes(tier)) errors.push(`${pathLabel}: invalid/missing skill-governor-tier`);
    if (!risk || !["low", "medium", "high", "critical"].includes(risk)) errors.push(`${pathLabel}: invalid/missing skill-governor-risk`);
    if ((tier === "manual" || tier === "quarantine" || tier === "retired") !== disabled) errors.push(`${pathLabel}: disable-model-invocation does not match tier ${tier}`);
    if (!/(?:do not|never|manual-only|nicht|niemals|nur bei|only for)/i.test(description)) errors.push(`${pathLabel}: description lacks an explicit negative/manual trigger`);
    if (localSkillBytes > MAX_LOCAL_SKILL_BYTES) errors.push(`${pathLabel}: local compact prompt exceeds ${MAX_LOCAL_SKILL_BYTES} B (${localSkillBytes} B)`);
    if (localWithModelBytes > MAX_LOCAL_WITH_MODEL_BYTES) errors.push(`${pathLabel}: local compact prompt with <model> exceeds ${MAX_LOCAL_WITH_MODEL_BYTES} B (${localWithModelBytes} B)`);
    if (!audit.pass) errors.push(`${pathLabel}: blocking audit findings: ${audit.findings.filter((item) => item.severity === "error").map((item) => item.code).join(", ")}`);
    rows.push({ source: source.scope, group: source.group, project, path: pathLabel, name, tier, risk, chars: text.length, audit });
  }
}

const duplicateGroups = new Map();
for (const row of rows) {
  const key = row.source === "global" ? `global:${row.name}` : `project:${row.project}:${row.name}`;
  const group = duplicateGroups.get(key) ?? [];
  group.push(row.path);
  duplicateGroups.set(key, group);
}
for (const [key, paths] of duplicateGroups) if (paths.length > 1) errors.push(`${key}: duplicate skill names at ${paths.join(", ")}`);

const summary = {
  total: rows.length,
  global: rows.filter((row) => row.group === "global").length,
  hermes: rows.filter((row) => row.group === "hermes").length,
  project: rows.filter((row) => row.group === "project").length,
  auto: rows.filter((row) => row.tier === "auto").length,
  manual: rows.filter((row) => row.tier === "manual").length,
  warnings: rows.reduce((sum, row) => sum + row.audit.findings.filter((item) => item.severity === "warning").length, 0),
  errors: errors.length,
};
console.log(JSON.stringify(summary, null, 2));
if (errors.length > 0) {
  for (const error of errors) console.error(`ERROR ${error}`);
  process.exitCode = 1;
}
