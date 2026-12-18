---
name: customer-chat-agent
description: Use when the agent talks to the client's own customers on a chat page: support, a shop's products and orders, returns, and passing a conversation to staff.
---
# An agent for the client's customers

## What tends to work

Who is signed in decides what a visitor sees. A visitor who is not signed in to the shop is asked to sign in instead of
seeing an order, so on a site that does not sign customers in, the agent is about products and policies. Memory works
the same way: anonymous website visitors get none, so on most customer chat pages it does nothing unless the client's
site signs visitors in.

Staff answer outside the chat, so a way to reach the team beats a promise. What sends a case to a person is the
client's call; their words in the instructions make it testable. A customer agent that answers only what was asked,
shortest answer first, reads better.

## What it is built from

- Documents: policies, prices, product sheets.
- The shop connector (WooCommerce): product search, a signed-in customer's own orders and account, a customer list for
  staff only, and one write, an order's status, which waits for the client's staff each time. One shop per server.
- Hand-off: the conversation waits on a card in the staff's Inbox until staff take or close it. Meanwhile the chat page
  asks the visitor for an email or phone number.
- Go live: a web chat page and a website snippet.

## Where it went wrong

In one shop the orders lived in custom tables the connector cannot read; a login to the shop's database with named
queries was the other route.

Refunds, carriers and delivery dates are outside the connector, so what the agent says about them comes from the
client's policy documents or a hand-off. Instructions that mention passing to a colleague, in an agent without
hand-off, promise someone who does not come, as another chat product learned.
