import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React from "react";
import ReactDOM from "react-dom/client";
import { createBrowserRouter, RouterProvider } from "react-router-dom";
import App from "./App";
import { ErrorScreen } from "./components/ErrorScreen";
import { NotFound } from "./screens/NotFound";
import { BrainHome, NewAgentRedirect } from "./screens/BrainHome";
import { AgentsDirectory } from "./screens/AgentsDirectory";
import { UsageBilling } from "./screens/UsageBilling";
import { AdminConsole } from "./screens/AdminConsole";
import { ConnectPage } from "./screens/ConnectPage";
import { AgentPage, AgentRouteRedirect, LegacyAgentRedirect } from "./screens/AgentPage";
import { TeamChat } from "./screens/TeamChat";
import { Inbox, InboxConversation } from "./screens/Inbox";
import { TeamSettings } from "./screens/TeamSettings";
import { ModelsProviders } from "./screens/ModelsProviders";
import { LanguageProvider } from "./i18n";
import { extensions } from "./extensions";

// Design kit v2: the hidden primitives page, loaded only when opened.
// The design-kit page exists only in dev (import.meta.env.DEV is a build-time constant, so a production build drops the route and the chunk).
const DevUi = import.meta.env.DEV ? React.lazy(() => import("./screens/DevUi").then(module => ({ default: module.DevUi }))) : null;
// Studio redesign slice 1: the three looks the owner picks from, dev only like the kit page.
const DevLooks = import.meta.env.DEV ? React.lazy(() => import("./screens/DevLooks").then(module => ({ default: module.DevLooks }))) : null;
import "@fontsource-variable/inter";
import "@fontsource-variable/mona-sans/wdth.css";
// Persian: Inter and Mona Sans have no Arabic-script glyphs, so Persian text falls through to Vazirmatn (Latin text stays in Inter).
import "@fontsource-variable/vazirmatn";
import "@fontsource-variable/jetbrains-mono";
import "./index.css";
import { installClickFx } from "./components/ui/clickFx";

// Crash forensics (2026-07-12): React names the failing component only via
// console.error ("The above error occurred in the <X> component"). Stash that
// + the raw stack in sessionStorage so the ErrorScreen can SHOW the culprit —
// a screenshot of the error page then carries the full diagnosis.
const _origConsoleError = console.error.bind(console);
console.error = (...args: unknown[]) => {
  try {
    const text = args.map((a) => (typeof a === "string" ? a : "")).join(" ");
    if (text.includes("The above error occurred")) {
      sessionStorage.setItem("agentogami_last_component_stack", text.slice(0, 3000));
    }
  } catch {
    /* forensics must never break the app */
  }
  _origConsoleError(...args);
};
window.addEventListener("error", (e) => {
  try {
    sessionStorage.setItem(
      "agentogami_last_error",
      `${e.message}\n${(e.error?.stack || "").slice(0, 3000)}`,
    );
  } catch {
    /* ignore */
  }
});

installClickFx();

const qc = new QueryClient({
  defaultOptions: { queries: { retry: 1, refetchOnWindowFocus: false } },
});

const router = createBrowserRouter([
  {
    path: "/",
    element: <App />,
    // any render/effect crash → a recoverable screen, never a dead page
    errorElement: <ErrorScreen />,
    children: [
      { index: true, element: <BrainHome /> },
      { path: "agents", element: <AgentsDirectory /> },
      { path: "inbox", element: <Inbox /> },
      { path: "usage", element: <UsageBilling /> },
      //  phase 1: where the website's "Get an API key" lands. The agents' own addresses (/agents/<slug>/v1) never reach Studio: the ui nginx sends them to the app.
      { path: "connect", element: <ConnectPage /> },
      { path: "agents/conversation", element: <InboxConversation /> },
      { path: "agents/:id", element: <LegacyAgentRedirect /> },
      // The bare workspace URL (a link someone copied, a breadcrumb cut short) opens the agent's Design page, the same page the
      // Agents list opens, instead of the crash screen (U3, bakery F4).
      { path: "workspaces/:id", element: <AgentRouteRedirect destination="design" /> },
      { path: "workspaces/:id/agent", element: <AgentRouteRedirect destination="design" /> },
      { path: "workspaces/:id/try", element: <AgentRouteRedirect destination="try" /> },
      { path: "workspaces/:id/agent/:tab", element: <AgentPage /> },
      // a live team agent's team chat, for signed-in people of the agent's account (linked from the Go live card and the strip)
      { path: "workspaces/:id/chat", element: <TeamChat /> },
      // Studio redesign slice 5: everything technical, for everyone, from the one Advanced link at the bottom of Settings.
      { path: "workspaces/:id/agent/advanced/:section", element: <AgentPage /> },
      // the owner's team (invite, cancel, remove); a host with team invites off says so
      { path: "settings/team", element: <TeamSettings /> },
      // the workspace's model providers and defaults (opened from the Account menu and the command palette, not the left rail)
      { path: "settings/models", element: <ModelsProviders /> },
      { path: "admin", element: <AdminConsole /> },
      { path: "admin/:section", element: <AdminConsole /> },
      { path: "admin/:section/:tab", element: <AdminConsole /> },
      // Studio redesign slice 7: there is no build page; the brain's card at Home makes an agent. An old `/new` address (the
      // website's "Design my agent", a bookmark) lands on Home with its `?brief=` or `?template=`, which fills the box.
      { path: "new", element: <NewAgentRedirect /> },
      ...(DevUi ? [{ path: "dev/ui", element: <React.Suspense fallback={null}><DevUi /></React.Suspense> }] : []),
      ...(DevLooks ? [{ path: "dev/looks", element: <React.Suspense fallback={null}><DevLooks /></React.Suspense> }] : []),
      { path: "workspaces/:id/studio", element: <AgentRouteRedirect destination="design" /> },
      { path: "workspaces/:id/operate", element: <AgentRouteRedirect /> },
      { path: "workspaces/:id/operate/:tab", element: <AgentRouteRedirect /> },
      // a build's own pages (src/extensions; none in plain Studio)
      ...extensions.routes,
      // any other address: a calm not-found page inside the shell (the crash screen is for crashes)
      { path: "*", element: <NotFound /> },
    ],
  },
]);

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <QueryClientProvider client={qc}>
      <LanguageProvider><RouterProvider router={router} /></LanguageProvider>
    </QueryClientProvider>
  </React.StrictMode>,
);
