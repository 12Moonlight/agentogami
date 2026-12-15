import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';

// The plan's live slots (src/hooks/liveSlot.ts), compiled with the repo's own TypeScript: only the host's own Go live check
// (`GET /api/billing/live-slots`, `{"allowed": <int> | null}`) can make a slot full; anything else is unknown and never warns.
const directory = resolve(import.meta.dirname, '../.cache/live-slot');
mkdirSync(directory, { recursive: true });
const compiled = resolve(directory, 'liveSlot.mjs');
writeFileSync(compiled, ts.transpileModule(readFileSync(resolve(import.meta.dirname, '../src/hooks/liveSlot.ts'), 'utf8'), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText);
after(() => rmSync(directory, { recursive: true }));
const { allowedOf, slotOf } = await import(pathToFileURL(compiled).href);

const agents = [{ workspace_id: 'ws_this', name: 'Bakery', status: 'ready' }, { workspace_id: 'ws_office', name: 'Office assistant', status: 'live' },
  { workspace_id: 'ws_draft', name: 'Draft', status: 'draft' }];

test('an integer from the host, with the other live agents using every slot, is full and names who holds it', () => {
  assert.deepEqual(slotOf('ws_this', allowedOf({ allowed: 1 }), agents), { full: true, limit: 1, holders: [{ workspace_id: 'ws_office', name: 'Office assistant' }] });
  assert.equal(slotOf('ws_this', allowedOf({ allowed: 0 }), []).full, true);       // a plan with no live agents at all
});

test('a free slot is not full, and the agent itself never holds its own slot', () => {
  assert.equal(slotOf('ws_this', allowedOf({ allowed: 2 }), agents).full, false);
  assert.equal(slotOf('ws_office', allowedOf({ allowed: 1 }), agents).full, false);
});

test('null (an account the host never limits), a missing or malformed answer, or no Agents list is never full', () => {
  for (const body of [{ allowed: null }, {}, null, undefined, { allowed: '1' }, { allowed: 1.5 }, { allowed: -1 }, { detail: 'Not Found' }]) {
    assert.equal(allowedOf(body), null, JSON.stringify(body));
    assert.equal(slotOf('ws_this', allowedOf(body), agents).full, false, JSON.stringify(body));
  }
  assert.equal(slotOf('ws_this', 1, undefined).full, false);
});
