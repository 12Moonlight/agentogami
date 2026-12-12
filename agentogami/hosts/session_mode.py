"""05.30 backend foundation (product-ux section 4).

Selection is product file state. This router neither starts nor changes runs.
Fresh brain sessions reuse canonical admission provenance before file access.
"""

import asyncio
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, Request
from starlette.exceptions import HTTPException

from agentogami.contracts import Principal
from agentogami.hosts.auth import Authenticator
from agentogami.hosts.product import ProductServices
from agentogami.hosts.product_routes import ProductBody, read_body


class SessionModeBody(ProductBody):
    selected_mode: Literal["chat", "work"]


class SessionMode(ProductBody):
    session_id: str
    selected_mode: Literal["chat", "work"]
    updated_at: str | None


async def _mode_binding(services, units, principal, ws_id, session_id):
    store = await asyncio.to_thread(services.owned, principal, ws_id)
    agent = session_id == f"agent:{ws_id}"
    if agent:
        # Reuse the designed-run ownership boundary. This exact canonical
        # namespace is independent of fresh brain admission provenance.
        from agentogami.hosts.workspace_sessions import owned_workspace
        if await owned_workspace(services, units, principal, session_id) is None:
            return None
    fresh = session_id not in (f"brain:{ws_id}", f"agent:{ws_id}")
    # A built agent's try-out starts in Work, the mode every live surface of the agent (its chat page and widget, its team chat,
    # `/v1`, MCP) and its self-test run in, so the person tries what their users will get. It used to start in Chat, which drops
    # code execution: an agent built to run code could then only ask for Work (`recommend_work`), Studio has no control to choose
    # it, and when the model answered in words instead, the try-out could never run the agent's code. A selection someone saved
    # is still read as saved.
    initial = "work"
    if fresh:
        from agentogami.kernel.runtime.workspace_reads import fresh_brain_mode
        initial = await fresh_brain_mode(units, principal, ws_id, session_id)
        if initial is None:
            return None
    return store, fresh, initial


async def selected_session_mode(services, units, principal, ws_id, session_id):
    """Shared read for mode GET and omitted-mode admission; no selection writes."""
    binding = await _mode_binding(services, units, principal, ws_id, session_id)
    if binding is None:
        return None
    store, fresh, initial = binding
    return await asyncio.to_thread(store.session_mode, ws_id, session_id,
        _verified_fresh=fresh, _initial_mode=initial)


def session_mode_router(services: ProductServices, authenticator: Authenticator, units) -> APIRouter:
    from agentogami.hosts.api import bearer

    actor = Annotated[Principal, Depends(bearer(authenticator))]

    async def owned(ws_id: str, session_id: str, principal: actor):
        binding = await _mode_binding(services, units, principal, ws_id, session_id)
        if binding is None:
            raise HTTPException(404, "unknown workspace")
        return binding

    workspace = Annotated[tuple, Depends(owned)]

    async def body(request: Request, _workspace: workspace) -> SessionModeBody:
        return await read_body(request, SessionModeBody)

    router = APIRouter(prefix="/api/workspaces/{ws_id}/sessions/{session_id}/mode", tags=["session-mode"])

    @router.get("", response_model=SessionMode)
    def read(ws_id: str, session_id: str, binding: workspace) -> SessionMode:
        store, fresh, initial = binding
        return SessionMode.model_validate(store.session_mode(ws_id, session_id,
            _verified_fresh=fresh, _initial_mode=initial))

    @router.put("", response_model=SessionMode)
    def select(ws_id: str, session_id: str, binding: workspace,
               selected: Annotated[SessionModeBody, Depends(body)]) -> SessionMode:
        store, fresh, _initial = binding
        return SessionMode.model_validate(store.set_session_mode(ws_id, session_id, selected.selected_mode,
            _verified_fresh=fresh))

    return router
