"""The `agentogami` command line (work item 02.46 builds the frame and `check`; 02.45 adds `inspect` to it; 02.47
adds `new`; 02.48 adds `test`; runtime-hosts.md section 2 rows 02.45 to 02.48, section 4 "Process model"; design
section 12.3 L1262-1269, the CLI table). `[project.scripts] agentogami = "agentogami.hosts.cli:main"`.

    agentogami check [--env ENV] [--json]    # the client in the current directory; ENV defaults to dev
    agentogami new CLIENT [--dir PATH]       # a client project from the packaged template; PATH defaults to ./CLIENT
    agentogami dev [--bind ADDRESS] [--port PORT]   # serve the project in this folder locally (hosts/dev.py)
    agentogami run [--url URL]               # chat in the terminal with the agent `dev` serves (hosts/dev_chat.py)
    agentogami holds [ATTEMPT_ID --reason TEXT [--operator NAME]]   # H1-07: list the holds of unknown usage, or release one with its reason
    agentogami knowledge load [--env ENV]    # embed the exported knowledge texts through the project's own route
    agentogami test [--env ENV]              # the client's evals and the conformance suite, on the test database
    agentogami package [PROJECT] --wheel F --ui-dist D [--up]   # 05.52: Dockerfile, hardened Compose, runbook (hosts/package.py)
    agentogami appliance build AGENT --source DIR --ui-dist DIR [--out DIR]  # the Docker feature: one agent, one image, one file

`main(argv)` returns the exit code and prints nothing of its own, so a test calls it in-process. Exit codes:

| Code | Meaning |
|---|---|
| 0 | the command ran and every check passed (`inspect`: the run is shown) |
| 1 | the command ran and found something: a refusal (a file that does not load too), a client scan problem, an unresolvable reference or a failed test (`inspect`: there is no such run) |
| 2 | the command could not run: a usage error, or a file, variable, tool or database it needs is missing, refused or not answering (the test database URL), or pytest stopped (`test`). One line on stderr, no traceback |

Each command is a function `(args) -> int` set on its subparser, and its work lives in its own module
(`check.py`, `inspect_run.py`, `new.py`, `test.py`), so a command added later adds a subparser and a module and changes
nothing here.

`inspect` (02.45) opens the database only to read; `reconcile` (03.15) lists unknown writes and records operator
resolutions. The client, its deploy file and the
database are found as `python -m agentogami.hosts` finds them (`AGENTOGAMI_CLIENT_ID`, `AGENTOGAMI_CLIENT_ROOT` and the
database URL from its variable, its secret variable or the deploy file's `state.postgres_dsn`), and it acts as the
operator `cli` of the client's tenant (`--tenant`, the client's id by default). A run of another tenant or client is
`no run RUN_ID`, the line a missing run gets.

Pattern from hermes-agent@0a374d167 hermes_cli/kanban.py:_cmd_show (L473-500: a handler per subcommand taking the
parsed namespace, a `--json` flag that prints a JSON object, an int exit code) and hermes_cli/kanban_output.py:_err
(L56-58: the message on stderr and an exit code), with changes: Hermes keeps its handlers in a dispatch table
(kanban.py L1321); here each parser carries its own handler. `main` also catches argparse's `SystemExit`, so a
usage error is a return value (2) and not an exception the caller must catch.
"""

from __future__ import annotations

import argparse
import json
import sys
from collections.abc import Callable, Sequence
from pathlib import Path

from agentogami.contracts import NotFound, Conflict, OperationResolution
from agentogami.hosts.check import CheckError, check_client, render_json, render_text
from agentogami.hosts.inspect_run import InspectError, inspect_run, render_inspection_json, render_inspection_text
from agentogami.hosts.new import NewError, create_client, render_created
from agentogami.hosts.settings import ENV_NAME
from agentogami.hosts.test import ClientTestError, run_client_tests, stopped
from agentogami.hosts.refusals import ServiceMissing

__all__ = ["EXIT_FINDINGS", "EXIT_OK", "EXIT_USAGE", "main"]

SKILL_EVAL_RUNS = 3
EXIT_OK = 0
EXIT_FINDINGS = 1  # the command ran and found something
EXIT_USAGE = 2  # a usage error, or a file the command needs is missing (as `hosts.__main__`)

# The `<env>` of `deploy/<env>.yaml`: a file name, never a path (`../prod` is refused). The host's
# `AGENTOGAMI_ENV` is checked with the same pattern (`settings.ENV_NAME`).
_ENV_NAME = ENV_NAME


