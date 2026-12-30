# ADR 0004: Zero-React GPU-Rendered Blood Studio via `pkg/ui` + `pkg/ui/web`

- **Status:** Accepted
- **Date:** 2026-12-26

## Context

Bloodhouse Studio requires a native-feel SQL Studio (SQL editor, saved query tree, virtualized result grid, endpoint/MCP inspector) written exclusively in Blood without React, Vue, or any JS UI framework, rendering directly via WebGPU/WebGL2.

## Decision

Author all Studio UI state, layout, keyboard/pointer handling, SQL syntax highlighting (`pkg/syntax` `Lang.Sql`), and virtualized grid logic in `apps/studio_ui` implementing Blood's `ui.App<Msg>`.
- Compile `apps/studio_web` to `wasm32-unknown-unknown` using Blood's `pkg/ui/web` (`ui.web.Surface<Msg>`), emitting flat GPU draw-list buffers (`QuadInst`, `TriInst`, `GlyphInst`, `StrokeInst`, `ClipRect`, `A11yNode`).
- Keep the browser host layer (`apps/studio_web/host/`) strictly limited to a minimal WebGPU/WebGL2 canvas bootstrap (~150 lines) that uploads GPU buffers, draws WGSL/GLSL shaders, and forwards browser pointer/keyboard/fetch events into WASM exports. Track this host glue in `.project/convert-to-blood.md`.
- Reuse `apps/studio_ui` unchanged for optional native desktop builds (`apps/studio_desktop` via `pkg/ui/app`).

## Alternatives Considered

1. **React / Solid / Svelte web frontend:** Rejected by project requirement for 100% Blood, native-feel GPU rendering.
2. **Custom DOM manipulation from WASM:** Rejected because DOM layout defeats GPU-native performance and duplicates Blood's built-in `pkg/ui` layout and `ui.web` draw-list engine.

## Consequences

- One Blood UI codebase targets both browser WebGPU/WebGL2 and native desktop Metal/Vulkan.
- Zero JS framework dependencies, zero virtual DOM overhead.
- Minimal browser WebGPU/WebGL2 host glue stays cleanly isolated behind `ui.web.Surface<Msg>`'s ABI.
