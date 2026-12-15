# Use your agent

Who this is for: anyone whose agent is live and who wants people or software to talk to it · 10 minutes

A live agent has four doors. Each one is switched on by you, and each one runs the same governed agent: the same tools, approvals, budgets and limits.

| Door | Who uses it | What you share |
|---|---|---|
| [The chat page](#1-the-chat-page) | Customers, colleagues | A link |
| [The website widget](#2-the-website-widget) | Visitors of your website | One line of HTML |
| [The API](#3-the-api-openai-format) | Your own software | A base URL and a key |
| [MCP](#4-mcp) | AI apps such as Claude, Cursor and VS Code | An MCP URL and a key |

Where you find each address depends on where the agent runs. See [Addresses: your own server or a hosted platform](#addresses-your-own-server-or-a-hosted-platform) at the end.

## Before you start

- The agent is **live**. Go live is the card at the end of the build in Studio.
- It is a **customer agent**. An internal agent is for your own staff: it has no public chat page, no widget and no developer keys.
- The server serves agents on a public address. If it does not, Studio says "Not switched on here". See [SELF-HOSTING.md](SELF-HOSTING.md).

## 1. The chat page

The chat page is a web page for your agent. Visitors need no account.

1. In Studio, open the agent and go to **Settings → Where people reach it**.
2. Turn on the **public link**. Studio asks you to confirm, because anyone with the link can then use the agent and their chats spend your budget.
3. Press **Copy link** and share it.

The link ends in `/chat`. For example `https://<your-host>/agents/<agent-slug>/chat` on a hosted platform, or `http://<your-host>:8080/chat` on an agent appliance.

On an agent appliance there is no Studio. The chat page is on when the agent's deploy file declares `public_widget`, and it is served at the address you set in `APPLIANCE_PUBLIC_URL`.

Visitors are limited per address, so one visitor cannot use up your budget. An appliance allows 10 new sessions, 20 messages and 30 completions a minute from one address. A hosted platform allows 120 widget calls a minute. Over a limit the answer is `429` with a `Retry-After` header.

## 2. The website widget

The widget is a chat button that opens on your own website. It draws inside its own shadow root, so your site's styles and the widget's styles do not touch each other.

1. Turn on the public link, as above. The widget uses it.
2. In **Settings → Where people reach it**, add your website to the **allowed websites**, for example `https://www.example.com`. Press **Allow and restart**. A website that is not on the list does not show the chat, and the browser console says why. On an appliance, list your websites in `APPLIANCE_WIDGET_ORIGINS`, separated by commas.
3. Copy the snippet Studio shows and paste it into your pages. It has this shape:

```html
<script src="https://<your-host>/agents/<agent-slug>/widget.js" data-key="PUBLIC_KEY" data-host="https://<your-host>/agents/<agent-slug>" async></script>
```

Always copy the real line from Studio: it carries your agent's own `data-key`. The `data-key` is a public key made for the widget. It is not an API key and it is safe to put in a page. The `data-host` attribute appears when the agent is served under a path, as it is on a hosted platform.

If your website signs its users in, the site's **server** can also pass who the user is, so the widget knows them. It sends `data-user-id`, `data-user-ts` and `data-user-hmac`, signed with an identity secret that stays on your server. Never compute these in the browser. The signing function is `sign_identity` in [`agentogami/hosts/delivery_widget.py`](../agentogami/hosts/delivery_widget.py).

## 3. The API (OpenAI format)

Your software can talk to the agent with any OpenAI client. The agent answers on `POST /v1/chat/completions` and lists itself on `GET /v1/models`.

### Get a key

1. In Studio, open **Connect your software**. It lists your live agents.
2. Choose the agent and press **Create key**. Give it a name, such as "Order system".
3. Copy the key. It is shown **once**. Keep it on your server, never in a browser or an app.

A platform key starts with `alk_`. A key belongs to one agent. You can have up to 50 live keys per agent, and **Revoke** stops a key at once.

The same panel shows the exact base URL, copy-ready examples and a **Test connection** button.

### curl

```bash
curl "https://<your-host>/agents/<agent-slug>/v1/chat/completions" \
  -H "Authorization: Bearer $AGENTOGAMI_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"model": "agent", "user": "customer-1042",
       "messages": [{"role": "user", "content": "Where is my order 4417?"}]}'
```

### Python

```python
import os
from openai import OpenAI

client = OpenAI(
    base_url="https://<your-host>/agents/<agent-slug>/v1",
    api_key=os.environ["AGENTOGAMI_API_KEY"],
)

answer = client.chat.completions.create(
    model="agent",
    user="customer-1042",  # one id per customer
    messages=[{"role": "user", "content": "Where is my order 4417?"}],
)
print(answer.choices[0].message.content)
```

### JavaScript

```javascript
import OpenAI from "openai";

const client = new OpenAI({
  baseURL: "https://<your-host>/agents/<agent-slug>/v1",
  apiKey: process.env.AGENTOGAMI_API_KEY,
});

const answer = await client.chat.completions.create({
  model: "agent",
  user: "customer-1042", // one id per customer
  messages: [{ role: "user", content: "Where is my order 4417?" }],
});
console.log(answer.choices[0].message.content);
```

### How the agent reads your request

- **The agent keeps the conversation.** Send only the new message. The agent already holds the earlier turns, so it uses only the last `user` message of each request.
- **Send `user` for each of your customers.** A key stands for your whole system. The conversation is named by the key and the `user` field (or the `X-Agentogami-Session` header). Without it, two customers who both open with "Hi" share one conversation.
- **The `model` name is ignored.** The agent answers as itself. `GET /v1/models` lists its name.
- **`tools`, `functions` and `n` other than 1 are refused** with `400`. The agent's tools are part of the agent, not of the request.
- **Streaming works.** Set `stream: true`.
- **Sources.** Each answer carries `x_agentogami.citations`, a list of `{title, url}`.

### Slow answers and approvals

An answer is never lost, and the API never answers with a 5xx just because it is slow.

- **A slow answer** returns `202` with a fixed "still working" sentence and `x_agentogami: {run_id, status: "working"}`. The run goes on. Read the result later with `GET /agents/<agent-slug>/v1/runs/<run_id>` and the same key.
- **A write that needs approval** returns `200` with `x_agentogami: {run_id, status: "waiting_approval"}`. A person approves it in Studio. The caller, and the model, can never approve it. Then read the run by its id.

### Limits

These are the limits of a hosted platform. All are per key and are counted over a sliding minute. See [REFERENCE-PARAMETERS.md](REFERENCE-PARAMETERS.md), "Developer platform".

| Limit | Value |
|---|---|
| Questions that start a run | 30 a minute |
| Requests of any kind | 120 a minute |
| Answers being written at the same time | 4 |
| Live keys per agent | 50 |
| Wrong keys per address | 10 a minute, then `429` |

### Errors

Errors use OpenAI's error format: `{"error": {"message", "type", "code"}}`.

| Status | Code | What to do |
|---|---|---|
| `401` | `invalid_api_key` | The key is wrong, revoked, or belongs to another agent. The answer never says which. |
| `400` | `unsupported_parameter` | Remove `tools`, `functions` or `n`. |
| `403` | `internal_agent` | An internal agent takes no developer keys. |
| `409` | `session_busy` | The agent is still writing the answer to this conversation. Wait for the run named in `x_agentogami.run_id`. |
| `429` | `rate_limit_exceeded`, `too_many_concurrent_runs`, `agent_busy` | Wait the number of seconds in the `Retry-After` header, then try again. |
| `503` | `agent_unavailable` | The agent is not serving right now, for example while it restarts. `Retry-After` says when to try again. |

A `429` from a hosted platform also carries `X-RateLimit-Limit`, `X-RateLimit-Remaining` and `X-RateLimit-Reset`.

## 4. MCP

MCP lets an AI app such as Claude, Cursor or VS Code ask your agent questions. The agent serves a stateless **Streamable HTTP** MCP server.

- **Address:** `https://<your-host>/agents/<agent-slug>/mcp` on a hosted platform, or `/mcp` on a single agent.
- **Key:** the same key as the API, sent as `Authorization: Bearer <key>`.
- **Tools:** `ask(message, conversation_id?)` sends one message and returns the answer with its sources. `get_run(run_id, wait_s?)` checks a run that was still working.
- **Resource:** `agent://card` describes the agent.
- **Governed:** an MCP client can never approve a write. A write waits for a person in Studio.

The Connect panel shows the MCP URL and a ready example for each app. If MCP is not on yet for an agent, stop and start the agent once.

### Claude Code

```bash
claude mcp add --transport http --scope project my-agent \
  'https://<your-host>/agents/<agent-slug>/mcp' \
  --header 'Authorization: Bearer ${AGENTOGAMI_API_KEY}'
```

The single quotes matter: Claude Code saves the name of the variable in `.mcp.json`, not the key.

### Cursor

Save this as `.cursor/mcp.json`:

```json
{
  "mcpServers": {
    "my-agent": {
      "url": "https://<your-host>/agents/<agent-slug>/mcp",
      "headers": { "Authorization": "Bearer ${env:AGENTOGAMI_API_KEY}" }
    }
  }
}
```

The Connect panel also has examples for Claude Desktop, VS Code, Windsurf and Python.

### MCP limits

- `ask` starts a run, so it counts against the 30 runs a minute of the key.
- `ask` waits up to 50 seconds for the answer. After that it returns `status: working` with a `run_id`. Use `get_run` with `wait_s` (0 to 60 seconds) to wait for it.
- A browser request from another website is refused with `403`.

## Addresses: your own server or a hosted platform

| Where the agent runs | Chat page | Widget | API and MCP | Keys |
|---|---|---|---|---|
| **A platform with Studio** (hosted, or your own with Go live set up) | `https://<host>/agents/<slug>/chat` | `https://<host>/agents/<slug>/widget.js` | `https://<host>/agents/<slug>/v1` and `/mcp` | `alk_...`, made in **Connect your software** |
| **An agent appliance** (one agent, one container) | `http://<host>:8080/chat` | `http://<host>:8080/widget.js` | `http://<host>:8080/v1` and `/mcp` | `ak_...`, made by the owner in the console at `/console` |

- **`<slug>` is the agent's public address word.** It is the agent's name plus six random characters. Studio shows it. It is not secret, and it does not give access: every call to the API still needs a key.
- **Run it yourself.** The default Docker Compose stack runs Studio and the designer. Studio then says "Not switched on here" for keys until the operator sets `AGENTOGAMI_SECRET_DEVELOPER_GATEWAY` and `AGENTOGAMI_PUBLIC_URL` and runs the Go live deployer. See [SELF-HOSTING.md](SELF-HOSTING.md). To serve one agent without any of that, package it as an appliance: [`deploy/appliance/README.md`](../deploy/appliance/README.md).
- **Use a hosted platform.** Studio shows the exact addresses in the agent's Connect panel.
- **Behind a reverse proxy.** Set `AGENTOGAMI_TRUST_PROXY=1` only when the proxy overwrites `X-Forwarded-For`. Without it, visitors' limits cannot tell visitors apart, and the platform's public chat door stays closed.

## Turning a door off

| Door | How to turn it off |
|---|---|
| Chat page and widget | **Settings → Where people reach it → Turn off the public link.** Both stop together. On an appliance the chat channel comes from the agent's deploy file (`public_widget`): see "The chat channel" in [`deploy/appliance/README.md`](../deploy/appliance/README.md). |
| Widget on one website | Remove the website from the allowed websites. |
| API and MCP | **Revoke** the key in **Connect your software**. Revocation is immediate. On an appliance, the owner revokes it in the console. |
| Everything | **Stop** the agent in Studio. Its data is kept. |

## Next

- [Self-hosting](SELF-HOSTING.md): production settings, team sign-in and the appliance.
- [Writing governed tools and MCP](MCP-AND-TOOLS.md): what the agent can do once people reach it.
- [Reference parameters](REFERENCE-PARAMETERS.md): every limit and where it comes from.
