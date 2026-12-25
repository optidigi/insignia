# Public legacy product fixtures

Three customizable Superfunny products for the local examples, read from the public storefront on 20 October 2026. They hold no customer data, orders or credentials. The photos belong to others; being here gives no claim or license.

| Product | Public page | Variant | Color |
| --- | --- | --- | --- |
| Hoodie | https://superfunny.nl/products/ontwerp-je-eigen-superfunny-hoodie | 56991766053248 | Zwart |
| Polo | https://superfunny.nl/products/ontwerp-je-eigen-superfunny-polo | 56992114442624 | Blauw |
| T-shirt | https://superfunny.nl/products/ontwerp-je-eigen-superfunny-t-shirt | 56980145176960 | Zwart |

`../../legacy-catalog.json` holds each product with its sizes, prices, `methods`, `placements` and the public request it came from (`configUrl`). Shop settings, fee products and translations are left out. The polo is blue because the black one had a blue back photo.

- **`*.jpg`** are the original photos, byte for byte, with source URL, size and SHA-256 in the JSON. Downloading one again can need a new signed URL.
- **`*-preview.jpg`** are the same photos, uncropped, at most 1200 by 1200 pixels (Sharp 0.35.5, JPEG quality 85). Use these in the browser, with `previewWidth` and `previewHeight`.

## Geometry

`placements[].geometryByViewId[viewId]` is the original value; `null` means that the placement isn't in that view. `views[].placements` holds the same values per view.

- `centerXPercent` and `centerYPercent` are the **centre** of the area, not its corner, in percent of the whole photo.
- `maxWidthPercent` and `maxHeightPercent` are its full size.
- The `scaleFactor` of a step multiplies both. The artwork is then fitted inside, keeping its shape.

For the current format, divide the percentages by 100 and use `scaleFactor` for both width and height. Don't crop photos or replace these areas. `calibrationPxPerCm` is old public data, not a measured garment.
