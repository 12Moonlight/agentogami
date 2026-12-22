"""Config conformance — every default traces to REFERENCE-PARAMETERS.

Pins the normative values (docs/REFERENCE-PARAMETERS.md) so a drifted default
is a red build, not a silent behavior fork (the openclaw two-divergent-defaults
bug).

``TestProfileDefaults`` (work item 02.92) re-points this file at the kernel: the default limits of
the profile files (``agentogami/profiles/*.yaml``) replace ``config.MODEL_PROFILES``'s and the
legacy governor's defaults for the kernel (compose-context.md section 3 and section 8).

05.74 deleted the legacy core and `agentogami/config.py`, so the legacy halves of this file are ported to the kernel numbers or retired
(the disposition, case by case):

| Legacy case | Here |
|---|---|
| `TestNormativeDefaults::test_budget_defaults` (BudgetGovernor) | ported: the profile defaults (`TestProfileDefaults`: 50 requests, 900 s) and `TestKernelOwnedDefaults::test_the_stuck_loop_guard_notices_at_3_and_stops_at_5`; the dials the kernel dropped (wrap-up reserve token cap ) retired, see `tests/kernel/budget/test_legacy_ports.py` |
| `test_retry_defaults` | ported: `TestKernelOwnedDefaults::test_retry_defaults_are_hermes` (the kernel's own numbers: 3 attempts, 2 s base, 60 s cap, 600 s Retry-After cap) |
| `test_timeout_defaults` (LLM 60 s, tool 600 s) | retired: legacy-only; the kernel's tool timeout is the `ToolSpec.timeout_s` declaration (tests/kernel/dispatch/test_execute_bounds.py::test_read_timeout_is_failed_read) and a model call is bounded by the run's time left (tests/kernel/gateway/test_retry_fallback.py::test_each_attempt_times_out_within_the_time_left) |
| `test_context_defaults` (WindowContextManager) | ported: `TestKernelOwnedDefaults::test_shortening_defaults_are_opencodes`; the rest retired with the legacy window manager (the kernel plans compaction from the model's window: tests/kernel/context/test_compaction.py::test_t0470_threshold_and_tail_boundaries) |
| `test_concurrency_and_caching` | retired: legacy-only constants (cache markers: tests/kernel/gateway/test_retry_fallback.py::test_a_fallback_sends_its_own_cache_markers) |
| `test_model_profile_lookup` | retired: `config.MODEL_PROFILES` was a fallback snapshot; the kernel reads model windows from the provider file (tests/kernel/gateway/test_provider_config.py::test_the_shipped_roles_validate_in_every_environment) |
| `test_every_config_constant_is_labeled` | retired: it read `config.py`; the label discipline stays on the profile file (`TestProfileDefaults::test_every_default_names_its_source_and_label`) |
| `TestToolExecTimeout` | retired: tests/kernel/dispatch/test_execute_bounds.py::test_read_timeout_is_failed_read |
| `TestRetryUsesConfiguredBackoff` | retired: the legacy `with_retry` signature; the kernel retry is tests/kernel/gateway/test_retry_fallback.py (the auth error is never retried: `test_fatal_never_retried_or_failed_over`) |
"""

from __future__ import annotations

import sys
from importlib import resources
from pathlib import Path

_REPO_ROOT = Path(__file__).resolve().parents[1]
if str(_REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(_REPO_ROOT))

from agentogami.contracts import Profile
from agentogami.kernel.budget.progress import NOTICE_AT, STOP_AT
from agentogami.kernel.compose.profiles import load_profile
from agentogami.kernel.context.shortening import PROTECTED_TURNS, SHORTEN_MIN_TOKENS
from agentogami.kernel.gateway import errors as gateway_errors
from agentogami.kernel.gateway import retry as gateway_retry


