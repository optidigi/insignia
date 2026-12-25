---
name: insignia-ui-delivery
description: Build or substantially refine Insignia merchant screens and flows with source-grounded states, rendered correction passes, and independent review. Use for new screens or changes spanning layout, copy, and interaction; keep small isolated edits proportionate.
---

# Insignia UI delivery

For new screens and larger changes. Keep the scope and design direction the user chose. A small fix needs only the steps it touches.

## 1. Decide before coding

1. **Read** the affected part of the [specification](../../../docs/architecture/implementation-plan.md), the [UI state rules](../../../docs/delivery/operating-model.md#ui-state-and-effects), the [UI reference](../../../.agents/skills/PROJECT-UI.md) and the closest existing screen. Shopify's documentation decides how native components work, in the version this repository pins.
2. **Look at the reference itself**, rendered and at a readable size, not only its name or description. Write down which details you follow: hierarchy, density, labels, how a value and its chart relate, progress, and what opens where.
3. **List the facts and states**: loading, empty, first use, no access, failure, recovery, very long text. For each fact: where it comes from, over which period, and what the merchant does next. Keep facts apart that can differ: a published product, a theme that is switched on and a finished task are three things.

Start when the hierarchy, the destination of each action and the states are concrete.

## 2. Build

- Use the real components with sample data in the [examples](../../README.md#run-the-examples). Keep notes about the example out of the text that merchants see.
- Each prominent action says truthfully what it does and where it goes. Don't give the same destination several buttons on one screen. An overview summarizes; the owning page holds the details.
- **Show no number without a complete source.** A page of records is not a total, and a sorted first page can miss items. Name the period. Put a definition in contextual help and leave out sentences about how the data is limited.
- Work that is waiting stays findable on its own. Dismissing a guide does not finish its tasks and must not hide a failure.
- Before adding a section, image or statistic, name the question it answers for the merchant. An emptier page is better than filler.
- After an action, status text replaces the instruction.

## 3. Look at the result

Render it at 1440, 390 and 320 pixels in every state it affects, and look at the images. Types and tests do not see these:

| Look for | Because |
| --- | --- |
| Actions and icons that are missing | A slot or glyph can be valid and still render nothing |
| Gaps, alignment, text inside its box | Native controls ignore some outer styles |
| What moved on a phone | Polaris can move an action into an overflow menu |
| Focus after something disappears | The element that had it is gone; move it to a visible one |
| Old facts after returning to the page | A plan or theme can have changed; an older answer must not replace a newer one |
| Long names and translated text | Use realistic content, not notes about the test |

Use only supported ways to style a native component, never its private shadow parts.

## 4. Have it reviewed

For larger work, ask an independent reviewer for two things: do the facts and states match the source, and does the picture match the reference? Give them the images of both. Checking that all parts are present does not show that the requested design was followed.

Fix what matters, render again, and try the changed links, keyboard, dismissing and recovery. Repeat a check only when something relevant changed.

## 5. Report

Show the changed screens first. Say separately what is built, what is simulated, what was seen in a real Shopify admin, what the owner said and what is deployed. The owner liking one screen does not make its layout a rule for others.
