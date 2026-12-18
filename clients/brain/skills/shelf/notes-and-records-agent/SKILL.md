---
name: notes-and-records-agent
description: Use when a person hands the agent a text or file in the chat and gets a fixed output back: meeting notes, a record from an invoice, a contract check, a sales brief, a rewritten post.
---
# An agent that turns a text into notes or a record

## What tends to work

Such an agent is mostly its instructions: the parts of the output, their order, its length and tone, as the client put
them. A limit stated in numbers (250 words, five points) is measured better by code than estimated by a judge.

The first answer is rarely where these agents slip. Rules slipped on follow-up turns ("shorter", "send it now") in
agents whose first answers passed; a try with a follow-up turn tends to show it.

Tries tend to ask what the brief lists, so a refusal or a misreading beside the main job ships unseen. What the
client's people will ask beyond the brief (a figure beside the main one, one item instead of all, the data pasted among
their words) is where an agent refuses or misreads.

An agent that says plainly what it cannot do ("I have no connection to the helpdesk yet") is right, though a strict
test may fail it.

## What it is built from

- Instructions: the output's parts, order, length and tone, in the client's words.
- A short style example or template, pinned whole as a document.
- Sometimes a small checking tool, for a limit in numbers or a format with one right answer.
- The text or file the person hands in, in the chat.

## Where it went wrong

A content agent kept its facts exact but lost the length and part rules when asked for a change.

Weekly-report agents refused a category total, another threshold and the best week. Their instructions said
"never work out a figure yourself", and their one tool made only the report. The designer's own tries had asked only
for the report, so none of it showed in a try.