class TestKernelOwnedDefaults:
    """The product numbers the legacy `agentogami/config.py` rows became (05.74 deleted `config.py`, the legacy `BudgetGovernor`,
    `WindowContextManager`, `with_retry` and `dispatch_one`): one assertion per number a kernel module now owns. The legacy-only
    defaults retired with their engine (see the disposition in the module docstring)."""

    def test_the_developer_on_ramp_numbers(self) -> None:
        # REFERENCE-PARAMETERS "Developer on-ramp" rows (NET-NEW, PROPOSED, OBSERVED and reused, each named there)
        from agentogami.hosts import cli, dev, dev_chat, skill_eval
        from agentogami.hosts.settings import HostSettings
        assert dev.DEV_CLIENT_ID == "dev" and dev.DEV_IMAGE == "pgvector/pgvector:pg16"
        assert len(dev.new_token()) == 43 and str(dev.TOKEN_FILE) == ".agentogami/dev-token"
        assert (dev.DATABASE_READY_S, dev.DATABASE_POLL_S) == (60.0, 0.5)
        assert dev_chat.DEFAULT_URL == f"http://{HostSettings.bind}:{HostSettings.port}"
        assert (dev_chat.POLL_S, dev_chat.REQUEST_TIMEOUT_S) == (0.5, 30.0)
        assert (cli.SKILL_EVAL_RUNS, skill_eval.CASE_RUN_USD_MICRO) == (3, 411_928)

    def test_the_operator_keys_page_keeps_one_previous_key_and_shows_the_newest_50_changes(self) -> None:
        # REFERENCE-PARAMETERS "Operator area: provider keys" rows (PROPOSED: one previous key; OBSERVED: the console's list)
        from agentogami.hosts import console, operator_audit, provider_keys
        from agentogami.kernel.gateway import probe
        assert provider_keys.PREVIOUS == "#previous" and operator_audit.CHANGES_SHOWN == console.LIST_LIMIT == 50
        assert probe.PROBE_TIMEOUT_S == 15.0

    def test_the_operator_route_has_two_fallbacks_per_role_and_keeps_20_earlier_versions(self) -> None:
        # REFERENCE-PARAMETERS "Operator area: model routing" rows (NET-NEW: two fallbacks and the note's length; OBSERVED: the
        # brain skills page's history)
        from agentogami.hosts import admin_routing, brain_skill_store, operator_routes
        assert operator_routes.MAX_FALLBACKS == 2 and operator_routes.MAX_HISTORY == brain_skill_store.MAX_SET_HISTORY == 20
        assert operator_routes.ROUTED_ROLES == ("main", "client", "summarizer") and admin_routing.NOTE_MAX == 200

    def test_a_removal_waits_at_most_9_minutes_for_a_moving_self_test_and_not_at_all_for_one_stalled_90_s(self) -> None:
        # REFERENCE-PARAMETERS "A removal while a self-test runs" rows (NET-NEW)
        from agentogami.capabilities.knowledge import adapter
        assert (adapter.REMOVAL_WAIT_S, adapter.REMOVAL_STALL_S, adapter.REMOVAL_POLL_S, adapter.REMOVAL_TIMEOUT_S) == (
            540.0, 90.0, 5.0, 600.0)

    def test_a_visitor_attaches_5_mib_files_2_a_message_10_a_conversation_and_the_agent_200_a_day(self) -> None:
        # REFERENCE-PARAMETERS "Visitor uploads" rows (NET-NEW; the 30 s conversion is OBSERVED, the PDF window PROPOSED)
        from agentogami.hosts import widget_uploads as wu
        from agentogami.hosts.delivery import WidgetConfig
        from agentogami.hosts.delivery_limits import DeliveryLimits
        from agentogami.kernel.dispatch.attachment_conversion import PDF_HEADER_WINDOW
        assert (wu.VISITOR_FILE_BYTES, wu.VISITOR_FILES_PER_MESSAGE, wu.VISITOR_FILES_PER_CONVERSATION, wu.VISITOR_FILES_PER_DAY) == (
            5 * 1024 * 1024, 2, 10, 200)
        assert (wu.VISITOR_CONVERSION_S, wu.VISITOR_FILE_RETENTION_S, wu.SWEEP_EVERY_S, wu.SWEEP_BATCH) == (30.0, 86_400, 600.0, 200)
        assert DeliveryLimits().uploads == 5 and PDF_HEADER_WINDOW == 1024
        assert WidgetConfig.model_fields["uploads"].default == "off"

    def test_team_invites_last_14_days_and_an_account_holds_10_people_and_20_invitations_a_day(self) -> None:
        # REFERENCE-PARAMETERS "Team invites" rows (PROPOSED; the cap and the day limit are the owner's decision 3)
        from agentogami.kernel.policy import account_members as am
        assert (am.PENDING_INVITE_S, am.MAX_MEMBERS, am.INVITES_PER_DAY, am.INVITE_WINDOW_S) == (1_209_600, 10, 20, 86_400)

    def test_an_invitation_is_a_member_unless_it_says_builder_and_streams_recheck_every_15_s(self) -> None:
        # REFERENCE-PARAMETERS "Team invites" rows: the roles and the default (PROPOSED), the stream re-check (PROPOSED)
        import inspect

        from agentogami.hosts import auth, workspace_events
        from agentogami.kernel.policy import account_members as am
        assert am.ROLES == ("member", "builder")
        assert inspect.signature(am.invite).parameters["role"].default == "member"
        assert auth.STREAM_RECHECK_S == workspace_events.HEARTBEAT_S == 15.0

    def test_qa_sign_in_takes_reserved_domains_and_a_32_character_secret_of_8_different_characters(self) -> None:
        # REFERENCE-PARAMETERS "Google sign-in" rows: the QA addresses (OBSERVED, RFC 2606 / 6761) and the QA secret (PROPOSED)
        from agentogami.hosts import auth
        from agentogami.kernel.compose import deploy
        assert deploy.QA_DOMAINS == ("test", "example", "invalid", "localhost")
        assert (auth.QA_SECRET_MIN_CHARS, auth.QA_SECRET_MIN_DISTINCT) == (32, 8)

    def test_google_sessions_are_10_a_person_and_10_000_in_all(self) -> None:
        # REFERENCE-PARAMETERS "Google sign-in" rows (PROPOSED): per person, and a ceiling for the store
        from agentogami.hosts import google_signin
        assert (google_signin.MAX_SESSIONS_PER_PERSON, google_signin.MAX_SESSIONS_TOTAL) == (10, 10_000)

    def test_the_designer_goes_on_after_a_build_three_turns_per_chain_one_per_build_looking_back_a_day(self) -> None:
        # REFERENCE-PARAMETERS "The designer goes on after a build" rows (PROPOSED)
        from agentogami.hosts import improve_after_build as improve
        assert (improve.IMPROVE_TURNS, improve.LOOKBACK_S, improve.BUILT_KEY) == (3, 86_400.0, 'improve-after-build:')

    def test_the_designers_checklist_bounds_are_hermes_todo_bounds(self) -> None:
        # REFERENCE-PARAMETERS "The designer's checklist" rows (OBSERVED: hermes-agent tools/todo_tool.py:13-14)
        from brain import checklist_tool
        from agentogami.capabilities.tasks import todo_state
        assert (checklist_tool.MAX_ITEMS, checklist_tool.MAX_TEXT) == (256, 4_000) == (todo_state.MAX_TODO_ITEMS, todo_state.MAX_TODO_CONTENT_CHARS)

    def test_the_raised_answers_file_bounds(self) -> None:
        # REFERENCE-PARAMETERS "The raised-answers file" rows (PROPOSED; the right answer's bound reused from )
        from agentogami.capabilities.quality import feedback_rows, raised_file
        assert (raised_file.MAX_FILE_BYTES, raised_file.MAX_ITEMS, raised_file.MAX_TEXT, raised_file.EXPORT_TEXT) == (
            1_000_000, 200, 20_000, 4_000)
        assert raised_file.MAX_RIGHT_ANSWER == feedback_rows.MAX_PROPER_ANSWER == 2_000

    def test_a_live_agents_new_raised_answers_wake_its_designer_at_most_once_a_day(self) -> None:
        # REFERENCE-PARAMETERS "A live agent's new raised answers wake its designer" rows (PROPOSED)
        from agentogami.hosts import improve_on_feedback as wake
        assert (wake.WAKE_PERIOD_S, wake.RAISED_KEY) == (86_400.0, 'improve-on-feedback:')

    def test_the_quality_read_fits_under_its_tools_spill_limit(self) -> None:
        # REFERENCE-PARAMETERS "One read_agent_quality result" row: the tool's spill limit 25,000 (ws_read's), and
        # the host fits the read 1,000 under it
        from brain.home_tools import QUALITY_RESULT_TOKENS, read_agent_quality
        from agentogami.hosts.brain_home import QUALITY_RESULT_BYTES
        assert (QUALITY_RESULT_TOKENS, QUALITY_RESULT_BYTES) == (25_000, 24_000)
        assert read_agent_quality.spec.max_result_tokens == QUALITY_RESULT_TOKENS

    def test_a_skills_text_is_returned_whole_up_to_25_000_bytes(self) -> None:
        # REFERENCE-PARAMETERS "A skill's text as the agent gets it" row (PROPOSED, ws_read's bound)
        from agentogami.capabilities.skills import loader
        from agentogami.capabilities.tasks.file_text import READ_RESULT_TOKENS
        assert loader.SKILL_RESULT_TOKENS == READ_RESULT_TOKENS == 25_000
        assert loader.INVOKE_SKILL.max_result_tokens == loader.SKILL_VIEW.max_result_tokens == loader.SKILL_RESULT_TOKENS

    def test_a_reading_sends_at_most_10_pages_to_the_rendering_service(self) -> None:
        # REFERENCE-PARAMETERS "A chosen page with no text without JavaScript" row, reused from WEB_SEARCHES_PER_RUN.
        from agentogami.capabilities.knowledge.ingest import MAX_RENDERED_BYTES, MAX_RENDERED_PAGES
        assert (MAX_RENDERED_PAGES, MAX_RENDERED_BYTES) == (10, 1024 * 1024)

    def test_the_stuck_loop_guard_notices_at_3_and_stops_at_5(self) -> None:
        # REFERENCE-PARAMETERS section 1 no-progress row, OBSERVED (opencode / hermes / cline speak at 3; the pack dial is 5).
        assert (NOTICE_AT, STOP_AT) == (3, 5)

    def test_the_status_block_is_stated_again_at_50_25_and_10_percent_left(self) -> None:
        # REFERENCE-PARAMETERS "status block restated during a run" row, NET-NEW.
        from agentogami.kernel.context.tail import STATUS_BANDS
        assert STATUS_BANDS == (50, 25, 10)

    def test_the_thinking_levels_are_four_and_a_role_left_out_sends_none(self) -> None:
        # REFERENCE-PARAMETERS "thinking level per model role" and "Claude families that take an effort level" rows.
        from agentogami.hosts.thinking_levels import load_thinking_levels
        from agentogami.kernel.gateway.provider_types import _EFFORT_FAMILIES, THINKING_LEVELS
        assert THINKING_LEVELS == ("off", "low", "medium", "high")
        assert load_thinking_levels(None, "dev", deploy=None) == {}   # no file: every role sends what it always sent
        assert _EFFORT_FAMILIES == ("claude-opus-5", "claude-sonnet-5", "claude-haiku-5")

    def test_the_compaction_keeps_the_request_share_of_at_most_1024_conversations(self) -> None:
        # REFERENCE-PARAMETERS "conversations whose request share the compaction keeps" row, NET-NEW.
        from agentogami.kernel.context.compaction import REUSE_COUNTS
        assert REUSE_COUNTS == 1024

    def test_retry_defaults_are_hermes(self) -> None:
        # hermes agent/agent_init.py api_max_retries 3; agent/turn_recovery.py compute_error_backoff base 2.0 s, cap 60 s, Retry-After cap 600 s.
        assert gateway_retry.MAX_ATTEMPTS_PER_MODEL == 3
        assert (gateway_retry.BACKOFF_BASE_S, gateway_retry.BACKOFF_MAX_S) == (2.0, 60.0)
        assert gateway_errors.RETRY_AFTER_CAP_S == 600.0

    def test_shortening_defaults_are_opencodes(self) -> None:
        # REFERENCE-PARAMETERS section 2: results are cleared to a stub only when that wins at least 20,000 tokens (opencode
        # PRUNE_MINIMUM); the newest three turns stay whole.
        assert SHORTEN_MIN_TOKENS == 20_000
        assert PROTECTED_TURNS == 3

    def test_a_turn_carries_at_most_3_failed_turns_and_8000_characters(self) -> None:
        # REFERENCE-PARAMETERS "A failed turn's words on the next turn", both PROPOSED.
        from agentogami.kernel.runtime.failed_turns import MAX_CARRIED_CHARS, MAX_CARRIED_TURNS
        assert (MAX_CARRIED_TURNS, MAX_CARRIED_CHARS) == (3, 8_000)
        text = (_REPO_ROOT / "docs" / "REFERENCE-PARAMETERS.md").read_text(encoding="utf-8")
        assert "`failed_turns.MAX_CARRIED_TURNS`) | the newest **3**" in text
        assert "`failed_turns.MAX_CARRIED_CHARS`) | **8,000** in all, the platform lines included" in text

    def test_a_typed_answer_schema_nests_16_deep_in_32768_characters_and_its_retry_lists_5_problems_in_1000(self) -> None:
        # REFERENCE-PARAMETERS "A typed answer", all NET-NEW.
        from agentogami.contracts import ANSWER_SCHEMA_MAX_CHARS, ANSWER_SCHEMA_MAX_DEPTH
        from agentogami.hosts.delivery_widget import WHOLE_ANSWER
        from agentogami.kernel.events.answer_schema import ERRORS_SHOWN, RETRY_CHARS
        assert (ANSWER_SCHEMA_MAX_DEPTH, ANSWER_SCHEMA_MAX_CHARS) == (16, 32_768)
        assert (ERRORS_SHOWN, RETRY_CHARS) == (5, 1_000)
        assert WHOLE_ANSWER == sys.maxsize
        text = (_REPO_ROOT / "docs" / "REFERENCE-PARAMETERS.md").read_text(encoding="utf-8")
        assert "(`contracts.ANSWER_SCHEMA_MAX_DEPTH`) | **16** levels" in text
        assert "(`contracts.ANSWER_SCHEMA_MAX_CHARS`) | **32,768** characters" in text
        assert "(`answer_schema.ERRORS_SHOWN`) | **5**" in text
        assert "(`answer_schema.RETRY_CHARS`) | **1,000** characters" in text
        assert "(`delivery_widget.WHOLE_ANSWER`) | the whole answer" in text

    def test_model_catalog_reranker_and_extra_params_defaults_match_reference_parameters(self) -> None:
        from agentogami.kernel.gateway import catalog, extra_params, rerank
        assert (catalog.CATALOG_REFRESH_TTL_S, catalog.CATALOG_RETRY_DELAY_S) == (86_400, 300)
        assert (catalog.OLLAMA_MIN_WINDOW, catalog.MIN_DESIGNER_WINDOW) == (16_384, 32_768)
        assert (rerank.RERANK_TIMEOUT_S, rerank.RERANK_MAX_DOCUMENTS) == (8.0, 100)
        assert (
            extra_params.EXTRA_PARAMS_MAX_BYTES,
            extra_params.EXTRA_PARAMS_MAX_KEYS,
            extra_params.EXTRA_PARAMS_MAX_DEPTH,
        ) == (2_048, 16, 2)

    def test_byok_runtime_defaults_match_reference_parameters(self) -> None:
        # REFERENCE-PARAMETERS "Per-agent model settings default output limit" row (OBSERVED: the settings routes' own default)
        from agentogami.hosts import byok_runtime, provider_api
        assert byok_runtime.DEFAULT_MAX_OUTPUT_TOKENS == 8_192
        assert provider_api.AgentModelUpdateBody.model_fields["max_output_tokens"].default == byok_runtime.DEFAULT_MAX_OUTPUT_TOKENS


