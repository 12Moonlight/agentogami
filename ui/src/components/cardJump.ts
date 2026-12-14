import type { Target } from './nextStep';

export const jumpToCardEvent = 'agentogami:jump-card';

function shownCards(target: Target): HTMLElement[] {
  return [...document.querySelectorAll<HTMLElement>(`[data-card="${target}"]`)].filter(card => card.offsetParent !== null || card.getClientRects().length > 0);
}

/** Whether the card a jump would land in is drawn on the page now (on the open sheet tab, not folded away). */
export function cardShown(target: Target): boolean {
  return shownCards(target).length > 0;
}

function focusCard(target: Target): boolean {
  const card = shownCards(target).at(-1);
  if (!card) return false;
  const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  card.scrollIntoView({ block: 'center', behavior: reduce ? 'auto' : 'smooth' });
  const focusable = card.querySelector<HTMLElement>('button:not([disabled]), a[href], input:not([disabled]), textarea:not([disabled])');
  if (focusable) focusable.focus({ preventScroll: true });
  else { card.tabIndex = -1; card.focus({ preventScroll: true }); }
  card.classList.remove('card-flash');
  void card.offsetWidth;   // restart the mark when the same card is jumped to twice
  card.classList.add('card-flash');
  window.setTimeout(() => card.classList.remove('card-flash'), 1600);
  return true;
}

/** Studio redesign slices 2 and 3 + Adaptive Live Artifact Canvas: the status strip and the "Needs you" dock jump to the card that decides;
 * they never decide. If the target card lives on the Origami Sheet while folded or on another sheet tab, `jumpToCardEvent` unfolds it first. */
export function jumpToCard(target: Target): boolean {
  if (focusCard(target)) return true;
  window.dispatchEvent(new CustomEvent<Target>(jumpToCardEvent, { detail: target }));
  if (focusCard(target)) return true;
  requestAnimationFrame(() => { focusCard(target); });
  return true;
}
