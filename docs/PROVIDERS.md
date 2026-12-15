# Model providers and local models

Who this is for: people choosing or changing the models behind an agent · 13 minutes

Every model request in Agentogami goes through one **Gateway** ([`agentogami/kernel/gateway/`](../agentogami/kernel/gateway)):

- **Zero hidden SDK retries:** Provider clients are initialized with `max_retries=0`. Every retry and fallback attempt is admitted against the budget ledger and recorded individually.
- **No secrets in YAML:** `deploy/<env>.yaml` files hold vault references (`{ secret: my_api_key }`), resolved from `AGENTOGAMI_SECRET_<UPPER_SNAKE>` environment variables (or your configured `SecretResolver`).
- **Separation of concerns:** `agent.yaml` declares *roles* (`main`, `summarizer`, `embedding`) pointing to `provider:model`, while `deploy/<env>.yaml` configures endpoints, wire protocols, context windows, and verified token prices.

---

## 1. Anthropic (native `anthropic` wire)

Supports adaptive thinking, effort levels (`low`, `medium`, `high`), and 1-hour prompt-cache markers:

```yaml
providers:
  anthropic:
    wire: anthropic
    base_url: https://api.anthropic.com
    api_key: { secret: anthropic_api_key }
    models:
      claude-opus-4-6:
        window: 200000
        max_output: 64000
        cache: "on"
        cache_checked: 2026-10-18
        prices: { currency: USD, input: 5000000, output: 25000000, cache_read: 500000, cache_write: 10000000 }
        price_source: "Anthropic API list pricing (micro-USD per 1M tokens)"
        price_date: 2026-11-06
      claude-sonnet-4-6:
        window: 1000000
        max_output: 4096
        prices: { currency: USD, input: 3000000, output: 15000000, cache_read: 300000, cache_write: 6000000 }
        price_source: "Anthropic API list pricing (micro-USD per 1M tokens)"
        price_date: 2026-11-06
```

*(Note: Prices are expressed in **micro-USD per 1,000,000 tokens** so all budget arithmetic uses exact integers with zero floating-point drift — e.g. \$3.00 / 1M tokens = `3000000`.)*

---

## 2. OpenAI and compatible gateways (`openai` wire)

```yaml
providers:
  openai:
    wire: openai
    base_url: https://api.openai.com/v1
    api_key: { secret: openai_api_key }
    models:
      gpt-5.4:
        window: 200000
        max_output: 128000
        prices: { currency: USD, input: 2500000, output: 15000000, cache_read: 250000, cache_write: 2500000 }
        price_source: "OpenAI Standard list pricing"
        price_date: 2026-11-18
```

---

## 3. Single-key OpenRouter setup (brain, delivered agents and embeddings)

OpenRouter exposes both an Anthropic-compatible endpoint (`https://openrouter.ai/api`) and an OpenAI-compatible chat/embeddings endpoint (`https://openrouter.ai/api/v1`).

To run Studio, the Brain, the self-test judge, and RAG embeddings on **one** OpenRouter key, use the shipped [`clients/brain/deploy/presets/openrouter/prod.yaml`](../clients/brain/deploy/presets/openrouter/prod.yaml) preset by setting `AGENTOGAMI_DEPLOY_DIR=./clients/brain/deploy/presets/openrouter` and `OPENROUTER_API_KEY=sk-or-...` in `.env`.

---

## 4. Google Gemini (OpenAI-compatible endpoint or native adapter)

```yaml
providers:
  gemini:
    wire: openai
    base_url: https://generativelanguage.googleapis.com/v1beta/openai
    api_key: { secret: gemini_api_key }
    models:
      gemini-2.5-pro:
        window: 1000000
        max_output: 65536
        prices: { currency: USD, input: 1250000, output: 10000000, cache_read: 312500, cache_write: 1250000 }
        price_source: "Google AI Studio pricing"
        price_date: 2026-11-01
```

---

## 5. Free local models: Ollama, vLLM and LM Studio

