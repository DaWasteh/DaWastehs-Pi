---
name: "verify-procedural-skin-anatomy"
description: "Detect swapped-side or misplaced procedural skin weights that symmetric rest silhouettes and bone-count tests miss. Do not use for static non-skinned props or shader-only bugs."
version: 2
created: "2026-09-20"
updated: "2026-12-19"
skill-governor-tier: auto
skill-governor-risk: low
---
## When to Use
Use when procedural characters develop detached or displaced limbs during animation despite valid bone counts, skin weights and rest silhouettes. Explicit task requirements and actual rig coordinates override these defaults.

## Procedure
1. Compare the generator's anatomical landmarks with actual global-rest bone positions, including coordinate convention and every mirroring operation. A landmark already named for the left side must not be mirrored again for that same side.
2. For strongly weighted vertices, measure rest-space distance to the owning bone segment (or palm pivot). Derive tolerances from authored radii and offsets. Require enough vertices per limb so empty geometry cannot pass.
3. Keep a failing test showing the incorrect anatomical assignments before correcting the generator. Check both sides, arms and legs; verify winding and existing rig contracts independently afterward.
4. Capture actual scene geometry in a deterministic sampled animation pose before and after. Record bone-pose identity and camera differences rather than claiming pixel equality from similar-looking images.
5. When selecting a clip directly for diagnosis, also update normal state bookkeeping such as weapon stow and attachments. Wait for deferred startup before freezing; distinguish diagnostic side effects from game defects.
6. Exercise ordinary movement/combat with live actors after the fix. Keep close-up animation, ground contact, whole-game acceptance and performance as separate gates rather than inferring them from the rest-space test.

## Pitfalls
- Symmetric geometry can look correct in rest pose while left-side skin is bound to right-side bones.
- Silhouette agreement between renderers does not prove anatomically correct bone ownership.
- A direct AnimationPlayer seek may leave the weapon stowed while sampling an aiming pose. This is not evidence of a normal-game weapon bug.
- Freezing an actor immediately after startup can stop it before ground settling; such captures do not establish foot-contact defects.
- Do not assume all engines/rigs define left as negative X; derive expected anatomy from the actual skeleton.

## Verification
1. The original generator fails meaningful limb-proximity checks and the corrected version passes without empty-segment loopholes.
2. Real posed captures show connected anatomy; pose and camera comparability are recorded.
3. Winding, rig/state tests and normal-input gameplay still pass.
4. Unrelated mechanics, bone layout, local asset packs and first-person systems remain preserved.