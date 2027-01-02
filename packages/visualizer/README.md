# @insignia/visualizer

This package owns the pure `m5-geometry-v1` geometry (`geometry.ts`) and the printed size (`fit.ts`). Both run in the browser and on the server. The browser renderer is in [@insignia/ui-visualizer](../../frontend/visualizer/README.md).

## Published configuration

The published configuration (`m2-published-config-v1`) has stable placement and allowed-step IDs but no geometry. `packages/database` stores the sidecar with each published revision, and calls `validateGeometry()` and `validateGeometryBridge(sidecar, publishedConfig)` before publication. The bridge requires matching placement IDs and geometry for every allowed step.

Each view owns a default image revision and optional variant/color image revisions. Image dimensions are intrinsic pixels; placement rectangles are normalized image coordinates. A placement can override its normalized rectangle for a variant. Step width/height are fractions of the placement's maximum rectangle, then raster artwork aspect ratio is contained within that step. Optional `physicalMm` comes from the merchant's measurement. The Designer and the production sheet calculate the printed size from it (`fit.ts`); without it, no size is shown. Invalid rectangles are rejected, including extents outside the image. A view without an image, a missing selected placement, and a valid empty placement list project to distinct scene states.

No image URL is saved in the geometry sidecar. `projectScene(state, viewport, imageUrls)` adds transient safe preview URLs to the render scene; a missing URL yields a renderer fallback. Preview raster URLs must refer to safe derivatives, not original artwork. The renderer accepts HTTPS, blob, and PNG/JPEG/WebP data URLs; it never accepts inline SVG markup.
