// 05.57: Studio's own words, one message file per language (messages/<language>.json). Only Studio's chrome is
// translated: the client's and the agent's words (a question, a summary, a page name) are shown as they were written and
// are never machine-translated. A key a language does not have falls back to English. Advanced surfaces do not call
// `useText` and stay English (wrap them in <AdvancedScope> inside a right-to-left page). The delivered chat page has its
// own files (chat/messages) because it ships as a separate bundle; the language rules are shared from there.
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { baseLanguage, pageLanguage } from '../chat/i18n';
import enBase from './messages/en.json';
import faBase from './messages/fa.json';
import enShell from './messages/shell.en.json';
import faShell from './messages/shell.fa.json';
import enAgent from './messages/agent.en.json';
import faAgent from './messages/agent.fa.json';
import enRun from './messages/run.en.json';
import faRun from './messages/run.fa.json';
import enHome from './messages/home.en.json';
import faHome from './messages/home.fa.json';
import enConsole from './messages/console.en.json';
import faConsole from './messages/console.fa.json';
import enAdmin from './messages/admin.en.json';
import faAdmin from './messages/admin.fa.json';
import enConnect from './messages/connect.en.json';
import faConnect from './messages/connect.fa.json';
import enBilling from './messages/billing.en.json';
import faBilling from './messages/billing.fa.json';
import enWebhooks from './messages/webhooks.en.json';
import faWebhooks from './messages/webhooks.fa.json';
import enRedesign from './messages/redesign.en.json';
import faRedesign from './messages/redesign.fa.json';
import enTeam from './messages/team.en.json';
import faTeam from './messages/team.fa.json';
import enModels from './messages/models.en.json';
import faModels from './messages/models.fa.json';
import enOperator from './messages/operator.en.json';
import faOperator from './messages/operator.fa.json';
import enTrace from './messages/trace.en.json';
import faTrace from './messages/trace.fa.json';
import enUse from './messages/use.en.json';
import faUse from './messages/use.fa.json';
import { extensionMessages } from '../extensions/messages';

// One message set per language, kept in part files by area (base, shell and Home, the Agent page, runs, the appliance's
// owner console, the admin panel, Connect, billing, webhooks) so that the areas can be edited side by side. A key in two parts takes the later part. Every English
// key should also exist in Persian; the language check in e2e/e2e-b-persian.spec.ts reads both sets and lists a missing one.
const en = { ...enBase, ...enShell, ...enAgent, ...enRun, ...enHome, ...enConsole, ...enAdmin, ...enConnect, ...enBilling, ...enWebhooks, ...enRedesign, ...enTeam, ...enModels, ...enOperator, ...enTrace, ...enUse };
const fa = { ...faBase, ...faShell, ...faAgent, ...faRun, ...faHome, ...faConsole, ...faAdmin, ...faConnect, ...faBilling, ...faWebhooks, ...faRedesign, ...faTeam, ...faModels, ...faOperator, ...faTrace, ...faUse };
export const messageSets = { en, fa } as const;
export type MessageKey = keyof typeof en;
// A registered Studio extension's words (src/extensions) come first, so they never replace one of Studio's own.
const files: Record<string, Partial<Record<MessageKey, string>>> = {
  en: { ...extensionMessages.en, ...en }, fa: { ...extensionMessages.fa, ...fa },
};
/** True when `key` has a message in English (a key written in code but not in the file shows as itself). */
export function hasMessage(key: string): key is MessageKey { return key in files.en; }
const rtl = new Set(['fa', 'ar', 'he', 'ur', 'ps', 'ckb', 'ku', 'sd', 'yi', 'dv', 'ug']);
/** Languages Studio has a message file for, as {code}. `auto` follows the browser. */
export const studioLanguages = Object.keys(files);
export type LanguageSetting = 'auto' | string;
export const languageStorageKey = 'agentogami_studio_language';

export function resolveLanguage(setting: LanguageSetting, browser: string): string {
  const wanted = pageLanguage(setting, browser);
  return files[wanted] ? wanted : 'en';
}
export function directionOf(language: string): 'ltr' | 'rtl' { return rtl.has(baseLanguage(language)) ? 'rtl' : 'ltr'; }

