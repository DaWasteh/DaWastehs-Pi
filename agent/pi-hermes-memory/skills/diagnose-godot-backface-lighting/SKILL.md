---
name: "diagnose-godot-backface-lighting"
description: "Diagnose unexpectedly black procedural or skinned Godot meshes without masking wrong front-face winding with extra light. Do not use for non-Godot renderers or intentional unlit shaders."
version: 2
created: "2026-09-20"
updated: "2026-12-19"
skill-governor-tier: auto
skill-governor-risk: low
---
## When to Use
Use when generated meshes remain unexpectedly dark, including when neutral StandardMaterial and a custom shader both show the problem. Explicit task requirements and observed scene evidence override this checklist.

## Procedure
1. Capture an actual scene before editing. Hold camera and subject pose fixed for controlled comparisons; wait for deferred animation startup before freezing and verify pose identity.
2. Separate material maps, normal maps, screen-space effects, depth compression and light contribution through diagnostic-only controls. Equalize camera/custom-shader FOV before comparing StandardMaterial against a custom projection.
3. Compare triangle cross products against declared normals and Godot primitive meshes. Godot front faces are clockwise. Confirm independently that authored normals point outward; do not assume a sign disagreement always means indices, rather than normals, are wrong.
4. For a consistently CCW triangle-list emitter with outward normals, reverse each triangle using indices before its first mesh commit. Preserve vertex positions, normals, tangents, UVs, bone indices and weights; avoid an extra compressed-mesh read/commit cycle.
5. Verify every non-index attribute byte-for-byte against the previous generator and assert that only the intended corner order changed. Add a regression gate against engine reference geometry; exclude genuinely degenerate triangles from orientation calculations.
6. Review real lit images, ordinary movement and affected NPCs as well as silhouette/skinning controls. A reconstruction of old winding is an adversarial control, not a retrospectively captured original before image.

## Pitfalls
- Double-sided rendering can hide incorrect winding while flipping normals on the visible exterior; unshaded silhouette agreement cannot certify lighting.
- Both StandardMaterial and a custom shader can be wrong for the same mesh. Their agreement alone does not vindicate the geometry.
- Do not turn off production SSAO, shadows or normal maps, or increase fill strength, merely to conceal this cause.
- Tone mapping can change an emissive diagnostic mask's channels substantially. Validate mask population and consider channel differences instead of an overly strict absolute channel threshold.
- A geometry-preserving orientation correction does not resolve separate pose gaps, material quality, contacts or animation defects.

## Verification
1. Outward-normal and engine-front-face checks pass on the actual generated surfaces.
2. All non-index vertex attributes and pose data are preserved when the intended correction is winding-only.
3. Real lit captures show the expected response without production effect/lighting changes.
4. Relevant rendering, skinning, movement and regression gates pass; remaining visual defects and fixture limitations stay explicit.