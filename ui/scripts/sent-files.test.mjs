import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';

// The file names under a message sent on the try-out page (src/components/sentFiles.ts), compiled with the repo's own TypeScript.
const directory = resolve(import.meta.dirname, '../.cache/sent-files');
mkdirSync(directory, { recursive: true });
const compiled = resolve(directory, 'sentFiles.mjs');
writeFileSync(compiled, ts.transpileModule(readFileSync(resolve(import.meta.dirname, '../src/components/sentFiles.ts'), 'utf8'), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
}).outputText);
after(() => rmSync(directory, { recursive: true }));
const { sentFileNames, MAX_SHOWN } = await import(pathToFileURL(compiled).href);

const taken = (id, name) => ({ id, name, catalog: { name, artifact_ref: id.padEnd(32, '0') } });

test('a sent message names the files it carried, in the order they were attached', () => {
  const entries = [taken('a', 'sales.csv'), taken('b', 'فاکتور.pdf'), taken('c', 'notes.txt')];
  assert.deepEqual(sentFileNames(entries, ['a', 'b']), ['sales.csv', 'فاکتور.pdf']);
});

test('a file still uploading, or one this message did not carry, is not named', () => {
  const entries = [taken('a', 'sales.csv'), { id: 'b', name: 'big.pdf' }];
  assert.deepEqual(sentFileNames(entries, ['a', 'b']), ['sales.csv']);
  assert.deepEqual(sentFileNames(entries, []), []);
});

test('the name the host kept is shown, and at most as many names as the chat page shows', () => {
  assert.deepEqual(sentFileNames([{ id: 'a', name: 'chosen.txt', catalog: { name: 'kept.txt' } }], ['a']), ['kept.txt']);
  const many = Array.from({ length: MAX_SHOWN + 2 }, (_, at) => taken(`f${at}`, `file-${at}.txt`));
  assert.equal(sentFileNames(many, many.map(entry => entry.id)).length, MAX_SHOWN);
});
