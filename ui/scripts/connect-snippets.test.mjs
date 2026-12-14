import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';

// "Use your agent": the code examples carry the agent's real address and model and read the key from a variable. A key's secret is never
// written into an example, not even one that looks like a key.
const directory = resolve(import.meta.dirname, '../.cache/connect-snippets');
mkdirSync(directory, { recursive: true });
const compiled = resolve(directory, 'connectSnippets.mjs');
writeFileSync(compiled, ts.transpileModule(readFileSync(resolve(import.meta.dirname, '../src/components/connectSnippets.ts'), 'utf8'), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
}).outputText);
after(() => rmSync(directory, { recursive: true }));
const { snippets, mcpSnippets, KEY_VARIABLE, MCP_CLIENTS } = await import(pathToFileURL(compiled).href);

const BASE = 'https://agents.example.org/v1/agents/order-helper';
const MODEL = 'order-helper';
const MCP = 'https://agents.example.org/mcp/order-helper';
const KEY_SHAPE = /\b(alk|sk|agm)_[A-Za-z0-9]{8,}/;   // what a real key looks like: a prefix, an underscore and a long tail

test('the API examples call the agent\'s own base URL and model and read the key from a variable', () => {
  const code = snippets(`${BASE}/`, MODEL);
  for (const [language, text] of Object.entries(code)) {
    assert.ok(text.includes(`${BASE}/chat/completions`) || text.includes(`"${BASE}"`), `${language} has the real base URL`);
    assert.ok(!text.includes(`${BASE}//`), `${language} has no doubled slash`);
    assert.ok(text.includes(MODEL), `${language} has the model name`);
    assert.ok(text.includes(KEY_VARIABLE), `${language} reads ${KEY_VARIABLE}`);
    assert.doesNotMatch(text, KEY_SHAPE, `${language} holds no key`);
  }
});

test('the MCP examples carry the agent\'s own MCP address and a key placeholder, never a key', () => {
  const code = mcpSnippets(MCP, 'order-helper');
  assert.deepEqual(Object.keys(code).sort(), [...MCP_CLIENTS].sort());
  for (const [client, text] of Object.entries(code)) {
    assert.ok(text.includes(MCP), `${client} has the real MCP address`);
    assert.doesNotMatch(text, KEY_SHAPE, `${client} holds no key`);
  }
  const json = JSON.parse(code.cursor);
  assert.equal(json.mcpServers['order-helper'].url, MCP);
  assert.match(json.mcpServers['order-helper'].headers.Authorization, /^Bearer \$\{env:AGENTOGAMI_API_KEY\}$/);
});
