# Artwork that a customer adds after ordering

A buyer can order without artwork when the merchant allows it. They add it later on `/artwork-upload`, which shows the artwork-only [Designer](../../frontend/designer/README.md). The buyer gets the link by email ([sender, setting and delivery](../../deployment/customer-artwork-email/README.md)), or from the merchant, who copies it from the order with **Copy customer upload link**. Both work with the same rules; the copied link also works before payment.

Specification: [§15](../specification.md#15-product-setup-orders-and-settings).

## Until when the customer can change it

A customer can fill an empty place, and change that artwork until the store takes it. After that, replacing it is up to the merchant. The turn also ends when the merchant replaces the file, production is locked or the order is cancelled. A customer's change based on an outdated version is refused. Customers stop at artwork version 500, so that the merchant always has versions left.

**The store takes a file** (`customer_artwork_submissions.taken_at`) when it gets the link of the customer's current file: an original download, alone or for the ZIP, or the image for a production sheet.

- The request names the place it is for, `place=<groupIndex>:<placementId>`, and takes that place only. A sheet also sends `sheet=1`. A file used on several places is asked for once for each.
- It is refused with 409 when the file is no longer the current one there, and the page then reads the order again.
- A download from the history sends `history=1` and is never refused. If that file is the current one, it is taken too.
- Looking at a preview in the order page takes nothing.
- A request without `place` or `history`, from a page that was open since before these existed, gets no file that the customer changed, and otherwise counts as taking.
- Taking a file and a customer's change lock the same order row, so one of them is always first.

## The link

- `POST /api/admin/purchases/:purchaseId/artwork-link` needs permission to read orders and to read and upload artwork. The browser sends one request UUID and keeps it after an unclear answer, so a retry gives the same link.
- The secret is only in the URL's fragment (`#capability=`), which is not sent to a server. The page removes it from the address at once, keeps it in `sessionStorage` so that a refresh of the same tab works, and sends it in the `Authorization` header to `POST /api/customer-artwork/v1`. The database holds only its hash.
- It is bound to one shop, installation, order and request, and to the restore epoch. It ends with the design's original retention date, as do the upload and its previews. Uninstalling, revoking it or erasing the order's design ends it earlier.
- Restoring a backup removes its links and notices and raises the epoch, so old links stay dead and old email is not sent again.

## What the customer sees

The page shows the order as it was accepted: only the variants, methods, sizes and positions that were bought, with the photos of that published version. It never uses the merchant's current draft.

It does not show originals, artwork that the store added, the customer's email address, prices or store identifiers. The zero prices in its configuration only satisfy the Designer's schema. Nothing on the page can change quantities, prices or a cart.

A missing photo or physical print size does not stop an upload; missing print geometry does. An upload counts as done only after the file passed the inspection and was attached to the order.
