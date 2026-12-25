---
name: insignia-writing-for-agents
description: Writing documents for agents. Use when creating or editing skills, or modifying AGENTS.md or CLAUDE.md.
---

# Writing for agents

For any document that an agent reads: a skill, `AGENTS.md`, or a document it links to. The aim is that every run follows the same process.

## What to keep

- **One place per fact.** Link to the owner instead of repeating it. Current status lives in [state](../../../docs/delivery/state.md), workflow in the [operating model](../../../docs/delivery/operating-model.md), requirements in the [specification](../../../docs/architecture/implementation-plan.md).
- **Write what cannot be looked up**: the unwritten rule, the reason for a choice, the trap that no error message explains. Scripts, folder listings and options are in the repository and go stale in a document.
- **Delete what changes nothing.** Ask of each sentence: would the agent act differently without it? If not, remove the whole sentence. "Be thorough" does nothing.
- **No diary.** Write what is true now, in the present tense. Git keeps what was. Keep a date or issue only when the reader needs it to decide something.
- **Check it against the code** before you keep it. A wrong instruction is worse than none.

## How to arrange it

An agent needs three kinds of text, from most to least immediate: the steps, the facts for those steps, and facts that only some tasks need. Put the first two in the document. Put the third in its own file behind a link.

- Keep a rule, its reason and its exception together under one heading.
- A document can be too long even when every line is true: attention thins. Split off a part that only some tasks need.
- Split a sequence only when seeing the later steps makes the agent rush the current one.

## Links decide what gets read

An agent reads a linked document only when the text around the link gives it a reason. Say what is there and when to open it: "Before changing a lock, read …" works, "see also …" does not. If something essential is often missed, first improve that sentence, and move the content in only if that fails.

A line in `AGENTS.md` and the `description` of a skill are links that load in every session, so each word costs every time. Name each situation once, without synonyms, the most telling word first.

## Steps

End each step with a condition that can be checked: "every changed table has an erasure rule", not "consider erasure". A vague end invites stopping early. Asking for *every* item gets more work done than asking for a list.

## Wording

- **Say what to do.** "Write one-line comments" works better than "don't write long comments", because a ban puts the banned thing in mind. Keep a ban for a hard limit, and add what to do instead.
- **Use a known word for a repeated idea.** *Red*, *seam* or *idempotent* carry a whole behaviour. Use the same word everywhere, and don't invent one when an existing word fits.
- Plain words, short sentences, the point first. People read these documents too.

## Skills

- **The agent may start it**: write a `description` with what it does and when to use it. It loads in every session, so it must be worth that. Other skills can also refer to it.
- **Only a person starts it**: set `disable-model-invocation: true`. The description is then one line for people, and costs nothing until used, but somebody has to remember it exists.
- Make a separate skill only for a situation that must trigger by itself. Otherwise add a file to an existing one.
- Keep the folder name, `name` and `agents/openai.yaml` in step; other agents load a skill by them. Add a new skill to the [table](../PROJECT-ADAPTATIONS.md) and link it in `.claude/skills`.

## Before you finish

Follow the document once as if you knew nothing: is the first action clear, does every link work, is anything said twice? Run `corepack pnpm check:source`; it checks links and command targets.