class TestCacheTtlDefaults:
    """The cache marker TTL by pace, with its REFERENCE-PARAMETERS row (OBSERVED: Hermes's machine-paced sources)."""

    def test_machine_paced_runs_send_5m_and_one_shot_roles_no_marker(self) -> None:
        from agentogami.kernel.gateway.cache import MACHINE_TTL, ONE_SHOT_ROLES
        assert MACHINE_TTL == "5m"
        assert ONE_SHOT_ROLES == frozenset({"judge", "summarizer"})


class TestLibraryCardDefaults:
    """The library card's bounds and the CSV address's column count, each with its REFERENCE-PARAMETERS row (NET-NEW)."""

    def test_the_card_lists_20_documents_5_sections_each_in_about_1500_tokens(self) -> None:
        from agentogami.capabilities.knowledge.structured_read import CSV_COLUMNS
        from agentogami.capabilities.retrieval import library
        assert (library.LIBRARY_DOCUMENTS, library.LIBRARY_SECTIONS, library.LIBRARY_TOKENS) == (20, 5, 1_500)
        assert library.LANGUAGE_SHARE == 0.05 and CSV_COLUMNS == 12
        text = (_REPO_ROOT / "docs" / "REFERENCE-PARAMETERS.md").read_text(encoding="utf-8")
        for name in ("LIBRARY_DOCUMENTS", "LIBRARY_SECTIONS", "LIBRARY_TOKENS", "LANGUAGE_SHARE", "CSV_COLUMNS"):
            row = next(line for line in text.splitlines() if name in line)
            assert "**NET-NEW**" in row, name