def _env_name(text: str) -> str:
    if not _ENV_NAME.match(text):
        raise argparse.ArgumentTypeError(f"{text!r} is not an environment name such as dev, test or prod")
    return text


def _name(what: str) -> Callable[[str], str]:
    """An argument type for a name: its text without surrounding spaces, never blank."""

    def parse(text: str) -> str:
        if not text.strip():
            raise argparse.ArgumentTypeError(f"{what} is needed")
        return text.strip()

    return parse


def _folder(text: str) -> Path:
    if not text.strip():
        raise argparse.ArgumentTypeError("a folder path is needed")
    return Path(text)


def _port(text: str) -> int:
    if not text.isdigit() or not 1 <= int(text) <= 65535:
        raise argparse.ArgumentTypeError(f"{text!r} is not a port number from 1 to 65535")
    return int(text)


def _parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="agentogami", description="The agentogami command line.")
    commands = parser.add_subparsers(dest="command", metavar="COMMAND", required=True)
    check = commands.add_parser(
        "check",
        help="validate the client in the current directory and report its findings",
        description=(
            "Validate agent.yaml with deploy/<env>.yaml, print the composition report (profile, tools, limits, "
            "spend), scan the client's code against the import rules and check that each secret reference "
            "resolves. Prints names and statuses, never a secret value. Run from the client's root."
        ),
    )
    check.add_argument(
        "--env", default="dev", type=_env_name, help="the deploy file to check: deploy/<env>.yaml (default: dev)"
    )
    check.add_argument("--json", action="store_true", help="print the report as JSON instead of text")
    check.add_argument("--update-pins", action="store_true", help="discover MCP and skill pin changes and print a review proposal; write nothing")
    check.set_defaults(handler=_check)
    inspect = commands.add_parser(
        "inspect",
        help="show one run: its segments, usage and events (read-only)",
        description=(
            "Show the run RUN_ID of the client: the run, its segments, its usage (settled and held) and its events. "
            "It reads the database and writes nothing. The database is found as the host finds it: "
            "AGENTOGAMI_DATABASE_URL, else the secret AGENTOGAMI_DATABASE_URL_SECRET names, else the deploy file's "
            "state.postgres_dsn; the client is AGENTOGAMI_CLIENT_ID in AGENTOGAMI_CLIENT_ROOT (default: the current "
            "folder). A run of another tenant or client is reported as not found."
        ),
    )
    inspect.add_argument("run_id", metavar="RUN_ID", type=_name("a run id"), help="the run to show")
    inspect.add_argument(
        "--env", default="dev", type=_env_name,
        help="the deploy file to read the database from: deploy/<env>.yaml (default: dev)",
    )
    inspect.add_argument(
        "--tenant", type=_name("a tenant"), metavar="TENANT",
        help="the tenant the run belongs to (default: the client's id)",
    )
    inspect.add_argument("--json", action="store_true", help="print the run as JSON instead of text")
    inspect.set_defaults(handler=_inspect)
    reconcile = commands.add_parser("reconcile", help="list unknown writes or record an operator resolution")
    reconcile.add_argument("op_id", nargs="?", type=_name("an operation id"))
    reconcile.add_argument("--resolution", choices=[choice.value for choice in OperationResolution])
    reconcile.add_argument("--evidence", help="JSON evidence for the operator declaration")
    reconcile.add_argument("--env", default="dev", type=_env_name)
    reconcile.add_argument("--tenant", type=_name("a tenant"))
    reconcile.add_argument("--limit", type=int, default=100)
    reconcile.add_argument("--offset", type=int, default=0)
    reconcile.add_argument("--json", action="store_true")
    reconcile.set_defaults(handler=_reconcile)
    holds = commands.add_parser(
        "holds", help="list the holds of unknown usage a run that ended keeps, or release one with a reason (H1-07)")
    holds.add_argument("attempt_id", nargs="?", type=_name("an attempt id"), help="the attempt whose hold to release")
    holds.add_argument("--reason", help="why the hold is safe to release; the decision is recorded with it on the run's "
                                        "hold.released event, which the client who owns the run can read: write it for them")
    holds.add_argument("--operator", help="who releases the hold, as the record names them (default: the OS user)")
    holds.add_argument("--env", default="dev", type=_env_name)
    holds.add_argument("--tenant", type=_name("a tenant"))
    holds.add_argument("--limit", type=int, default=100)
    holds.add_argument("--offset", type=int, default=0)
    holds.add_argument("--json", action="store_true")
    holds.set_defaults(handler=_holds)
    migrate = commands.add_parser("migrate", help="upgrade the selected deployment's database")
    migrate.add_argument("--env", default="dev", type=_env_name,
                         help="deploy/<env>.yaml (default: dev)")
    migrate.add_argument("--contract", action="store_true",
                         help="allow contract steps; first stop older deployments and prevent their restart/traffic. "
                              "Checks persisted runs, leases and approvals, not idle processes")
    migrate.set_defaults(handler=_migrate)
    memory = commands.add_parser("memory", help="the agent's per-person memory")
    memory_commands = memory.add_subparsers(dest="memory_command", required=True)
    forget = memory_commands.add_parser(
        "forget", help="erase one person's memory: their profile, receipts and conversation snapshots",
        description=("Erase what the agent remembers about SUBJECT (a signed-in visitor is widget-user:ID; staff, their token's "
                     "user) in --tenant (default: the client's id): their profile, publication receipts and stored "
                     "conversation snapshots. The agent-wide notes and every other person are untouched. Run where the "
                     "database is reached, as holds does."))
    forget.add_argument("subject", metavar="SUBJECT", type=_name("a person"), help="the person's id as the agent knows it")
    forget.add_argument("--env", default="dev", type=_env_name, help="deploy/<env>.yaml (default: dev)")
    forget.add_argument("--tenant", type=_name("a tenant"), metavar="TENANT", help="the person's account (default: the client's id)")
    forget.add_argument("--json", action="store_true")
    forget.set_defaults(handler=_memory_forget)
    knowledge = commands.add_parser("knowledge", help="load the knowledge a client export carried")
    knowledge_commands = knowledge.add_subparsers(dest="knowledge_command", required=True)
    load = knowledge_commands.add_parser(
        "load", help="embed knowledge/<index>/chunks.jsonl through this project's own embedding route and store it")
    load.add_argument("--env", default="dev", type=_env_name, help="deploy/<env>.yaml (default: dev)")
    load.add_argument("--index", type=_name("an index"), metavar="INDEX", help="load one index (default: every index)")
    load.add_argument("--tenant", type=_name("an account"), metavar="ACCOUNT",
                      help="the account that will search the index (default: the client's id)")
    load.add_argument("--dry-run", action="store_true", help="check the export and say what would be embedded; send nothing")
    load.add_argument("--json", action="store_true")
    load.set_defaults(handler=_knowledge_load)
    skill = commands.add_parser("skill", help="check or evaluate a skill folder")
    skill_commands = skill.add_subparsers(dest="skill_command", required=True)
    skill_check = skill_commands.add_parser(
        "check",
        help="run every offline check of one skill folder",
        description=(
            "Check a skill folder in the open Agent Skills format (SKILL.md plus text files under references/, "
            "templates/, assets/ and scripts/): the name, the front matter, the scanner and the content checks the "
            "engine applies when a skill is added. Prints file, line and rule for each finding. Reads the folder "
            "only; calls no model and no network. The folder's evals/ test cases are counted, never loaded."
        ),
    )
    skill_check.add_argument("folder", type=Path, help="the skill's folder (it holds SKILL.md and is named as the skill)")
    skill_check.add_argument(
        "--tools", default=None, metavar="NAMES",
        help="comma-separated tool names of the agent the skill is for; with it, a tool the skill names is checked")
    skill_check.add_argument("--json", action="store_true", help="print the report as JSON instead of text")
    skill_check.set_defaults(handler=_skill_check)

    skill_eval = skill_commands.add_parser(
        "eval", help="compare answers with and without a skill",
        description="Run evals/<case>/{prompt.md, case.yaml, graders/*.md}. case.yaml holds name, expected_outcome "
                    "and optionally should_open (true or false). Run from the deployment root, with the configured "
                    "main model and a fresh read-only evaluation agent (no deployment business tools). Results go under "
                    ".agentogami/skill-evals/. The estimate includes grading and is not a price guarantee. "
                    "Runs are stored in the selected deployment's database, and spend counts against its day budget "
                    "and tenant day cap. Prefer a dev deployment.")
    skill_eval.add_argument("folder", type=Path)
    skill_eval.add_argument("--runs", type=int, default=SKILL_EVAL_RUNS,
                            help="repeats per condition (default %(default)s)")
    skill_eval.add_argument("--max-usd",
                            help="USD spending limit, required unless --dry-run. An in-flight request may overshoot")
    skill_eval.add_argument("--dry-run", action="store_true", help="estimate only, without calling any model")
    skill_eval.add_argument("--json", action="store_true", help="print the report as JSON")
    skill_eval.set_defaults(handler=_skill_eval)
    new = commands.add_parser(
        "new",
        help="create a client project from the packaged template",
        description=(
            "Create a client project: agent.yaml on the assist profile, deploy/dev.yaml and deploy/prod.yaml, one "
            "READ tool with its fixture and an eval, CI, Dependabot and the pin-bump workflow, pinned to this "
            "agentogami release. Nothing is downloaded. The folder must not exist or must be empty."
        ),
    )
    new.add_argument("client", help="the project name, such as acme-agent (its package is acme_agent)")
    new.add_argument("--dir", type=_folder, metavar="PATH", help="the project folder to create (default: ./CLIENT)")
    new.set_defaults(handler=_new)
    dev = commands.add_parser(
        "dev",
        help="serve the client project in this folder on this machine, for development",
        description=(
            "Serve the project in the current folder on deploy/dev.yaml, on a loopback address only: it uses the "
            "database the host would use when one is named (such as AGENTOGAMI_SECRET_POSTGRES_DSN), otherwise a "
            "throwaway pgvector container on 127.0.0.1 with its data in memory, removed on exit (Docker needed). It "
            "runs both migration phases, writes a new local token to .agentogami/dev-token (readable by you only) for "
            "this process alone, and serves the host and its API docs (/api/docs) until Ctrl+C. It prints the address "
            "and where the token is, never the token."
        ),
    )
    dev.add_argument("--env", default="dev", type=_env_name,
                     help="the deploy file: only dev is accepted (other environments start with python -m agentogami.hosts)")
    dev.add_argument("--bind", metavar="ADDRESS",
                     help="the loopback address to listen on (default: AGENTOGAMI_BIND, else 127.0.0.1); others are refused")
    dev.add_argument("--port", type=_port, metavar="PORT", help="the port to listen on (default: AGENTOGAMI_PORT, else 8000)")
    dev.set_defaults(handler=_dev)
    run = commands.add_parser(
        "run",
        help="chat in the terminal with the agent `agentogami dev` serves from this folder",
        description=(
            "Chat with the agent through the dev host's own routes, with the token `agentogami dev` wrote in this "
            "folder. When an action waits for approval it is shown and you are asked; your answer goes to the "
            "host's approval route. Type exit to stop."
        ),
    )
    run.add_argument("--url", default="http://127.0.0.1:8000", metavar="URL",
                     help="the dev host's address, on this machine (default: http://127.0.0.1:8000)")
    run.set_defaults(handler=_run)
    test = commands.add_parser(
        "test",
        help="run the client's evals and agentogami's conformance suite on the test database",
        description=(
            "Run, with pytest, the client's evals/ and agentogami's conformance suite against the client's own "
            "composition, on the database AGENTOGAMI_TEST_DATABASE_URL names (its name must end in _test). The "
            "conformance suite calls no model and reads no secret. Run from the client's root."
        ),
    )
    test.add_argument(
        "--env", default="dev", type=_env_name, help="the deploy file to compose with: deploy/<env>.yaml (default: dev)"
    )
    test.set_defaults(handler=_test)
    test.add_argument("--check", action="store_true", help="run all proofs and refuse missing or stale generated cards; write nothing")
    package = commands.add_parser(
        "package",
        help="write a Dockerfile, a hardened Compose file and a runbook for a client project; --up tries it locally",
        description=(
            "Write, from the client project PROJECT (default: the current folder), a Dockerfile on a digest-pinned "
            "base image, a hardened Compose file with three services (the app, Postgres with pgvector, the chat "
            "page) and a runbook, into --out (new or empty; nothing is overwritten). Secrets are read at run time "
            "from app.env and db.env, never baked. With --up it also builds, boots and smoke-tests the package on "
            "this machine with a stand-in model gateway, runs migrate then migrate --contract, and writes "
            "receipt.json only after reading back the image digest and the health check. Local tries only: "
            "deploying anywhere else is a person's act."
        ),
    )
    package.add_argument("project", nargs="?", type=_folder, default=Path("."), metavar="PROJECT",
                         help="the client project (default: the current folder)")
    package.add_argument("--out", type=_folder, metavar="DIR", help="the package folder (default: ./<project>-package beside the project)")
    package.add_argument("--wheel", type=_folder, required=True, metavar="FILE",
                         help="the agentogami wheel of the release the project pins")
    package.add_argument("--ui-dist", type=_folder, required=True, metavar="DIR",
                         help="the built chat page (npm run build in ui/)")
    package.add_argument("--env", default="prod", type=_env_name, help="the deploy file to package: deploy/<env>.yaml (default: prod)")
    package.add_argument("--base-image", metavar="REF", help="a base image pinned by digest (default: agentogami's pinned python)")
    package.add_argument("--egress-ip", metavar="IP", help="the deployment's fixed egress IP, recorded in the runbook")
    package.add_argument("--sandbox-image", metavar="REF", help="the code sandbox's image pinned by digest (name@sha256:...), "
                         "required for an agent that runs code and refused for one that does not")
    package.add_argument("--up", action="store_true", help="build, boot and smoke-test the package locally, then write receipt.json")
    package.add_argument("--keep", action="store_true", help="with --up: leave the stack running (default: tear it down)")
    package.set_defaults(handler=_package)

    appliance = commands.add_parser("appliance", help="the agent appliance: one container, one port")
    appliance_commands = appliance.add_subparsers(dest="appliance_command", required=True)
    build = appliance_commands.add_parser(
        "build",
        help="build one agent's appliance image and write the file a client loads with `docker load`",
        description=(
            "Build the appliance image for the exported agent AGENT (a folder with agent.yaml at its root, or the "
            "export .zip), prove it on this machine in the appliance's own smoke mode (a stand-in model: no provider "
            "is called and nothing is paid), then write into --out the gzipped `docker save` archive, its SHA256SUMS, "
            "a compose.yaml, a RUNBOOK.md and receipt.json, which is written last and only from what was read back."
        ),
    )
    build.add_argument("agent", type=_folder, metavar="AGENT", help="the exported agent: its folder, or the export .zip")
    build.add_argument("--source", type=_folder, required=True, metavar="DIR",
                       help="the agentogami tree the image is built from (this release's checkout)")
    build.add_argument("--ui-dist", type=_folder, required=True, metavar="DIR",
                       help="the built UI (npm --prefix ui run build)")
    build.add_argument("--out", type=_folder, metavar="DIR",
                       help="the folder to write (new or empty; default: ./<agent>-appliance)")
    build.add_argument("--product", default="agentogami", metavar="NAME", help="the product name in the image and the runbook")
    build.add_argument("--sandbox-image", metavar="REF", help="the code sandbox's image pinned by digest (name@sha256:...), "
                       "needed for an agent that runs code, which ships with a companion sandbox container")
    build.add_argument("--no-smoke", action="store_true", help="skip the smoke run; no receipt is written")
    build.add_argument("--drop-image", action="store_true", help="remove the built image once the archive is written")
    build.set_defaults(handler=_appliance_build)
    return parser


