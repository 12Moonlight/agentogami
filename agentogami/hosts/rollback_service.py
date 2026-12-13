"""05.10 product restore (I1/I7/I11): redeploy under ASSIST (under the version's own profile when the deployment's
approval rules cannot compose ASSIST at all; see `_capture`).

Adapt ext/server.py:_rollback's confirmation, pending-result and receipt order.
WorkspaceStore owns atomic durable replacement; Composer owns immutable specs.
Canonical kernel history/usage stay in place and never become legacy JSONL.
"""
from __future__ import annotations

import asyncio
import hashlib
import json
from contextlib import asynccontextmanager
from dataclasses import replace

from starlette.exceptions import HTTPException

from agentogami.buildspec_schema import resolve
from agentogami.contracts import AgentSpec, McpAllowEntry, ModelRoleSpec, PrincipalKind, Profile, SpecRef
from brain.ext.workspace import WorkspaceError
from agentogami.hosts.buildspec_candidate import BuildMeta, _candidate_meta, _compile_candidate, _metadata_manifest, capture_kept_queries
from agentogami.hosts.buildspec_destination import _digest, compile_typed_draft, typed_snapshot
from agentogami.hosts.brain_named_queries import capture_staged_modules
from agentogami.hosts.committed_build import read_historical_build
from agentogami.hosts.product import principal_binding
from agentogami.hosts.workspace_binding import binding_guard, finish_thread, require_quiescent
from agentogami.kernel.compose.load import spec_hash
from agentogami.kernel.dispatch.prepare import canonical_args
from agentogami.kernel.policy.content import policy_hash


# A refused restore says why, in the sentence the UI shows (it renders the server's error text as it is), and under a stable
# reason in `X-Refusal-Reason`. Anything not listed keeps the generic sentence below.
REFUSALS = {
    'card_graph_changed': 'The saved design of this version no longer matches its own record, so it cannot be restored.',
    'record_incomplete': 'The build record of this version is incomplete or ambiguous, so it cannot be restored.',
    'snapshot_differs': 'The saved design of this version differs from the agent that was built from it, so it cannot be restored.',
    'compilation_differs': 'This version no longer produces the agent that was built from it, so it cannot be restored.',
    'query_changed': 'A saved database query of this version has changed since it was built, so it cannot be restored.',
    'tool_unapproved': 'A tool this version uses is no longer approved, so it cannot be restored.',
    'credential_unavailable': 'A credential a tool of this version needs is missing or was revoked, so it cannot be restored.',
    'query_credential_changed': ('The database connection behind a saved query of this version changed or is no longer '
                                 'verified read-only, so it cannot be restored.'),
    'policy_rejects': ("Today's rules for agents refuse this version, so it cannot be restored. "
                       'Build its design again instead.'),
}
GENERIC_REFUSAL = 'The saved version cannot be restored with current provenance, tools, or policy.'


class RestoreRefused(WorkspaceError):
    """A restore the checks refuse, under a named reason (`REFUSALS`)."""

    def __init__(self, reason):
        super().__init__(REFUSALS[reason])
        self.reason, self.text = reason, REFUSALS[reason]


def _public(result):
    return {key: value for key, value in result.items() if not key.startswith('_')}


def _metadata(record):
    """Reconstitute ONLY the complete immutable compiler record."""
    required = {'name', 'version', 'model', 'max_output_tokens', 'profile', 'tool_modules',
                'mcp_tools', 'capability_configs', 'skill_pins'}
    # A build records the audience it was compiled with and a restore keeps it exact. A record written before the
    # audience existed was a customer build.
    audience = record.get('audience', 'customer')
    if set(record) - {'audience', 'summarizer', 'fallback'} != required or audience not in ('customer', 'internal'):
        raise RestoreRefused('record_incomplete')
    modules = {(item['name'], item['version']): item['module'] for item in record['tool_modules']}
    if len(modules) != len(record['tool_modules']):
        raise RestoreRefused('record_incomplete')
    # McpToolRecord's older schema/effect spelling remains a typed compiler input.
    from agentogami.buildspec_compile import McpToolRecord
    mcp = {server: {name: (McpAllowEntry.model_validate(value) if set(value) != {'schema', 'scopes', 'effect'}
        else McpToolRecord(**value)) for name, value in tools.items()}
        for server, tools in record['mcp_tools'].items()}
    summarizer = None
    if 'summarizer' in record:       # RF-02: written only when the build had the role; a malformed one is an incomplete record
        try:
            summarizer = ModelRoleSpec.model_validate(record['summarizer'])
        except ValueError:           # pydantic's ValidationError is one
            raise RestoreRefused('record_incomplete') from None
    fallback = record.get('fallback', [])   # Written only when the build had a chain
    if not isinstance(fallback, list) or not all(isinstance(item, str) and item for item in fallback):
        raise RestoreRefused('record_incomplete')
    return BuildMeta(name=record['name'], version=record['version'], model=record['model'],
        max_output_tokens=record['max_output_tokens'], profile=Profile(record['profile']),
        tool_modules=modules, mcp_tools=mcp, capability_configs=record['capability_configs'],
        skill_pins=tuple(record['skill_pins']), audience=audience, summarizer=summarizer, fallback=tuple(fallback))


