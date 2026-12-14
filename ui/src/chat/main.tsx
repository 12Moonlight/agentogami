import { useEffect, useMemo, useState } from 'react';
import ReactDOM from 'react-dom/client';
import { ChatApi, pageBase, type ChatConfig } from './api';
import { ChatView } from './ChatView';
import { layoutDirection, messagesFor, pageLanguage } from './i18n';
import { pageStyles } from './styles';
import { useTheme } from '../components/ui/theme';
import '@fontsource-variable/inter';   // the page reads Inter like Studio (the family is --font-sans in the shared tokens)
import './vazirmatn.css';

// 05.53: the chat page, a full page of the delivered agent's chat (02.24's stream page, styled with 05.23's tokens).
// It talks to the host it was served from. The page's origin must be one of the widget's allowed origins.
// on the platform the page is /agents/<slug>/chat, and its agent's public channel is /agents/<slug>/widget/v1 (pageBase).
function ChatPage() {
  useTheme('system');   // a visitor who never chose gets their system's theme, not Studio's dark default
  const api = useMemo(() => new ChatApi(pageBase(window.location.pathname)), []);
  const [config, setConfig] = useState<ChatConfig | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => { api.config().then(setConfig, () => setFailed(true)); }, [api]);
  useEffect(() => { if (config) document.title = config.title; }, [config]);
  if (failed) {
    const words = messagesFor(pageLanguage('auto', navigator.language));
    return <main id="main-content" className="chat-unavailable"><p role="alert">{words.unavailable}</p></main>;
  }
  if (!config) return <main id="main-content" className="chat-unavailable" aria-busy="true" />;
  const language = pageLanguage(config.language, navigator.language);
  document.documentElement.lang = language;
  document.documentElement.dir = layoutDirection(config.direction, language);
  return <main id="main-content" className="chat-page"><ChatView api={api} config={config} variant="page" /></main>;
}

const style = document.createElement('style');
style.textContent = pageStyles();
document.head.appendChild(style);
ReactDOM.createRoot(document.getElementById('root')!).render(<ChatPage />);
