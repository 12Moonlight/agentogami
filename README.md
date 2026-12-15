<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/lockup-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/lockup-light.svg">
    <img alt="Agentogami" src="docs/assets/lockup-light.svg" height="56">
  </picture>
</p>

<h3 align="center">An AI engineer that designs, tests and ships your governed AI agent.</h3>

<p align="center">
  Tell it what you need. It interviews you, builds the agent, tests it, and puts it live.<br>
  Every model call, tool call, secret and approval runs under rules that code enforces.
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache_2.0-4F46E5.svg" alt="Apache 2.0 license"></a>
  <a href="https://github.com/agentogami/agentogami/actions/workflows/ci.yml"><img src="https://github.com/agentogami/agentogami/actions/workflows/ci.yml/badge.svg" alt="CI status"></a>
  <img src="https://img.shields.io/badge/python-3.12%2B-4F46E5.svg" alt="Python 3.12 or newer">
  <a href="docs/MCP-AND-TOOLS.md"><img src="https://img.shields.io/badge/MCP-Streamable_HTTP-C026D3.svg" alt="MCP"></a>
  <a href="https://agentogami.com"><img src="https://img.shields.io/badge/website-agentogami.com-4F46E5.svg" alt="agentogami.com"></a>
</p>

<p align="center">
  <a href="https://agentogami.github.io/agentogami/"><b>Docs</b></a> ·
  <a href="docs/QUICKSTART.md"><b>Quickstart</b></a> ·
  <a href="docs/SELF-HOSTING.md"><b>Self-hosting</b></a> ·
  <a href="CONTRIBUTING.md"><b>Contributing</b></a>
</p>

<p align="center">
  <b>English</b> ·
  <a href="docs/i18n/README.zh-CN.md">简体中文</a> ·
  <a href="docs/i18n/README.ja.md">日本語</a> ·
  <a href="docs/i18n/README.ko.md">한국어</a> ·
  <a href="docs/i18n/README.es.md">Español</a> ·
  <a href="docs/i18n/README.de.md">Deutsch</a> ·
  <a href="docs/i18n/README.ar.md">العربية</a>
</p>

---

## What is Agentogami

Agentogami is a platform for building AI agents that a business can trust.

You do not wire nodes or write an agent loop. You talk to **the brain**, a resident AI engineer. It asks about your business, designs the agent, builds it, runs a self-test, and shows you the result. When you are happy, you go live with one click.

