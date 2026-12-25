---
name: insignia-handoff
description: Compact the current conversation into a handoff document for another agent to pick up.
argument-hint: "What will the next session be used for?"
disable-model-invocation: true
---

Write a handoff document with which a fresh agent can continue this work. Save it in the user's temporary folder, not in the repository.

- Tailor it to the arguments, which say what the next session is for.
- State the goal, what is done and proven, what is open, and the exact branch, commit and uncommitted changes.
- Link to issues, PRs, commits and documents instead of repeating them.
- Name the skills the next agent should load.
- Leave out secrets and personal data.