def _package(args: argparse.Namespace) -> int:
    from agentogami.hosts.package import BASE_IMAGE, PackageError, package, up
    try:
        written = package(args.project, args.out, wheel=args.wheel, ui_dist=args.ui_dist, env=args.env,
                          base_image=args.base_image or BASE_IMAGE, egress_ip=args.egress_ip,
                          sandbox_image=args.sandbox_image)
    except PackageError as error:
        print(f"agentogami package: {error.message}", file=sys.stderr)
        return EXIT_USAGE
    print(f"Packaged {written.client} ({written.env}) in {written.out}")
    print(f"  image {written.image}; secrets by name only: {', '.join(written.secret_variables) or 'none'}")
    if written.skipped:
        print(f"  not copied: {', '.join(written.skipped)}")
    if not args.up:
        print("  next: see RUNBOOK.md (a person installs; `--up` is for local tries)")
        return EXIT_OK
    result = up(written.out, keep=args.keep)
    if not result.ok:
        print(f"agentogami package --up: {result.reason}", file=sys.stderr)
        return EXIT_FINDINGS
    receipt = result.receipt or {}
    print(f"  --up: {result.reason}")
    print(f"  receipt.json: image {receipt['image']['digest']}, app {receipt['health']['status']}, steps all passed")
    if result.url:
        print(f"  the stack is running; the chat page is {result.url}/ (smoke token in .smoke/app.env)")
    return EXIT_OK