class TestPinnedDocumentDefaults:
    """The pinned documents' bounds, each with its REFERENCE-PARAMETERS row (the two token limits PROPOSED, the counts NET-NEW)."""

    def test_a_pinned_document_is_at_most_4000_tokens_and_all_of_them_8000(self) -> None:
        from agentogami.capabilities.knowledge.structured_read import PIN_READ_CHUNKS
        from agentogami.capabilities.retrieval import pinned
        from brain.designer_ops import MAX_PINNED
        assert (pinned.PINNED_DOCUMENT_TOKENS, pinned.PINNED_TOTAL_TOKENS) == (4_000, 8_000)
        assert pinned.PINNED_DOCUMENTS == MAX_PINNED == 20 and PIN_READ_CHUNKS == 200
        text = (_REPO_ROOT / "docs" / "REFERENCE-PARAMETERS.md").read_text(encoding="utf-8")
        for name, label in (("PINNED_DOCUMENT_TOKENS", "PROPOSED"), ("PINNED_DOCUMENTS", "NET-NEW"), ("PIN_READ_CHUNKS", "NET-NEW")):
            row = next(line for line in text.splitlines() if f"`retrieval/pinned.{name}`" in line or f"`structured_read.{name}`" in line)
            assert f"**{label}**" in row, name


