"""A workflow expression may only use the contexts GitHub allows at its place in the file.

GitHub checks this when it loads a workflow file. One misplaced context (ci.yml had `runner.temp` in a job's `env`, which
allows only github, needs, strategy, matrix, vars, secrets and inputs) makes the whole file invalid: every push to any branch
then shows a run that fails in 0 s with "This run likely failed because of a workflow file issue", whatever the file's
`on:` says. No pull-request check or test catches it, so this test does, offline (2026-11-04).

The rules below are GitHub's "Context availability" for the places a job or the workflow itself holds an expression:
https://docs.github.com/en/actions/reference/workflows-and-actions/contexts#context-availability (checked against
actionlint v1.7.12, which reports the same sets). The most specific rule for a place wins, so `container.env` has its own set
inside `container`. A step's `if` allows all but `secrets`. A place no rule lists is not checked, so the test never refuses
somewhere it does not know.

The workflow files are listed by name on purpose: scripts/select_pr_tests.py selects a test for a changed file when the test
spells the file's name, so a change to any listed workflow runs this test. A new workflow must be added to the list, and the
completeness test fails until it is.
"""
import re
from pathlib import Path

import pytest
import yaml

ROOT = Path(__file__).resolve().parents[1]
WORKFLOWS = ROOT / ".github" / "workflows"

WORKFLOW_FILES = [
    "ci.yml",
    "docs-site.yml",
]

ALL = {"github", "needs", "strategy", "matrix", "job", "runner", "env", "vars", "secrets", "steps", "inputs"}
CONTEXTS = ALL | {"jobs"}  # `jobs` is the reusable workflow's own outputs context; no rule below allows it
JOB_KEY = {"github", "needs", "strategy", "matrix", "vars", "inputs"}  # a job's name, runs-on, timeout, container, services
CREDENTIALS = JOB_KEY | {"env", "secrets"}
CONTAINER_ENV = JOB_KEY | {"job", "runner", "env", "secrets"}

# path of keys from the workflow root (`*`: any job id or service id; list items add no key) -> contexts allowed there
RULES = {
    ("run-name",): {"github", "inputs", "vars"},
    ("concurrency",): {"github", "inputs", "vars"},
    ("env",): {"github", "secrets", "inputs", "vars"},
    ("jobs", "*", "name"): JOB_KEY,
    ("jobs", "*", "if"): {"github", "needs", "vars", "inputs"},
    ("jobs", "*", "runs-on"): JOB_KEY,
    ("jobs", "*", "timeout-minutes"): JOB_KEY,
    ("jobs", "*", "continue-on-error"): JOB_KEY,
    ("jobs", "*", "concurrency"): JOB_KEY,
    ("jobs", "*", "strategy"): {"github", "needs", "vars", "inputs"},
    ("jobs", "*", "env"): JOB_KEY | {"secrets"},
    ("jobs", "*", "container"): JOB_KEY,
    ("jobs", "*", "container", "credentials"): CREDENTIALS,
    ("jobs", "*", "container", "env"): CONTAINER_ENV,
    ("jobs", "*", "services"): JOB_KEY,
    ("jobs", "*", "services", "*", "credentials"): CREDENTIALS,
    ("jobs", "*", "services", "*", "env"): CONTAINER_ENV,
    ("jobs", "*", "outputs"): ALL,
    ("jobs", "*", "steps", "if"): ALL - {"secrets"},
}

CONTEXT = re.compile(r"(?<![\w.$-])(" + "|".join(sorted(CONTEXTS)) + r")(?=\s*(?:\.|\[))")
EXPRESSION = re.compile(r"\$\{\{(.*?)\}\}", re.DOTALL)
STRING = re.compile(r"'(?:[^']|'')*'")


def contexts_in(text, whole):
    """The context names an expression reads. `whole`: the string is itself an expression (an `if` without `${{ }}`)."""
    parts = [text] if whole else EXPRESSION.findall(text)
    return {name for part in parts for name in CONTEXT.findall(STRING.sub("''", part))}


def strings(node, keys=(), place=""):
    """(keys, place, text) of every string in the file: `keys` for the rules, `place` for the message."""
    if isinstance(node, dict):
        for key, child in node.items():
            yield from strings(child, (*keys, str(key)), f"{place}.{key}" if place else str(key))
    elif isinstance(node, list):
        for number, child in enumerate(node):
            yield from strings(child, keys, f"{place}[{number}]")
    elif isinstance(node, str):
        yield keys, place, node


