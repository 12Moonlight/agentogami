# Third-party notices

agentogami contains code copied or ported from the projects below (as amended by ).
Each copied file says where its code came from with a `# Ported from <repo>@<commit> <path>:<symbol>`
line. Each project is listed once, with its copyright line and licence text.

## Microsoft Playwright 1.61.0 (04.85 fixed renderer)

Copyright (c) Microsoft Corporation

Playwright is Apache-2.0 licensed (the full Apache-2.0 text appears in the Codex
section below). Its complete original LICENSE, NOTICE, third-party notices and
distribution metadata remain in the hash-verified installed wheel in the image.
The upstream NOTICE also states:

This software contains code derived from the Puppeteer project
(https://github.com/puppeteer/puppeteer), available under the Apache 2.0 license.

Modification: the fixed renderer applies one hash-checked Chromium driver branch
change to expose native redirected requests to the existing RouteImpl, preventing
an unselected request before send. No second fetch or redirected-content rewrite
is used. Original wheel SHA256:
`54f3b39f6eab832e33458c1dd7da0b5682aedab3b09ae731b5c59fa12fd2024e`.
Original `coreBundle.js` SHA256:
`6be5c2ea035554e9b184b1dbc7aa5e7f1fb428dd1b5c202022858dcfae9bee27`.
Modified SHA256:
`7fbaee642f7af0a5a74a9499b74dc453d9c07b8a46e369adcee8c59618ca003e`.
The exact change and its fail-closed preimage/postimage checks are retained in
`agentogami/adapters/renderer-assets/patch_driver.py`.

## WaterCrawl/playwright fixed renderer service (04.85)

Source: `services.py:PlaywrightService` from the official immutable image
`watercrawl/playwright@sha256:a7047db077376ef0c3254c3bc524d74ee06b5df6a388d17e1790b96ec687926c`.
The image labels Git revision `a653e8c0ed313352a7584a00bef96290d9f8787d`;
the extracted source SHA256 is `7ad682c830e1c71eb4fa54f9f00a5e8ddf64f67b06a00d0858adca838428e904`.
The source-to-Git correspondence is labelled provenance, not a verified rebuild.

MIT License

Copyright (c) 2025 WaterCrawl

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

## python-proxy 2.7.9 SOCKS protocol port (04.85)

Source: `pproxy/proto.py:Socks5.accept,socks_address_stream` from the official
PyPI wheel SHA256 `a073d02616a47c43e1d20a547918c307dbda598c6d53869b165025f3cfe58e80`.
Only the credential-free SOCKS5 CONNECT parser is ported. The generic server,
DIRECT scheduler, UDP, plugins and optional dependencies are excluded.

The MIT License (MIT)

Copyright (c) 2015 qwj

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

## h11 0.16.0 (04.52 trusted broker image)

 authorizes only the unchanged locally installed files identified by manifest
SHA256 `83873084efc86b60afd79f9510a5e789b3186f625d5afd6ad8773cecefb8bd95`.
The broker image preserves the distribution's `licenses/LICENSE.txt` verbatim.
No package is downloaded or installed by `agentogami/adapters/egress.Dockerfile`.

The MIT License (MIT)

Copyright (c) 2016 Nathaniel J. Smith <njs@pobox.com> and other contributors

Permission is hereby granted, free of charge, to any person obtaining
a copy of this software and associated documentation files (the
"Software"), to deal in the Software without restriction, including
without limitation the rights to use, copy, modify, merge, publish,
distribute, sublicense, and/or sell copies of the Software, and to
permit persons to whom the Software is furnished to do so, subject to
the following conditions:

The above copyright notice and this permission notice shall be
included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND,
EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF
MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND
NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE
LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION
OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION
WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.

## PydanticAI

Source: installed `pydantic-ai-slim==1.107.1`, `pydantic_ai/_agent_graph.py:_clean_message_history`
(lines 2220-2268); licence from the distribution's `licenses/LICENSE`.
Used in: `agentogami/kernel/context/projections.py:_merge_source_pair`, adapted to one source pair (04.70).

```
The MIT License (MIT)

Copyright (c) Pydantic Services Inc. 2024 to present

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## hermes-agent

Source: https://github.com/NousResearch/hermes-agent (read at commit `0a374d167`).
First used in: `tests/test_project_metadata.py` (work item 00.5).
 (per-person memory in Postgres, `agentogami/capabilities/memory/pg_store.py`) adapts `tools/memory_tool_store.py:MemoryStore`
(read at commit `89a6e05d`; the same MIT licence and copyright as above).
S1 (read at commit `89a6e05d`) adapts the tool names, arguments and descriptions of `tools/terminal_tool.py`,
`tools/file_tools.py` and `tools/code_execution_tool.py`, the head/tail cut of `tools/tool_output_truncate.py`, the
process-group kill of `tools/environments/local.py` and the container flags, labels and orphan reaper of
`tools/environments/docker.py`, in `agentogami/capabilities/code_sandbox/` and `agentogami/adapters/code_sandbox/`.
05.12 also adapts `scripts/gen_gateway_contracts.py:Renderer/render_ts/main`
and `tests/tui_gateway/contracts/test_generated.py:test_generated_files_are_current`
in `scripts/gen_wire_types.py` and `tests/contracts/test_generated_wire.py`.
04.39 also adapts `tools/read_extract.py:_extract_docx`,
`agent/context_references.py:preprocess_context_references_async`, and
`gateway/run_turn.py` for bounded extraction and untrusted user-turn attachments.
04.48 copies selected pure matching functions from `tools/fuzzy_match.py` and
BOM/newline helpers from `tools/file_operations_common.py` verbatim, and adapts
`tools/file_tools_write_guards.py`, `tools/file_tools_read_tracking.py` and
`agent/file_safety.py` to immutable task workspace versions and ordinary approvals.
04.07 adapts the bounded query wrapper in
`optional-skills/mcp/fastmcp/templates/database_server.py:query`, adding bound
tenant predicates and PostgreSQL privilege/transaction guards. Its destination
guard reuses the already ported `tools/url_safety.py` mechanism in04.49.
04.66 adapts `tools/memory_tool_store.py:load_from_disk/format_for_system_prompt`
for bounded, durable session snapshots and untrusted layer-7 rendering in
`agentogami/ext/workspace.py` and `agentogami/capabilities/memory/index.py`.
04.67 copies the strict patterns, bounded fillers and Unicode normalization from
`tools/threat_patterns.py` into `agentogami/capabilities/memory/safety.py`, adapting
the advisory scan bound to the existing memory byte limit and layer-7 wording.
It adapts `tools/memory_tool_store.py:_scan_memory_content/load_from_disk` for
native write preparation and first/persisted session snapshot load refusal.
04.91 adapts `hermes_cli/goals.py:judge_goal` and `evaluate_after_turn` for
gates-first counted judges, replacing auxiliary calls and fail-open results.
04.24 copies the threat patterns and pure text inspection helpers from
`tools/skills_guard.py` into `agentogami/capabilities/skills/scanner.py`, adapting
them to the complete immutable staged text set without trust/ignore skips.
It adapts `tools/skill_manager_tool.py` name/path constraints and
`tools/write_approval.py` pending-until-human semantics to native approvals.
04.69 adapts `tools/session_search_tool.py:_discover/_hydrate_hit/_shape_message`
and its bounds/date precautions to scoped PostgreSQL full-text recall, with
canonical workspace authorization and capped untrusted excerpts.
 (b) copies `agent/conversation_loop.py:_continuation_overlap_length`, `_MIN_CONTINUATION_OVERLAP` and
`_LENGTH_CONTINUATION_OUTPUT_LIMIT`, and `agent/repetition_guard.py:is_repetition_dominated` with its helpers, verbatim into
`agentogami/kernel/gateway/continuation.py`, and adapts `agent/conversation_loop.py:_join_truncated_parts` and
`agent/turn_truncation.py:_continue_text` to governed attempts (one request, one admission and one settlement per part).
The agent appliance (Docker feature step 1) adapts `tui_gateway/host_supervisor.py:HostSupervisor._maybe_respawn_after_crash`
and `_terminate_pid` in `agentogami/hosts/appliance.py`: a crashed host's restart with backoff, and the stop escalation.

```
MIT License

Copyright (c) 2025 Nous Research
Copyright (c) 2026 Hermes Achievements contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## pi

Source: https://github.com/badlogic/pi-mono (read at commit
`a13d35a742c6ef8462812a28fbe1d8c8b7431c32`).
04.48 ports the line/byte/grep-preview bounds and complete-line truncation
precautions in `packages/coding-agent/src/core/tools/{truncate,read,grep,find}.ts`.
Literal grep is an explicit v1 adaptation; no regular-expression behavior is claimed.