/** Numbers use the language's own digits (Persian digits for Persian); words from the client stay as they are. */
function number(language: string, value: string | number): string {
  return typeof value === 'number' ? new Intl.NumberFormat(language).format(value) : value;
}

/** The count a message is about: `n`, else `count`. One in any of the language's digits (a caller may pass the number already formatted). */
const isOne = (vars: Record<string, string | number>): boolean => {
  const value = vars.n ?? vars.count;
  return value === 1 || value === '1' || value === '۱' || value === '١';
};

export function translate(language: string, key: MessageKey, vars: Record<string, string | number> = {}): string {
  // A count of one reads in the singular: a message may have a `<key>.one` sibling in the same language ("1 conversation this week"). A
  // language without one keeps the plain message (Persian does not inflect), never another language's words.
  const one = isOne(vars) ? files[language]?.[`${key}.one` as MessageKey] : undefined;
  const template = one ?? files[language]?.[key] ?? files.en[key];
  if (template === undefined) return key; // a key nobody wrote: show it rather than fail
  return template.replace(/\{(\w+)\}/g, (whole, name: string) => name in vars ? number(language, vars[name]) : whole);
}

type Language = {
  /** False outside a provider: the English words and no `lang`/`dir` attributes, so the component behaves as before. */
  scoped: boolean; setting: LanguageSetting; language: string; dir: 'ltr' | 'rtl';
  setSetting: (value: LanguageSetting) => void;
};
const standalone: Language = { scoped: false, setting: 'en', language: 'en', dir: 'ltr', setSetting: () => undefined };
const Context = createContext<Language>(standalone);

function stored(): LanguageSetting {
  try { const value = localStorage.getItem(languageStorageKey); return value && (value === 'auto' || files[value]) ? value : 'auto'; }
  catch { return 'auto'; }
}

/** Holds the person's language choice (this browser only; it is a display preference, not agent data). */
export function LanguageProvider({ children, initial }: { children: ReactNode; initial?: LanguageSetting }) {
  const [setting, set] = useState<LanguageSetting>(() => initial ?? stored());
  const setSetting = useCallback((value: LanguageSetting) => {
    set(value);
    try { localStorage.setItem(languageStorageKey, value); } catch { /* the choice just lasts until reload */ }
  }, []);
  const value = useMemo<Language>(() => {
    const language = resolveLanguage(setting, typeof navigator === 'undefined' ? 'en' : navigator.language);
    return { scoped: true, setting, language, dir: directionOf(language), setSetting };
  }, [setting, setSetting]);
  // N4: the document itself follows the page language (`<html lang="fa" dir="rtl">`): it was `lang="en"` on a Persian page, which a
  // screen reader, the browser's spell checker and its translation offer all read.
  useEffect(() => {
    document.documentElement.lang = value.language;
    document.documentElement.dir = value.dir;
  }, [value.language, value.dir]);
  return <Context.Provider value={value}>{children}</Context.Provider>;
}

export function useLanguage(): Language { return useContext(Context); }

/** `t(key, vars)`: the message in the person's language. */
export function useText() {
  const { language } = useContext(Context);
  return useCallback((key: MessageKey, vars?: Record<string, string | number>) => translate(language, key, vars), [language]);
}

/** The `lang` and `dir` a Simple-view root carries: none outside a provider, so a parent's direction still applies. */
export function useScopeAttributes(): { lang?: string; dir?: 'ltr' | 'rtl' } {
  const { scoped, language, dir } = useContext(Context);
  return scoped ? { lang: language, dir } : {};
}

/** Advanced stays English and left to right, even inside a right-to-left page. */
export function AdvancedScope({ children, className }: { children: ReactNode; className?: string }) {
  return <div lang="en" dir="ltr" className={className}>{children}</div>;
}

/** The language setting: where the person picks Studio's language (defaults cleanly to English unless Persian is active). */
export function LanguageSetting() {
  const { language, setSetting } = useLanguage();
  const t = useText();
  return <label className="ui-field"><span>{t('language.label')}</span>
    <select aria-label="Language" value={language} onChange={event => setSetting(event.target.value)}>
      {studioLanguages.map(code => <option key={code} value={code}>{t(`language.${code}` as MessageKey)}</option>)}
    </select></label>;
}