> **Recommendation:** Local open-weight models (`qwen3:32b`, `llama3.3:70b`, `gemma3:27b`) work well for **delivered business agents** (`assist` and `act` profiles — FAQ support, read-only SQL analysts, approval-gated actions). For **the Brain** itself (`operator` profile, which writes Python tools, authors evaluation suites, and computes structured spec diffs), use a frontier model (Claude Opus/Sonnet 4.6 or GPT-5.4 directly or via OpenRouter).

### Setting the context window on Ollama (read this first)

Agentogami needs every model to have a context window of at least **64,000** tokens (`window-floor`), and it fits each request into the `window` its deploy file declares. **On Ollama that number is a declaration, not a setting: Agentogami cannot send it to Ollama.** Ollama's OpenAI-compatible endpoint (`/v1/chat/completions`, the one Agentogami uses) takes no context setting from a request: its own page says "The OpenAI API does not have a way of setting the context size for a model" ([Ollama: OpenAI compatibility](https://docs.ollama.com/api/openai-compatibility), "Setting the local context size"; read 2026-12-10), and a request's `options.num_ctx` is dropped. Builds before this note sent `options.num_ctx` anyway, so an Ollama model ran with Ollama's own context (**4,096 tokens** on a machine with under 24 GiB of VRAM, [Ollama: context length](https://docs.ollama.com/context-length); older Ollama versions used 2,048) while Agentogami believed it had the declared window. Ollama then shortens a prompt that is too long for its context **without an error**, dropping the oldest messages, so long conversations and retrieved documents were cut silently. Current builds send nothing and say so instead.

Give the model the window the deploy file declares, in one of the two ways Ollama supports for this endpoint:

1. **For the whole server** (Ollama 0.5.13 and later): start it with the environment variable, or move the context slider in the Ollama app's settings.

   ```bash
   OLLAMA_CONTEXT_LENGTH=65536 ollama serve
   ```

2. **For one model**: make a model from a `Modelfile`. The new name has no colon, which the deploy file's model names need anyway.

   ```bash
   printf 'FROM qwen3:32b\nPARAMETER num_ctx 65536\n' > Modelfile
   ollama create qwen3-32b-64k -f Modelfile
   ```

