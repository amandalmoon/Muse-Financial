// P2-3 frozen research layer boundary (client).
//
// The institute / intelligence / agent / empirical screens were frozen
// on 2026-12-17 (records preserved, archive-level entry only). This
// module is the single entry point the core may import, and the core
// loads it lazily on first open so frozen code never weighs on first
// paint. Core code must not import the layer's internal files
// directly; scripts/check.mjs enforces that direction.
export { InstituteView } from "./institute";
