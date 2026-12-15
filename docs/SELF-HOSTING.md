# Self-hosting

Who this is for: people who run Agentogami on their own server · 12 minutes

Agentogami supports two self-hosting topologies:

1. **Full Studio + Brain Stack ([`docker-compose.yml`](../docker-compose.yml)):** Runs PostgreSQL (`pgvector`), OCR, database migrations, Studio UI, and the resident Brain so your team can design, test, approve, and manage agents in the browser.
2. **Single-Container Agent Appliance ([`deploy/appliance/`](../deploy/appliance/README.md)):** Packages **one** built and approved agent (`agent.yaml` + custom tools + embedded knowledge index + web chat UI + `/v1` API + `/mcp` endpoint) into a single self-contained container for air-gapped or per-department deployment.

---

## 1. Running the full platform in production

**Docker version.** On Docker Engine 25 or later a served agent starts faster, because its health checks are probed every second while it starts. Older engines work as before, with the longer wait: the Go live deployer reads its Docker server's version and uses the faster checks only from 25 on.

### Architecture

```text
Internet / Tailscale / Corporate VPN
          │
   Reverse Proxy (TLS: Caddy / Nginx / Cloudflare Tunnel)
          │  (forwards X-Forwarded-For when AGENTOGAMI_TRUST_PROXY=1)
          ▼
   ┌─────────────────────────────────────────────────────┐
   │  app (Agentogami Host + Studio UI, port 8000,       │
   │       non-root uid 10001)                           │
   └──────────┬──────────────────────────┬───────────────┘
              │                          │
              ▼                          ▼
   ┌──────────────────────┐   ┌──────────────────────────┐
   │ postgres             │   │ ocr                      │
   │ (pgvector:pg16)      │   │ (Tesseract + PDFium,     │
   │ forward-only schema  │   │  no outbound network)    │
   └──────────────────────┘   └──────────────────────────┘
```

### Production hardening checklist

| Setting | Recommended Value | Why |
|---|---|---|
| **Bind Address** | `STUDIO_BIND=127.0.0.1` behind TLS reverse proxy | Never expose plaintext HTTP directly on `0.0.0.0` over a public interface. |
| **Reverse Proxy Trust** | `AGENTOGAMI_TRUST_PROXY=1` (only behind a proxy that strips spoofed `X-Forwarded-For`) | Ensures per-IP rate limits on login and public chat read the real client IP rather than the proxy IP. |
| **Access Token** | `STUDIO_ACCESS_TOKEN` >= 32 random hex/base64 chars | Startup validation refuses short or placeholder tokens (`MIN_TOKEN_CHARS = 16`). |
| **Google OAuth (Optional)** | Configure `identity.google` in `deploy/prod.yaml` with `public_origin: https://...`, and set both `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` (both empty: off) | Uses `__Host-` single-use HMAC-signed OIDC flow cookies with strict `azp`, `iat`, and `nonce` checks. |
| **Database Backups & Upgrades** | `pg_dump -Fc` before `agentogami migrate` | Migrations are strictly **forward-only** (no `alembic downgrade`): old application containers remain compatible with additive schemas for safe rollbacks. |
| **Generated Modules Across Upgrades** | Keep every `src/agentogami_*` folder of the client folder when you replace it with a new release's copy | The engine writes a built agent's approved queries, connectors, designed tools and connected MCP servers there; each is named by its content hash and checked at every start, so one that is missing after an upgrade refuses the agent (the log names the module and the check). |
| **Sandbox Socket Isolation** | Only enable [`docker-compose.sandbox.yml`](../docker-compose.sandbox.yml) on dedicated builder hosts | Keeps `/var/run/docker.sock` unmounted on hosts that only run read/API agents without code execution. |
| **Designed Agents' Day Limit** | `AGENTOGAMI_DESIGNED_AGENT_DAY_LIMIT` unset (5 a day in the deploy file's budget currency), or a positive amount such as `20.00` | The day spending limit an agent gets when its design names none. It is held to `budget.per_deployment_day` in the deploy file, which stays the most anyone may set; an unusable value refuses the start. Once a live agent has spent its limit in a day (UTC), it stops answering until the next day. |


### Team sign-in: builders and members

By default one shared access token signs in to Studio. To let colleagues sign in as themselves, turn on Google sign-in for the owner and let the owner invite people. Two roles can be invited:

- **Builder:** works on the account's agents as the owner does: designs, builds, tests, connects tools, manages webhooks, changes an agent's model, takes it live or stops it. A builder sees everything in the account's agents (their files, spec, knowledge and conversations), but cannot delete an agent, export or download its package to run elsewhere, make developer keys, change provider keys or provider defaults, invite or remove people, or use billing. Every other route answers a builder 403 `owner_only`, also routes added later and host-plugin routes that do not opt in.
- **Member:** talks to the account's live team agents and nothing else.

