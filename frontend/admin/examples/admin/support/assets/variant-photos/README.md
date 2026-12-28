# Local variant-photo fixtures

Twelve unmodified garment photographs. The navy front and back are the same files as in [order-demo](../order-demo/README.md), which names their source.

The local editor scenarios synthesize colour/size and Colour + Fit assignments; they do not import store inventory, assert different fit photography or change Shopify media. Larger palettes use explicit missing-image states rather than tinting these photos.

The loopback preview serves the exact filenames through its existing reserved HTTPS demo origin and service worker. No production renderer URL restrictions are relaxed.
