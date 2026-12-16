# packages/brand: Agentogami brand components and tokens

Single source of Agentogami's visual brand for Studio (`ui/`): the Indigo design tokens, the folded-`a` lettermark, the
paper-crane illustration, the motion states, and the speaking avatar ring.

| File | Purpose |
|---|---|
| `tokens.css` | Indigo design tokens (light `:root` and dark `:root[data-theme="dark"]` blocks) |
| `brand-motion.css` | Facet colours (as CSS tokens) and origami animations (`reveal`, `idle`, `thinking`, `speaking`, `done`) |
| `BrandMark.tsx` | Primary mark: the folded `a` lettermark (4 paper facets, valley-folded stem, indigo agent diamond) |
| `CraneMark.tsx` | Secondary illustration: 8-facet folded paper crane |
| `Logo.tsx`, `AgentAvatar.tsx`, `SpeakingRing.tsx` | Wordmark lockup, the brain's avatar, and its voice-reactive ring |
| `useRevealOnce.ts`, `useSpeechLevel.ts`, `useStatusFavicon.ts` | One-time reveal hook, speech level hook, background-tab icon switch |
| `index.ts` | Public exports |
| `ORIGAMI.md` | The origami idea, true pairings, lines, and the motion catalogue (what moves, when, in which colours) |