Google sign-in is on only when `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` are both set. With both empty (the default), it is off even though the shipped deploy file has an `identity.google` section: the host logs one line saying so, Studio shows the token sign-in and no Google button, and the token is the only sign-in. The token then also does what only a Google admin may do where Google is on, such as saving provider keys in the Operator area. If only one of the two is set, or a value is a placeholder or too short, the host refuses to start, so a half-set or mistyped production never quietly loses Google sign-in.

Steps:

1. Make a Google OAuth client (type "Web application") with the redirect address `https://<your address>/api/auth/google/callback`. Put its id and secret in `.env` as `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`.
2. In your deploy file (`prod.yaml` in `AGENTOGAMI_DEPLOY_DIR`), set `identity.google.public_origin` to your address, exactly as the browser shows it (`https://studio.example.com`). Give `identity.google.allow` one entry, the owner, with **the same `account`, `user`, `scopes`, `roles` and `client_staff` as the token in `identity.tokens`**. The owner then signs in to the account the token built, and keeps every agent made with the token so far.
3. Remove `identity.google.invite_grant`, unless the admin panel should also invite people to separate accounts of their own.
4. Leave open sign-up off (`AGENTOGAMI_GOOGLE_OPEN_SIGNUP` unset).
5. In `.env`, set `AGENTOGAMI_TEAM_INVITES=1`. Behind nginx, Caddy or another proxy that overwrites `X-Forwarded-For`, also set `AGENTOGAMI_TRUST_PROXY=1`.
6. Restart (`docker compose up -d`), sign in with the owner's Google address, and invite people under **Settings → Team**, as builder or member.

The token keeps working and acts as the owner.

Limits of this version:

- **One Home conversation per account.** The owner and the builders share the Home conversation with the designer; separate conversations per person are not in this version.
- **Records name the account.** Agents, runs and changes are the account's. Which person made a change is in the host's log (`team: request account=... person=... role=... <METHOD> <route>`), not in the records.
- **When a builder is removed**, everything they made stays the account's, and their open Studio tabs stop within 15 seconds. They may still hold what they were shown or made outside Studio: a webhook signing secret (rotate it), a link inviting someone to enter a credential (it expires after 24 hours), and connections they signed in to with their own account (remove them under Connections).
- An account whose owner signs in as more than one principal cannot have builders.

### QA sign-in for automated checks of team roles

This is for one thing: letting the operator's own automated checks (a script, a Playwright run) sign in as an owner, a builder and a member, so the team roles can be tested without real Google accounts. **Leave it out of a deployment that does not need it.** With no `qa_people` in the deploy file, the route below does not exist.

A QA person is not a new kind of account. The QA path only replaces Google's answer: the secret names an address, and that address then goes through the same admission as a Google sign-in (the allow list, an invitation from the account's owner, otherwise refused) and gets the same Studio session. Its role comes from the team's records, never from the request, and the builder gate applies to it exactly as to a Google builder.

1. Add `qa_people` to the deploy file only once a release that supports it is deployed and settled, never in the same deploy as the upgrade: the previous release refuses a deploy file with a field it does not know, so rolling back would not start.
2. Pick addresses at a reserved top-level domain (`.test`, `.example`, `.invalid` or `.localhost`). No Google account can have such an address, so a QA secret can never act as a real person. Any other address is refused when the deploy file loads. Make them unguessable, for example `builder-k3v9q2@x7m4p1.test` (`openssl rand -hex 3` for each part): a QA address joins only an account owned by another QA address, but do not copy the ones below.
3. Make one random secret per address (`openssl rand -hex 32`). A secret shorter than 32 characters, with fewer than 8 different characters, made of one piece repeated, a placeholder, or one that repeats another secret of the deploy file is refused at start, without the value in the message. Pass each one to the host as a secret, like every other: in a Compose override, `AGENTOGAMI_SECRET_QA_OWNER_TOKEN: ${QA_OWNER_TOKEN}` under the `app` service's `environment`, with the value in `.env`.
4. In the deploy file, list them under `identity.google`, and give the QA owner an `allow` entry on the account the checks use (not your real account):

   ```yaml
   identity:
     google:
       public_origin: https://studio.example.com
       allow:
         - {email: owner-<random>@<random>.test, account: qa-account, user: qa-owner}   # plus the scopes and roles your checks need
       qa_people:
         - {email: owner-<random>@<random>.test,   token: {secret: QA_OWNER_TOKEN}}
         - {email: builder-<random>@<random>.test, token: {secret: QA_BUILDER_TOKEN}}
         - {email: member-<random>@<random>.test,  token: {secret: QA_MEMBER_TOKEN}}
   ```

   A test copy with no real Google client still needs `identity.google` and both of its secrets: give `client_id` and `client_secret` long random values. Google sign-in then fails, the QA path works. Left empty, Google sign-in is off, and the QA route with it.