Under the brain sits a **governed kernel**, built on [PydanticAI](https://ai.pydantic.dev/). It is the same for every agent:

- Every model call goes through one **gateway** that checks budgets and owns retries.
- Every tool call goes through **dispatch**, which checks permissions and records the call.
- A write action runs only after a **person approves** the exact arguments.
- Secrets are references. Prompts, logs and exports never hold their values.

The brain can design the agent. It cannot approve its own work.

## See it

<p align="center">
  <img src="docs/assets/screenshots/studio-designer.png" alt="Studio: designing an agent in conversation with the brain" width="100%">
  <br><sub><b>The designer.</b> You describe the job in plain words. The brain asks questions, builds the agent and shows its self-test.</sub>
</p>

<p align="center">
  <img src="docs/assets/screenshots/studio-use-your-agent.png" alt="Studio: the ways to use a live agent" width="100%">
  <br><sub><b>Use your agent.</b> Share the chat page, add the widget to your website, or copy the API and MCP address.</sub>
</p>

<p align="center">
  <img src="docs/assets/screenshots/public-chat.png" alt="The public chat page of a live agent" width="100%">
  <br><sub><b>The chat page.</b> What your customers see. No account is needed.</sub>
</p>

## Using Agentogami

- **Cloud.** Use the hosted version at [agentogami.com](https://agentogami.com). Nothing to install.
- **Self-host.** Run Studio, the brain and PostgreSQL on your own machine or server with Docker Compose. Start with the [Quickstart](#quickstart) below, then [Self-hosting](docs/SELF-HOSTING.md).
- **One agent, one container.** Package a built agent with its chat page, API and MCP endpoint as a [single container](docs/SELF-HOSTING.md#2-packaging-a-built-agent-as-a-single-container-appliance).

## Quickstart

You need Docker and one model key. [OpenRouter](https://openrouter.ai) works with a single key. For other setups, see the [Quickstart](docs/QUICKSTART.md).

```bash
git clone https://github.com/agentogami/agentogami.git && cd agentogami
cp .env.example .env
# In .env, set AGENTOGAMI_DEPLOY_DIR=./clients/brain/deploy/presets/openrouter
# and OPENROUTER_API_KEY=<your key>
docker compose up --build -d
```

Open <http://127.0.0.1:8080> and sign in with `STUDIO_ACCESS_TOKEN` from `.env` (default `agm-local-dev-token`). Change this token before you share the server.

Prefer code to conversation? [Your first agent](docs/FIRST-AGENT.md) builds one from the command line in five steps.

## How it works

```mermaid
flowchart LR
    you(["You"]) --> brain["The brain<br/>designs with you"]
    brain --> build["Build"]
    build --> test["Self-test"]
    test --> live["Go live<br/>(you decide)"]
    live --> chat["Chat page"]
    live --> widget["Website widget"]
    live --> api["OpenAI-style API"]
    live --> mcp["MCP"]

    subgraph kernel["Governed kernel"]
        direction LR
        gw["Gateway<br/>models, budgets, retries"]
        dp["Dispatch<br/>tools, scopes, approvals"]
        db[("PostgreSQL<br/>one writer per table")]
    end
    brain -.-> kernel
    live -.-> kernel

    classDef action fill:#EEF2FF,stroke:#4F46E5,color:#1E1B4B
    classDef brainNode fill:#FDF4FF,stroke:#C026D3,color:#4A044E
    classDef core fill:#F8FAFC,stroke:#94A3B8,color:#0F172A
    class build,test,live,chat,widget,api,mcp,you action
    class brain brainNode
    class gw,dp,db core
```

The design in more detail is in [Architecture](docs/ARCHITECTURE.md) and [How an agent works here](docs/HOW-AN-AGENT-WORKS.md).

## What you get

| | | |
|---|---|---|
| **Governed tools and approvals**<br>Writes need a person's approval for the exact arguments. A changed argument voids it. | **Self-test before go live**<br>The designer tests the agent and shows you a report. You decide when to go live. | **Knowledge from your site and files**<br>Your website pages and documents (PDF, Word, text) become searchable knowledge with sources. |
| **Four ways to reach it**<br>A shareable chat page, a website widget, an OpenAI-style API and an MCP server. | **Any model, through one gateway**<br>Anthropic, OpenAI, OpenRouter, Gemini or a local model such as Ollama. See [Providers](docs/PROVIDERS.md). | **Self-host or use the cloud**<br>Run the whole stack with Docker Compose, ship one agent as a single container, or use the hosted version at [agentogami.com](https://agentogami.com). See [Self-hosting](docs/SELF-HOSTING.md). |
| **Skills, in the open format**<br>Teach an agent a job with a folder of text (the Agent Skills format). Each skill is scanned, pinned by its hash and loaded only when needed. A skill never grants a tool or a permission. | | |

## Use your agent

A live agent speaks the OpenAI chat format. Any OpenAI client works:

```python
import os
from openai import OpenAI

client = OpenAI(base_url="https://<your-host>/agents/<agent-slug>/v1", api_key=os.environ["AGENTOGAMI_API_KEY"])
reply = client.chat.completions.create(model="agent", messages=[{"role": "user", "content": "Where is my order 4417?"}])
print(reply.choices[0].message.content)
```

Studio shows the exact address and makes the key. The chat page, the widget, MCP, limits and errors are in [Use your agent](docs/USE-YOUR-AGENT.md).

## Examples

Five small agents you can read and run are in [`examples/`](examples). Start with [`assist_minimal`](examples/assist_minimal), a read-only agent in a few lines, or [`refund_approval_desk`](examples/refund_approval_desk), where a refund waits for a person to approve it.

## Documentation

Read the docs on the [documentation website](https://agentogami.github.io/agentogami/), or here in the repository: the full list, grouped by what you want to do, is in the [documentation home](docs/README.md).

| Start here | Run it | Understand it |
|---|---|---|
| [Quickstart](docs/QUICKSTART.md) | [Self-hosting](docs/SELF-HOSTING.md) | [How an agent works](docs/HOW-AN-AGENT-WORKS.md) |
| [Your first agent](docs/FIRST-AGENT.md) | [Model providers](docs/PROVIDERS.md) | [Architecture](docs/ARCHITECTURE.md) |
| [Use your agent](docs/USE-YOUR-AGENT.md) | [Tools and MCP](docs/MCP-AND-TOOLS.md) | [Reference parameters](docs/REFERENCE-PARAMETERS.md) |
| | [Adding a connection](docs/ADDING-A-CONNECTION.md) | [Changelog](CHANGELOG.md) |
| | [Adding a skill](docs/ADDING-A-SKILL.md) | |

## Community

- **Questions and ideas:** [GitHub Discussions](https://github.com/agentogami/agentogami/discussions).
- **A bug you can reproduce:** [Issues](https://github.com/agentogami/agentogami/issues), with the steps.
- **Your first contribution:** pick a [good first issue](https://github.com/agentogami/agentogami/issues?q=is%3Aopen+label%3A%22good+first+issue%22).
- **A security problem:** report it privately, never in a public issue. See [Security](#security).

## Contributing

Contributions are welcome: connectors, skills, example agents, Studio translations and fixes. Read [CONTRIBUTING.md](CONTRIBUTING.md) for a first contribution in 15 minutes, and [AGENTS.md](AGENTS.md) for the rules every change follows. Look for [good first issues](https://github.com/agentogami/agentogami/issues?q=is%3Aopen+label%3A%22good+first+issue%22), or ask in [Discussions](https://github.com/agentogami/agentogami/discussions).

Everyone taking part follows the [Code of Conduct](CODE_OF_CONDUCT.md).

## Security

Please report a vulnerability privately, not in a public issue. See [SECURITY.md](SECURITY.md).

## License

[Apache License 2.0](LICENSE). See also [NOTICE](NOTICE) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
"Agentogami" and the Agentogami origami marks are trademarks of Alex Mofidi and are not granted under the Apache-2.0 license.
