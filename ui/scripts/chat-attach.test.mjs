import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';

// Who the chat page offers the paperclip to (src/chat/attachable.ts), compiled with the repo's own TypeScript.
const directory = resolve(import.meta.dirname, '../.cache/chat-attach');
mkdirSync(directory, { recursive: true });
const compiled = resolve(directory, 'attachable.mjs');
writeFileSync(compiled, ts.transpileModule(readFileSync(resolve(import.meta.dirname, '../src/chat/attachable.ts'), 'utf8'), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
}).outputText);
after(() => rmSync(directory, { recursive: true }));
const { attachableFiles } = await import(pathToFileURL(compiled).href);

const files = who => ({ who, max_file_bytes: 5 * 1024 * 1024, max_files: 2, types: ['txt', 'pdf'] });

test('an anonymous visitor of an agent that takes files from signed-in visitors only is offered no paperclip', () => {
  assert.equal(attachableFiles(files('signed_in'), false), null);
});

test('a signed-in visitor or a team member of that agent is offered it, and so is everyone where anyone may attach', () => {
  assert.deepEqual(attachableFiles(files('signed_in'), true), files('signed_in'));
  assert.deepEqual(attachableFiles(files('anyone'), false), files('anyone'));
  assert.deepEqual(attachableFiles(files('anyone'), true), files('anyone'));
});

test('an agent that takes no files offers no paperclip to anyone', () => {
  for (const known of [true, false]) {
    assert.equal(attachableFiles(undefined, known), null);
    assert.equal(attachableFiles(null, known), null);
  }
});