def rule_for(keys):
    """The most specific rule whose path starts `keys`, or None."""
    fits = [rule for rule in RULES if len(rule) <= len(keys) and all(r in ("*", k) for r, k in zip(rule, keys))]
    return max(fits, key=len, default=None)


def misplaced(workflow):
    """(place, context) for every context used where GitHub does not allow it."""
    found = []
    for keys, place, text in strings(workflow):
        rule = rule_for(keys)
        if rule is not None:
            allowed = RULES[rule]
            found += [(place, name) for name in sorted(contexts_in(text, rule[-1] == "if") - allowed)]
    return found


def test_every_workflow_file_is_listed():
    assert sorted(WORKFLOW_FILES) == WORKFLOW_FILES, "keep the list sorted"
    on_disk = sorted(path.name for path in WORKFLOWS.glob("*.y*ml"))
    assert on_disk == WORKFLOW_FILES, "add the new workflow file to WORKFLOW_FILES (and remove a deleted one)"


@pytest.mark.parametrize("name", WORKFLOW_FILES)
def test_every_workflow_expression_uses_only_contexts_allowed_at_its_place(name):
    workflow = yaml.safe_load((WORKFLOWS / name).read_text(encoding="utf-8"))
    assert misplaced(workflow) == [], f"{name}: GitHub rejects the whole file for these"


def test_the_check_refuses_the_ci_yml_fault_and_the_other_places_it_knows():
    # The 2026-10-17 fault: `runner` in a job's `env` (it belongs in a step's `env` or in `run`, where `$RUNNER_TEMP` is set).
    ladder = yaml.safe_load("""
jobs:
  ladder:
    runs-on: ubuntu-latest
    env:
      LADDER_REPORT_DIR: ${{ runner.temp }}/ladder-report
""")
    assert misplaced(ladder) == [("jobs.ladder.env.LADDER_REPORT_DIR", "runner")]
    assert misplaced(yaml.safe_load("""
concurrency:
  group: x-${{ matrix.os }}
jobs:
  a:
    if: needs.b.result == 'success' && secrets.TOKEN != '' && github.ref == 'refs/heads/dev'
    runs-on: ${{ runner.os }}
    steps:
      - if: secrets.TOKEN != ''
        run: echo "${{ secrets.TOKEN }} ${{ runner.temp }}"
""")) == [("concurrency.group", "matrix"), ("jobs.a.if", "secrets"), ("jobs.a.runs-on", "runner"),
          ("jobs.a.steps[0].if", "secrets")]


def test_container_and_services_have_a_set_per_subkey():
    # GitHub: the image, options and ports allow no secrets, env, job or runner; credentials add env and secrets; the
    # container's and a service's own env also add job and runner.
    bad = yaml.safe_load("""
jobs:
  a:
    runs-on: ubuntu-latest
    container:
      image: x-${{ secrets.S }}
      options: ${{ runner.os }}
      credentials:
        username: ${{ secrets.S }}
        password: ${{ env.E }}
      env:
        A: ${{ secrets.S }} ${{ runner.os }} ${{ job.status }} ${{ env.E }}
    services:
      pg:
        image: y-${{ env.E }}
        credentials:
          username: ${{ secrets.S }}
          password: ${{ runner.os }}
        env:
          A: ${{ secrets.S }} ${{ runner.os }} ${{ job.status }} ${{ env.E }}
""")
    assert misplaced(bad) == [
        ("jobs.a.container.image", "secrets"), ("jobs.a.container.options", "runner"),
        ("jobs.a.services.pg.image", "env"), ("jobs.a.services.pg.credentials.password", "runner"),
    ]


def test_the_check_accepts_what_github_allows_and_ignores_names_inside_strings():
    assert misplaced(yaml.safe_load("""
jobs:
  a:
    runs-on: ${{ matrix.os }}
    if: github.event_name != 'pull_request' || !(github.base_ref == 'runner.temp')
    env:
      X: ${{ inputs.flag && '1' || '0' }}
      Y: ${{ secrets.K }}
    steps:
      - run: echo "${{ runner.temp }} $RUNNER_TEMP"
        env:
          Z: ${{ runner.temp }}/x
""")) == []
