---
name: "visual-design-golden-rules"
description: "Craft polished visual, UI, CSS, desktop GUI (Qt/WPF/Flet), game-HUD, and Grafik/Gestaltung design: hierarchy, palette, typography, contrast, and motion. Do not use for backend-only, CLI-only, or non-visual tasks."
version: 1
updated: "2026-12-25"
skill-governor-tier: auto
skill-governor-risk: low
---
## When to Use
Use when creating, styling, or refining web pages/apps, CSS/themes, desktop GUIs (Qt/PyQt6, WPF, Flet, Tkinter, Tauri), dashboards, 2D/3D game HUDs/menus, or procedural visual presentation. Explicit task requirements, existing repository design tokens/themes, and user acceptance criteria override these defaults. Do not use for backend-only, CLI-only, build/CI, or narrow logic bugfixes where visual changes are out of scope.

## Procedure
1. **Commit to a coherent aesthetic direction & semantic palette**: Match the domain (precision dark telemetry/HUD, editorial/content web, warm craft, crisp desktop tool, diegetic/arcade game UI). Define semantic tokens/variables for layered surfaces (canvas background, elevated card/panel, interactive control, subtle border/hairline), text hierarchy (primary, secondary/muted), and one primary plus one functional accent rather than raw browser/toolkit defaults or generic purple-on-white clichés.
2. **Establish typographic hierarchy & breathing room**: Pair clear heading/display scale with comfortable body line-height and measure (`60–75ch` for prose) and `tabular-nums` / monospace alignment for live numbers, tables, timers, and telemetry. Use consistent spacing tokens, clean alignment grids, and clear primary focal points; avoid cramped 1–2px padding, orphan controls, or wall-of-boxes clutter.
3. **Guarantee contrast & complete interactive states**: Maintain readable contrast across dark and light modes—including inside dropdowns/combo popups, badges, pills, tooltips, placeholders, and muted/disabled states. Implement explicit `hover`, `focus-visible`, `active`, `selected`, `disabled`, and empty/loading states, plus restrained, purposeful transitions (`transform`/`opacity`, honoring `prefers-reduced-motion`).
4. **Craft desktop, canvas & game visuals cleanly**: On desktop GUIs (Qt/WPF/Flet/Tk) and 2D/3D canvases, use DPI-aware device-independent layout without unintended scrollbars or clipped labels, anti-aliased custom/vector drawing (or crisp integer pixel scaling for pixel art), distinct foreground/midground/background value separation, and calm live chart/list updates without layout jitter or strobing redraws.
5. **Respect repository scope & existing themes**: When extending an existing themed application, inherit and elevate its established palette/tokens cleanly. Achieve visual quality with native CSS/platform capabilities and already-installed libraries; do not add unrequested UI frameworks or restyle unrelated screens.

## Pitfalls
- Shipping unstyled browser-default `<button>`/`<select>`/`<input>` controls or raw default Qt/Tk gray dialogs when a user-facing UI was requested.
- Low-contrast text inside open `<select>`/combo dropdowns, dark-mode badges, or translucent overlays.
- Fixed pixel widths/heights that clip translated labels, wrap toolbars awkwardly on resize, or break at 125%–200% DPI scaling.
- Decorative clutter, gratuitous animations, or rainbow accent colors that compete with the primary content or live data.

## Verification
1. Render or launch the changed view/page and visually inspect real output (or screenshots/computed styles when available) across affected viewport sizes and active dark/light themes.
2. Check open dropdowns, modals, tooltips, keyboard `focus-visible` states, and long/edge-case labels for contrast, alignment, and zero clipping or unexpected overflow.
3. Run the repository's targeted build, lint, or UI smoke check for the modified component if one exists; do not require unrelated checks for a localized visual refinement.