class TestProfileDefaults:
    """One assertion per REFERENCE-PARAMETERS row a profile default traces to (02.92), and one per default
    that has no row, naming the source it comes from instead (AGENTS.md rule 3: never invent a number)."""

    def test_assist_defaults(self) -> None:
        defaults = load_profile(Profile.ASSIST).defaults
        assert defaults.model_requests == 50      # §1 "turn cap (interactive)" PROPOSED
        assert defaults.active_time_s == 900      # §1 "wall-clock deadline" NET-NEW (900 s interactive)
        assert defaults.deadline_s == 3_600       # §15 "client-run wait (CLIENT_RUN_WAIT_S)" NET-NEW
        # No REFERENCE-PARAMETERS row for the three below; each names its source in assist.yaml.
        assert defaults.tool_calls == 80          # NET-NEW: design §9.1 L915's example ("80 tool calls")
        assert defaults.max_policy_denials == 3   # NET-NEW: dispatch-policy.md L47 ("default 3")
        assert defaults.max_depth == 0            # NET-NEW: no delegation in stage 2 (design §10.4)

    def test_act_has_the_same_defaults_as_assist(self) -> None:
        # act.yaml overrides none: no source gives a different number (stacked profiles).
        assert load_profile(Profile.ACT).defaults == load_profile(Profile.ASSIST).defaults

    def test_no_default_for_spend(self) -> None:
        # Money needs the spec's currency (spend.py): an absent amount stays absent in stage 2, so the
        # profile holds no spend default and the defaults hold no money field.
        fields = type(load_profile(Profile.ASSIST).defaults).model_fields
        assert not [name for name in fields if "spend" in name or "cost" in name]

    def test_every_default_names_its_source_and_label(self) -> None:
        # The label discipline (CLAUDE.md rule 3): a comment on each default line says where the number is
        # from, and carries OBSERVED, PROPOSED or NET-NEW.
        text = (resources.files("agentogami") / "profiles" / "assist.yaml").read_text(encoding="utf-8")
        lines = text.splitlines()
        start = lines.index("defaults:")
        numbers = [line for line in lines[start + 1:] if line.startswith("  ") and not line.strip().startswith("#")]
        assert len(numbers) == 6
        for line in numbers:
            comment = line.partition("#")[2]
            assert comment, f"no source on {line!r}"
            assert any(label in comment for label in ("OBSERVED", "PROPOSED", "NET-NEW")), line
            assert any(source in comment for source in ("REFERENCE-PARAMETERS", "design", "dispatch-policy")), line


