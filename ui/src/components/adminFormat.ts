// how the admin panel writes money and sizes. Dollars arrive as plain numbers (the people and models wires), never micro-units;
// null is "no figure" and is drawn by the caller as a dash. Numbers use the language's own digits (Persian digits for Persian).
export function usd(language: string, value: number): string {
  return new Intl.NumberFormat(language, { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 4 }).format(value);
}
export function count(language: string, value: number): string {
  return new Intl.NumberFormat(language).format(value);
}
// The Operator area's money. Amounts arrive in micro-units of the deployment's currency (1,000,000 = one unit); a currency code
// Intl does not know is written after the number instead. Times arrive in milliseconds. null is "no figure": the caller draws a dash.
// Two decimals; an amount under one cent keeps its digits, so a small spend never reads as nothing.
export function money(language: string, micro: number, currency: string | null): string {
  const value = micro / 1_000_000;
  const digits = { minimumFractionDigits: 2, maximumFractionDigits: value !== 0 && Math.abs(value) < 0.01 ? 6 : 2 };
  try { return new Intl.NumberFormat(language, currency ? { style: 'currency', currency, ...digits } : digits).format(value); }
  catch { return `${new Intl.NumberFormat(language, digits).format(value)} ${currency ?? ''}`.trim(); }
}
export function compact(language: string, value: number): string {
  return new Intl.NumberFormat(language, { notation: 'compact', maximumFractionDigits: 1 }).format(value);
}
export function percent(language: string, share: number): string {
  return new Intl.NumberFormat(language, { style: 'percent', maximumFractionDigits: share > 0 && share < 0.1 ? 1 : 0 }).format(share);
}
export function seconds(language: string, milliseconds: number): string {
  const value = milliseconds / 1000;
  return new Intl.NumberFormat(language, { style: 'unit', unit: 'second', unitDisplay: 'narrow', maximumFractionDigits: value < 10 ? 1 : 0 }).format(value);
}
/** `2026-12-09` as a short day ("Dec 9"), read in UTC so the label is the day the server counted. */
export function shortDay(language: string, day: string): string {
  return new Intl.DateTimeFormat(language, { month: 'short', day: 'numeric', timeZone: 'UTC' }).format(new Date(`${day}T00:00:00Z`));
}
// Every time the Operator area shows is in UTC and says so, in one format: the server records UTC, and an operator who compares a
// change with a log line or with "last used" must not have to convert. `utcTime`: a moment ("11 Dec 2026, 14:05 UTC");
// `utcDay`: a day the server counted, or the day of a moment ("9 Dec 2026 UTC"). English is written day first with a 24-hour clock.
const utcLocale = (language: string) => (language === 'en' ? 'en-GB' : language);
export function utcTime(language: string, iso: string): string {
  return `${new Date(iso).toLocaleString(utcLocale(language), { dateStyle: 'medium', timeStyle: 'short', timeZone: 'UTC' })} UTC`;
}
export function utcDay(language: string, iso: string): string {
  return `${new Date(`${iso.slice(0, 10)}T00:00:00Z`).toLocaleDateString(utcLocale(language), { dateStyle: 'medium', timeZone: 'UTC' })} UTC`;
}