def _appliance_build(args: argparse.Namespace) -> int:
    from agentogami.hosts.appliance_build import BuildError, build, human_bytes

    out = args.out or Path(f"{args.agent.name.removesuffix('.zip')}-appliance")
    try:
        made = build(args.agent, out, source=args.source, ui_dist=args.ui_dist, product=args.product,
                     run_smoke=not args.no_smoke, keep_image=not args.drop_image, sandbox_image=args.sandbox_image)
    except BuildError as error:
        print(f"agentogami appliance build: {error.message}", file=sys.stderr)
        return EXIT_USAGE
    print(f"Built {made.agent.display} as {made.tag}")
    print(f"  {made.archive.name}: {human_bytes(made.archive_bytes)}, sha256 {made.archive_sha256[:16]}…")
    print(f"  {'smoke: ' + made.smoke if made.smoke else 'no smoke run: no receipt.json was written'}")
    print(f"  next: send {made.out} to the client; they follow RUNBOOK.md")
    return EXIT_OK


def _skill_eval(args: argparse.Namespace) -> int:
    from agentogami.hosts.skill_eval import evaluate
    return evaluate(args)


def _skill_check(args: argparse.Namespace) -> int:
    from agentogami.hosts.skill_check import SkillFolderError, check_skill_folder, render_report

    tools = None if args.tools is None else frozenset(name.strip() for name in args.tools.split(",") if name.strip())
    try:
        report = check_skill_folder(args.folder, known_tools=tools)
    except SkillFolderError as error:
        print(f"agentogami skill check: {error}", file=sys.stderr)
        return EXIT_USAGE
    print(json.dumps(report.as_dict(), indent=2, ensure_ascii=False) if args.json else render_report(report))
    return EXIT_OK if report.ok else EXIT_FINDINGS


