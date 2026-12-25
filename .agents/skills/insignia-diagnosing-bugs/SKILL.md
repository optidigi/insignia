---
name: insignia-diagnosing-bugs
description: Diagnosis loop for hard bugs and performance regressions. Use when the user says "diagnose"/"debug this", or reports something broken/throwing/failing/slow.
---

# Diagnosing bugs

You may read code and logs before you can reproduce the bug. Anything that writes to a real store or environment needs the permission in the [operating model](../../../docs/delivery/operating-model.md#effective-resource-scope).

**Redact.** Replace secrets and personal data with `<REDACTED>` in every command, output and capture that you show, and quote only the lines that matter.

## 1. Get a signal that goes red

This is most of the work. You need one command that you have run and that fails on **this** bug, not one nearby. Try in this order:

1. A failing test at the seam that reaches the bug.
2. An HTTP request against a local server, or a command with a fixture.
3. A browser script that checks the screen, console or network.
4. A captured request or event, replayed through the code.
5. A small harness around the one part that fails.
6. The old and the new version with the same input, or `git bisect run`.
7. Random input, when the result is only sometimes wrong.

Then make it quick, precise about the symptom, and stable: fix the time and the randomness, and isolate files and network. When the bug is irregular, raise the rate instead: repeat, run in parallel, add load, widen the race with a delay.

If you cannot get one, say what is missing, ask for it once (access, a redacted capture, or permission to log more) and go on with what you can check. A cause that you did not reproduce stays a hypothesis; say so.

## 2. Make it smaller

Remove input, configuration and steps one at a time and run again, until everything left is needed for the failure. What remains is your regression test.

## 3. Test explanations

State each one so that it can be wrong: "if X is the cause, changing Y makes it go away". Change one thing at a time, and choose the probe that separates two explanations.

- Prefer a debugger or one log line at a boundary to logging everything.
- Give temporary logs one prefix, such as `[DEBUG-a4f2]`, so you can find and remove them.
- For slowness, measure first: timings, a profile or a query plan. Then narrow it down.

## 4. Fix

1. Turn the small case into a test at the seam where the real caller breaks. A test that is too shallow gives false confidence; if no good seam exists, report that as a finding.
2. See it fail, fix the cause, see it pass.
3. Run the original case again, not only the small one.
4. Remove temporary logs and harnesses.
5. Write the cause in the commit and PR.

Project traps are in the [UI](../PROJECT-UI.md), [runtime](../PROJECT-RUNTIME.md) and [qualification](../PROJECT-QUALIFICATION.md) references.
