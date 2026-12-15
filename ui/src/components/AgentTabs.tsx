import { ChevronDown, ChevronLeft, ChevronRight } from 'lucide-react';
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { Link } from 'react-router-dom';
import { useText } from '../i18n';
import './AgentTabs.css';

export type AgentTab = { key: string; label: string; href: string; advanced: boolean; /** Listed in the "More" menu instead of the row. */ more?: boolean };
const english = { lang: 'en', dir: 'ltr' } as const;

/** REVIEW.md Phase B, B1. The Agent page's destinations as ONE row that never wraps. When the row is wider than the screen it scrolls
 * sideways and says so: the edge that has more tabs fades out, and on a screen with a mouse a step button scrolls it (a finger swipes,
 * a keyboard Tab brings the link it lands on fully into view). The current tab is brought to the middle of the row, and shows an accent bar.
 * Every tab is still a link, so nothing about reaching a tab changed. Logical properties only: in Persian the first tab is at the
 * right and "start" is the right edge. */
/** `section`: the tab whose own page is open (the try page belongs to Talk to Brain): it keeps its accent bar as the current section
 * (aria-current="true"), while the breadcrumb names the page. */
export function AgentTabs({ items: all, current, section }: { items: readonly AgentTab[]; current: string; section?: string }) {
  const t = useText();
  const items = all.filter(item => !item.more);
  const more = all.filter(item => item.more);
  const row = useRef<HTMLDivElement>(null);
  const [edges, setEdges] = useState({ start: false, end: false, more: false });
  const measure = useCallback(() => {
    const element = row.current;
    if (!element) return;
    // scrollLeft is 0 at the start edge in both directions and negative toward the end in a right-to-left row: use the distance.
    const distance = Math.abs(element.scrollLeft);
    const start = distance > 1;
    const end = distance + element.clientWidth < element.scrollWidth - 1;
    const more = element.scrollWidth > element.clientWidth + 1;
    setEdges(old => old.start === start && old.end === end && old.more === more ? old : { start, end, more });
  }, []);
  useLayoutEffect(() => { measure(); }, [measure, items.length]);
  useEffect(() => {
    const element = row.current;
    if (!element) return;
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(measure) : null;
    observer?.observe(element);
    window.addEventListener('resize', measure);
    return () => { observer?.disconnect(); window.removeEventListener('resize', measure); };
  }, [measure]);
  useEffect(() => {
    const show = () => row.current?.querySelector<HTMLElement>('[aria-current]')?.scrollIntoView({ block: 'nearest', inline: 'center' });
    show();
    // The web font changes the tabs' widths once it arrives: bring the current tab into view again, or it can end up a few pixels short.
    let gone = false;
    document.fonts?.ready.then(() => { if (!gone) show(); });
    return () => { gone = true; };
  }, [current, section, edges.more]);   // again when the step buttons appear (they narrow the row)
  function step(toward: 'start' | 'end') {
    const element = row.current;
    if (!element) return;
    const rtl = getComputedStyle(element).direction === 'rtl';
    const sign = (toward === 'end' ? 1 : -1) * (rtl ? -1 : 1);
    const calm = typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    element.scrollBy({ left: sign * element.clientWidth * 0.7, behavior: calm ? 'auto' : 'smooth' });
  }
  // The "Agent tabs" landmark holds the whole control (row, step buttons and More), so a screen-reader user finds More where the tabs are.
  return <nav aria-label="Agent tabs" className="agent-tabs-wrap" data-edge-start={edges.start || undefined} data-edge-end={edges.end || undefined} data-more={edges.more || undefined}>
    <button type="button" tabIndex={-1} aria-hidden="true" title={t('agent.tabsEarlier')} className="agent-tabs-step agent-tabs-step--start" disabled={!edges.start}
      onClick={() => step('start')}><ChevronLeft strokeWidth={1.75} /></button>
    <div className="agent-tabs" ref={row} onScroll={measure}
      onFocus={event => event.target.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })}>{items.map(item =>
      <Link key={item.key} to={item.href} aria-current={current === item.key ? 'page' : section === item.key ? 'true' : undefined} data-label={item.label}
        {...(item.advanced ? english : {})}>{item.label}</Link>)}</div>
    <button type="button" tabIndex={-1} aria-hidden="true" title={t('agent.tabsLater')} className="agent-tabs-step agent-tabs-step--end" disabled={!edges.end}
      onClick={() => step('end')}><ChevronRight strokeWidth={1.75} /></button>
    {more.length > 0 && <MoreTabs items={more} current={current} />}
  </nav>;
}

/** Agent page track (brief 2026-10-23): the destinations that are not everyday ones (Try & runs, Knowledge & connections, Tools,
 * Versions and, in Advanced view, Files, Checks, Activity) are one "More" button after the row. It is a disclosure: a button that
 * says whether its list is open, and a list of the same links the row used to hold, so every destination is still a real link
 * to its own address. Outside the scrolling row so that the list is never clipped by it. When one of them is the open page, the
 * button is the current tab and names it ("More: Versions"). Esc closes it and puts the focus back on the button; so does a
 * click or the focus going elsewhere; Arrow keys move through the list. */
function MoreTabs({ items, current }: { items: readonly AgentTab[]; current: string }) {
  const t = useText();
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const listId = useId();
  const chosen = items.find(item => item.key === current);
  useEffect(() => { setOpen(false); }, [current]);
  useEffect(() => {
    if (!open) return;
    const away = (event: Event) => { if (!box.current?.contains(event.target as Node)) setOpen(false); };
    document.addEventListener('pointerdown', away);
    return () => document.removeEventListener('pointerdown', away);
  }, [open]);
  const links = () => [...box.current?.querySelectorAll<HTMLAnchorElement>('.agent-tabs-menu a') ?? []];
  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === 'Escape' && open) { event.preventDefault(); event.stopPropagation(); setOpen(false); button.current?.focus(); return; }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    if (!open) { if (event.target === button.current && event.key !== 'ArrowUp') { event.preventDefault(); setOpen(true); requestAnimationFrame(() => links()[0]?.focus()); } return; }
    const list = links();
    const at = list.indexOf(document.activeElement as HTMLAnchorElement);
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? list.length - 1
      : event.key === 'ArrowDown' ? (at + 1) % list.length : (at <= 0 ? list.length - 1 : at - 1);
    event.preventDefault(); list[next]?.focus();
  }
  return <div className="agent-tabs-more" ref={box} onKeyDown={onKeyDown}
    onBlur={event => { if (open && !event.currentTarget.contains(event.relatedTarget as Node | null)) setOpen(false); }}>
    <button type="button" ref={button} className="agent-tabs-more-button" aria-expanded={open} aria-controls={open ? listId : undefined}
      aria-current={chosen ? 'page' : undefined} onClick={() => setOpen(value => !value)}>
      <span>{t('tab.more')}</span>{chosen && <><span className="agent-tabs-more-sep" aria-hidden="true">·</span>
        <span className="agent-tabs-more-current" {...(chosen.advanced ? english : {})}>{chosen.label}</span></>}
      <ChevronDown aria-hidden="true" strokeWidth={1.75} /></button>
    {open && <ul id={listId} className="agent-tabs-menu" aria-label={t('agent.tabs.moreMenu')}>{items.map(item =>
      <li key={item.key}><Link to={item.href} aria-current={current === item.key ? 'page' : undefined}
        onClick={() => { setOpen(false); button.current?.focus(); }}   /* the link goes away with the list: keep the focus on More, which names the new page */
        {...(item.advanced ? english : {})}>{item.label}</Link></li>)}</ul>}
  </div>;
}