class TestLiveSignInDefaults:
    """A sign-in on a live agent; one assertion per REFERENCE-PARAMETERS row ("A sign-in on a live agent")."""

    def test_the_lease_and_the_sealed_answer_bound_are_the_documented_ones(self) -> None:
        from agentogami.hosts import golive_spool, mcp_token_platform
        assert (mcp_token_platform.LEASE_S, golive_spool.TOKEN_SEALED_CHARS) == (300, 16384)
        text = (_REPO_ROOT / "docs" / "REFERENCE-PARAMETERS.md").read_text(encoding="utf-8")
        section = text.split("## A sign-in on a live agent", 1)[1].split("\n## ", 1)[0]
        for value in ("**300** s", "**16384** characters"):
            row = next(line for line in section.splitlines() if value in line)
            assert "**NET-NEW**" in row, value


class TestEmailRelayDefaults:
    """The platform sends a Go live agent's email; one assertion per REFERENCE-PARAMETERS row ("Email from a Go live
    agent, sent by the platform")."""

    def test_the_relay_limits_are_the_documented_ones(self) -> None:
        from agentogami.hosts import email_platform, email_relay
        assert (email_relay.RELAY_WAIT_S, email_relay.MAX_OUTBOX, email_platform.POLL_S) == (30.0, 50, 2.0)
        assert (email_platform.LEDGER_KEEP_S, email_platform.PRUNE_EVERY_S) == (7 * 24 * 3600, 3600.0)   # batch 4 seam
        text = (_REPO_ROOT / "docs" / "REFERENCE-PARAMETERS.md").read_text(encoding="utf-8")
        section = text.split("## Email from a Go live agent, sent by the platform", 1)[1].split("\n## ", 1)[0]
        for value in ("**30** s", "**50**", "**2** s"):
            assert value in section, value


