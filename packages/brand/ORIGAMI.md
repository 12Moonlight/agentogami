# Origami: the idea, the words and the motion

This guide is for designers, writers and contributors. It says how Agentogami uses origami: which pictures are true of the product, which short lines we use, and how things move. Colours and timings come from `tokens.css`. The marks come from `BrandMark.tsx` and `CraneMark.tsx`. Use those. Do not add new colours.

## Contents

1. The idea in three lines
2. True pairings
3. Lines we use
4. Colour roles
5. Motion rules
6. Motion catalogue
7. What we leave out, and why
8. Checklist for a new motion

## 1. The idea in three lines

- An agent starts as one plain sheet: what you told the brain.
- The brain folds it, step by step, and every fold can be read.
- No cuts, no glue: the folded agent is still one sheet, and it flies when you say so.

## 2. True pairings

Use origami only where it says something true about the product. Each row below is true today. If a feature changes, check the row.

| Origami | In Agentogami | What it means |
|---|---|---|
| One uncut sheet | One agent spec | Everything an agent is lives in one spec. Nothing is hidden in other places. |
| Crease pattern | The spec you review | Before the agent runs, you can read its folds: its tools, its limits and its budget. |
| Valley and mountain folds | Read tools and write tools | Two kinds of fold, like the two kinds of tool call. A write is a mountain fold: it is marked, and a policy can ask a person first. |
| The fold sequence | Listen, Design, Test, Check results, Go live | The steps on the agent page are the steps of an origami diagram. Show them in order. |
| No cuts, no glue | One gateway, one dispatch | Every model call goes through one gateway. Every tool call goes through one dispatch. The engine is never cut open for one client. |
| Unfold to inspect | "How it answered" | Any answer can be unfolded into the steps that made it. |
| The sealed fold | Human approval | Some folds hold only when a person presses them shut. The approval is for exactly what was shown. The model can never press its own. |

One pairing from the first concept book is left out: "a thousand cranes = tests". The self-test is a report you read before Go live, not a gate every agent must pass. A thousand cranes before take-off would promise more than the product does.

## 3. Lines we use

| Line | Where |
|---|---|
| Fold an idea into a governed agent. | The main line. README, website, social bios. |
| Fold, don't wire. | Landing page and talks. Against node-graph tools. |
| One sheet. No cuts. No glue. | The architecture page and the engine. |
| Every crease is inspectable. | Traces, audit and security docs. |
| Talk it in. Fold it up. Let it fly. | The three-beat demo and short videos. |

Writing rules:

- The message says what happened in plain words. The fold word goes in a title, a motion or an icon, not in the explanation.
- Errors stay plain: "Blocked, so it did not run. Nothing was changed." Never "Your fold tore."
- No "magic", "effortless" or "just works".
- Never show cutting or gluing as something good.
- No Japanese words as decoration.

## 4. Colour roles

All colours are tokens from `tokens.css`, in light and dark.

| Role | Tokens | Use it for |
|---|---|---|
| Act here | `--primary`, `--primary-text`, `--primary-line`, `--primary-soft` | Buttons, links, the thing a person must do now (the seal). |
| The brain | `--brand-lavender`, `--brand-lavender-deep`, `--ai`, `--ai-text` | Paper facets of the brain's own marks, and anything the brain does on its own. |
| Live | `--brand-turquoise`, `--brand-turquoise-deep`, `--success` | The agent diamond, the crane's head when it flies, "live" and "passed". |
| Wait or limit | `--warning`, `--warning-line` | Budgets, "needs you" in the tab. |
| Went wrong | `--destructive`, `--destructive-line` | One thin line at most (the tear in Flatten). Never a big red area. |
| Paper | `--surface-1`, `--surface-3`, `--border`, `--border-strong` | Plain sheets, envelopes, skeletons. |

Timings: `--dur-fast` 120 ms, `--dur-base` 180 ms, `--dur-slow` 280 ms. Easing: `--ease-out-quart` (most things), `--ease-out-expo` (things that land), `--ease-in-out-cubic` (folds that close or relax).

## 5. Motion rules

1. **Only the AI moves on its own.** The brain's avatar ring, the chat box glow, the thinking mark and live dots may move while the AI works. Nothing else moves unless a person did something first.
2. **Once, after the person acts.** In Studio every origami motion plays one time, right after a click or a result the person asked for. It never loops, and it never replays on a page reload.
3. **One motion per moment.** If two things would move at once, keep the one that carries the meaning.
4. **Motion never blocks.** The result is on screen and usable at the same moment the motion starts. Nobody waits for a crane.
5. **Short.** Each step uses 120, 180 or 280 ms. A motion may chain a few steps, but in Studio the whole thing stays under one second.
6. **Reduced motion is always honoured.** Under `prefers-reduced-motion: reduce` every motion shows its end state at once. The end state must make sense alone.
7. **Scenes stay outside Studio.** Big scenes (cranes, fish, the sea) belong on the website, the docs home, the blog and social posts. On the website they pause when off screen.