def _check(args: argparse.Namespace) -> int:
    try:
        report = check_client(Path.cwd(), args.env, update_pins=args.update_pins)
    except CheckError as error:
        for line in error.lines:
            print(f"agentogami check: {line}", file=sys.stderr)
        return EXIT_USAGE
    print(render_json(report) if args.json else render_text(report))
    return EXIT_OK if report.ok else EXIT_FINDINGS


def _inspect(args: argparse.Namespace) -> int:
    try:
        inspection = inspect_run(args.run_id, env=args.env, tenant=args.tenant)
    except NotFound:  # a missing run, another tenant's and another client's: one line, never a hint
        print(f"agentogami inspect: no run {args.run_id}", file=sys.stderr)
        return EXIT_FINDINGS
    except InspectError as error:
        print(f"agentogami inspect: {error.message}", file=sys.stderr)
        return EXIT_USAGE
    print(render_inspection_json(inspection) if args.json else render_inspection_text(inspection))
    return EXIT_OK


def _reconcile(args: argparse.Namespace) -> int:
    from agentogami.hosts.reconcile import reconcile, render
    try:
        if (args.op_id is None) != (args.resolution is None and args.evidence is None):
            raise ValueError("resolution requires OP_ID, --resolution and --evidence")
        if args.op_id is not None and (args.resolution is None or args.evidence is None):
            raise ValueError("resolution requires OP_ID, --resolution and --evidence")
        evidence = None if args.evidence is None else json.loads(args.evidence)
        value = reconcile(env=args.env, tenant=args.tenant, op_id=args.op_id, resolution=args.resolution,
                          evidence=evidence, limit=args.limit, offset=args.offset)
    except (NotFound, Conflict):
        print("agentogami reconcile: operation unavailable or resolution conflicts", file=sys.stderr)
        return EXIT_FINDINGS
    except (ValueError, TypeError):
        print("agentogami reconcile: invalid resolution, evidence or page; see --help", file=sys.stderr)
        return EXIT_USAGE
    except InspectError as error:
        print(f"agentogami reconcile: {error.message}", file=sys.stderr)
        return EXIT_USAGE
    print(render(value, as_json=args.json))
    return EXIT_OK