class TestStaffNoticeDefaults:
    """The staff notices' limits, one assertion per REFERENCE-PARAMETERS row ("Staff notices")."""

    def test_the_notice_limits_are_the_documented_ones(self) -> None:
        from agentogami.hosts import live_notices
        assert (live_notices.CHECK_S, live_notices.EVERY_S, live_notices.PER_DAY) == (60.0, 1800.0, 10)
        text = (_REPO_ROOT / "docs" / "REFERENCE-PARAMETERS.md").read_text(encoding="utf-8")
        section = text.split("## Staff notices: a live agent waits for the client's team", 1)[1].split("\n## ", 1)[0]
        for value in ("**60** s", "**30** minutes", "**10**"):
            assert value in section, value


class TestEmailDefaults:
    """The email capability's defaults, one assertion per REFERENCE-PARAMETERS row ("Email: a built agent sends
    from the client's own mail account")."""

    def test_the_email_limits_are_the_documented_ones(self) -> None:
        from agentogami.adapters import smtp
        from agentogami.capabilities.email import adapter, descriptor
        from agentogami.hosts import email
        assert (descriptor.DEFAULT_MAX_PER_RUN, descriptor.DEFAULT_MAX_SUBJECT_CHARS, descriptor.DEFAULT_MAX_BODY_CHARS) == (
            5, 200, 10_000)
        assert descriptor.MAX_RECIPIENT_RULES == 100 and email.RUNS_KEPT == 1024
        assert (adapter.MAX_ADDRESS_CHARS, adapter.MAX_LOCAL_CHARS) == (254, 64)
        assert smtp.CONNECT_TIMEOUT_S == 30.0 and adapter.TOOL_TIMEOUT_S == 35.0
        assert smtp.SECURITY == ("starttls", "tls")
        text = (_REPO_ROOT / "docs" / "REFERENCE-PARAMETERS.md").read_text(encoding="utf-8")
        section = text.split("## Email: a built agent sends from the client's own mail account", 1)[1].split("\n## ", 1)[0]
        for value in ("**5**", "**200**", "**10,000**", "**50,000**", "**100**", "**254**", "**64**", "**30** s", "**35** s",
                      "**1,024**"):
            assert value in section, value


def test_the_workspace_erasure_wait_is_the_documented_one() -> None:
    """The owner's DELETE waits for the Go live erasers; one assertion per REFERENCE-PARAMETERS value."""
    from agentogami.hosts import golive_erasure
    assert (golive_erasure.ERASE_WAIT_S, golive_erasure.ERASE_POLL_S) == (30.0, 0.5)
    text = (_REPO_ROOT / "docs" / "REFERENCE-PARAMETERS.md").read_text(encoding="utf-8")
    row = next(line for line in text.splitlines() if "golive_erasure.ERASE_WAIT_S" in line)
    assert "**30** s, **0.5** s" in row and "NET-NEW" in row


def test_the_served_agents_health_checks_start_probing_every_second_and_have_their_rows() -> None:
    """The generated Compose file's health checks (`package.py`): one assertion per REFERENCE-PARAMETERS value and its label."""
    from agentogami.hosts import package
    assert (package.HEALTH_START_INTERVAL, package.HEALTH_START_PERIOD) == ("1s", "30s")
    text = (_REPO_ROOT / "docs" / "REFERENCE-PARAMETERS.md").read_text(encoding="utf-8")
    interval = next(line for line in text.splitlines() if "`package.HEALTH_START_INTERVAL`" in line)
    period = next(line for line in text.splitlines() if "`package.HEALTH_START_PERIOD`" in line)
    assert "**1 s**" in interval and "**PROPOSED**" in interval
    assert "**30 s**" in period and "**PROPOSED**" in period


