# Your first agent: from a clone to an answer

Who this is for: Python developers who want to see the engine run their own tool · 5 minutes to read, about 10 to follow

Five steps: install, create a project, write one tool, serve it, chat with it. You need Python 3.12, an Anthropic API
key, and Docker (or a Postgres 16 database with pgvector of your own).

## 1. Install

From a clone of this repository:

```bash
python3.12 -m venv .venv
source .venv/bin/activate
python -m pip install -e ".[kernel,service]"
```

## 2. Create a project

```bash
agentogami new my-agent --dir ../my-agent
cd ../my-agent
```

The project has an agent (`agent.yaml`), its prompt (`prompts/system.md`), one tool (`text.word_count`, in
`src/my_agent/tools/words.py`) and its deploy files. Its `README.md` describes every file.

## 3. Write one tool

Create `src/my_agent/tools/units.py`:

```python
from pydantic import BaseModel

from agentogami.api import NEVER, AuthorizedAction, EffectClass, ToolContext, ToolOutcome, ToolSpec, tool


class Distance(BaseModel):
    km: float


@tool(ToolSpec(name="units.km_to_miles", version="1", input_model=Distance, effect=EffectClass.READ,
               scopes=frozenset({"units.read"}), approval=NEVER))
async def km_to_miles(action: AuthorizedAction, ctx: ToolContext) -> ToolOutcome:
    """Convert a distance in kilometres to miles."""
    args = Distance.model_validate(action.prepared.args)
    return ToolOutcome.success(receipt=None, model_result=f"{args.km * 0.621371:.2f} miles")
```

Add one line to `src/my_agent/tools/__init__.py`, so the agent's tool module has it:

```python
from my_agent.tools.units import km_to_miles
```

And one line to `prompts/system.md`, so the agent knows when to use it:

```text
When you are asked to convert kilometres to miles, call the units.km_to_miles tool and report its result.
```

The tool receives an `AuthorizedAction`: arguments that were validated and authorized, never the model's raw text. A
tool that changes something outside (a write) declares how it is approved; see
[MCP-AND-TOOLS.md](MCP-AND-TOOLS.md) and the project's `write_tools.py` example.

## 4. Serve it

Give the model key its value in your environment (never in a file), then start the development host:

```bash
export AGENTOGAMI_SECRET_ANTHROPIC_API_KEY=sk-ant-...
agentogami dev
```

`agentogami dev`:

- serves the agent on `http://127.0.0.1:8000`, on this machine only (a public address is refused), with its API
  reference at `http://127.0.0.1:8000/api/docs`;
- uses the database `AGENTOGAMI_SECRET_POSTGRES_DSN` names when it is set; otherwise it starts a throwaway Postgres
  container (`pgvector/pgvector:pg16`) on `127.0.0.1`, with its data in memory, and removes it when you stop dev;
- runs the database migrations;
- writes a new local token to `.agentogami/dev-token`, readable by you only. The token works only on this dev process:
  a host started any other way refuses it, and the next start of dev writes a new one. `.gitignore` lists the folder.

Other options: `agentogami dev --port 8010` for another port. Stop it with Ctrl+C. It does not reload when you change a
file: stop it and start it again.

## 5. Chat with it

In a second terminal, in the project folder (with the same virtual environment active):

```bash
agentogami run
```

```text
you> How far is 42 km in miles?
agent> 42 km is 26.10 miles.
```

`agentogami run` uses the host's own HTTP routes with the token from `.agentogami/dev-token`. When an action waits for
approval, it shows the action and asks you; your answer goes to the host's approval route, as a reviewer's would. Type
`exit` to stop. For another port: `agentogami run --url http://127.0.0.1:8010`.

## Optional: a typed (JSON) answer

When another program reads the agent's answer, name its shape in `agent.yaml` as a JSON Schema (Draft 2020-12, with
an object at its root):

```yaml
output:
  always: true
  schema:
    type: object
    properties:
      km: { type: number }
      miles: { type: number }
    required: [km, miles]
    additionalProperties: false
```

Tell the agent in `prompts/system.md` to answer with that object. Stop dev, start it again, and ask:

```text
you> How far is 10 km in miles?
agent> {"km":10,"miles":6.21}
```

- An answer that is a JSON object is checked against the schema before it is stored. A wrong one goes back to the model
  with the list of problems, within the run's three output retries.
- With `always: true`, an answer that is not a JSON object is asked again too. Leave it out (`false`) for an agent that
  sometimes answers in plain words.
- When the retries are spent, the run fails and stores no answer. `agentogami run` prints
  `the run ended failed (output_invalid)`.
- The answer is still a string: the JSON text. Parse it in your program.

## Next

- Put it in front of people: [USE-YOUR-AGENT.md](USE-YOUR-AGENT.md).
- Check the project as CI does: `agentogami check --env dev`.
- Choose another model or provider: [PROVIDERS.md](PROVIDERS.md).
- Tools, approvals and MCP servers: [MCP-AND-TOOLS.md](MCP-AND-TOOLS.md).
- How the engine works and what it guarantees: [ARCHITECTURE.md](ARCHITECTURE.md).