```
MIT License

Copyright (c) 2025 Mario Zechner

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## langgraph

Source: https://github.com/langchain-ai/langgraph (read at commit `49cce0c`; licence from
`libs/langgraph/LICENSE`, the one nearest the copied path).
First used in: `agentogami/testing/db.py` (work item 00.7).

The extension and vector index migration mechanisms in
`agentogami/kernel/state/migrations/versions/0018_knowledge.py` (04.84) also adapt
`libs/checkpoint-postgres/langgraph/store/postgres/base.py:VECTOR_MIGRATIONS`
at the same commit. The nearest `libs/checkpoint-postgres/LICENSE` carries the
same MIT license and copyright reproduced here.

```
MIT License

Copyright (c) 2024 LangChain, Inc.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## codex

Source: https://github.com/openai/codex (read at commit `a956835`; the licence is the root `LICENSE`
(Apache-2.0), the one nearest `codex-rs/execpolicy/`, which has none of its own; the root `NOTICE`
follows it).
First used in: `agentogami/kernel/policy/evaluate.py` (work item 02.80).
04.58 also ports `codex-rs/utils/pty/src/process_group.rs:set_parent_death_signal`
to `agentogami/adapters/sql/ssh_exec.py`, retaining the parent recheck and using SIGKILL.
 ports the mechanism of `codex-rs/core/src/tools/handlers/plan.rs:PlanHandler::handle_call` (the
`update_plan` checklist: the plan is the call's arguments, answered with a short fixed text) to
`clients/brain/src/brain/checklist_tool.py`.

```
                                 Apache License
                           Version 2.0, January 2004
                        http://www.apache.org/licenses/

TERMS AND CONDITIONS FOR USE, REPRODUCTION, AND DISTRIBUTION

1.  Definitions.

    "License" shall mean the terms and conditions for use, reproduction,
    and distribution as defined by Sections 1 through 9 of this document.

    "Licensor" shall mean the copyright owner or entity authorized by
    the copyright owner that is granting the License.

    "Legal Entity" shall mean the union of the acting entity and all
    other entities that control, are controlled by, or are under common
    control with that entity. For the purposes of this definition,
    "control" means (i) the power, direct or indirect, to cause the
    direction or management of such entity, whether by contract or
    otherwise, or (ii) ownership of fifty percent (50%) or more of the
    outstanding shares, or (iii) beneficial ownership of such entity.

    "You" (or "Your") shall mean an individual or Legal Entity
    exercising permissions granted by this License.

    "Source" form shall mean the preferred form for making modifications,
    including but not limited to software source code, documentation
    source, and configuration files.

    "Object" form shall mean any form resulting from mechanical
    transformation or translation of a Source form, including but
    not limited to compiled object code, generated documentation,
    and conversions to other media types.

    "Work" shall mean the work of authorship, whether in Source or
    Object form, made available under the License, as indicated by a
    copyright notice that is included in or attached to the work
    (an example is provided in the Appendix below).

    "Derivative Works" shall mean any work, whether in Source or Object
    form, that is based on (or derived from) the Work and for which the
    editorial revisions, annotations, elaborations, or other modifications
    represent, as a whole, an original work of authorship. For the purposes
    of this License, Derivative Works shall not include works that remain
    separable from, or merely link (or bind by name) to the interfaces of,
    the Work and Derivative Works thereof.

    "Contribution" shall mean any work of authorship, including
    the original version of the Work and any modifications or additions
    to that Work or Derivative Works thereof, that is intentionally
    submitted to Licensor for inclusion in the Work by the copyright owner
    or by an individual or Legal Entity authorized to submit on behalf of
    the copyright owner. For the purposes of this definition, "submitted"
    means any form of electronic, verbal, or written communication sent
    to the Licensor or its representatives, including but not limited to
    communication on electronic mailing lists, source code control systems,
    and issue tracking systems that are managed by, or on behalf of, the
    Licensor for the purpose of discussing and improving the Work, but
    excluding communication that is conspicuously marked or otherwise
    designated in writing by the copyright owner as "Not a Contribution."

    "Contributor" shall mean Licensor and any individual or Legal Entity
    on behalf of whom a Contribution has been received by Licensor and
    subsequently incorporated within the Work.

2.  Grant of Copyright License. Subject to the terms and conditions of
    this License, each Contributor hereby grants to You a perpetual,
    worldwide, non-exclusive, no-charge, royalty-free, irrevocable
    copyright license to reproduce, prepare Derivative Works of,
    publicly display, publicly perform, sublicense, and distribute the
    Work and such Derivative Works in Source or Object form.

3.  Grant of Patent License. Subject to the terms and conditions of
    this License, each Contributor hereby grants to You a perpetual,
    worldwide, non-exclusive, no-charge, royalty-free, irrevocable
    (except as stated in this section) patent license to make, have made,
    use, offer to sell, sell, import, and otherwise transfer the Work,
    where such license applies only to those patent claims licensable
    by such Contributor that are necessarily infringed by their
    Contribution(s) alone or by combination of their Contribution(s)
    with the Work to which such Contribution(s) was submitted. If You
    institute patent litigation against any entity (including a
    cross-claim or counterclaim in a lawsuit) alleging that the Work
    or a Contribution incorporated within the Work constitutes direct
    or contributory patent infringement, then any patent licenses
    granted to You under this License for that Work shall terminate
    as of the date such litigation is filed.

4.  Redistribution. You may reproduce and distribute copies of the
    Work or Derivative Works thereof in any medium, with or without
    modifications, and in Source or Object form, provided that You
    meet the following conditions:

    (a) You must give any other recipients of the Work or
    Derivative Works a copy of this License; and

    (b) You must cause any modified files to carry prominent notices
    stating that You changed the files; and

    (c) You must retain, in the Source form of any Derivative Works
    that You distribute, all copyright, patent, trademark, and
    attribution notices from the Source form of the Work,
    excluding those notices that do not pertain to any part of
    the Derivative Works; and

    (d) If the Work includes a "NOTICE" text file as part of its
    distribution, then any Derivative Works that You distribute must
    include a readable copy of the attribution notices contained
    within such NOTICE file, excluding those notices that do not
    pertain to any part of the Derivative Works, in at least one
    of the following places: within a NOTICE text file distributed
    as part of the Derivative Works; within the Source form or
    documentation, if provided along with the Derivative Works; or,
    within a display generated by the Derivative Works, if and
    wherever such third-party notices normally appear. The contents
    of the NOTICE file are for informational purposes only and
    do not modify the License. You may add Your own attribution
    notices within Derivative Works that You distribute, alongside
    or as an addendum to the NOTICE text from the Work, provided
    that such additional attribution notices cannot be construed
    as modifying the License.

    You may add Your own copyright statement to Your modifications and
    may provide additional or different license terms and conditions
    for use, reproduction, or distribution of Your modifications, or
    for any such Derivative Works as a whole, provided Your use,
    reproduction, and distribution of the Work otherwise complies with
    the conditions stated in this License.

5.  Submission of Contributions. Unless You explicitly state otherwise,
    any Contribution intentionally submitted for inclusion in the Work
    by You to the Licensor shall be under the terms and conditions of
    this License, without any additional terms or conditions.
    Notwithstanding the above, nothing herein shall supersede or modify
    the terms of any separate license agreement you may have executed
    with Licensor regarding such Contributions.

6.  Trademarks. This License does not grant permission to use the trade
    names, trademarks, service marks, or product names of the Licensor,
    except as required for reasonable and customary use in describing the
    origin of the Work and reproducing the content of the NOTICE file.

7.  Disclaimer of Warranty. Unless required by applicable law or
    agreed to in writing, Licensor provides the Work (and each
    Contributor provides its Contributions) on an "AS IS" BASIS,
    WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or
    implied, including, without limitation, any warranties or conditions
    of TITLE, NON-INFRINGEMENT, MERCHANTABILITY, or FITNESS FOR A
    PARTICULAR PURPOSE. You are solely responsible for determining the
    appropriateness of using or redistributing the Work and assume any
    risks associated with Your exercise of permissions under this License.

8.  Limitation of Liability. In no event and under no legal theory,
    whether in tort (including negligence), contract, or otherwise,
    unless required by applicable law (such as deliberate and grossly
    negligent acts) or agreed to in writing, shall any Contributor be
    liable to You for damages, including any direct, indirect, special,
    incidental, or consequential damages of any character arising as a
    result of this License or out of the use or inability to use the
    Work (including but not limited to damages for loss of goodwill,
    work stoppage, computer failure or malfunction, or any and all
    other commercial damages or losses), even if such Contributor
    has been advised of the possibility of such damages.

9.  Accepting Warranty or Additional Liability. While redistributing
    the Work or Derivative Works thereof, You may choose to offer,
    and charge a fee for, acceptance of support, warranty, indemnity,
    or other liability obligations and/or rights consistent with this
    License. However, in accepting such obligations, You may act only
    on Your own behalf and on Your sole responsibility, not on behalf
    of any other Contributor, and only if You agree to indemnify,
    defend, and hold each Contributor harmless for any liability
    incurred by, or claims asserted against, such Contributor by reason
    of your accepting any such warranty or additional liability.

END OF TERMS AND CONDITIONS

APPENDIX: How to apply the Apache License to your work.

      To apply the Apache License to your work, attach the following
      boilerplate notice, with the fields enclosed by brackets "[]"
      replaced with your own identifying information. (Don't include
      the brackets!)  The text should be enclosed in the appropriate
      comment syntax for the file format. We also recommend that a
      file or class name and description of purpose be included on the
      same "printed page" as the copyright notice for easier
      identification within third-party archives.

Copyright 2025 OpenAI

Licensed under the Apache License, Version 2.0 (the "License");
you may not use this file except in compliance with the License.
You may obtain a copy of the License at

       http://www.apache.org/licenses/LICENSE-2.0

Unless required by applicable law or agreed to in writing, software
distributed under the License is distributed on an "AS IS" BASIS,
WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
See the License for the specific language governing permissions and
limitations under the License.
```

```
OpenAI Codex
Copyright 2025 OpenAI

This project includes code derived from [Ratatui](https://github.com/ratatui/ratatui), licensed under the MIT license.
Copyright (c) 2016-2022 Florian Dehau
Copyright (c) 2023-2025 The Ratatui Developers
```

## PyMySQL (optional MySQL client)

Dependency: `PyMySQL==1.2.3`, optional `[mysql]` extra. No PyMySQL source is
copied into agentogami. Source: distribution `pymysql-1.2.3-py3-none-any.whl`;
licence reproduced from `pymysql-1.2.3.dist-info/licenses/LICENSE`.

```
Copyright (c) 2010, 2013 PyMySQL contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
```

## openclaw

Source: https://github.com/openclaw/openclaw (read at commit `c074824a2`; licence from the root
`LICENSE`, the one nearest `src/agents/`).
First used in: `agentogami/kernel/budget/progress.py` (work item 02.62).
04.58 also ports `src/infra/ssh-tunnel.ts:startSshPortForward` for private trusted
SQL forwarding, with strict explicit keys, numeric targets and joined cleanup.
04.58 also ports `src/process/supervisor/service-child-windows-job-native.ts`
Job limits and atomic process attribute list into `agentogami/adapters/sql/ssh_windows.py`.