## 6. Motion catalogue

States: **in the product** (shipped), **proposed** (for Studio, not built yet), **not used** (proposed, and the owner decided against it), **content only** (website, docs, blog or social; never in Studio).

### Already in the product

These live in `brand-motion.css` and `useStatusFavicon.ts`.

| Motion | Meaning | Where | Trigger | Timing | Reduced motion |
|---|---|---|---|---|---|
| Reveal | The mark folds itself together | Login and landing top bar | First view per visit (`useRevealOnce`) | About 1.2 s, once | The finished mark |
| Thinking | The brain is working | The mark on AI buttons, the brain's avatar | While the brain works | Loops while it works (AI only) | Still mark |
| Speaking | The brain is talking | The avatar ring | Voice level | Follows the voice | Still ring |
| Done | Finished or live | The mark | A task ends | About 0.7 s, once | Diamond shown in `--success` |
| Status tab icon | Something happened while you were away | Browser tab | The tab is hidden and the agent finished or needs you | No motion: the icon swaps | Same |

### Crease

- **Meaning:** something is being prepared. Lines are drawn across a sheet before anything exists.
- **Where:** app (the loader). Docs and website may use the same lines in headers.
- **Trigger:** a loading state appears after the person opened something.
- **Motion:** three thin crease lines draw across the skeleton sheet, one after another, then stay still.
- **Timing:** each line `--dur-slow`, started 60 ms apart (about 400 ms in all), `--ease-out-expo`.
- **Colours:** sheet `--surface-3`, lines `--primary-line`.
- **Reduced motion:** the lines are already drawn.
- **State:** proposed. Today the loader is a skeleton that fades on a loop. Check that a slow load still reads as "loading" when nothing moves after the first 400 ms (the loader keeps its text label).

### Unfold

- **Meaning:** every crease is inspectable. The steps of an answer open in order.
- **Where:** app ("How it answered" under an answer; the run trace).
- **Trigger:** the person opens "How it answered". A trace that starts open (a refused step is never folded away) shows its steps at once.
- **Motion:** each step row unfolds from its top edge, like a folded strip of paper, one after another, and its place in the list grows with it (no blank room for a row that has not opened yet; a browser without `interpolate-size` keeps the room from the start). Only the rows of the list move, not the details a step opens to.
- **Timing:** each row `--dur-base`, started 40 ms apart, `--ease-out-quart`. Only the first eight rows are staggered; the rest arrive with the eighth.
- **Colours:** no new colour. Rows keep their own colours.
- **Reduced motion:** the list is open at once.
- **State:** in the product (`AnswerTrace.css`). It replaces the 160 ms fade of the whole panel, which is gone.

### Take flight

- **Meaning:** the agent is live. The only time a crane leaves the frame.
- **Where:** app (Go live). The website hero ends the same way.
- **Trigger:** the person's Go live click succeeds (the host says it is delivered). Not on reload, and not when an already-live agent is opened.
- **Motion:** a green ring opens once where the crane sits; the crane flaps twice and flies up and away toward the end of the line.
- **Timing:** ring `--dur-slow`; flight two steps of `--dur-slow` (about 560 ms), `--ease-in-out-cubic`. Under one second in all.
- **Colours:** crane paper `--brand-lavender` and `--brand-lavender-deep`, its head `--brand-turquoise` (live), ring `--success`.
- **Reduced motion:** the crane sits in the card with a turquoise head and the ring drawn still.
- **Does not block:** the live card, its links and the Use your agent steps appear at once.
- **State:** proposed, **not used**. The owner kept the green glow on Go live (2026-12-16): the live card glows `--success-soft` once, as before. Do not build this unless the decision changes.

### Seal