def _holds(args: argparse.Namespace) -> int:
    from agentogami.hosts.hold_release import HoldRefused, held_attempts, release, render
    try:
        if args.attempt_id is None and args.reason is not None:
            raise ValueError("--reason goes with the attempt to release")
        if args.attempt_id is None:
            value = held_attempts(env=args.env, tenant=args.tenant, limit=args.limit, offset=args.offset)
        else:
            value = release(args.attempt_id, args.reason, env=args.env, tenant=args.tenant, operator=args.operator)
    except HoldRefused as error:
        print(f"agentogami holds: {error.message}", file=sys.stderr)
        return EXIT_FINDINGS
    except NotFound:
        print("agentogami holds: no such attempt for this tenant", file=sys.stderr)
        return EXIT_FINDINGS
    except ValueError as error:
        print(f"agentogami holds: {error}", file=sys.stderr)
        return EXIT_USAGE
    except InspectError as error:
        print(f"agentogami holds: {error.message}", file=sys.stderr)
        return EXIT_USAGE
    print(render(value, as_json=args.json))
    return EXIT_OK


def _memory_forget(args: argparse.Namespace) -> int:
    from agentogami.hosts.memory_forget import forget_person, render
    try:
        counts = forget_person(args.subject, env=args.env, tenant=args.tenant)
    except InspectError as error:
        print(f"agentogami memory: {error.message}", file=sys.stderr)
        return EXIT_USAGE
    print(render(counts, as_json=args.json))
    return EXIT_OK


