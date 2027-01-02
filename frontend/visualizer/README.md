# @insignia/ui-visualizer

The browser renderer for the geometry in [@insignia/visualizer](../../packages/visualizer/README.md), which it re-exports. `renderer.ts` imports Konva only inside `createVisualizer()`.

## Owner-state flow

The application owns `EditorState`, calls `projectScene()` and `visualizer.update()`, and handles `onCommand` in its own validated reducer. `baseVersion` rejects stale commands. Canvas drag/resize emits a normalized `set-placement-rect` command; selection emits `select-placement`. Controls use the same command reducer for view, variant, placement, and step. Konva node positions are restored from the latest scene after each event. `resize()` derives the new fit from the last owner scene rather than accumulating transformed node positions.

Test with `corepack pnpm --filter @insignia/ui-visualizer test`.
