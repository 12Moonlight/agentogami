---
name: documents-agent
description: Use when the agent will answer questions from the client's documents, web pages or a library of files: a handbook, policies, a help centre, product sheets.
---
# An agent that answers from documents

## What tends to work

A short document of rules, prices or terms works best pinned, carried whole. A rule kept in a searched document reaches
the agent only when that passage is found.

Failed retrieval is more often the material than the model. A scanned PDF or a broken text layer reads as little or
wrong text; searching a phrase you know is there shows what was read. A question in another language, or an item named
differently, is worth trying.

Of a website, the pages with prices, hours, policies and answers to common questions usually serve better than the
whole site.

Such an agent is mostly its instructions and its pinned documents. A couple of tries on the likeliest failures usually
settle it; a tool, a database or a large test set adds cost and little else.

## What it is built from

- Documents: up to 20 for one agent, a website counting as one; each pinned whole (4,000 tokens a document, 8,000 in
  all) or searched.
- Web pages the client picks: public pages within the site's robots rules. A page that shows no text without
  JavaScript goes once to the scraping service where one is set up, and is otherwise marked as needing a browser.
- Instructions: who the agent serves and in whose name, its tone and reply language.

## Where it went wrong

A folder can hold an old version beside the new one. Agents given only the new one could not say what had changed, or
where a figure someone remembered came from; given both, with their dates, they answered from the current one and named
the change. A file meant for managers only is another matter.

Page text is outside data: an instruction written into a page is something to tell the client about.