class ProductRollback:
    def __init__(self, kernel, products, authority):
        self.kernel, self.products, self.authority = kernel, products, authority
        self.routes = kernel._spec_routes

    async def human(self, actor, wid):
        await asyncio.to_thread(self.products.owned, actor, wid)
        current = await self.authority.current(actor.client_id, actor.tenant_id, actor.subject_id)
        if (actor.kind is not PrincipalKind.USER or 'workspace.build' not in actor.scopes
                or current is None or current.principal.kind is not PrincipalKind.USER
                or principal_binding(current.principal) != principal_binding(actor)
                or 'workspace.build' not in current.principal.scopes):
            raise HTTPException(403, 'Restoring requires current human build authority.')

    def _key(self, actor, wid, request_id):
        return 'restore:' + _digest([principal_binding(actor), wid, request_id])[7:]

    def _lookup(self, actor, wid, to, request_id):
        store = self.products.owned(actor, wid)
        with store.writer(wid):
            self.products.owned(actor, wid)
            prior = store.recall_result(wid, request_id)
            if prior is None:
                return None
            intent = prior.get('_restore')
            if (prior.get('subject') != 'rollback' or not isinstance(intent, dict)
                    or intent.get('to') != to or intent.get('owner') != principal_binding(actor)):
                raise HTTPException(409, 'This request belongs to another or indeterminate restore intent.')
            receipt = store.status(wid).get('build_keys', {}).get(self._key(actor, wid, request_id))
            if receipt is None:
                if not prior.get('_pending'):
                    raise HTTPException(409, 'Restore receipt is unavailable; inspect the workspace.')
                return prior
            if (receipt.get('version'), receipt.get('agent_id'), receipt.get('spec_ref'), receipt.get('spec_hash')) != (
                    to, prior.get('agent_id'), intent['manifest']['spec_ref'], intent['manifest']['source_hash']):
                raise HTTPException(409, 'Restore receipt differs from its original intent.')
            result = {**prior, '_pending': False}
            store.remember_result(wid, request_id, result)
            return result

    def _capture(self, actor, wid, to, request_id):
        store = self.products.owned(actor, wid)
        with store.writer(wid):
            self.products.owned(actor, wid)
            status = store.status(wid)
            if to == status.get('spec_current'):
                raise HTTPException(400, 'This version is already current.')
            recovery = store.recover_agent_archives(wid)
            if recovery['pending'] or recovery['faults']:
                raise HTTPException(409, 'A previous agent retirement needs recovery first.')
            target = store.spec_version(wid, to)
            resolved = resolve(target)
            if set(target.get('enabled_cards', ())) != set(resolved.get('enabled_cards', ())):
                raise RestoreRefused('card_graph_changed')
            original = read_historical_build(store, wid, actor, status, to, client_root=self.kernel.client.root)
            historical = AgentSpec.model_validate(original['spec'])
            typed = original.get('typed') is True
            if typed:
                # A typed build (the designer's draft) is its AgentSpec: its frozen version record is only a stand-in of the
                # purpose and spend, which never recompiles to it. It is restored from the frozen, hash-verified spec
                # (`read_historical_build` proved it is the spec of the receipt), after two checks that hold for it: the
                # stored record is the stand-in of that very spec, and the typed compilation reproduces the spec from itself.
                meta = None
                if target != typed_snapshot(historical):
                    raise RestoreRefused('snapshot_differs')
                if self._typed_compile(store, wid, historical, historical, version=historical.version,
                                       profile=historical.profile.value) != historical:
                    raise RestoreRefused('compilation_differs')
                kept = capture_staged_modules(store, wid, self.kernel.client.root, historical.tools.modules)
            else:
                meta = _metadata(original['metadata'])
                verified, _ = _compile_candidate(target, meta, historical)
                if verified != historical:
                    raise RestoreRefused('compilation_differs')
                kept = capture_kept_queries(store, wid, self.kernel.client.root, target)
            if list(kept) != original.get('kept_queries', []):
                raise RestoreRefused('query_changed')
            native = {(record['name'], record['registered_version']) for record in kept}
            registry = store._tool_registry(wid)
            for tool in target.get('registered_tools', ()):
                if (tool['name'], tool['version']) in native:
                    continue  # Exact immutable kept records have their own custody, not legacy approvals.
                record = registry.get(tool['name'])
                if record is None or record.get('revoked') or record.get('version') != tool['version']:
                    raise RestoreRefused('tool_unapproved')
                refs = record.get('secret_refs', ())
                if refs:
                    if self.products.vault is None:
                        raise RestoreRefused('credential_unavailable')
                    secrets = {row['ref']: row for row in self.products.vault.list_secrets(wid)}
                    if any(ref not in secrets or secrets[ref].get('revoked') for ref in refs):
                        raise RestoreRefused('credential_unavailable')
            # Request-specific identity: restoring v1 twice never reuses a retired agent.
            version = self._key(actor, wid, request_id).split(':', 1)[1]
            deployment = self.kernel.client.spec

            def restored_as(profile):
                if typed:
                    compiled = self._typed_compile(store, wid, historical, deployment, version=version, profile=profile.value)
                    metadata = {'name': compiled.name, 'version': compiled.version, 'model': compiled.models['main'].model,
                        'max_output_tokens': compiled.models['main'].max_output_tokens, 'profile': compiled.profile.value,
                        'audience': compiled.audience, 'tool_modules': [], 'mcp_tools': {}, 'capability_configs': {},
                        'skill_pins': [pin.model_dump(mode='json') for pin in compiled.skills]}
                    return compiled, metadata, {'entries': [], 'tools': []}
                candidate = _candidate_meta(target, replace(meta, version=version, profile=profile), deployment)
                compiled, report = _compile_candidate(target, candidate, deployment)
                return compiled, _metadata_manifest(candidate), report.model_dump(mode='json')

            compiled, metadata, mapping = restored_as(Profile.ASSIST)
            self.routes.bounded(compiled, _preparing_target=True)
            verdict = self.routes.composer.validate(compiled)
            if (not verdict.ok and historical.profile is not Profile.ASSIST
                    and {refusal.rule for refusal in verdict.refusals} == {'approval-under-assist'}):
                # (9) redeploys a version under ASSIST, and the policy is never pruned to make it fit. A version that
                # can have a tool the deployment's policy asks approval for (a connector or a writing capability; since D5 a
                # design whose tools are all reads no longer is refused for the deployment's rules about its own tools) cannot
                # compose ASSIST (a build is prepared as ACT for the same reason: the card says so). The version was built,
                # and its card approved, under its own profile with exactly that policy, so it is restored under it: no
                # authority beyond what its owner approved is granted, and every approval rule stays in force.
                compiled, metadata, mapping = restored_as(historical.profile)
                self.routes.bounded(compiled, _preparing_target=True)
                verdict = self.routes.composer.validate(compiled)
            if not verdict.ok:
                raise RestoreRefused('policy_rejects')
            ref = SpecRef(client_id=actor.client_id, name=compiled.name, version=compiled.version,
                          spec_hash=spec_hash(compiled))
            previous = {key: status.get(key) for key in ('principal', 'spec_current', 'client_agent_id', 'spec_ref')}
            subject = f'v{to}#sha256:' + hashlib.sha256(json.dumps(target, sort_keys=True).encode()).hexdigest()
            manifest = canonical_args({'source_hash': original['source_hash'], 'spec_ref': ref.model_dump(mode='json'),
                'metadata': metadata, 'policy_hash': policy_hash(compiled.policy),
                'deployment_spec_hash': spec_hash(deployment), 'kept_queries': list(kept),
                'spec': compiled.model_dump(mode='json'), 'mapping': mapping,
                'restore': {'request_id': request_id, 'subject_ref': subject, 'previous': previous, 'to': to},
                **({'typed': True} if typed else {}),
                # The version's approved choice that visitors attach documents goes with it (its card's words stay on that card)
                **({'visitor_documents': 'on'} if original.get('visitor_documents') == 'on' else {})})
            return {'owner': principal_binding(actor), 'to': to, 'subject_ref': subject,
                    'previous': previous, 'manifest': manifest, 'original': original}

    def _typed_compile(self, store, wid, historical, deployment, *, version, profile):
        """A typed build's AgentSpec compiled again from its own fields, as the build compiled it (`compile_typed_draft`): under
        `deployment`'s policy and ceilings, at `profile`, for the audience it was built for. With the spec itself as the
        deployment it reproduces the spec (the self-check); with the current deployment and ASSIST it is the restored agent."""
        from types import SimpleNamespace
        compiled, _, _, _ = compile_typed_draft(store, wid, SimpleNamespace(spec=historical.model_dump(mode='json'),
            spec_hash=version), deployment, override={'profile': profile, 'audience': historical.audience,
            # The restored version keeps its own tags, never the person's current list
            'conversation_tags': [tag.model_dump(mode='json') for tag in historical.conversation_tags]})
        return compiled

    def _initial(self, actor, wid, to, request_id):
        # Receipt and target are one observation. A sibling same-key commit
        # cannot slip between "no receipt" and "target already current".
        store = self.products.owned(actor, wid)
        with store.writer(wid):
            prior = self._lookup(actor, wid, to, request_id)
            if prior is not None and not prior.get('_pending'):
                return prior, None
            captured = self._capture(actor, wid, to, request_id)
            if prior is not None and captured != prior['_restore']:
                raise HTTPException(409, 'The original restore intent changed; inspect the workspace.')
            return prior, captured

    def _prepare(self, actor, wid, to, request_id, captured):
        store = self.products.owned(actor, wid)
        with store.writer(wid):
            self.products.owned(actor, wid)
            prior = self._lookup(actor, wid, to, request_id)
            if prior is not None:
                if prior.get('_pending') and prior['_restore'] != captured:
                    raise HTTPException(409, 'The original restore intent changed; inspect the workspace.')
                return prior
            if self._capture(actor, wid, to, request_id) != captured:
                raise HTTPException(409, 'The workspace changed while preparing restore.')
            result = store.record_user_confirmation(wid, subject='rollback',
                subject_ref=captured['subject_ref'], decision='confirm', request_id=request_id)
            result = {**result, '_pending': True, '_restore': captured, 'current': to, 'rolled_back_to': to,
                'agent_id': 'agent_restore_' + self._key(actor, wid, request_id).split(':', 1)[1],
                'superseded_agent_id': captured['previous']['client_agent_id'],
                'profile': captured['manifest']['spec']['profile'],
                'spec_ref': captured['manifest']['spec_ref'], 'restored': ['spec'],
                'not_restored': ['conversation', 'workspace_files', 'memory', 'knowledge_base', 'outside_effects'],
                'conversation': 'retained', 'file_snapshots': '.versions/'}
            store.remember_result(wid, request_id, result)
            return result

    def _commit(self, actor, wid, to, request_id, result, ref):
        store = self.products.owned(actor, wid)
        with store.writer(wid):
            self.products.owned(actor, wid)
            prior = self._lookup(actor, wid, to, request_id)
            if prior is not None and not prior.get('_pending'):
                return prior
            captured = result['_restore']
            if self._capture(actor, wid, to, request_id) != captured:
                raise HTTPException(409, 'The workspace or restore target changed; inspect and retry with a new request.')
            manifest = captured['manifest']
            if ref.model_dump(mode='json') != manifest['spec_ref']:
                raise WorkspaceError('registered restore differs from original intent')
            previous = captured['previous']
            store.commit_agent_binding(wid, expected_version=previous['spec_current'],
                expected_agent_id=previous['client_agent_id'], version=to, agent_id=result['agent_id'],
                reason='rollback', spec_hash=manifest['source_hash'], built=_public(result),
                key=self._key(actor, wid, request_id), spec_ref=ref, _kernel_manifest=manifest)
            result = {**result, '_pending': False}
            store.remember_result(wid, request_id, result)
            return result

    @asynccontextmanager
    async def _kept_credentials(self, actor, captured):
        """Keep current exact credential metadata locked through the filesystem phase; no plaintext."""
        from agentogami.adapters.sql import SqlBinding
        from agentogami.adapters.sql.kept import decode
        from agentogami.contracts import NotFound
        from agentogami.hosts import credential_rows as rows
        from agentogami.kernel.policy import scope_of

        records = captured['manifest']['kept_queries']
        if not records:
            yield
            return
        source = self.routes.composer._kept_queries
        if source is None:
            raise RestoreRefused('query_credential_changed')
        service = source.credentials
        bindings = [decode(record['declaration'])[0] for record in records]
        refs = {binding.credential.secret for binding in bindings}
        refs.update(binding.ssh.credential.secret for binding in bindings if binding.ssh is not None)
        try:
            async with self.kernel.host.units(scope_of(actor)) as uow:
                # credential_sql.locked_sql_rows: policy first, all companion
                # refs sorted, current authority after the last lock wait.
                await service._authorize(uow, actor)
                current = {ref: await rows.owned(uow, ref, actor, lock=True) for ref in sorted(refs)}
                await service._authorize(uow, actor)
                for binding in bindings:
                    row = current[binding.credential.secret]
                    matches = (row is not None and row['kind'] in {'postgresql', 'mysql'}
                        and binding == SqlBinding.from_metadata(actor.client_id, actor.tenant_id,
                            actor.subject_id, binding.credential, str(row['revision']), row['destination']))
                    if binding.ssh is not None:
                        companion = current[binding.ssh.credential.secret]
                        matches = (matches and companion is not None and companion['kind'] == 'ssh'
                            and companion['destination'] is None
                            and str(companion['revision']) == binding.ssh.credential_version)
                    if not matches or row['verified_read_only_at'] is None:
                        raise RestoreRefused('query_credential_changed')
                yield
        except NotFound:
            raise RestoreRefused('query_credential_changed') from None

    async def restore(self, actor, wid, to, request_id):
        await self.human(actor, wid)
        try:
            prior, captured = await asyncio.to_thread(self._initial, actor, wid, to, request_id)
            if prior is not None and not prior.get('_pending'):
                return _public(prior)
            await self.human(actor, wid)
            async with binding_guard(self.kernel.host.units, actor, wid):
                await self.human(actor, wid)
                prior = await asyncio.to_thread(self._lookup, actor, wid, to, request_id)
                if prior is not None and not prior.get('_pending'):
                    return _public(prior)
                await require_quiescent(self.kernel.host.units, actor, wid)
                async with self._kept_credentials(actor, captured):
                    await self.human(actor, wid)
                    result = await finish_thread(self._prepare, actor, wid, to, request_id, captured)
            if not result.get('_pending'):
                return _public(result)
            spec = AgentSpec.model_validate(captured['manifest']['spec'])
            with self.routes._approved(SpecRef.model_validate(captured['manifest']['spec_ref'])):
                ref = await self.routes.register(spec)
            async with binding_guard(self.kernel.host.units, actor, wid):
                await self.human(actor, wid)
                prior = await asyncio.to_thread(self._lookup, actor, wid, to, request_id)
                if prior is not None and not prior.get('_pending'):
                    return _public(prior)
                await require_quiescent(self.kernel.host.units, actor, wid)
                async with self._kept_credentials(actor, captured):
                    await self.human(actor, wid)
                    result = await finish_thread(self._commit, actor, wid, to, request_id, result, ref)
            return _public(result)
        except HTTPException:
            raise
        except RestoreRefused as refused:
            raise HTTPException(400, refused.text, headers={'X-Refusal-Reason': refused.reason}) from None
        except WorkspaceError:
            raise HTTPException(400, GENERIC_REFUSAL) from None
        except (KeyError, ValueError, TypeError):
            raise HTTPException(400, 'The saved version has missing or invalid restoration provenance.') from None
        except Exception:
            raise HTTPException(503, 'Restore outcome is uncertain. Retry the same request to recover its receipt.') from None
