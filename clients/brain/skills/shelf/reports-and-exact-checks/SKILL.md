---
name: reports-and-exact-checks
description: Use when the agent counts, totals, matches or checks rows from files the client exports (CSV, spreadsheets), or when an exact rule, calculation or format belongs in code.
---
# Reports and exact checks

## What tends to work

Code holds what has one right answer: counts, sums, exclusions, batches, date windows, formats, length limits, a fixed
footer. Words hold what needs judgement: tone, explanation, what to ask. Arithmetic is where these agents slip, so the
figures belong in a small tool the agent copies from. In side-by-side builds, the hand-built agents' tools for the
arithmetic and the checks were their main advantage over rules kept in words.

A tool holds up better when it returns figures already formatted, names what it refuses, and is tried on the client's
own file at real size rather than rows made up. A general calculation beside the exact ones (sum, difference,
percentage) spares the agent from refusing a plain sum. A limit in numbers (250 words) is checked better by code than
by a judge. A case for each rule the client stated pays here.

## What it is built from

- A designed tool: one pure function, standard library only, run in the platform's sandbox on its arguments alone,
  with no network or key.
- The client's file by reference: a tool argument that takes a file gets the file's text from the platform by its
  name, so the agent names the file instead of copying it.
- The code sandbox, for a staff agent whose questions go beyond what a fixed tool answers.

## Where it went wrong

Agents whose tool took the CSV as text retyped it into every call: 20 seconds a reply against 8 for one that read the
file, at twice the cost. One whose tool had no general calculation refused to add three numbers.

A weekly report tool read a header it guessed, while the export named the column differently. A try on the client's
own file at real size tends to catch that; tolerant headers, naming the one found, hold up better.