- **Meaning:** an action waits for a person. The envelope closes over exactly what was shown, and only a person can open it.
- **Where:** app (an approval card in a run). A small envelope sits beside the card's title; the buttons, the text and the layout are as before.
- **Trigger:** the approval card's envelope first comes into view (a tall card scrolls to its decision row, so the envelope at its top may be above the screen; a card in a phone's inbox is hidden until its row is opened; the envelope waits open until then). Plays once for each approval id: a refresh, a card closed and reopened, or the same approval shown in another place do not replay it (the `bm-reveal:seal:<id>` flag, kept for the visit and set when it plays). A new approval plays it.
- **Motion:** the envelope's flap folds shut over the action, then a small seal diamond lands on the point of the flap. Then nothing moves until the person decides.
- **Timing:** flap `--dur-slow` with `--ease-in-out-cubic`, then the diamond `--dur-base` with `--ease-out-expo` (about 460 ms).
- **Colours:** envelope `--surface-3` with `--border-strong`, flap `--primary` (a person acts here), seal diamond `--primary-foreground`.
- **Reduced motion:** the envelope is shown closed with its seal.
- **State:** in the product (`KernelApprovalCard.tsx` and its css).

### Flatten

- **Meaning:** something did not happen, and nothing was written. The shape relaxes to a flat sheet. Calm, not alarming.
- **Where:** app (a refused step, a turn that could not finish).
- **Trigger:** the error result of something the person did (a message sent, a click).
- **Motion:** a small folded shape relaxes flat; a thin dashed tear line appears under it.
- **Timing:** `--dur-slow`, `--ease-in-out-cubic`.
- **Colours:** shape `--surface-3` and `--border-strong`, tear line `--destructive` (dashed, thin). The text stays in normal ink.
- **Reduced motion:** the flat sheet and tear line, still.
- **State:** proposed.

### Dog-ear tab icon

- **Meaning:** the tab has news. One folded corner changes colour.
- **Where:** app (browser tab, only while the tab is hidden).
- **Trigger:** the agent finished, or the brain needs the person.
- **Motion:** none. The icon swaps and swaps back when the person returns.
- **Colours:** done `--success`, needs you `--warning`.
- **Reduced motion:** same (nothing moves).
- **State:** in the product, in another form. `useTabStatus` already swaps the tab icon; the folded `a` keeps its shape and its agent diamond changes colour. A separate dog-ear sheet would be a second logo, so we keep the diamond. The icon files carry their own colours. If they ever move to tokens, check that "done" still looks different from idle: in dark, `--success` and the logo turquoise are the same colour.

### For the website (content only)

| Motion | Meaning | Where | Trigger | Reduced motion |
|---|---|---|---|---|
| Fold your idea | The whole product in one story | Website hero | Plays on load and on each new idea typed: the sheet creases, folds into the mark, is tested and flies off as a crane | The crane, still, beside the idea |
| Cranes from an open book | Learn here, then your agent flies | Docs home (built: `docs-site/src/cranes.ts`, about 2.2 s, once), website (not built) | Plays once when the page opens, then rests | The finished picture |
| A school of paper fish forming the mark | Many agents, one governed engine | Website architecture section | Slow loop while on screen; click to switch between free and formation | The formation, still |
| A calm paper sea | Rest at the end of the page | Website footer | Slow loop while on screen | Still sea |

### For the blog and social (content only)

Short loops, 3 to 6 seconds, recorded as video or GIF. Draw them with the same paper colours: lavender paper, turquoise for the agent and for live, indigo for actions, amber only for limits. No new colours (no kraft brown, no yellow sun).

| Loop | Meaning |
|---|---|
| Floating island | Self-hosting: everything it needs on one rock, nothing leaking out. |
| Paper plane on a dashed route | API, MCP and webhooks: each call travels a path you can see. |
| Camel caravan | Long-running work: runs that wait, resume and finish later. |
| Lanterns rising | Release notes: one lantern per change. |
| The careful frog | Budgets: the frog hops pad to pad and stops at the amber line. |

## 7. What we leave out, and why

- **The paper army and the dragon duel** on main pages. War does not sell trust. The duel may appear in one "how we test" post at most.
- **"Paper tiger" for security.** In English it means a threat that only looks dangerous. That is the opposite of what we want to say.
- **Extra logo ideas** (a folded prompt, folded brackets, a dog-ear sheet, a crease blueprint as a mark). We have one logo: the folded `a`.
- **"A thousand cranes = tests".** It over-promises (see section 2).
- **Whales, the paper boat, the lotus, the sticky-note swan, the crumpled 404, Fold in** (a panel folding down as it enters). Each is decoration without a meaning we need, or it would move things that should stay still. They can come back if they gain a true meaning.

## 8. Checklist for a new motion

- It pairs with something true in the product (section 2).
- In Studio it plays once, after the person acts, and never loops.
- It does not hold up the result.
- Its timing uses the duration and easing tokens.
- Its colours are tokens, with the role they have here (section 4).
- Its reduced-motion version is its end state, and that end state makes sense alone.
- It was tried in light and dark, and at 390 px wide.
