---
name: "validate-comfyui-workflow-release"
description: "Validate and publish ComfyUI workflow releases with real outputs, sequential cache checks, and hash evidence. Manual-only; do not use for minor local tweaks or unauthorized pushes."
version: 2
created: "2026-09-14"
updated: "2026-12-19"
skill-governor-tier: manual
skill-governor-risk: high
disable-model-invocation: true
---
## When to Use
When shipping new ComfyUI model workflows or changing their loaders, caching behavior, deployment, or pinned templates. Explicit task requirements and authorized release scope override this checklist.

## Procedure
1. Pin model revisions, sizes, SHA-256 and licenses; select hardware-safe variants and preserve differing existing files.
2. Generate source workflows from pinned schemas/templates. Restore any shared schema caches in try/finally so legacy generators remain deterministic.
3. Export final graphs through the actual frontend. Compare normalized class_type/inputs against the prompts in successful execution histories, not only static JSON links.
4. Run workflows sequentially on the target runtime, including a follow-up job after media loading. A live HTTP server and occupied VRAM do not prove prompt_worker is alive; inspect history, progress and tracebacks.
5. Inspect decoded audio/video and actual 3D/physics outputs. Separate technical execution acceptance from listening, visual quality and physical-accuracy claims. Report cache-warm timings explicitly.
6. Preserve pinned upstream fixture bytes and enforce portable line endings for hash-audited generated files; verify staged Git blob hashes against evidence.
7. Run tests, validator, deployment dry-run and actual protected synchronization; hash-check old customizations. Use separate tool calls (or check `$LASTEXITCODE` in PowerShell / `&&` in POSIX sh) for release gates so a failed check cannot fall through to push.
8. Push the explicitly authorized branch/tag only after gates pass, then verify remote refs and deployed commit identity.

## Pitfalls
- Unused VHS LazyAudioMap outputs can be materialized by ComfyUI RAM-cache introspection; a silent reference may kill the execution thread during a later job. An IMAGE-only bounded adapter avoids caching this unused audio.
- PowerShell JSON manifests may have a UTF-8 BOM: read with utf-8-sig.
- core.autocrlf and Windows write_text newline conversion can invalidate byte-hash evidence on another platform.
- Single convex colliders fill concavities; generated videos are not physics simulations; finite/non-silent audio is not a listening acceptance.

## Verification
1. Every delivered workflow has matching final/executed API contracts and nonempty inspected outputs.
2. A sequential post-media job completes, queue returns idle, and no worker-death traceback occurs.
3. Pinned-source and audited-workflow hashes match staged blobs; existing customized runtime files remain unchanged.
4. Tests and deployment validation pass; remote branch/tag resolve to the intended clean commit.