class TestWebhookDefaults:
    """The webhook door's numbers, each with its REFERENCE-PARAMETERS row and its honest label."""

    def test_the_window_limits_and_sizes_have_their_rows(self) -> None:
        from agentogami.hosts import golive_spool, webhook_rows, webhooks
        assert (webhooks.SIGNATURE_WINDOW_S, webhooks.ACCEPTED_PER_MINUTE) == (300, 30)
        assert (golive_spool.HOOK_BODY_BYTES, golive_spool.HOOK_INSTRUCTION_CHARS, golive_spool.HOOK_NAME_CHARS) == (65_536, 2_000, 60)
        assert (webhooks.MAX_TRIGGERS, webhooks.MAX_FIELDS, webhooks.DELIVERIES_SHOWN, webhook_rows.DELIVERY_KEEP) == (10, 20, 10, 50)
        assert webhooks.SECRET_BYTES == 32 and webhooks.FAILED_AUTH_PER_MINUTE == 10 and webhooks.UNAVAILABLE_RETRY_S == 30
        text = (_REPO_ROOT / "docs" / "REFERENCE-PARAMETERS.md").read_text(encoding="utf-8")
        section = text.split("## Webhooks in:", 1)[1].split("\n## ", 1)[0]
        labels = {"SIGNATURE_WINDOW_S": "**OBSERVED**", "ACCEPTED_PER_MINUTE": "**OBSERVED**", "HOOK_BODY_BYTES": "**PROPOSED**",
                  "MAX_HOOK_REQUEST_BYTES": "**PROPOSED**", "HOOK_INSTRUCTION_CHARS": "**PROPOSED**", "HOOK_NAME_CHARS": "**PROPOSED**",
                  "MAX_TRIGGERS": "**PROPOSED**", "MAX_FIELDS": "**PROPOSED**", "DELIVERIES_SHOWN": "**PROPOSED**",
                  "DELIVERY_KEEP": "**PROPOSED**", "SECRET_BYTES": "**PROPOSED**", "FAILED_AUTH_PER_MINUTE": "**OBSERVED**",
                  "UNAVAILABLE_RETRY_S": "**NET-NEW**"}
        for name, label in labels.items():
            row = next(line for line in section.splitlines() if f".{name}`" in line or f"`{name}`" in line)
            assert label in row, name


def test_a_write_of_several_files_holds_at_most_50_files_and_25_mib() -> None:
    """Ws_write's `files` form, one assertion per REFERENCE-PARAMETERS value and its label."""
    from agentogami.capabilities.tasks import workspace
    assert (workspace.MAX_WRITE_FILES, workspace.MAX_WRITE_BYTES) == (50, 25 * 1024 * 1024)
    text = (_REPO_ROOT / "docs" / "REFERENCE-PARAMETERS.md").read_text(encoding="utf-8")
    row = next(line for line in text.splitlines() if "`MAX_WRITE_FILES`" in line)
    assert "**50** files, **25 MiB** together" in row and "**NET-NEW**" in row


class TestReadyConnectionDefaults:
    """The ready connections' bounds and an MCP tool description's limit, each with its REFERENCE-PARAMETERS row."""

    def test_a_description_is_cut_at_1200_and_a_lookup_gives_at_most_5_entries(self) -> None:
        from agentogami import connections
        from agentogami.adapters.mcp import descriptions
        assert descriptions.MAX_DESCRIPTION_CHARS == 1_200 and descriptions._MAX_PASSES == 8
        assert (connections.MAX_FOUND, connections.MAX_STEPS, connections.MAX_NOTE_CHARS, connections.MAX_ALSO_CALLED) == (
            5, 5, 600, 12)
        text = (_REPO_ROOT / "docs" / "REFERENCE-PARAMETERS.md").read_text(encoding="utf-8")
        for name, label in (("descriptions.MAX_DESCRIPTION_CHARS", "OBSERVED"), ("descriptions._MAX_PASSES", "NET-NEW"),
                            ("connections.MAX_FOUND", "NET-NEW"), ("connections.MAX_STEPS", "NET-NEW"),
                            ("connections.MAX_NOTE_CHARS", "NET-NEW"), ("connections.MAX_ALSO_CALLED", "NET-NEW")):
            row = next(line for line in text.splitlines() if f"`{name}`" in line)
            assert f"**{label}**" in row, name
