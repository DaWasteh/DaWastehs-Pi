---
name: "author-quiet-periodic-pbr-textures"
description: "Author quiet low-frequency periodic terrain PBR maps (such as snow or uniform ground) with wrap-seam and import checks. Do not use for hero props, expressive/stylized materials, UI art, baked lighting, or final scene visual sign-off."
version: 3
created: "2026-10-02"
updated: "2026-12-25"
skill-governor-tier: auto
skill-governor-risk: low
---
## When to Use
Use only when generating quiet, low-feature repeating background or terrain PBR maps (such as snowfields or uniform ground) where visible tiling must stay suppressed. Explicit task requirements and repository conventions override these defaults; never apply low-contrast flattening to hero props, architectural surfaces, stylized art, or UI assets. This is component texture validation, not final in-game visual acceptance.

## Procedure
1. Define physical tile size, sRGB albedo mean/range/contrast limits and linear tangent-space normal convention before generation.
2. Use integer-frequency analytic periodic harmonics (including periodic phase warps) for broad and fine structure; avoid unique dark marks or baked lighting when the texture must stay quiet over large terrain.
3. Compute height derivatives with wrapped central differences and physical texel spacing, normalize tangent normals and encode to 8-bit; quantify decoded unit error.
4. Verify byte-identical regeneration, source-field equality at continuous wrap boundaries, and that first/last texel differences are ordinary one-texel steps rather than requiring duplicated border pixels.
5. Provide an offline generator with read-only --check for pixels/hashes/manifest and a CC0 provenance entry for original artwork; preserve filled-in import UIDs/paths instead of overwriting existing sidecars.
6. Import in a separately cached project and probe actual loaded texture dimensions, mipmaps, decompressed albedo statistics and normal lengths; reject zero-exit logs containing engine/script diagnostics.
7. Inspect full maps and a 3x3 contact sheet; hand off actual in-game camera comparisons separately through the scene owner.

## Pitfalls
- A mean over all RGB channels can conceal a strong hue; report per-channel means and low-frequency contrast as well.
- Non-wrapped derivatives can introduce a normal seam even when the albedo tiles.
- Do not create false before/after evidence by capturing during partial peer autoload edits; preserve rejected images/logs and wait for a parse-clean snapshot.
- A quiet albedo and valid normal are not proof of correct lighting, terrain tile scale or final optical approval.

## Verification
1. Generator --check matches stored pixels, file hashes and QA manifest without writes.
2. Albedo brightness/contrast and encoded normal error meet declared limits; wrap steps stay within ordinary neighboring-texel variation.
3. Independent editor/import and ResourceLoader probe exit 0 with no diagnostics; mipmaps/dimensions agree.
4. Final scene integration and visual approval are explicitly identified as separate gates.