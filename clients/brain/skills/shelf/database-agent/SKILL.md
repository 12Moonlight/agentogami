---
name: database-agent
description: Use when the agent answers from the client's database: orders, bookings, balances, stock, or a team's open questions over tables.
---
# An agent over a database

## What tends to work

The client's login decides what any query can reach, so its reach is worth knowing early. A look at the database shows
tables, keys and row counts, not rows.

Fixed named queries suit the answers people rely on daily and a customer's own records. A fixed query helps only as far
as its filters follow the questions people ask, in their words.

For a team agent whose questions nobody can list in advance, free SQL over approved tables and columns fits better. The
columns an approved list leaves out are worth a look: a column the questions need is worth keeping in.

A number the agent gives is worth checking against the rows its query returned, in the transcript of a try.

## What it is built from

- A database connection, with the client's own login stored by the client on its card.
- Named queries: fixed, with typed parameters and a tenant column, which is left out only on a database the client
  marked as theirs alone.
- Free SQL, for a team agent on such a PostgreSQL database: approved tables and columns, at most 100 rows and 30
  seconds a query.
- Documents, for the policies and terms around the figures.

## Where it went wrong

In a parts-catalogue agent the queries could not filter by maker or mounting, the words customers used, so questions
put that way found nothing.

A query returning the count beside the amount once saved a case that wanted both.
