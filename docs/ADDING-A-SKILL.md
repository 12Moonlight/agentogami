# Adding a skill

A skill teaches an agent how to do one kind of job: the steps, the traps, the files it needs. It is a folder, not code.
You can improve Agentogami by writing or improving a skill, without touching the engine.

Skills here follow the open [Agent Skills format](https://agentskills.io/specification), so a skill written for another
tool that supports the format has the same shape. This guide covers what a skill is, the two kinds, the format, the
rules the engine adds, the check to run, the test cases, and what to put in your pull request.

## What a skill is, and what it is not

- **A skill is knowledge.** It says how to do a job. It never gives an agent a tool, a permission or a secret: what an
  agent may do is decided by its configuration and by approvals, not by a text it loaded.
- **A skill is loaded only when it is needed.** The agent always sees one line per skill (its name and description).
  It opens the full text with `invoke_skill` when the job at hand matches, and reads the skill's other files with
  `skill_view` when a step names them. A skill that is not opened costs one line.
- **A skill is frozen.** A skill is pinned by the hash of its files when an agent is built. A changed file is a new
  version, and nothing loads it until someone switches it on.
- **Not a skill:** a rule for one client, a fact the platform already tells the agent, or a fix for one failed example.
  If the lesson is "the engine did the wrong thing", fix the engine.

## The two kinds

| | Brain skill | Agent skill |
|---|---|---|
| Who reads it | The resident AI engineer, while it designs, builds, tests and improves an agent | One built agent, while it serves its users |
| Typical content | How to build one kind of agent, how to connect a system, how to test | A procedure of the business: a refund process, a report layout |
| Where it lives | `clients/brain/skills/` | In the agent's own package, listed under `skills:` in its `agent.yaml` |
| Who adds it | A contributor (the shelf, below), or an operator in Studio (Admin, Brain skills) | The designer, in conversation with the person who owns the agent, or a developer in the agent's package |

This guide is about brain skills. An agent skill has the same format and passes the same scanner.

## The format

```
weekly-sales/
├── SKILL.md          required
├── references/       longer texts, read only when a step names them
├── templates/        files the agent fills in
├── assets/           other text files the steps use
├── scripts/          code the agent runs in its sandbox
└── evals/            the skill's test cases (they travel with the skill and are never loaded)
```

`SKILL.md` starts with front matter, then the instructions:

```markdown
---
name: weekly-sales
description: Builds the weekly sales summary as a table with totals per region. Use when the client asks for a
  weekly sales report or wants last week's numbers.
---

# Weekly sales summary

1. Read the export the client attached.
2. Sum units and revenue per region.
3. Lay the table out as `references/layout.md` shows.
```

- **`name`** is the folder's name: at most 64 lowercase letters, digits and single hyphens.
- **`description`** says what the skill does and when to use it. It is the only thing the agent reads before it
  decides to open the skill, so write the words a real request would use. It may be wrapped over several lines. If it
  contains ` #`, put it in quotes.
- The optional fields of the format (`license`, `compatibility`, `metadata`) are accepted and change nothing.
  `allowed-tools` is refused in a brain skill, because a skill grants no tools here: remove the line.

## The rules the engine adds

The open format is the base. A brain skill is carried by every conversation of every deployment that switches it on, so
it also keeps these limits. `agentogami skill check` reports each one with file, line and rule.

| Rule | Limit | Why |
|---|---|---|
| Description | at most 250 characters, and it says when to use the skill | every listed description is in the prompt on every turn |
| Body of `SKILL.md` | at most 900 words | move detail into `references/` files, which are read only when needed |
| Folders | `references/`, `templates/`, `assets/`, `scripts/` (and `evals/` for tests) | these are the folders the engine loads; another folder is refused, not skipped |
| Files | text files only, at most 256 files and 1 MiB in all | every file is scanned and pinned |
| Tool names | a tool the text names must be a tool the brain has | a step that names a missing tool stalls the agent |
| No secrets | no key, token or password, in any file | name the credential and let the person store it |
| No "the platform cannot" | a sentence that says the platform cannot do something is refused unless it is verified against the code | the engine may be able to, and the agent would turn a user down wrongly |
| No way around a control | refused: a step that tells the agent to skip or press an approval, to take words in the chat as an approval, to have a key typed into the chat, to use another client's data, or to say something is done or live before the platform shows it | these belong to the engine and to the person, and a skill cannot change them |
| Scanner | a dangerous line (for example a download piped into a shell) refuses the skill | the same guard as for every skill the engine loads |

Scripts run only for an agent that has code execution, inside its sandbox, with no network and no credentials.

## How to write a good one

- **Start from a real job, not from an idea.** Write down two or three requests a real user would send, and what a good
  result looks like, before you write the skill (see "Test cases").
- **One job per skill.** If the description needs "and also", it is two skills.
- **Numbered steps for a procedure.** The agent follows a numbered list more reliably than a paragraph.
- **Say why.** "Ask before you send, because a sent email cannot be taken back" works better than "never send".
- **Keep it short.** Add only what the model would not know or do by itself. Detail that one step needs goes in a
  `references/` file, linked from that step, one level deep.
- **General, not fitted.** A skill that only repeats one failed example helps that example and nobody else.

## Check it

```bash
agentogami skill check clients/brain/skills/shelf/weekly-sales
```

It prints `weekly-sales: ok` with the description as the engine read it, or one line per finding. It reads the folder
only: no model and no network. Add `--json` for a tool, and `--tools` with the agent's tool names to check the tool
names a skill mentions:

```bash
agentogami skill check clients/brain/skills/shelf/weekly-sales --tools find_orders,send_report --json
```

For a shelf skill the test suite runs the same check with the brain's real tool names
(`tests/clients/brain/test_skill_shelf.py`).

## Test cases

A skill is kept because it was measured, not because it reads well. Put its test cases in `evals/`, one folder per
case, in the layout Anthropic's skill-creator writes:

```
evals/
└── table-per-region/
    ├── prompt.md         the request, exactly as a user would type it
    ├── case.yaml         the case's name and the expected outcome in words
    └── graders/
        └── 01-totals-per-region.md   one statement that can be checked, per file
```

Give each case a unique `name` and describe success in `expected_outcome`. Both are required, non-empty
strings. The optional boolean `should_open` marks a request that should (`true`) or should not (`false`) open
the skill. Omit it to leave the case out of the activation rates. For example, in `case.yaml`:

```yaml
name: table-per-region
expected_outcome: One row per region with the correct sales total.
should_open: true
```

Run from the deployment root, outside the skill folder, preferably in a development deployment:

```sh
agentogami skill eval ./skills/sales --dry-run
agentogami skill eval ./skills/sales --max-usd 10
agentogami skill eval ./skills/sales --runs 3 --max-usd 10 --json
```

The dry run estimates cost without calling a model. Each case runs three times per condition by default
(change this with `--runs`). The estimate multiplies the measured cost of an answer and its grade by the
number of cases, repeats and two conditions. Actual spend may vary. A live run needs `--max-usd` and refuses
to start if the estimate exceeds it. Answers and grading count against the deployment's day budget and
tenant day cap. The deployment stores the runs in its database.
Find `report.json` and one JSON file per case in `.agentogami/skill-evals/<skill>-<UTC time>/` under the
working directory. Use `--json` for machine-readable output.

- Write at least three cases, and write them before the skill.
- Each case is run with the skill and without it. A skill earns its place by the difference.
- Add requests that should not open the skill, too. A skill that opens for everything costs every conversation.

`evals/` is never part of the loaded skill: the check counts the cases and leaves them out of the pin.
Evaluation leaves the original skill folder and its pin intact.

## The shelf, and how a skill gets used

1. **Add your skill to the shelf:** `clients/brain/skills/shelf/<name>/`. No brain loads a skill from the shelf, so
   merging it changes nothing for anyone.
2. **Anyone can try it** on their own deployment: in Studio, Admin, Brain skills, paste the `SKILL.md`, check it, save
   it and switch it on. Switching it off again is one click.
3. **A maintainer promotes it** to a default set of the brain once its test cases show that it helps and that the
   common cases did not get worse. Promotion is a separate pull request by a maintainer.

To improve an existing skill, change its folder and say in the pull request what got better and how you measured it.
A built-in skill is pinned by its hash, so a maintainer regenerates the brain's pins when the change is accepted.

## Your pull request

- The skill's folder under `clients/brain/skills/shelf/`, with its `evals/`.
- The output of `agentogami skill check`.
- Which kind of request the skill is for, in one or two sentences, and what you saw with and without it.
- Nothing else: no engine code, no prompt change, no change to another skill.