```
MIT License

Copyright (c) 2026 OpenClaw Foundation

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## deepagents

Source: https://github.com/langchain-ai/deepagents (read at commit `4394bcd`; the licence is the root
`LICENSE`, the one nearest `.github/`, which has none of its own).
First used in: `agentogami/templates/client/dot_github/` (the Dependabot configuration and the pin-bump workflow
of the client template, work item 02.47).

```
MIT License

Copyright (c) LangChain, Inc.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## pathspec

The unmodified `pathspec==1.1.1` dependency supplies Git ignore matching for
`agentogami/capabilities/tasks/file_search.py` (work item 04.48). It is
licensed under Mozilla Public License 2.0; its distribution retains the full
license at `pathspec-1.1.1.dist-info/licenses/LICENSE`. No pathspec source is
copied into agentogami.

## SQLGlot (Postgres test-world query mapping)

Dependency: `sqlglot==27.29.0`, MIT, Python >=3.9, no required transitive
dependencies (optional extras are not installed). Official distribution:
https://pypi.org/project/sqlglot/27.29.0/ . Wheel
`sqlglot-27.29.0-py3-none-any.whl` SHA256:
`9a5ea8ac61826a7763de10cad45a35f0aa9bfcf7b96ee74afb2314de9089e1cb`.
No SQLGlot source is copied into agentogami. Licence reproduced verbatim from
`sqlglot-27.29.0.dist-info/licenses/LICENSE` (SHA256
`a75624d01e286b497c461fbf758cb2ef977cb298cf77fbd39685dfcf8156c72b`).

