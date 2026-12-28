# Project skills and references

Skills live in `.agents/skills` and `frontend/skills`, start with `insignia-` so they don't clash with your own, and are linked into `.claude/skills`. Load only what the task needs. A skill gives a technique; the [operating model](../../docs/delivery/operating-model.md) decides priorities, workflow and permissions.

| Task | Skill |
| --- | --- |
| Find the cause of a bug or slowdown | [insignia-diagnosing-bugs](insignia-diagnosing-bugs/SKILL.md) |
| Build or change behaviour, write tests | [insignia-tdd](insignia-tdd/SKILL.md) |
| Review a change | [insignia-code-review](insignia-code-review/SKILL.md) |
| Edit documents, skills or `AGENTS.md` | [insignia-writing-for-agents](insignia-writing-for-agents/SKILL.md) |
| Build or redesign a screen | [insignia-ui-delivery](../../frontend/skills/insignia-ui-delivery/SKILL.md) |
| Translate or review text | [insignia-translation-review](../../frontend/skills/insignia-translation-review/SKILL.md) |
| Hand this session over to a new agent (only a person starts it) | [insignia-handoff](insignia-handoff/SKILL.md) |

| You touch | Read |
| --- | --- |
| Setup, commands | [README](../../README.md) |
| Screens, the Designer, the theme, browser tests | [UI reference](PROJECT-UI.md) |
| Quotes, publishing, workers, API errors | [Runtime reference](PROJECT-RUNTIME.md) |
| CI, test setup, releases | [Qualification reference](PROJECT-QUALIFICATION.md) |

Some skills are adapted from Matt Pocock's MIT-licensed skills (commit `c55ee46073ed923f86ce59a5eb3b6d895095d1b7`, [license](LICENSE.mattpocock)).
