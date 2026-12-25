---
name: insignia-code-review
description: "Review the changes since a fixed point (commit, branch, tag, or merge-base) along two axes: Standards (does the code follow this repo's documented coding standards?) and Spec (does the code match what the originating issue/spec asked for?). Supports proportionate independent review and reports findings by axis. Use when the user wants to review a branch, a PR, work-in-progress changes, or asks to \"review since X\"."
---

# Code review

Review the diff on two questions and report them apart, because good code can build the wrong thing and the right thing can be built badly:

- **Spec**: does it do what was asked?
- **Standards**: does it fit how this repository is written?

The [operating model](../../../docs/delivery/operating-model.md) says how much review a change needs. A small harmless change needs one reader. A change with real risk needs an independent one, who also looks at security.

## Steps

1. **Fix the range.** Use what the user named, or the merge-base with the base branch. Check that it exists and that `git diff <base>...HEAD` is not empty. For unfinished work, include uncommitted and new files.
2. **Find the request**: the assignment or linked issue, then the [specification](../../../docs/architecture/implementation-plan.md) for the affected part. Without either, report "no spec available" and review the standards only.
3. **Read the code around the diff**, not only the diff: the callers, the tests, and what happens when a step fails or runs twice.
4. **Check every finding** against the code before you report it. Leave out what a tool already enforces.

## Spec

- Something asked for is missing or half done.
- Something was added that nobody asked for.
- It looks done but behaves differently. Quote the sentence it breaks.

In this project, look hardest at: a purchase or price without a server check, a retry that can repeat a write, data of another shop or an ended installation, a migration that breaks the running release, private data in logs or commits, and an unclear answer treated as success.

## Standards

A documented rule of this repository can be broken; that is a violation. The rest is judgement, so call it that:

- A name that hides what the thing does.
- The same logic twice in the change, or the same condition repeated in several places.
- One change scattered over many files, or one file changed for unrelated reasons.
- An abstraction, option or fallback that nothing needs yet.
- A layer that only passes the call on.
- A plain string or number where the domain has a type; values that always travel together.
- Code that reaches deep into another module's data.

## Report

Use the headings **Spec** and **Standards**, the worst finding first. For each: file and line, what goes wrong and in which situation, and the smallest fix. End with the number per heading, the worst of each, and what you did not check.

An independent reviewer gets the diff command, the request and the standards, but not your conclusions.