```
MIT License

Copyright (c) 2025 Toby Mao

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## opencode

Source: https://github.com/anomalyco/opencode (read at commit `aec0b9a`; licence from the root `LICENSE`).
First used in: `agentogami/kernel/budget/summary.py` (the step-limit summary's instruction, work item 02.65).
05.31 adapts `packages/opencode/src/tool/plan.ts:PlanExitTool` (15-85) for an
explicit mode/run action, retaining the user's actual input instead of its
synthetic approval message.

```
MIT License

Copyright (c) 2025 opencode

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Studio design kit v2 (Lagoon) packages

Installed 2026-10-22 for the owner's design kit v2 (`packages/brand/`, `docs/design-kit-README.md`), pinned
exactly in `ui/package.json` and recorded under (package, version, licence, integrity, why). Install scope: the
worktree's own `ui/node_modules`. Their licence texts ship with the Studio bundle in
`ui/public/studio-third-party-notices.txt` (served as `/studio-third-party-notices.txt`).

| Package | Version | Licence | Integrity (npm lockfile) | Why |
|---|---|---|---|---|
| lucide-react | 1.52.0 | ISC | sha512-TUgPtl5ZI9WgxOcbu4ckaC5B3l1qxPQrCMgb6OfUB9owx/OvSJfcf93SMgUWAxRw5/1XDfh9uI5F5iNGXCcGDQ== | The kit's one icon set (replaces emoji and glyph icons) |
| @fontsource-variable/mona-sans | 5.3.0 | OFL-1.1 (font), MIT (package code) | sha512-PkxRB3KI4z9Gjpk7vVqgO3GMSyQuOIIj4TaRDbvbcDj8SzWwI38jvLTQxJM/cTRorhcT7h8qjcllR+qjRtM/Fg== | Big display titles only, with a width axis (self-hosted) |
| @fontsource-variable/inter | 5.3.2 | OFL-1.1 (font), MIT (package code) | sha512-uCZvVMkXSHx/ZIfx4ahVFFH1iyI+Lm2utPI5X12NXXfoAjWBm50tC6N9clm5vBrAl0Fm0sa5Vrnr1qYGcEs67A== | The interface font (self-hosted) |
| @fontsource-variable/jetbrains-mono | 5.3.0 | OFL-1.1 (font), MIT (package code) | sha512-F32xpS2NsGYoQi2ADSkKTgpJj7ozajsGgDJ8woTnqjmIB+dxDIqImjl4pXZVEExu8UFZ2ndhmX18EBS/hdz3Lw== | The kit's font for IDs, endpoints and logs |
| @fontsource-variable/vazirmatn | 5.3.0 | OFL-1.1 (font), MIT (package code) | sha512-ZA68W8JHbMdNzzwjYHUWKB2PH22QpxNEnk0ukcXM+XiqYMV6ZWJZAKuNXcrMR2JjuIAwsfAU3KknCXPI6wXUvw== | Persian (Arabic-script) text in Studio and the served chat page; not in the widget (added 2026-10-22 by the design review, owner may veto) |

