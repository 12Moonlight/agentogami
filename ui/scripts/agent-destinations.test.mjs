import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';

// Studio redesign slice 5: three destinations and Advanced; every older address opens the place its content went to.
const directory = resolve(import.meta.dirname, '../.cache/agent-destinations');
mkdirSync(directory, { recursive: true });
const compiled = resolve(directory, 'agentDestinations.mjs');
writeFileSync(compiled, ts.transpileModule(readFileSync(resolve(import.meta.dirname, '../src/components/agentDestinations.ts'), 'utf8'), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
}).outputText);
after(() => rmSync(directory, { recursive: true }));
const { ADVANCED, TABS, destinationOf, movedSearch } = await import(pathToFileURL(compiled).href);

test('four destinations in the order of an agent\'s life: Talk (the conversation keeps its address), Use your agent, Conversations, Settings', () => {
  assert.deepEqual([...TABS], ['design', 'use', 'conversations', 'settings']);
  for (const tab of TABS) assert.deepEqual(destinationOf(tab), { kind: 'tab', tab });
});

test('every older tab opens where its content went', () => {
  const expected = { talk: 'design', studio: 'design', numbers: 'conversations', live: 'use', knowledge: 'settings', versions: 'settings',
    quality: 'advanced/tests', tools: 'advanced/tools', files: 'advanced/files', checks: 'advanced/checks', activity: 'advanced/activity',
    documents: 'settings', connections: 'settings', evaluation: 'advanced/tests', improve: 'advanced/tests', changes: 'settings' };
  for (const [old, to] of Object.entries(expected)) assert.deepEqual(destinationOf(old), { kind: 'redirect', to }, old);
});

test('the try console keeps its own page, opened from the try card in Talk; it is not a tab', () => {
  assert.deepEqual(destinationOf('try'), { kind: 'try' });
  assert.equal(TABS.includes('try'), false);
  assert.equal(movedSearch('try', '?run=r1'), '?try_run=r1');
});

test('Advanced sections open; an unknown section or a bare Advanced opens the build record; an unknown tab opens Talk', () => {
  for (const [section] of ADVANCED) assert.deepEqual(destinationOf('advanced', section), { kind: 'advanced', section });
  assert.deepEqual(destinationOf('advanced', 'nope'), { kind: 'redirect', to: 'advanced/build' });
  assert.deepEqual(destinationOf('advanced'), { kind: 'redirect', to: 'advanced/build' });
  assert.deepEqual(destinationOf('whatever'), { kind: 'redirect', to: 'design' });
});

test('a bare run keeps its meaning: the agent\'s own run from the old Try, the designer\'s run elsewhere; other query parts stay', () => {
  assert.equal(movedSearch('try', '?run=r1&x=1'), '?x=1&try_run=r1');
  assert.equal(movedSearch('talk', '?run=r1'), '?brain_run=r1');
  assert.equal(movedSearch('talk', '?brain_run=b&run=r1'), '?brain_run=b');
  assert.equal(movedSearch('numbers', '?outcome=answered'), '?outcome=answered');
  assert.equal(movedSearch('live', ''), '');
});
