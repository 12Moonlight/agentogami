---
name: scheduled-and-triggered-work
description: Use when the client wants work to run later, on a schedule, when another system sends an event, or as a long job.
---
# Scheduled and triggered work

## What tends to work

Schedules are for internal agents: a person asks the live agent for one and approves it on a card, and each scheduled
request runs by itself after that, on Go live, the appliance and the export alike.

A design that leans on a long task is often better as a schedule or as work staff start, since an agent with tasks
cannot go live.

Work started by another system (a new invoice, a form row) is a webhook the client's staff add on a live internal
agent; the build carries nothing for it.

## What it is built from

- Schedules: approved by a person on a card, internal agents only.
- Webhooks: added by the client's staff on a live internal agent, under Advanced, Webhooks.
- Tasks: long work with its own workspace; an agent with tasks cannot go live.
- The email part, for bringing a result to people: plain text from the client's own account, each email approved by
  staff.
- A designed tool for the figures a recurring report repeats every time.

## Where it went wrong

One client wanted a weekly report "to happen by itself", and the agent could write it while delivery stayed the open
part. A scheduled report still needs a way to reach people, and that way is worth settling with the client while the
agent is designed.
