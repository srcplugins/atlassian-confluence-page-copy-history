// The entry points as Forge loads them: `src/index.ts` with the real SDK packages, compiled to
// CommonJS as Forge's bundler does, over a Forge runtime double. It proves the wiring the other
// tests substitute: the resolver reads this invocation's license from Forge's app context. Every
// request the SDK would send goes to a double that refuses it, so nothing leaves the test.
import Public from 'node:module';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import assert from 'node:assert/strict';
import ts from 'typescript';
import { licenseStates } from './support/license-states.mjs';

/** @type {any} CommonJS loader internals (`_extensions`, `_compile`), untyped. */
const Module = Public;
// Each test file runs in its own process, so this hook reaches only this file's `src` loads.
Module._extensions['.ts'] = (module, filename) =>
  module._compile(
    ts.transpileModule(readFileSync(filename, 'utf8'), {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
        esModuleInterop: true,
      },
    }).outputText,
    filename,
  );

const sent = [];
let appContext = {};
Object.assign(globalThis, {
  __forge_runtime__: {
    get appContext() {
      return appContext;
    },
    lambdaContext: {},
    proxy: {},
    tracing: {},
    metrics: { counter: () => ({ incr() {} }), timing: () => ({ measure: () => ({ stop() {} }) }) },
  },
  __forge_fetch__: async (...args) => {
    sent.push(args);
    throw Error('No requests leave the test.');
  },
});
const { handler } = Module.createRequire(import.meta.url)('../src/index.ts');

const call = () =>
  handler(
    { call: { functionKey: 'history', payload: { pageId: '1001' } }, context: {} },
    { principal: { accountId: 'viewer' } },
  );

test("the history resolver refuses without an active license in Forge's app context", async () => {
  for (const [state, app, allowed] of licenseStates) {
    appContext = { appId: 'app', environmentId: 'env', installationId: 'inst', ...app };
    sent.length = 0;
    const result = await call();
    assert.equal(result.ok, false, state);
    if (allowed) {
      // Past the license check, the app reads its storage, which the double refuses.
      assert.equal(result.error, 'App storage is unavailable. Try again shortly.', state);
      assert.ok(sent.length > 0, state);
    } else {
      assert.match(result.error, /no active subscription/, state);
      assert.equal(sent.length, 0, state);
    }
  }
});
