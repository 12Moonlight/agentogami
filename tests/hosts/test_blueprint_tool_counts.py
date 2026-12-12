"""The Actions tile counts the composition check's tools in words a person reads: one tool is "1 checked tool", never "1 checked tools".

Joint pass: Advanced > Checks of a built agent with one custom tool read "1 checked tools · 1 read tools". Pure: the tile's sentence from
the tools the check returned (only their effect class is read).
"""
from types import SimpleNamespace

from agentogami.hosts.blueprint import actions_summary


def tools(*effects):
    return [SimpleNamespace(effect=SimpleNamespace(value=effect)) for effect in effects]


def test_one_tool_is_singular_and_any_other_count_is_plural():
    assert actions_summary(tools('read')) == '1 checked tool · 1 read tool'
    assert actions_summary(tools('read', 'write')) == '2 checked tools · 1 read tool'
    assert actions_summary(tools('write', 'write')) == '2 checked tools · 0 read tools'
    assert actions_summary(tools()) == '0 checked tools · 0 read tools'