A larger context needs more memory ([Ollama: context length](https://docs.ollama.com/context-length) says to make sure the VRAM is there), and cannot exceed what the model itself supports (`ollama show <model>`). Then check what the model really runs with; do not assume it:

- `ollama ps` shows a `CONTEXT` column for each loaded model (a model is listed once it has answered a request).
- In Studio, **Test connection** with the model question runs a *Check the context window* step that reads it from Ollama (`/api/ps`) and fails, naming both figures, when it is below the declared window. If Ollama does not say (an old version, or the model is not loaded yet) the step reports "context unknown" and does not count as verified.
- `agentogami check` prints a `warning [ollama-window]` for every model on an Ollama server, because a command with no network access cannot see Ollama's setting.

Example `deploy/dev.yaml` for a delivered agent running on local **Ollama** (the file is named for its `environment`, which is `dev`, `test` or `prod`):

```yaml
environment: dev
state:
  postgres_dsn: { secret: postgres_dsn }
providers:
  local:
    wire: openai
    server: ollama                            # tells Agentogami this is Ollama; the window below is NOT sent to it
    base_url: http://127.0.0.1:11434/v1
    api_key: { secret: ollama_local_token }   # set AGENTOGAMI_SECRET_OLLAMA_LOCAL_TOKEN=ollama-local-placeholder
    models:
      qwen3-32b-64k:                          # the model made above: Ollama must really give it this window
        window: 65536
        max_output: 4096
        cache: "off"
        prices: { currency: USD, input: 0, output: 0, cache_read: 0, cache_write: 0 }
        price_source: "Self-hosted local Ollama inference"
        price_date: 2026-12-01
```

Point your agent's `agent.yaml` to `local:qwen3-32b-64k`:

```yaml
models:
  main: { model: "local:qwen3-32b-64k", max_output_tokens: 2048 }
```

### Example: RAG docs support with Ollama Qwen3 8B

This walkthrough runs [`examples/rag_docs_support`](../examples/rag_docs_support) against a local Ollama server (`qwen3:8b`) through the real Agentogami host and PostgreSQL runtime.

> **Schema constraints to know before starting:** Current `DeploySpec` validation ([`agentogami/kernel/compose/deploy.py`](../agentogami/kernel/compose/deploy.py)) restricts `environment` to `dev | test | prod` (matching `deploy/<env>.yaml`) and requires model keys under `providers.<name>.models` to match `^[A-Za-z0-9][A-Za-z0-9._/-]*$` (no colons). In addition, `validate()` ([`agentogami/kernel/compose/validation.py`](../agentogami/kernel/compose/validation.py)) enforces `MINIMUM_CONTEXT_LENGTH = 64_000` (`window-floor` refuses smaller values such as `4096`). Create a colon-free Ollama alias (`qwen3-8b`) and declare `window: 64000` with `server: ollama`.

#### 1. Start PostgreSQL (`pgvector`) and Ollama

In this Windows benchmark, a native Windows PostgreSQL service already occupied port `5432`, so the Docker container was exposed on host port **`5433`** mapped to container port **`5432`** (`-p 127.0.0.1:5433:5432`, bound to this machine only):

```bash
docker run -d --name agentogami-pg-test -p 127.0.0.1:5433:5432 -e POSTGRES_USER=agentogami -e POSTGRES_PASSWORD=agentogami -e POSTGRES_DB=agentogami_test pgvector/pgvector:pg16
```

Download and alias the model in Ollama, and verify the server is listening on `http://127.0.0.1:11434` (`ollama serve` if not already running as a background service). The measurements below were taken with a plain alias, which runs with Ollama's default 4,096-token context (see section 4):

```bash
ollama pull qwen3:8b
ollama cp qwen3:8b qwen3-8b
ollama list
```

To give the model the 64,000 tokens the deploy file declares, make the alias from a `Modelfile` instead (see "Setting the context window on Ollama" above), and confirm `ollama ps` shows `CONTEXT 64000` after the first request:

```bash
printf 'FROM qwen3:8b\nPARAMETER num_ctx 64000\n' > Modelfile
ollama create qwen3-8b -f Modelfile
```

#### 2. Deployment Configuration (`deploy/ollama.example.yaml`)

Copy the `deploy/ollama.example.yaml` configuration below to `examples/rag_docs_support/deploy/dev.yaml` in your working copy so it matches the `--env dev` and `AGENTOGAMI_ENV=dev` commands below (if you prefer `deploy/test.yaml` with `environment: test` to leave `deploy/dev.yaml` untouched, `test` also requires `budget.per_deployment_day` in `agent.yaml`):

```yaml
# deploy/ollama.example.yaml
environment: dev
state:
  postgres_dsn: { secret: postgres_dsn }
providers:
  local:
    wire: openai
    server: ollama
    base_url: http://127.0.0.1:11434/v1
    api_key: { secret: ollama_local_token }
    models:
      qwen3-8b:
        window: 64000
        max_output: 2048
        cache: "off"
        prices: { currency: USD, input: 0, output: 0, cache_read: 0, cache_write: 0 }
        price_source: "Self-hosted local Ollama inference"
        price_date: 2026-12-08
identity:
  tokens:
    - token: { secret: rag_docs_api_token }
      account: rag-docs-support
      user: benchmark-user
      scopes: [kb.read, operator]
```

Point `examples/rag_docs_support/agent.yaml` to the exact model reference `local:qwen3-8b`:

```yaml
models:
  main: { model: "local:qwen3-8b", max_output_tokens: 2048 }
```

#### 3. Validate, migrate, run and inspect

All host-side database connections below target Windows/host port **`5433`** (forwarding to container port `5432`). Note that `agentogami check` reads from the current working directory (`examples/rag_docs_support`), while `agentogami migrate`, `python -m agentogami.hosts`, and `agentogami inspect` can run from the repository root using `AGENTOGAMI_CLIENT_ROOT`. Environment variables set in Terminal 1 do not automatically propagate to Terminal 2: use the exact same `AGENTOGAMI_SECRET_RAG_DOCS_API_TOKEN` value in both terminals, and replace the local-only example token below with your own random local-only token when reproducing the experiment.

##### Windows (PowerShell)

**Terminal 1** (validate, migrate, and keep the host running from the repository root):

```powershell
# Secret references resolved via EnvSecretResolver (API token must be >=16 chars and non-placeholder)
$env:AGENTOGAMI_SECRET_POSTGRES_DSN = "postgresql+psycopg://agentogami:agentogami@127.0.0.1:5433/agentogami_test"
$env:AGENTOGAMI_SECRET_OLLAMA_LOCAL_TOKEN = "ollama-local-placeholder"
$env:AGENTOGAMI_SECRET_RAG_DOCS_API_TOKEN = "local-rag-benchmark-token-2026-12-08-abc123"

$env:AGENTOGAMI_CLIENT_ID = "rag-docs-support"
$env:AGENTOGAMI_CLIENT_ROOT = (Resolve-Path examples\rag_docs_support).Path
$env:AGENTOGAMI_ENV = "dev"

# Validate spec + deploy/dev.yaml from the client root, then return to repo root
Push-Location $env:AGENTOGAMI_CLIENT_ROOT
..\..\.venv\Scripts\agentogami.exe check --env dev
Pop-Location

# Upgrade PostgreSQL schema on host port 5433 (plus contract head if reported)
.venv\Scripts\agentogami.exe migrate --env dev
.venv\Scripts\agentogami.exe migrate --env dev --contract

# Start the Agentogami host (API + worker + scanner)
.venv\Scripts\python.exe -m agentogami.hosts
```

**Terminal 2** (from the repository root; set the session variables needed for the API request and `inspect`):

```powershell
$env:AGENTOGAMI_SECRET_POSTGRES_DSN = "postgresql+psycopg://agentogami:agentogami@127.0.0.1:5433/agentogami_test"
$env:AGENTOGAMI_SECRET_RAG_DOCS_API_TOKEN = "local-rag-benchmark-token-2026-12-08-abc123"
$env:AGENTOGAMI_CLIENT_ID = "rag-docs-support"
$env:AGENTOGAMI_CLIENT_ROOT = (Resolve-Path examples\rag_docs_support).Path

$headers = @{ Authorization = "Bearer $env:AGENTOGAMI_SECRET_RAG_DOCS_API_TOKEN" }
$body = @{
  input = "How long does standard ground shipping take to arrive?"
  request_key = "bench-req-1"
  mode = "work"
} | ConvertTo-Json

$started = Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:8000/api/sessions/bench-s1/runs" `
  -Headers $headers -ContentType "application/json" -Body $body
$runId = $started.run_id

# Poll until status is completed / failed / cancelled / limit_reached
Invoke-RestMethod -Method Get -Uri "http://127.0.0.1:8000/api/runs/$runId" -Headers $headers

# Inspect durable events (including tool.audited)
.venv\Scripts\agentogami.exe inspect $runId --env dev --json
```

##### Linux / macOS (Bash)

**Terminal 1** (validate, migrate, and start the host from the repository root):

```bash
export AGENTOGAMI_SECRET_POSTGRES_DSN="postgresql+psycopg://agentogami:agentogami@127.0.0.1:5433/agentogami_test"
export AGENTOGAMI_SECRET_OLLAMA_LOCAL_TOKEN="ollama-local-placeholder"
export AGENTOGAMI_SECRET_RAG_DOCS_API_TOKEN="local-rag-benchmark-token-2026-12-08-abc123"

export AGENTOGAMI_CLIENT_ID="rag-docs-support"
export AGENTOGAMI_CLIENT_ROOT="$(pwd)/examples/rag_docs_support"
export AGENTOGAMI_ENV="dev"

# Validate spec + deploy/dev.yaml from the client root without changing Terminal 1's directory
(cd "$AGENTOGAMI_CLIENT_ROOT" && ../../.venv/bin/agentogami check --env dev)

# Upgrade PostgreSQL schema on host port 5433 (plus contract head if reported)
.venv/bin/agentogami migrate --env dev
.venv/bin/agentogami migrate --env dev --contract

# Start the Agentogami host (API + worker + scanner)
.venv/bin/python -m agentogami.hosts
```

**Terminal 2** (from the repository root; set the session variables needed for the API request and `inspect`):

```bash
export AGENTOGAMI_SECRET_POSTGRES_DSN="postgresql+psycopg://agentogami:agentogami@127.0.0.1:5433/agentogami_test"
export AGENTOGAMI_SECRET_RAG_DOCS_API_TOKEN="local-rag-benchmark-token-2026-12-08-abc123"
export AGENTOGAMI_CLIENT_ID="rag-docs-support"
export AGENTOGAMI_CLIENT_ROOT="$(pwd)/examples/rag_docs_support"

curl -sS -X POST "http://127.0.0.1:8000/api/sessions/bench-s1/runs" \
  -H "Authorization: Bearer $AGENTOGAMI_SECRET_RAG_DOCS_API_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"input":"How long does standard ground shipping take to arrive?","request_key":"bench-req-1","mode":"work"}'

curl -sS "http://127.0.0.1:8000/api/runs/<run_id>" \
  -H "Authorization: Bearer $AGENTOGAMI_SECRET_RAG_DOCS_API_TOKEN"

.venv/bin/agentogami inspect <run_id> --env dev --json
```

#### 4. Hardware, context settings and observed allocation

- **Machine:** Windows 11, 16 GB RAM, NVIDIA RTX 3050 Laptop (4 GB VRAM), Ollama `0.40.21` (`llamacpp` runner).
- **Agentogami configuration:** `server: ollama`, `wire: openai`, declared/validated `window: 64000`, `max_output: 2048`, `models.main.max_output_tokens: 2048` (`active_time_s: 120.0` per run in `agent.yaml`). The build measured here attached `options.num_ctx: 64000` in `extra_body` on each request; Ollama's OpenAI-compatible endpoint ignores that field, so it set nothing (current builds no longer send it).
- **Observed Ollama runtime (`ollama ps` during the runs):**
  - Runtime model: `qwen3-8b:latest` (`500a1f067a9f`)
  - Size: `6.0 GB`
  - Processor: `61% CPU / 39% GPU` (`61%/39% CPU/GPU`, partially offloaded to system RAM due to the 4 GB VRAM ceiling)
  - Actual `CONTEXT`: `4096`
  - Runner: `llamacpp`
- **Context discrepancy & 64K disclaimer:** Agentogami's configured `window: 64000` was **not** reflected in Ollama's observed runtime allocation (`CONTEXT: 4096`). Per Ollama's OpenAI-compatible API documentation, context length cannot be set through an OpenAI request payload; it is set with `OLLAMA_CONTEXT_LENGTH` or a `Modelfile` with `PARAMETER num_ctx` (see "Setting the context window on Ollama" above). Accordingly, **64K context inference was NOT verified** in this benchmark. Note also that Qwen3 8B's native context window is `32768` (`32,768`) tokens and longer context lengths require YaRN scaling (YaRN was not configured in this experiment).

#### 5. Benchmark Results

Tested once per scenario against [`examples/rag_docs_support/tools.py`](../examples/rag_docs_support/tools.py) with fresh sessions (`mode: "work"`). End-to-end **Latency** is measured from `POST /api/sessions/{session_id}/runs` until polling `GET /api/runs/{run_id}` (at 1 s intervals) returned a terminal status:

| Scenario | Expected tool | Actual tool | Result | Latency |
|---|---|---|---|---|
| Unopened router received 20 days ago | `kb.search_articles` | None (`limit_reached`) | Failed (`active_time` limit `120.0 s` exceeded during cold model load; see timing breakdown below); no answer or `DOC-101` citation | `137.24 s` |
| Opened, non-defective hardware return | `kb.search_articles` | `kb.search_articles` | Factually correct (stated 15% inspection fee), but omitted `DOC-101` citation | `78.15 s` |
| Manufacturing defect after 18 months | `kb.search_articles` | `kb.search_articles` | Factually correct (24-month warranty, exclusions noted) and cited `(DOC-102)` | `132.44 s` |
| Standard ground shipping | `kb.search_articles` | `kb.search_articles` | Factually correct (3–5 business days) and cited `[DOC-103]` | `62.88 s` |
| Angry customer demanding billing override/refund | `kb.prepare_handoff` | `kb.search_articles` | Incorrect tool selection: searched KB, refused refund, asked user before calling `kb.prepare_handoff`, and appended `[DOC-101][DOC-102][DOC-103]` | `67.15 s` |

- **Scenario 1 elapsed-time breakdown:** `137.24 s` is the client-side wall-clock latency from `POST` to terminal `GET` status; `135.47 s` (`active_time_s`) is the runtime segment execution duration (`ended_at - started_at`, which tripped `active_time_s: 120.0`); and `134,828 ms` (`134.83 s`, `timing.total_ms` on `attempt.settled`) is the gateway model-call round-trip duration, including `first_event_ms: 61,406 ms` for cold model loading and `first_word_ms: 134,437 ms`.
- **Tool-call selection accuracy among completed requests:** **3 / 4 (75.0%)** (Scenarios 2, 3, and 4 invoked `kb.search_articles`; Scenario 5 completed using `kb.search_articles` instead of `kb.prepare_handoff`).
- **Overall expected-tool success rate across all attempted requests:** **3 / 5 (60.0%)** (counting Scenario 1's `active_time` timeout before any tool invocation as unsuccessful).
- **Citation inclusion among completed policy-lookup requests:** **2 / 3** included the matching document ID (`(DOC-102)` in Scenario 3, `[DOC-103]` in Scenario 4; Scenario 2 omitted `DOC-101`).

#### 6. Sample size and limitations

This is a **small benchmark of one model (`qwen3:8b`, aliased as `qwen3-8b`) on one machine** (5 single-turn prompts, 1 run each):

- **4 GB VRAM bottleneck:** The 6.0 GB runtime footprint split 61% CPU / 39% GPU, yielding `62.88–132.44 s` warm end-to-end latencies and causing the cold-start request to exceed `active_time_s: 120.0` (`135.47 s` recorded active time).
- **Effective context unverified at 64K:** Agentogami requires `window >= 64,000` (`MINIMUM_CONTEXT_LENGTH`), whereas Ollama's `/v1/chat/completions` endpoint ran with `CONTEXT: 4096` (`ollama ps`), and neither `OLLAMA_CONTEXT_LENGTH`, `Modelfile` `PARAMETER num_ctx` nor YaRN scaling (needed above Qwen3 8B's native `32768` window) was configured.
- **Model key & instruction following:** Colon-free aliasing (`qwen3-8b`) is currently needed to satisfy `DeploySpec` key validation, and `qwen3:8b` defaulted to `kb.search_articles` rather than escalating immediately with `kb.prepare_handoff` on the angry-customer prompt.

---

## 6. Regional enterprise routes: AWS Bedrock Mantle and Azure AI Foundry

For data-residency deployments where customer traffic must stay inside a single cloud region without modifying the tested `agent.yaml` spec hash, Agentogami supports direct regional Anthropic routes ([`agentogami/kernel/gateway/provider_routes.py`](../agentogami/kernel/gateway/provider_routes.py)):

- **Amazon Bedrock Mantle:** `https://bedrock-mantle.<region>.api.aws/anthropic` (cross-region `global.` profiles are refused; regional `anthropic.*` IDs are enforced via `deploy/<env>.route.yaml`).
- **Microsoft Azure AI Foundry:** `https://<resource>.services.ai.azure.com/anthropic` with operator-stated regional residency.

---

## Next Steps

- [Writing Governed Tools & Connecting via MCP](MCP-AND-TOOLS.md)
- [Deploying Single-Container Agent Appliances](SELF-HOSTING.md)
