---
name: "diagnose-pi-child-tool-discovery"
description: "Diagnose Pi subagent child required-tool failures or stripped extension tools. Manual-only; do not use for ordinary tool errors or non-Pi projects."
version: 2
created: "2026-09-11"
updated: "2026-12-19"
skill-governor-tier: manual
skill-governor-risk: high
disable-model-invocation: true
---
## When to Use
A native Pi child fails a required-tool contract or silently loses tools that its role declares. Explicit task requirements and current installed package source override this recipe. On interactive local models where `subagent` is hidden, use `capability_route` first or inspect source directly.

## Procedure
1. Inspect the exact failed workflow receipt, child menu, installed tool-plan source and parent registry; preserve the repo diff before retrying.
2. Distinguish registered canonical builtin names from source provenance: a legitimate extension override such as Heimdall bash is not marked builtin. A builtin host inventory must not prune declared non-builtin extension tools.
3. Keep capability ceilings, exclusions, extension-provider loading and actual child required-tool validation intact. Do not fix discovery by disabling controls or substituting another execution mode.
4. Make any necessary compatibility patch narrowly targeted, idempotent and reproducible through tracked install/update hooks. Validate all source replacements before writing and report unsupported upstream layouts.
5. Test absent builtins, wrapped builtins, declared extension tools and restriction boundaries. Verify a pristine package against its lockfile integrity and apply the patch twice.
6. Reload cached parent sessions, then run bounded native async smoke tests that actually call both the affected shell and extension tools. Treat a completed child that reports BLOCKED as a failed probe, not success.
7. Obtain fresh read-only review with a saved exact diff when the reviewer has no Git/shell tool, then publish only under explicit user authority.

## Pitfalls
- Changing package files does not update already-loaded parent modules.
- A role listing or successful child launch does not prove the requested tools survived into the child menu.
- A host builtin inventory says nothing about non-builtin tools supplied by a child's declared extensions.
- Keep dependency-audit baseline findings separate from new regressions; do not claim an audit passed when it did not.

## Verification
1. Regression tests and typecheck pass; exclusions and capability ceilings still restrict both builtin and extension names.
2. Pristine package patch changes expected code once and is byte-identical on its second application.
3. Native async shell and extension-tool calls complete with real output; independent review has no unresolved blockers.