Copyright lines: "Copyright (c) 2026 Lucide Icons and Contributors" (ISC; Lucide also carries Feather's MIT notice,
"Copyright (c) 2013-present Cole Bemis", reproduced in the shipped text file); "Copyright 2016 The Inter Project Authors (https://github.com/rsms/inter)"; "Copyright 2022 The Mona Sans Project Authors
(https://github.com/github/mona-sans), with Reserved Font Name 'Mona'"; "Copyright 2020 The JetBrains Mono Project Authors
(https://github.com/JetBrains/JetBrainsMono)"; "Copyright 2015 The Vazirmatn Project Authors
(https://github.com/rastikerdar/vazirmatn)". The fonts are unmodified by us; we ship Fontsource's subsetted builds (no Reserved Font Name issue).

## Radix Colors 3.0.0 (Studio colour tokens)

Retired by design kit v2 (2026-10-22): Studio's tokens are now the kit's Lagoon OKLCH values; these Radix values are no longer
shipped. The notice stays for the releases that shipped them.

Source: https://www.npmjs.com/package/@radix-ui/colors (version 3.0.0, licence file read from
https://unpkg.com/@radix-ui/colors@3.0.0/LICENSE). Nothing is installed or shipped as a package: Studio's
`ui/src/index.css` copies the hex values of the slate and indigo scales and of the status tints (green 3,
amber 3, red 3 and 4 in light; green 3 and 11, amber 3 and 11, red 3, 4 and 11 in dark), as data, into its
design tokens, and the checker `ui/scripts/check-design-system.mjs` measures their contrast.

```
MIT License

Copyright (c) 2021 Radix

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Sandbox image: LGPL components (libquadmath, autocommand)

These two components are not copied into agentogami's source and are not in the wheel. They sit,
unmodified, in the Python sandbox image that `deploy/sandbox/` builds, and they are listed here
because that image is a distributed binary . The Python base itself and the other
image components are covered by `deploy/sandbox/native-inputs/THIRD_PARTY_NOTICES.md`, which the
image carries at `/opt/agentogami/THIRD_PARTY_NOTICES.md`.

| Component | Where it sits in the image | Licence | Status |
|---|---|---|---|
| libquadmath (GCC Quad-Precision Math Library), the shared library inside the NumPy 2.2.6 wheel | `numpy.libs/libquadmath*.so` under site-packages | LGPL-2.1-or-later | Unmodified, dynamically linked by NumPy's `libgfortran`. Upstream source: https://gcc.gnu.org/git/?p=gcc.git;a=tree;f=libquadmath |
| autocommand 2.2.2, vendored inside setuptools 79.0.1 of the Python 3.11 base | `site-packages/setuptools/_vendor/autocommand-2.2.2.dist-info` | LGPL-3.0 | Unmodified pure-Python package. Upstream source: https://pypi.org/project/autocommand/2.2.2/ |

libquadmath notice, as shipped in the NumPy licence file:

```
GCC Quad-Precision Math Library
Copyright (C) 2010-2019 Free Software Foundation, Inc.
Written by Francois-Xavier Coudert  <fxcoudert@gcc.gnu.org>

This file is part of the libquadmath library.
Libquadmath is free software; you can redistribute it and/or
modify it under the terms of the GNU Library General Public
License as published by the Free Software Foundation; either
version 2.1 of the License, or (at your option) any later version.

Libquadmath is distributed in the hope that it will be useful,
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the GNU
Lesser General Public License for more details.
https://www.gnu.org/licenses/old-licenses/lgpl-2.1.html
```

The full GNU LGPL 3 text of autocommand, with the copyright holders named in its package
metadata, is kept in the image at `/opt/agentogami/licenses/base-extra/usr/local/lib/python3.11/site-packages/setuptools/_vendor/autocommand-2.2.2.dist-info/LICENSE`
and in this repository at the same path under `deploy/sandbox/native-inputs/`. The NumPy
licence file that carries the libquadmath notice is kept in the image under
`/opt/agentogami/licenses/wheels/numpy/numpy-2.2.6.dist-info/LICENSE.txt`.

Replacement and relinking: both are ordinary replaceable files. `libquadmath*.so` is a shared
library loaded at run time, and autocommand is a directory of Python source files. A recipient
may substitute a modified build of either one in the image, or rebuild the image from
`deploy/sandbox/` with a modified copy.

Matching source: autocommand's source is the public 2.2.2 release named above. The exact GCC
source and build identity of the libquadmath binary that the NumPy wheel bundles is not
established by this repository (`deploy/sandbox/MATERIALS.md`, "Evidence and limits"), so the
matching-source arrangement for shipped image binaries stays open and `distribution_ready`
stays false until it is settled for the actual distribution.

## stripe-python 16.1.0 (the platform's payments)

Not copied code: a pinned dependency of the platform image (`pyproject.toml [billing] extra`, wheel sha256
`3798e07a0603c8923710414cd1942ae847ed43cebbf34c3258417c189711ea70`), installed unmodified. Licence: MIT.

Copyright (c) 2010-present Stripe, Inc. (https://github.com/stripe/stripe-python, `LICENSE` in the wheel's dist-info)

The MIT licence text is the one printed under "WaterCrawl/playwright" above; the wheel keeps its own `LICENSE`.

## Tesseract OCR 5.3.4, Leptonica 1.82.0 (the OCR service image `deploy/ocr/Dockerfile`)

Not copied code: unmodified Ubuntu 24.04 packages of the OCR service image (`tesseract-ocr` and `libtesseract5` 5.3.4-1build5,
`liblept5` 1.82.0-3build4, from the base image `ubuntu:24.04@sha256:fe81560990fae86dc4743202b2cb4d3df98d0bcf949173cecef15ce1127ef852`).
Licences: Tesseract Apache-2.0; Leptonica a BSD-style licence (two clauses and the disclaimer). Never shipped in the app's wheel or image.

Copyright 1988-1995 Hewlett Packard Company; 2006-2024 Google Inc. (Tesseract, per the package's `/usr/share/doc/tesseract-ocr/copyright`)
Copyright (C) 2001 Leptonica. All rights reserved. (upstream author Dan Bloomberg; per `/usr/share/doc/liblept5/copyright`)

The image keeps both packages' `copyright` files unchanged. The Apache-2.0 text appears in the Codex section above.

## tessdata_best fas and eng models (the OCR service image; and `agentogami/data/fas-words.txt`)

Data, not code: `fas.traineddata` (sha256 `99e420969b5ddd2cb135b416316a7ed417c59c4faf9e0d28941348f6448114df`) and `eng.traineddata`
(sha256 `8280aed0782fe27257a68ea10fe7ef324ca0f8d85bd2fd145d1c2b560bcb66ba`) of https://github.com/tesseract-ocr/tessdata_best at
commit `e12c65a915945e4c28e237a9b52bc4a8f39a0cec`, fetched unmodified by sha256 into the OCR image, with the repository's `LICENSE`
(sha256 `a6cba85bc92e0cff7a450b1d873c0eaa2e9fc96bf472df0247a26bec77bf3ff9`) in `/usr/share/doc/tessdata_best/LICENSE`. Licence:
Apache-2.0 (the LICENSE names no copyright holder; the models are published by the tesseract-ocr project, trained by Google).

`agentogami/data/fas-words.txt` (sha256 `7f077d08ce781ac226d6f4912c2d181a4955f48608af8d0be482b999d40131ab`, 13,892 words) is the
Persian word list unpacked from that `fas.traineddata` (`combine_tessdata -u`, then `dawg2wordlist fas.lstm-unicharset
fas.lstm-word-dawg`), unchanged; tests/hosts/test_knowledge_ocr_docker.py re-derives it in the image and compares the bytes. It ships
in the wheel under Apache-2.0, with this notice.

## pypdfium2 4.30.0 and PDFium (the OCR service image)

Not copied code: the unmodified wheel `pypdfium2-4.30.0-py3-none-manylinux_2_17_x86_64.manylinux2014_x86_64.whl` (sha256
`f1f78d2189e0ddf9ac2b7a9b9bd4f0c66f54d1389ff6c17e9fd9dc034d06eb3f`), unpacked into `/opt/ocr/site` of the OCR image only. Licence:
pypdfium2 Apache-2.0 OR BSD-3-Clause; the bundled PDFium binary (Apache-2.0 OR BSD-3-Clause) AND LicenseRef-PdfiumThirdParty, its
third-party components under the terms the wheel lists. Never shipped in the app's wheel or image.

Copyright 2024 geisserml, 2024 ctypesgen developers (pypdfium2); 2024 PDFium developers, the developers of the projects in
PdfiumThirdParty, and 2024 Benoît Blanchon and pdfium-binaries contributors (the PDFium binary), per the wheel's `dep5-wheel`.

The image keeps the wheel's `pypdfium2-4.30.0.dist-info/` licence files (`Apache-2.0.txt`, `BSD-3-Clause.txt`, `CC-BY-4.0.txt`,
`LicenseRef-PdfiumThirdParty.txt`, `dep5-wheel`) unchanged.

## models.dev (bundled model capability catalog snapshot)

Source: `https://github.com/anomalyco/models.dev` (`agentogami/kernel/gateway/catalog_data/models_dev_snapshot.json`).

MIT License

Copyright (c) Anomaly Co. (SST)

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
