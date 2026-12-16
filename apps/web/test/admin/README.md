# Merchant accessibility coverage

The browser tests render the built merchant routes in Chromium with the pinned Polaris snapshot and synthetic Shopify responses. Home covers tabbing to the customer test checkbox, completing it with Space, and returning focus to the guide toggle when the completed guide collapses. Products covers opening the Free confirmation with Enter, reaching its actions by keyboard, and returning focus to the opener on Escape. That test uses the real Polaris fallback dialog. The axe scans include German Home and Dutch Products and editor views at 390 CSS pixels.

## Text contrast and Shopify host limits

The axe helper fails on violations at every impact level in the app document and its open shadow roots. The sole exemption is `page-has-heading-one` because Shopify supplies the title bar outside the app frame. Axe results marked `incomplete` require human review.

- Axe measured Home’s guide heading, subdued progress text and open step text inside Polaris shadow roots. It marked the primary test action incomplete because of its gradient background (`bgGradient`).
- Axe measured Products text in several cells, including status badges. It marked some text in or around the selected row incomplete, reporting gradient or overlapping backgrounds and single-character text (`bgGradient`, `bgOverlap`, `shortTextContent`).
- Axe found the Free dialog’s heading, body and action text but marked their contrast incomplete because of overlapping backgrounds (`bgOverlap`). The scan still checks the dialog’s exposed role, name and controls.

The App Bridge stub leaves Shopify-owned navigation, title bar, save bar and hosted modal behavior outside these assertions. Changing Chromium’s `prefers-color-scheme` to dark left the German Home fixture’s Polaris color scheme light, so that scan provides light-theme evidence.

Live Shopify checks still needed are keyboard and screen-reader navigation between the host and app, including opening and dismissing hosted dialogs, and text and focus-indicator contrast in the actual host themes. At phone width, review the Home primary action and selected Products cells, including after scrolling the table, and the Free confirmation text and actions in both themes.
