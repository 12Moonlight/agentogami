// useClickFx: a ripple from the click point and a ring of light after the click.
// Adapted: one delegated listener for every Studio button (`.ui-button`, a segmented choice, `[data-fx]`) instead of a hook in each
// component, and the ripple is an animated background layer of the button itself (index.css `.is-pressed`), not an extra element,
// so the page's DOM and layout never change for it. Reduced motion turns the effect off.
const pressable = '.ui-button, .ui-segmented__item, .shell-icon-button, [data-fx]';
const timers = new WeakMap<HTMLElement, number>();

export function clickFx(event: PointerEvent): void {
  if (event.button !== 0 || !(event.target instanceof Element)) return;
  const element = event.target.closest<HTMLElement>(pressable);
  if (!element || element.matches(':disabled, [aria-disabled="true"]')) return;
  if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const box = element.getBoundingClientRect();
  element.style.setProperty('--fx-x', `${event.clientX - box.left}px`);
  element.style.setProperty('--fx-y', `${event.clientY - box.top}px`);
  element.style.setProperty('--fx-size', `${Math.max(box.width, box.height) * 1.1}px`);
  element.classList.remove('is-pressed');
  void element.offsetWidth; // restart the animation
  element.classList.add('is-pressed');
  window.clearTimeout(timers.get(element));
  timers.set(element, window.setTimeout(() => element.classList.remove('is-pressed'), 700));
}

/** Installs the listener once for the page; returns the uninstall. */
export function installClickFx(root: Document = document): () => void {
  root.addEventListener('pointerdown', clickFx, { passive: true });
  return () => root.removeEventListener('pointerdown', clickFx);
}