5. Restart. The host logs a warning that QA sign-in is on, with the deployment's environment.
6. Sign in as the QA owner and invite the builder and the member as you would invite anyone (**Settings → Team**, or the team API with the owner's session). They join at their first QA sign-in. A QA address joins only an account owned by another QA address (here, the QA owner's); an invitation from any other account, yours included, is ignored, and a QA address never gets an account of its own through open sign-up.
7. Each check signs in with:

   ```bash
   curl -sS -c cookies.txt -X POST https://studio.example.com/api/auth/qa \
     -H "Origin: https://studio.example.com" \
     -H "Authorization: Bearer $QA_BUILDER_TOKEN"
   ```

   The answer is `{"signed_in": true}` with the Studio session cookie; use the cookie for the following requests. A new QA sign-in ends that address's earlier session, so each address holds one session at a time. A wrong secret answers 401 `not_a_qa_secret`, an address nobody admitted 403 `not_invited`, a request from another origin 403. QA sign-ins share the Google callback's limit: 30 per 15 minutes from one client address (its /64 for IPv6), then 429 `rate_limited`.

On a production deployment (`environment: prod`) a QA address never acts as the operator: a deploy file whose `allow` entry for a QA address sets `admin: true`, the `operator` scope or role, or `client_staff: true` is refused; the People page refuses to make a QA address an admin; and an admin flag already stored for one grants nothing (the host logs a warning naming the account). Sign the operator in with Google for admin work. Neither the secrets nor their hashes are written to the log, the events, the session records or the export; the host keeps only their hashes, in memory.

### Go live: where a live agent's model calls go

When Go live serves agents on your server (the Go live deployer, `python -m agentogami.hosts.golive_deployer --config <golive.yaml>`),
every agent, internal or customer-facing, runs on **your server's own model services** by default: the gateway and the provider keys
the deployer is configured with. A person who built an agent can take it live without any step by you. Studio, the agent's route
record and its export say so plainly: "this server's managed model services", with no named region.

To require instead that each customer-facing agent runs on a provider account in a named region (for example when a contract promises
where a client's data is processed), write `golive.routes.yaml` in the same folder as the deployer's config:

```yaml
policy: client        # managed (the default when there is no file) | client | test
```

Under `policy: client` a customer agent goes live only when its workspace is assigned to a direct route in `golive.deployments.yaml`
(same folder), or is listed under `exceptions:`; otherwise Go live is refused with the sentence "This agent serves customers, so it
needs a model route in a named region…". Internal agents keep your server's model services. `policy: test` serves everything and is
refused with `env: prod`. The deployer re-reads both files every minute and at every serve: no restart is needed.

The deployer fails closed whenever a file you wrote cannot be followed: a `golive.routes.yaml` that cannot be read, has an unknown key
or policy word, or names no policy is read as `policy: client`; a `golive.deployments.yaml` that is present but unusable refuses every
customer agent; and a workspace assigned to a route that fails its checks is refused, never served on your own model services instead.
Nothing an agent, its export or Studio sends can change the policy: only these files on the server can.

### Go live: after the server restarts

A live agent comes back by itself when the server restarts. Its long-running containers (the app, its database, the chat page and,
for an internal agent, the code sandbox) carry Docker's `restart: unless-stopped`, so Docker starts them again when it starts; the
one-shot steps (the database migration and the knowledge load) never restart. An agent someone stopped stays stopped: Stop removes
its containers (its data is kept), so there is nothing for Docker to start. Two things are yours: Docker must start at boot
(`systemctl enable docker`), and the deployer itself must be kept running, for example as a Compose service with
`restart: unless-stopped` or a systemd unit with `Restart=always`. While the deployer is down, the agents already live keep serving;
a Go live or Stop that someone asks for meanwhile waits in the queue and runs when the deployer is back.

---

## 2. Packaging a built agent as a single-container appliance

Once an agent passes its golden self-test in Studio, export its bundle from Studio (**Settings → Export / Download package**) or assemble an agent folder (`agent.yaml`, `tools/`, `knowledge/`) and build it with [`deploy/appliance/Dockerfile`](../deploy/appliance/Dockerfile).

See the complete appliance operator runbook in [`deploy/appliance/README.md`](../deploy/appliance/README.md) for:
- Embedded vs. external PostgreSQL modes
- Automatic knowledge vector loading on first boot
- Issuing and rotating `ak_` bearer keys for `/v1/chat/completions` and `/mcp`
- Built-in owner console (`/console`) for switching model providers or rotating API keys without rebuilding the image

## Next

- [Use your agent](USE-YOUR-AGENT.md): addresses, keys and limits for the chat page, widget, API and MCP.
- [Model providers](PROVIDERS.md): choose and configure models.
- [Reference parameters](REFERENCE-PARAMETERS.md): every limit and default.
