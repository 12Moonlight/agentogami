import { MessageCircle } from 'lucide-react';
import { useEffect, useState } from 'react';
import ReactDOM from 'react-dom/client';
import { ChatApi, ChatError, type ChatConfig, type Identity } from './api';
import { ChatView } from './ChatView';
import { messagesFor, pageLanguage } from './i18n';
import { widgetStyles } from './styles';

// 05.53: the embeddable widget. One script tag on the client's site:
//   <script src="https://agent.example.com/widget.js" data-key="PUBLIC_KEY" async></script>
// and, for a signed-in user, the three values the site's SERVER computed (never the browser):
//   data-user-id, data-user-ts, data-user-hmac   (hosts/delivery_widget.py:sign_identity)
// It draws inside a shadow root, so neither the site's styles nor the widget's touch each other.
const script = document.currentScript as HTMLScriptElement | null;

function readIdentity(tag: HTMLScriptElement): Identity | undefined {
  const userId = tag.dataset.userId;
  const ts = Number(tag.dataset.userTs);
  const hmac = tag.dataset.userHmac;
  return userId && hmac && Number.isSafeInteger(ts) ? { userId, ts, hmac } : undefined;
}

/** Item 11: a site the agent's owner has not added to "Where it works" gets nothing, and the site's developer gets one clear line in the
 * console saying why (never the page's visitors). Printed once per page. */
let warned = false;
// The arrow is decoded at run time (the minifier would fold a plain escape or String.fromCharCode into the character itself), so the built
// script stays plain ASCII: a page or a server that gives widget.js no charset would otherwise print it as mojibake in the console.
const arrow = decodeURIComponent('%E2%86%92');
export function warnNotAllowed(): void {
  if (warned) return;
  warned = true;
  console.warn(`agentogami widget: this site (${location.origin}) is not allowed yet. Add it in Studio ${arrow} the agent ${arrow} Settings ${arrow} Where people reach it ${arrow} Website widget.`);
}

function Widget({ api }: { api: ChatApi }) {
  const [config, setConfig] = useState<ChatConfig | null>(null);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    api.config().then(setConfig, reason => {
      setConfig(null);
      // The browser refused to show this site the host's reply: a site that is not allowed (or the host is down: the probe tells which).
      if (reason instanceof ChatError && reason.kind === 'connection') void api.reachable().then(up => { if (up) warnNotAllowed(); });
    });
  }, [api]);
  if (!config) return null;
  const words = messagesFor(pageLanguage(config.language, navigator.language));
  return <>
    {!open && <button type="button" className="ui-button ui-button--primary chat-launcher" onClick={() => setOpen(true)}><MessageCircle aria-hidden="true" strokeWidth={1.75} />{words.open}</button>}
    <div className="chat-panel" hidden={!open}>
      <ChatView api={api} config={config} variant="widget" onClose={() => setOpen(false)} />
    </div>
  </>;
}

function mount(tag: HTMLScriptElement): void {
  if (document.getElementById('agentogami-widget')) return;
  const host = document.createElement('div');
  host.id = 'agentogami-widget';
  const dark = tag.dataset.theme === 'dark' || (tag.dataset.theme !== 'light' && matchMedia('(prefers-color-scheme: dark)').matches);
  host.dataset.theme = dark ? 'dark' : 'light';
  const shadow = host.attachShadow({ mode: 'open' });
  const style = document.createElement('style');
  style.textContent = widgetStyles();
  const root = document.createElement('div');
  shadow.append(style, root);
  document.body.appendChild(host);
  const base = tag.dataset.host ?? new URL(tag.src).origin;
  // A site that is not allowed never reaches the session call (its preflight fails CORS, handled above). A readable 403 there means
  // the site is allowed and the key is wrong, so that warning is not given for it ( review).
  const api = new ChatApi(base, tag.dataset.key, readIdentity(tag));
  ReactDOM.createRoot(root).render(<Widget api={api} />);
}

if (script?.dataset.key) {
  if (document.body) mount(script);
  else document.addEventListener('DOMContentLoaded', () => mount(script));
}