def _migrate(args: argparse.Namespace) -> int:
    from agentogami.hosts.migrate import migrate
    try:
        revision = migrate(env=args.env, contract=args.contract)
    except InspectError as error:
        print(f"agentogami migrate: {error.message}", file=sys.stderr)
        return EXIT_USAGE
    print(f"Migrated {args.env} to {revision}")
    from agentogami.kernel.state.migrate import head_revision
    if not args.contract and revision != head_revision():
        # The routine run stops before a contract step (05.46); say what is left, and what must come first.
        print(f"A contract migration is pending (head {head_revision()}). After stopping older deployments, "
              f"run: agentogami migrate --env {args.env} --contract")
    return EXIT_OK


def _knowledge_load(args: argparse.Namespace) -> int:
    from agentogami.hosts.knowledge_load import load_knowledge, render_load
    try:
        results = load_knowledge(env=args.env, index=args.index, tenant=args.tenant, dry_run=args.dry_run)
    except InspectError as error:
        print(f"agentogami knowledge load: {error.message}", file=sys.stderr)
        return EXIT_USAGE
    print(render_load(results, as_json=args.json, dry_run=args.dry_run))
    return EXIT_OK


def _new(args: argparse.Namespace) -> int:
    try:
        created = create_client(args.client, args.dir)
    except NewError as error:
        print(f"agentogami new: {error.message}", file=sys.stderr)
        return EXIT_USAGE
    print(render_created(created))
    return EXIT_OK


def _dev(args: argparse.Namespace) -> int:
    from agentogami.hosts.dev import DevRefused, start_dev
    try:
        return start_dev(root=Path.cwd(), env=args.env, bind=args.bind, port=args.port)
    except DevRefused as refused:
        print(f"agentogami dev: {refused.message}", file=sys.stderr)
        return refused.code
    except KeyboardInterrupt:   # stopped before the host took over its signals (a download, the database's start)
        return EXIT_OK


def _run(args: argparse.Namespace) -> int:
    from agentogami.hosts.dev_chat import ChatRefused, chat
    try:
        return chat(Path.cwd(), args.url)
    except ChatRefused as refused:
        print(f"agentogami run: {refused}", file=sys.stderr)
        return EXIT_USAGE
    except KeyboardInterrupt:
        return EXIT_OK


def _test(args: argparse.Namespace) -> int:
    try:
        code = (run_client_tests(Path.cwd(), args.env, check_cards=True) if args.check else
                run_client_tests(Path.cwd(), args.env))
    except (ClientTestError, ServiceMissing) as error:
        print(f"agentogami test: {error}", file=sys.stderr)
        return EXIT_USAGE
    if code in (EXIT_OK, EXIT_FINDINGS):  # pytest's 0 (passed) and 1 (a case failed) are ours
        return code
    print(f"agentogami test: {stopped(code)}", file=sys.stderr)
    return EXIT_USAGE


def main(argv: Sequence[str] | None = None) -> int:
    """Run the command in `argv` (``sys.argv[1:]`` by default) and return the process's exit code."""
    try:
        args = _parser().parse_args(argv)
    except SystemExit as stop:  # argparse exits for a usage error (2) and after --help (0)
        return stop.code if isinstance(stop.code, int) else EXIT_USAGE
    return int(args.handler(args))
