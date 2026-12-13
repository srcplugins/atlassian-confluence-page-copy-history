import './support/typescript-loader.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { confluenceContract } from './support/confluence-contract.mjs';
import { assertEnvelopeReader, assertResolversCalled } from './support/contracts.mjs';
import { memoryEntities } from './support/entities.mjs';
import { licenseStates } from './support/license-states.mjs';
const { registerResolvers } = await import('../src/resolvers.ts');
const { createCopyEventHandler, createPrivacyReportHandler } = await import('../src/events.ts');
const { readHistory } = await import('../src/client.ts');

const context = { accountId: 'viewer' };
const development = () => ({ environmentType: 'DEVELOPMENT' });

/**
 * Atlassian's personal data reporting double: answers each reported account from `statuses`
 * (closed or updated; others need no action) and keeps every report.
 */
function privacyDouble(statuses = {}) {
  const reports = [];
  return {
    reports,
    privacy: {
      async reportPersonalData(accounts) {
        reports.push(structuredClone(accounts));
        return accounts
          .filter((a) => statuses[a.accountId])
          .map((a) => ({ accountId: a.accountId, status: statuses[a.accountId] }));
      },
    },
  };
}

/** The Confluence SDK double with the store, as index.ts wires them. */
function app(responses = [], storage = memoryEntities(), privacy = privacyDouble()) {
  const sdk = confluenceContract(...responses);
  const deps = { ...sdk, kvs: storage.kvs, Sort: storage.Sort };
  return {
    sdk,
    storage,
    resolvers: registerResolvers({ ...deps, appContext: development }),
    record: createCopyEventHandler(deps),
    // The erasure's minute before an account's record goes passes at once.
    privacyReport: createPrivacyReportHandler({
      ...deps,
      privacy: privacy.privacy,
      wait: async () => {},
    }),
  };
}

const at = (minute) => `2026-11-21T10:${String(minute).padStart(2, '0')}:00.000Z`;
// The shape measured on development (spec, Verified APIs). The app reads none of the space,
// version or history fields.
const copyEvent = (overrides = {}) => ({
  eventType: 'avi:confluence:copied:page',
  atlassianId: 'copier-1',
  eventCreatedDate: '2026-11-21T10:00:00.123Z',
  selfGenerated: false,
  suppressNotifications: false,
  originContentId: '1001',
  content: {
    id: '2001',
    type: 'page',
    status: 'current',
    space: { id: 42, key: 'A' },
    version: { number: 1 },
    history: { createdDate: '2026-11-21T10:00:00.100Z' },
  },
  permissions: {},
  context: {},
  contextToken: 'PRIVATE-TOKEN',
  ...overrides,
});
/** Records `copyId` as copied from `sourceId` at minute `minute`, by `actor`. */
const copied = (record, sourceId, copyId, minute, actor = 'copier-1') =>
  record(
    copyEvent({
      originContentId: sourceId,
      eventCreatedDate: at(minute),
      atlassianId: actor,
      content: { ...copyEvent().content, id: copyId },
    }),
  );

const base = 'https://example.atlassian.net/wiki';
const pageBody = (
  id,
  { spaceId = '42', status = 'current', updated = at(0), created = at(0) } = {},
) => ({
  id,
  status,
  title: `Page ${id}`,
  spaceId,
  parentId: '1',
  createdAt: created,
  version: { number: 1, createdAt: updated },
  _links: { webui: `/spaces/A/pages/${id}` },
});
const ref = (id) => ({ id, title: `Page ${id}`, url: `${base}/spaces/A/pages/${id}` });
const pagesRead = (ids, pages) => ({
  expect: { method: 'GET', path: `/wiki/api/v2/pages?id=${ids.join('%2C')}&limit=250` },
  body: { results: pages, _links: { base } },
});
const spacesRead = (ids, spaces) => ({
  expect: { method: 'GET', path: `/wiki/api/v2/spaces?ids=${ids.join('%2C')}&limit=250` },
  body: { results: spaces, _links: { base } },
});
const space = (id, name = `Space ${id}`) => ({ id, key: `S${id}`, name });
const history = (resolvers, pageId) => resolvers.history({ context, payload: { pageId } });

test('a copy event is stored as one minimal record under the copy, and a repeat overwrites itself', async () => {
  const { record, storage, sdk } = app();
  assert.equal(await record(copyEvent()), undefined);
  assert.equal(await record(copyEvent()), undefined);
  assert.deepEqual(storage.keys(), ['2001']);
  assert.deepEqual(storage.values(), [
    { copyId: '2001', sourceId: '1001', at: '2026-11-21T10:00:00.123Z', actor: 'copier-1' },
  ]);
  assert.equal(JSON.stringify(storage.values()).includes('PRIVATE'), false);
  // Recording reads nothing from Confluence.
  assert.equal(sdk.calls.length, 0);
  // A numeric ID, as some events carry, is the same copy.
  await record(copyEvent({ originContentId: 1001, content: { ...copyEvent().content, id: 2001 } }));
  assert.equal(storage.values().length, 1);
});

test('events version 1 does not record are dropped before storage', async () => {
  const content = copyEvent().content;
  for (const event of [
    null,
    copyEvent({ eventType: 'avi:confluence:created:page' }),
    copyEvent({ eventType: 'avi:confluence:moved:page' }),
    copyEvent({ eventType: 'constructor' }),
    copyEvent({ content: { ...content, type: 'blogpost' } }),
    copyEvent({ content: { ...content, type: 'whiteboard' } }),
    copyEvent({ content: { ...content, subType: 'live' } }),
    copyEvent({ content: undefined }),
    copyEvent({ originContentId: undefined }),
    copyEvent({ originContentId: '../1' }),
    copyEvent({ originContentId: 2 ** 60 }),
    copyEvent({ originContentId: '2001' }),
    copyEvent({ content: { ...content, id: 'abc' } }),
    copyEvent({ eventCreatedDate: 'yesterday' }),
    copyEvent({ eventCreatedDate: undefined }),
  ]) {
    const { record, storage } = app();
    await record(event);
    assert.deepEqual(storage.values(), [], JSON.stringify(event));
  }
});

test('a copy without a usable actor is stored with no actor, and nothing is registered', async () => {
  for (const atlassianId of [undefined, 'unknown', 'bad id!']) {
    const { record, storage } = app();
    await record(copyEvent({ atlassianId }));
    assert.equal('actor' in storage.values()[0], false);
    assert.deepEqual(storage.values('account'), []);
  }
});

test('a storage failure asks Forge to deliver the event again, waiting longer each time', async () => {
  const { record, storage } = app();
  for (const [retryContext, retryAfter] of [
    [undefined, 60],
    [{ retryCount: 1 }, 180],
    [{ retryCount: 2 }, 600],
    [{ retryCount: 3 }, 900],
    [{ retryCount: 9 }, 900],
    [{ retryCount: 'x' }, 60],
  ]) {
    storage.failNext('set', 'page-copy');
    assert.deepEqual(await record(copyEvent({ retryContext })), {
      _retry: true,
      retryOptions: { retryAfter, retryReason: 'FUNCTION_RETRY_REQUEST', retryData: {} },
    });
  }
  assert.deepEqual(storage.values(), []);
  assert.equal(await record(copyEvent()), undefined);
  assert.equal(storage.values().length, 1);
  // The actor is registered before the copy is stored: a failure there stores nothing either.
  for (const call of ['get', 'set']) {
    const failing = app();
    failing.storage.failNext(call, 'account');
    assert.equal((await failing.record(copyEvent()))?._retry, true, call);
    assert.deepEqual(failing.storage.values(), [], call);
  }
});

test('a copy event dropped after its last retry leaves one fixed log line, with no IDs', async (t) => {
  const logged = [];
  for (const method of ['log', 'info', 'warn', 'error', 'debug'])
    t.mock.method(console, method, (...args) => logged.push(args.join(' ')));
  const { record, storage } = app();
  storage.failNext('set', 'page-copy');
  await record(copyEvent({ retryContext: { retryCount: 3 } }));
  assert.deepEqual(logged, []);
  storage.failNext('set', 'page-copy');
  // Forge makes four retries; a retry asked on the last is never delivered.
  await record(copyEvent({ retryContext: { retryCount: 4 } }));
  assert.deepEqual(logged, ['{"event":"copy_event_dropped","category":"storage"}']);
});

test('each source keeps its newest 101 copies, and another source keeps its own', async () => {
  const { record, storage } = app();
  for (let i = 0; i < 130; i++)
    await record(
      copyEvent({
        eventCreatedDate: new Date(Date.UTC(2026, 10, 21, 10, 0, i)).toISOString(),
        content: { ...copyEvent().content, id: String(20_000 + i) },
      }),
    );
  await copied(record, '1002', '3001', 1);
  const kept = storage.values().filter((c) => c.sourceId === '1001');
  assert.equal(kept.length, 101);
  // The 29 oldest copies went, with their own records.
  assert.equal(kept.map((c) => c.at).sort()[0], '2026-11-21T10:00:29.000Z');
  assert.equal(storage.keys().includes('20028'), false);
  assert.deepEqual(
    storage.values().filter((c) => c.sourceId === '1002'),
    [{ copyId: '3001', sourceId: '1002', at: at(1), actor: 'copier-1' }],
  );
});

test('invalid page IDs and identities are refused before any read', async () => {
  for (const request of [
    null,
    {},
    { context: {}, payload: { pageId: '1001' } },
    { context: { accountId: ' ' }, payload: { pageId: '1001' } },
    { context, payload: {} },
    { context, payload: { pageId: '../1001' } },
    { context, payload: { pageId: 1001 } },
    { context, payload: '1001' },
  ]) {
    const { resolvers, sdk, storage } = app();
    assert.equal((await resolvers.history(request)).ok, false, JSON.stringify(request));
    assert.equal(sdk.calls.length, 0);
    assert.deepEqual(storage.calls, []);
  }
});

test('a page with nothing recorded is read once as the viewer and shows an empty history', async () => {
  const { resolvers, sdk } = app([pagesRead(['1001'], [pageBody('1001')])]);
  assert.deepEqual(await history(resolvers, '1001'), {
    ok: true,
    value: {
      copiedFrom: null,
      original: null,
      copies: [],
      copiesOfCopies: [],
      older: false,
      truncated: false,
    },
  });
  assert.deepEqual(sdk.calls, [
    {
      actor: 'asUser',
      path: '/wiki/api/v2/pages?id=1001&limit=250',
      method: 'GET',
      headers: { Accept: 'application/json' },
    },
  ]);
});

// The page's own read, made only when the page isn't among those the viewer can read.
const pageRead = (id, answer) => ({
  expect: { method: 'GET', path: `/wiki/api/v2/pages/${id}` },
  ...answer,
});

test('a page never published answers unpublished, reading nothing more', async () => {
  const storage = memoryEntities();
  // Measured on development: a never-published page is left out of the list read, and its own
  // read answers its creator with status draft.
  const { resolvers, sdk } = app(
    [pagesRead(['3001'], []), pageRead('3001', { body: pageBody('3001', { status: 'draft' }) })],
    storage,
  );
  assert.deepEqual(await history(resolvers, '3001'), { ok: true, value: { unpublished: true } });
  sdk.assertDrained();
  assert.deepEqual(
    sdk.calls.map((c) => c.path),
    ['/wiki/api/v2/pages?id=3001&limit=250', '/wiki/api/v2/pages/3001'],
  );
});

test('a page the viewer cannot read shows nothing of its history', async () => {
  const storage = memoryEntities();
  const seed = app([], storage);
  await copied(seed.record, '1001', '2001', 1);
  // Its own read: trashed (measured), hidden (404), refused (403), or a draft of another page.
  const own = [
    { body: pageBody('2001', { status: 'trashed' }) },
    { status: 404 },
    { status: 403 },
    { body: pageBody('9999', { status: 'draft' }) },
  ];
  for (const [i, pages] of [
    [],
    [pageBody('2001', { status: 'trashed' })],
    [pageBody('9999')],
    [],
  ].entries()) {
    const { resolvers, sdk } = app(
      [pagesRead(['2001', '1001'], pages), pageRead('2001', own[i])],
      storage,
    );
    const result = await history(resolvers, '2001');
    assert.deepEqual(result, {
      ok: false,
      error: "This page isn't available to you. It may be restricted, in the trash or deleted.",
    });
    sdk.assertDrained();
  }
});

test("a failed own read says so, not that the page isn't available, and shows nothing", async (t) => {
  // Owner, 2026-12-02: a failure says nothing about access, so it isn't reported as a refusal.
  const storage = memoryEntities();
  await copied(app([], storage).record, '1001', '2001', 1);
  for (const [answer, error] of [
    [{ status: 429 }, 'Confluence is busy (HTTP 429). Try again later.'],
    [
      { status: 429, headers: { 'Retry-After': '120' } },
      'Confluence is busy (HTTP 429). Try again in 2 minutes.',
    ],
    [{ status: 500 }, 'Confluence is unavailable (HTTP 500). Try again later.'],
    [{ status: 400 }, 'Confluence request failed (HTTP 400).'],
    [{ invalidJson: true }, 'Confluence returned unreadable data.'],
    [Error('PRIVATE'), 'Confluence connection failed. Try again.'],
  ]) {
    const logged = [];
    const spy = t.mock.method(console, 'error', (...args) => logged.push(args.join(' ')));
    const own = answer instanceof Error ? answer : pageRead('2001', answer);
    const { resolvers, sdk } = app([pagesRead(['2001', '1001'], []), own], storage);
    try {
      assert.deepEqual(
        await history(resolvers, '2001'),
        { ok: false, error },
        JSON.stringify(answer),
      );
    } finally {
      spy.mock.restore();
    }
    sdk.assertDrained();
    // Only a throttled read logs, once, with the fixed line.
    assert.deepEqual(logged, answer.status === 429 ? ['{"event":"confluence_throttled"}'] : []);
  }
});

test("Forge's missing-access error on the own read leaves the resolver", async () => {
  const consent = Object.assign(new Error('Authentication Required'), {
    name: 'NEEDS_AUTHENTICATION_ERR',
  });
  const { resolvers, sdk } = app([pagesRead(['2001'], []), consent]);
  await assert.rejects(history(resolvers, '2001'), (error) => error === consent);
  sdk.assertDrained();
});

test('a copy shows its source, who copied it and when, and whether the source changed since', async () => {
  const storage = memoryEntities();
  await copied(app([], storage).record, '1001', '2001', 5, 'copier-1');
  for (const [updated, sourceUpdated] of [
    [at(0), false],
    // Copying doesn't change the source's version; an edit after the copy does.
    [at(5), false],
    [at(6), true],
  ]) {
    const { resolvers, sdk } = app(
      [
        pagesRead(
          ['2001', '1001'],
          [pageBody('2001', { created: at(5) }), pageBody('1001', { updated })],
        ),
      ],
      storage,
    );
    const { value } = await history(resolvers, '2001');
    assert.deepEqual(value.copiedFrom, {
      page: ref('1001'),
      at: at(5),
      actor: 'copier-1',
      sourceUpdated,
    });
    assert.equal(value.original, null);
    sdk.assertDrained();
  }
});

test('a source edited between a Make-a-copy draft and its publish counts as updated since the copy (page-copy-history#mt4e)', async () => {
  // The draft is made at T0 (the copy's createdAt), the source is edited at T1, and the draft is
  // published at T2, when the copy event fires and the record takes its time.
  const storage = memoryEntities();
  await copied(app([], storage).record, '1001', '2001', 5);
  const { resolvers, sdk } = app(
    [
      pagesRead(
        ['2001', '1001'],
        [pageBody('2001', { created: at(1) }), pageBody('1001', { updated: at(3) })],
      ),
    ],
    storage,
  );
  const { value } = await history(resolvers, '2001');
  assert.equal(value.copiedFrom.at, at(5));
  assert.equal(value.copiedFrom.sourceUpdated, true);
  sdk.assertDrained();
});

/** 1001 → 2001 → 3001 → 4001 → 5001: four generations of copies, one a minute. */
async function chainOfCopies() {
  const storage = memoryEntities();
  const { record } = app([], storage);
  await copied(record, '1001', '2001', 1, 'admin');
  await copied(record, '2001', '3001', 2, 'member');
  await copied(record, '3001', '4001', 3, 'admin');
  await copied(record, '4001', '5001', 4, 'member');
  return storage;
}
const visible = (ids) => ids.map((id) => pageBody(id));

test('the original is the top of the chain, at most 3 steps up, shown only when it differs', async () => {
  const storage = await chainOfCopies();
  for (const [pageId, chain, copiedFrom, original] of [
    ['2001', ['1001'], '1001', null],
    ['3001', ['2001', '1001'], '2001', '1001'],
    ['4001', ['3001', '2001', '1001'], '3001', '1001'],
    // Three steps up from 5001 is 2001; 1001 is past the limit.
    ['5001', ['4001', '3001', '2001'], '4001', '2001'],
  ]) {
    const below = { 2001: ['3001'], 3001: ['4001'], 4001: ['5001'], 5001: [] }[pageId];
    const responses = [pagesRead([pageId, ...chain], visible([pageId, ...chain]))];
    // The page's copies below it, down to 3 generations, read in one more request.
    const descendants = { 2001: ['3001', '4001', '5001'], 3001: ['4001', '5001'], 4001: ['5001'] }[
      pageId
    ];
    if (descendants) {
      responses.push(pagesRead(descendants, visible(descendants)));
      responses.push(spacesRead(['42'], [space('42')]));
    }
    const { resolvers, sdk } = app(responses, storage);
    const { value } = await history(resolvers, pageId);
    assert.equal(value.copiedFrom.page.id, copiedFrom, pageId);
    assert.deepEqual(value.original, original && ref(original), pageId);
    assert.deepEqual(
      value.copies.map((c) => c.page.id),
      below,
    );
    sdk.assertDrained();
  }
});

test('the "Copied from" line stops before the first source the viewer cannot read', async () => {
  const storage = await chainOfCopies();
  for (const [hidden, copiedFrom, original] of [
    // The direct source hidden: nothing about any source shows.
    [['4001'], null, null],
    [['3001'], '4001', null],
    [['2001'], '4001', '3001'],
    // A deleted or trashed source reads like a hidden one.
    [['4001', '3001', '2001'], null, null],
  ]) {
    const chain = ['4001', '3001', '2001'];
    const { resolvers } = app(
      [
        pagesRead(
          ['5001', ...chain],
          visible(['5001', ...chain.filter((id) => !hidden.includes(id))]),
        ),
      ],
      storage,
    );
    const result = await history(resolvers, '5001');
    assert.equal(result.value.copiedFrom?.page.id ?? null, copiedFrom, hidden.join());
    assert.equal(result.value.original?.id ?? null, original, hidden.join());
    for (const id of hidden) assert.equal(JSON.stringify(result).includes(id), false, id);
  }
});

test('copies and copies of copies, 3 generations down, newest first', async () => {
  const storage = memoryEntities();
  const { record } = app([], storage);
  await copied(record, '1001', '2001', 1, 'admin');
  await copied(record, '1001', '2002', 2, 'member');
  await copied(record, '2001', '3001', 3, 'member');
  await copied(record, '2002', '3002', 4, 'admin');
  await copied(record, '3001', '4001', 5, 'admin');
  await copied(record, '4001', '5001', 6, 'admin');
  // An unrelated source's copies.
  await copied(record, '1002', '2003', 7, 'admin');
  const { resolvers, sdk } = app(
    [
      pagesRead(['1001'], visible(['1001'])),
      // Direct copies newest first, then their copies by source, then the third generation.
      pagesRead(
        ['2002', '2001', '3002', '3001', '4001'],
        [
          pageBody('2002', { spaceId: '43' }),
          pageBody('2001'),
          pageBody('3002'),
          pageBody('3001'),
          pageBody('4001'),
        ],
      ),
      spacesRead(['43', '42'], [space('43', 'Operations'), space('42', 'Engineering')]),
    ],
    storage,
  );
  const { value } = await history(resolvers, '1001');
  assert.deepEqual(value, {
    copiedFrom: null,
    original: null,
    copies: [
      { page: ref('2002'), space: 'Operations', at: at(2), actor: 'member' },
      { page: ref('2001'), space: 'Engineering', at: at(1), actor: 'admin' },
    ],
    copiesOfCopies: [
      { page: ref('4001'), from: ref('3001'), at: at(5), actor: 'admin' },
      { page: ref('3002'), from: ref('2002'), at: at(4), actor: 'admin' },
      { page: ref('3001'), from: ref('2001'), at: at(3), actor: 'member' },
    ],
    older: false,
    truncated: false,
  });
  assert.ok(sdk.calls.every((c) => c.actor === 'asUser' && c.method === 'GET'));
  sdk.assertDrained();
});

test('a copy the viewer cannot read is left out with every copy below it, and not counted', async () => {
  const storage = memoryEntities();
  const { record } = app([], storage);
  await copied(record, '1001', '2001', 1);
  await copied(record, '1001', '2002', 2);
  await copied(record, '2001', '3001', 3);
  await copied(record, '3001', '4001', 4);
  await copied(record, '2002', '3002', 5);
  const { resolvers, sdk } = app(
    [
      pagesRead(['1001'], visible(['1001'])),
      // 2001 is hidden; 3001 and 4001, below it, are readable but stay out. 3002 was trashed:
      // a trashed page is never in the default read, and is ignored if it were.
      pagesRead(
        ['2002', '2001', '3002', '3001', '4001'],
        [
          pageBody('2002'),
          pageBody('3002', { status: 'trashed' }),
          pageBody('3001'),
          pageBody('4001'),
        ],
      ),
      spacesRead(['42'], [space('42')]),
    ],
    storage,
  );
  const result = await history(resolvers, '1001');
  assert.deepEqual(
    result.value.copies.map((c) => c.page.id),
    ['2002'],
  );
  assert.deepEqual(result.value.copiesOfCopies, []);
  for (const id of ['2001', '3001', '4001', '3002'])
    assert.equal(JSON.stringify(result).includes(id), false, id);
  sdk.assertDrained();
});

test('archived copies show; a copy whose space Confluence leaves out fails the view', async () => {
  const storage = memoryEntities();
  await copied(app([], storage).record, '1001', '2001', 1);
  const archived = app(
    [
      pagesRead(['1001'], visible(['1001'])),
      pagesRead(['2001'], [pageBody('2001', { status: 'archived' })]),
      spacesRead(['42'], [space('42')]),
    ],
    storage,
  );
  assert.deepEqual((await history(archived.resolvers, '1001')).value.copies[0].page, ref('2001'));
  const missing = app(
    [
      pagesRead(['1001'], visible(['1001'])),
      pagesRead(['2001'], visible(['2001'])),
      spacesRead(['42'], []),
    ],
    storage,
  );
  assert.deepEqual(await history(missing.resolvers, '1001'), {
    ok: false,
    error: 'Confluence returned unreadable data.',
  });
});

test('a source past 100 copies shows its newest 100 and says older ones went', async () => {
  const storage = memoryEntities();
  const { record } = app([], storage);
  const ids = [];
  for (let i = 0; i < 103; i++) {
    const id = String(20_000 + i);
    ids.push(id);
    await record(
      copyEvent({
        eventCreatedDate: new Date(Date.UTC(2026, 10, 21, 10, 0, i)).toISOString(),
        content: { ...copyEvent().content, id },
      }),
    );
  }
  // Newest first: 20102 down to 20003; 20002 is the kept 101st, and 20001 and 20000 were trimmed.
  const shown = ids.slice(3).reverse();
  const { resolvers, sdk } = app(
    [
      pagesRead(['1001'], visible(['1001'])),
      pagesRead(shown, visible(shown)),
      spacesRead(['42'], [space('42')]),
    ],
    storage,
  );
  const { value } = await history(resolvers, '1001');
  assert.equal(value.copies.length, 100);
  assert.equal(value.copies[0].page.id, '20102');
  assert.equal(value.older, true);
  assert.equal(value.truncated, false);
  sdk.assertDrained();
});

test('past 250 copies in all, the first 250 show and the view says so', async () => {
  const storage = memoryEntities();
  // 100 direct copies, each copied 3 times: 400 copies in two generations.
  for (let i = 0; i < 100; i++) {
    const copyId = String(20_000 + i);
    storage.setRaw(copyId, { copyId, sourceId: '1001', at: at(i % 60), actor: 'admin' });
    for (let j = 0; j < 3; j++) {
      const id = String(30_000 + i * 3 + j);
      storage.setRaw(id, { copyId: id, sourceId: copyId, at: at(j), actor: 'admin' });
    }
  }
  const sdk = confluenceContract();
  const resolvers = registerResolvers({
    ...sdk,
    kvs: storage.kvs,
    Sort: storage.Sort,
    appContext: development,
  });
  // Answers every page read with what it asked for, and records each read's size.
  const reads = [];
  sdk.api.asUser = () => ({
    requestConfluence: async (path) => {
      const ids = new URLSearchParams(String(path).split('?')[1]).get(
        String(path).includes('/spaces') ? 'ids' : 'id',
      );
      reads.push([String(path).split('?')[0], ids.split(',').length]);
      const results = String(path).includes('/spaces')
        ? [space('42')]
        : ids.split(',').map((id) => pageBody(id));
      return { ok: true, status: 200, json: async () => ({ results, _links: { base } }) };
    },
  });
  storage.calls.length = 0;
  const { value } = await history(resolvers, '1001');
  assert.equal(value.copies.length, 100);
  assert.equal(value.copiesOfCopies.length, 150);
  assert.equal(value.truncated, true);
  // The page, then every shown copy in one read, then the direct copies' one space.
  assert.deepEqual(reads, [
    ['/wiki/api/v2/pages', 1],
    ['/wiki/api/v2/pages', 250],
    ['/wiki/api/v2/spaces', 1],
  ]);
  // One record read for the page, one store page of its copies, and one for each copy's copies.
  assert.equal(storage.calls.filter((c) => c === 'get').length, 1);
  assert.equal(storage.calls.filter((c) => c === 'query').length, 101);
});

test('a page read Confluence cut short, refused or garbled fails the view, never shortens it', async () => {
  const storage = memoryEntities();
  await copied(app([], storage).record, '1001', '2001', 1);
  const good = { body: { results: visible(['1001']), _links: { base } } };
  const broken = (page) => ({ body: { results: [page], _links: { base } } });
  for (const [responses, expected] of [
    [
      [{ body: { results: visible(['1001']), _links: { next: '/wiki/api/v2/pages?cursor=x' } } }],
      /unreadable/,
    ],
    [
      [{ status: 403 }],
      /^Confluence refused the request \(HTTP 403\)\. Check your Confluence access\.$/,
    ],
    [[{ status: 429 }], /^Confluence is busy \(HTTP 429\)\. Try again later\.$/],
    [[{ status: 503 }], /^Confluence is unavailable \(HTTP 503\)\. Try again later\.$/],
    [[{ invalidJson: true }], /unreadable/],
    [[{ body: { results: [{ id: 1001 }] } }], /unreadable/],
    [[broken({ ...pageBody('1001'), version: undefined })], /unreadable/],
    [[broken({ ...pageBody('1001'), version: { createdAt: 'soon' } })], /unreadable/],
    [[broken({ ...pageBody('1001'), spaceId: 'A' })], /unreadable/],
    [[Error('PRIVATE')], /^Confluence connection failed\. Try again\.$/],
    // The copies' read and the spaces' read fail the same way.
    [[good, { status: 500 }], /HTTP 500/],
    [[good, { body: { results: visible(['2001']), _links: { next: '/x' } } }], /unreadable/],
    [[good, { body: { results: visible(['2001']) } }, { status: 403 }], /HTTP 403/],
    [
      [good, { body: { results: visible(['2001']) } }, { body: { results: [{ id: '42' }] } }],
      /unreadable/,
    ],
  ]) {
    const { resolvers } = app(responses, storage);
    const result = await history(resolvers, '1001');
    assert.equal(result.ok, false);
    assert.match(result.error, expected);
    assert.equal(result.error.includes('PRIVATE'), false);
  }
});

test('a page link is given only for an address on Confluence itself', async () => {
  for (const [links, webui, url] of [
    [{ base }, '/spaces/A/pages/1001', `${base}/spaces/A/pages/1001`],
    [{ base: 'http://example.atlassian.net/wiki' }, '/spaces/A/pages/1001', null],
    [{ base: 'javascript:alert(1)//x' }, '/spaces/A/pages/1001', null],
    [{}, '/spaces/A/pages/1001', null],
    [{ base }, '//evil.example/x', null],
    [{ base }, 'spaces/A', null],
    [{ base }, undefined, null],
  ]) {
    const storage = memoryEntities();
    await copied(app([], storage).record, '1001', '2001', 1);
    const { resolvers } = app(
      [
        {
          body: {
            results: [pageBody('2001'), { ...pageBody('1001'), _links: { webui } }],
            _links: links,
          },
        },
      ],
      storage,
    );
    const { value } = await history(resolvers, '2001');
    assert.equal(value.copiedFrom.page.url, url, JSON.stringify([links, webui]));
  }
});

test('a page address the popup would refuse is sent without a link, and the popup reads it', async () => {
  // 255 CJK characters percent-encode to 2,295, so the address passes 2,000 characters.
  const long = `/spaces/A/pages/1001/${encodeURIComponent('漢'.repeat(255))}`;
  for (const webui of [
    long,
    "/spaces/A/pages/1001/Bob's+page",
    '/spaces/A/pages/1001/a"b',
    '/spaces/A/pages/1001/<b>',
  ]) {
    const storage = memoryEntities();
    await copied(app([], storage).record, '1001', '2001', 1);
    const { resolvers } = app(
      [pagesRead(['2001', '1001'], [pageBody('2001'), { ...pageBody('1001'), _links: { webui } }])],
      storage,
    );
    const response = await history(resolvers, '2001');
    assert.equal(response.value.copiedFrom.page.url, null, webui.slice(0, 40));
    assert.equal(readHistory(response).copiedFrom.page.title, 'Page 1001', webui.slice(0, 40));
  }
  // An address of exactly 2,000 characters keeps its link.
  const webui = `/spaces/A/pages/1001/${'x'.repeat(2000 - base.length - 21)}`;
  const storage = memoryEntities();
  await copied(app([], storage).record, '1001', '2001', 1);
  const { resolvers } = app(
    [pagesRead(['2001', '1001'], [pageBody('2001'), { ...pageBody('1001'), _links: { webui } }])],
    storage,
  );
  const response = await history(resolvers, '2001');
  assert.equal(readHistory(response).copiedFrom.page.url, `${base}${webui}`);
  assert.equal(response.value.copiedFrom.page.url.length, 2000);
});

test('a storage outage is a failure, never an empty history', async () => {
  for (const call of ['get', 'query']) {
    const storage = memoryEntities();
    storage.failNext(call);
    const { resolvers } = app([pagesRead(['1001'], visible(['1001']))], storage);
    assert.deepEqual(await history(resolvers, '1001'), {
      ok: false,
      error: 'App storage is unavailable. Try again shortly.',
    });
  }
});

test('the history resolver checks the license and the signed-in user before any read', async () => {
  for (const [state, appContext, licensed] of licenseStates)
    for (const ctx of [context, undefined, { accountId: ' ' }]) {
      const storage = memoryEntities();
      // A licensed, signed-in call gets as far as reading the page, which the viewer can't see.
      const sdk = confluenceContract(pagesRead(['1001'], []), pageRead('1001', { status: 404 }));
      const resolvers = registerResolvers({
        ...sdk,
        kvs: storage.kvs,
        Sort: storage.Sort,
        appContext: () => appContext,
      });
      const result = await resolvers.history({ context: ctx, payload: { pageId: '1001' } });
      const allowed = licensed && ctx === context;
      assert.equal(result.ok, false, `${state} ${JSON.stringify(ctx)}`);
      if (allowed) assert.match(result.error, /isn't available to you/, state);
      else {
        assert.doesNotMatch(result.error, /isn't available to you/, state);
        assert.equal(sdk.calls.length, 0, state);
        assert.deepEqual(storage.calls, [], state);
      }
      if (!allowed && ctx === context) assert.match(result.error, /no active subscription/);
    }
});

test('Forge skips recording while the site is unlicensed; the weekly report always runs', () => {
  const manifest = parse(readFileSync(new URL('../manifest.yml', import.meta.url), 'utf8'));
  const { modules } = manifest;
  assert.equal(manifest.app.licensing.enabled, true);
  assert.deepEqual(
    modules.trigger.map((t) => [t.key, t.events, t.filter]),
    [['page-copy-history-events', ['avi:confluence:copied:page'], { appIsLicensed: true }]],
  );
  assert.deepEqual(modules.scheduledTrigger, [
    { key: 'page-copy-history-privacy', function: 'privacy-report', interval: 'week' },
  ]);
  // Forge's default 55 s isn't enough for a large site's report and erasure.
  assert.equal(modules.function.find((f) => f.key === 'privacy-report').timeoutSeconds, 900);
  // The erasure waits two minutes after marking an account before its record goes, longer than
  // a copy event can run with Forge's default timeout (src/privacy.ts).
  assert.equal(modules.function.find((f) => f.key === 'copy-event').timeoutSeconds, undefined);
});

test('each stored actor is registered once, with when the app first stored it', async () => {
  const { record, storage } = app();
  await copied(record, '1001', '2001', 1, 'copier-1');
  const [first] = storage.values('account');
  await copied(record, '1001', '2002', 2, 'copier-1');
  await copied(record, '1001', '2003', 3, 'copier-2');
  assert.deepEqual(
    storage.values('account').map((a) => a.accountId),
    ['copier-1', 'copier-2'],
  );
  assert.deepEqual(storage.values('account')[0], first);
  assert.ok(Number.isFinite(Date.parse(first.since)));
});

test("each week's report names every stored account; a closed one is erased from its copies", async () => {
  const storage = memoryEntities();
  const reporting = privacyDouble({ 'closed-1': 'closed', 'copier-1': 'updated' });
  const { record, privacyReport } = app([], storage, reporting);
  await copied(record, '1001', '2001', 1, 'copier-1');
  await copied(record, '1001', '2002', 2, 'closed-1');
  await copied(record, '2002', '3001', 3, 'closed-1');
  const since = Object.fromEntries(storage.values('account').map((a) => [a.accountId, a.since]));
  await privacyReport();
  assert.equal(reporting.reports.length, 1);
  assert.deepEqual(
    reporting.reports[0].sort((x, y) => (x.accountId < y.accountId ? -1 : 1)),
    [
      { accountId: 'closed-1', updatedAt: since['closed-1'] },
      { accountId: 'copier-1', updatedAt: since['copier-1'] },
    ],
  );
  // The closed account's copies stay, by an unknown actor; `updated` changes nothing.
  assert.deepEqual(
    storage.values().map((c) => [c.copyId, c.sourceId, c.actor]),
    [
      ['2001', '1001', 'copier-1'],
      ['2002', '1001', undefined],
      ['3001', '2002', undefined],
    ],
  );
  assert.deepEqual(
    storage.values('account').map((a) => a.accountId),
    ['copier-1'],
  );
  await privacyReport();
  assert.deepEqual(reporting.reports[1], [{ accountId: 'copier-1', updatedAt: since['copier-1'] }]);
});

test("Forge's missing-access error leaves the resolver so Forge can prompt for access", async () => {
  const consent = Object.assign(new Error('Authentication Required'), {
    name: 'NEEDS_AUTHENTICATION_ERR',
  });
  const { resolvers } = app([consent]);
  await assert.rejects(history(resolvers, '1001'), (error) => error === consent);
});

test('nothing about a copy or a refused page is logged', async (t) => {
  const logged = [];
  for (const method of ['log', 'info', 'warn', 'error', 'debug'])
    t.mock.method(console, method, (...args) => logged.push(args.join(' ')));
  const storage = memoryEntities();
  const seed = app([], storage);
  await copied(seed.record, '1001', '2001', 1);
  await history(app([pagesRead(['2001', '1001'], [])], storage).resolvers, '2001');
  await history(app([{ status: 500 }], storage).resolvers, '2001');
  assert.deepEqual(logged, []);
});

test('the UI reads only well-formed envelopes', () => {
  const page = ref('1001');
  const valid = {
    copiedFrom: { page, at: at(1), actor: 'copier-1', sourceUpdated: false },
    original: ref('900'),
    copies: [{ page: ref('2001'), space: 'Engineering', at: at(2), actor: null }],
    copiesOfCopies: [{ page: ref('3001'), from: ref('2001'), at: at(3), actor: 'copier-2' }],
    older: false,
    truncated: false,
  };
  assertEnvelopeReader(readHistory, valid, { truncated: 'no' });
  assert.deepEqual(
    readHistory({ ok: true, value: { ...valid, copiedFrom: null, original: null } }).copiedFrom,
    null,
  );
  for (const bad of [
    { copiedFrom: { ...valid.copiedFrom, sourceUpdated: 'yes' } },
    { copiedFrom: { ...valid.copiedFrom, at: 'soon' } },
    { copiedFrom: { ...valid.copiedFrom, actor: '' } },
    { copiedFrom: undefined },
    { original: undefined },
    { original: { ...page, id: '../1' } },
    { original: { ...page, url: 'javascript:alert(1)' } },
    { original: { ...page, url: 'http://example.com' } },
    { copies: [{ ...valid.copies[0], space: 7 }] },
    { copies: [{ ...valid.copies[0], page: { id: '2001', title: 'x' } }] },
    { copiesOfCopies: [{ ...valid.copiesOfCopies[0], from: null }] },
    { older: 1 },
  ])
    assert.throws(
      () => readHistory({ ok: true, value: { ...valid, ...bad } }),
      JSON.stringify(bad),
    );
});

test('every resolver has a UI caller', () => {
  assertResolversCalled(Object.keys(app().resolvers), [
    readFileSync(new URL('../src/app.tsx', import.meta.url), 'utf8'),
  ]);
});

/**
 * A viewer for `storage` who can read the pages `readable` picks: every page and space read is
 * answered from it, so a test can hide any part of a large set.
 */
function viewer(storage, readable) {
  const sdk = confluenceContract();
  sdk.api.asUser = () => ({
    requestConfluence: async (path) => {
      const spaces = String(path).includes('/spaces');
      const requested = new URLSearchParams(String(path).split('?')[1])
        .get(spaces ? 'ids' : 'id')
        .split(',');
      const results = spaces
        ? requested.map((id) => space(id))
        : requested.filter(readable).map((id) => pageBody(id));
      return { ok: true, status: 200, json: async () => ({ results, _links: { base } }) };
    },
  });
  return registerResolvers({
    ...sdk,
    kvs: storage.kvs,
    Sort: storage.Sort,
    appContext: development,
  });
}

test('the limit messages count only copies the viewer can read', async () => {
  // 101 direct copies of 1001: the 101st is kept so the popup can say older ones went.
  const storage = memoryEntities();
  for (let i = 0; i < 101; i++) {
    const id = String(20_000 + i);
    storage.setRaw(id, { copyId: id, sourceId: '1001', at: at(i % 60), actor: 'admin' });
  }
  // None readable: nothing at all about them.
  let { value } = await history(
    viewer(storage, (id) => id === '1001'),
    '1001',
  );
  assert.deepEqual([value.copies.length, value.older], [0, false]);
  // One of the 100 shown hidden: 99 shown, and no claim about older copies.
  ({ value } = await history(
    viewer(storage, (id) => id !== '20100'),
    '1001',
  ));
  assert.deepEqual([value.copies.length, value.older], [99, false]);
  // All 100 shown readable: the trimmed record names no page, so the message stays.
  ({ value } = await history(
    viewer(storage, () => true),
    '1001',
  ));
  assert.deepEqual([value.copies.length, value.older], [100, true]);

  // 100 direct copies, each copied 3 times: 400 in all, 250 read.
  const big = memoryEntities();
  for (let i = 0; i < 100; i++) {
    const copyId = String(20_000 + i);
    big.setRaw(copyId, { copyId, sourceId: '1001', at: at(i % 60), actor: 'admin' });
    for (let j = 0; j < 3; j++) {
      const id = String(30_000 + i * 3 + j);
      big.setRaw(id, { copyId: id, sourceId: copyId, at: at(j), actor: 'admin' });
    }
  }
  // One direct copy readable: its copies show, and nothing says more exist.
  ({ value } = await history(
    viewer(big, (id) => !id.startsWith('2') || id === '20099'),
    '1001',
  ));
  assert.deepEqual(
    [value.copies.length, value.copiesOfCopies.length, value.truncated],
    [1, 3, false],
  );
  ({ value } = await history(
    viewer(big, () => true),
    '1001',
  ));
  assert.deepEqual(
    [value.copies.length, value.copiesOfCopies.length, value.truncated],
    [100, 150, true],
  );
});

test('a numeric event ID must be a positive page ID too', async () => {
  for (const originContentId of [0, -5, 1.5]) {
    const { record, storage } = app();
    await record(copyEvent({ originContentId }));
    assert.deepEqual(storage.values(), [], String(originContentId));
  }
  for (const id of [0, -5]) {
    const { record, storage } = app();
    await record(copyEvent({ content: { ...copyEvent().content, id } }));
    assert.deepEqual(storage.values(), [], String(id));
  }
});

test('exactly 100 copies: all show, and nothing says older ones went', async () => {
  const storage = memoryEntities();
  for (let i = 0; i < 100; i++) {
    const id = String(20_000 + i);
    storage.setRaw(id, { copyId: id, sourceId: '1001', at: at(i % 60), actor: 'admin' });
  }
  const { value } = await history(
    viewer(storage, () => true),
    '1001',
  );
  assert.deepEqual([value.copies.length, value.older, value.truncated], [100, false, false]);
});

test('an event with numeric IDs is recorded as the same decimal-string record', async () => {
  const { record, storage } = app();
  await record(copyEvent({ originContentId: 1001, content: { ...copyEvent().content, id: 2001 } }));
  assert.deepEqual(storage.values(), [
    { copyId: '2001', sourceId: '1001', at: '2026-11-21T10:00:00.123Z', actor: 'copier-1' },
  ]);
});

test('the copy time is stored as UTC whatever offset the event used, and a null subtype is a page', async () => {
  const { record, storage } = app();
  await record(
    copyEvent({
      eventCreatedDate: '2026-11-21T11:00:00.123+01:00',
      content: { ...copyEvent().content, subType: null },
    }),
  );
  assert.equal(storage.values()[0].at, '2026-11-21T10:00:00.123Z');
});

test('an account keeps the time it was first stored, and the report sends that time', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-11-01T00:00:00.000Z') });
  const storage = memoryEntities();
  const reporting = privacyDouble();
  const { record, privacyReport } = app([], storage, reporting);
  await record(copyEvent());
  t.mock.timers.setTime(Date.parse('2026-11-08T00:00:00.000Z'));
  await record(copyEvent({ content: { ...copyEvent().content, id: '2002' } }));
  assert.deepEqual(storage.values('account'), [
    { accountId: 'copier-1', since: '2026-11-01T00:00:00.000Z' },
  ]);
  t.mock.timers.setTime(Date.parse('2026-11-15T00:00:00.000Z'));
  await privacyReport();
  assert.deepEqual(reporting.reports, [
    [{ accountId: 'copier-1', updatedAt: '2026-11-01T00:00:00.000Z' }],
  ]);
});

test('one hidden copy of a copy among the 250 read: no "first 250" message', async () => {
  const big = memoryEntities();
  for (let i = 0; i < 100; i++) {
    const copyId = String(20_000 + i);
    big.setRaw(copyId, { copyId, sourceId: '1001', at: at(i % 60), actor: 'admin' });
    for (let j = 0; j < 3; j++) {
      const id = String(30_000 + i * 3 + j);
      big.setRaw(id, { copyId: id, sourceId: copyId, at: at(j), actor: 'admin' });
    }
  }
  // Which copies of copies are among the 250 read is the app's choice: hide one that a viewer who
  // can read everything is shown.
  const all = (
    await history(
      viewer(big, () => true),
      '1001',
    )
  ).value;
  const hidden = all.copiesOfCopies[0].page.id;
  const { value } = await history(
    viewer(big, (id) => id !== hidden),
    '1001',
  );
  assert.deepEqual(
    [value.copies.length, value.copiesOfCopies.length, value.truncated],
    [100, 149, false],
  );
});

test('a report that could not read the stored accounts fails the run', async () => {
  const storage = memoryEntities();
  storage.setRaw('acct-1', { accountId: 'acct-1', since: at(0) }, 'account');
  storage.failNext('query', 'account');
  await assert.rejects(app([], storage).privacyReport(), /stored accounts could not all be read/);
});

test('a failed erasure names no account in the run error', async () => {
  const storage = memoryEntities();
  storage.setRaw('closed-1', { accountId: 'closed-1', since: at(0) }, 'account');
  storage.setRaw('9001', { copyId: '9001', sourceId: '1001', at: at(1), actor: 'closed-1' });
  storage.failWhen(({ call, entity }) => call === 'set' && entity === 'page-copy');
  await assert.rejects(
    app([], storage, privacyDouble({ 'closed-1': 'closed' })).privacyReport(),
    (error) => {
      assert.match(error.message, /1 of 1 closed accounts not yet erased/);
      assert.doesNotMatch(error.message, /closed-1/);
      return true;
    },
  );
});

test('an unexpected error crosses the bridge only as the fixed fallback, logged without detail', async (t) => {
  const logged = [];
  t.mock.method(console, 'error', (...args) => logged.push(args.join(' ')));
  const storage = memoryEntities();
  const resolvers = registerResolvers({
    ...confluenceContract(),
    kvs: storage.kvs,
    Sort: storage.Sort,
    appContext: () => {
      throw Error('PRIVATE detail');
    },
  });
  assert.deepEqual(await history(resolvers, '1001'), {
    ok: false,
    error: 'Request could not be completed. Refresh and check your Confluence access.',
  });
  assert.deepEqual(logged, ['{"event":"resolver_failed","category":"unexpected"}']);
});

test('a failed trim neither fails nor retries the event; the copy is stored', async () => {
  const { record, storage } = app();
  for (const call of ['query', 'delete']) {
    // 102 older copies, so the trim has something to remove.
    for (let i = 0; i < 102; i++) {
      const id = String(30_000 + i);
      storage.setRaw(id, { copyId: id, sourceId: '1001', at: at(i % 60), actor: 'copier-1' });
    }
    storage.failNext(call, 'page-copy');
    const id = call === 'query' ? '2002' : '2003';
    const event = copyEvent({
      eventCreatedDate: '2026-11-21T11:00:00.000Z',
      content: { ...copyEvent().content, id },
    });
    assert.equal(await record(event), undefined, call);
    assert.ok(storage.keys().includes(id), call);
  }
});

test('each malformed field of a page entry alone fails the read', async () => {
  for (const [field, value] of [
    ['id', 1001],
    ['title', 7],
    ['title', 'x'.repeat(1001)],
    ['status', undefined],
  ]) {
    const { resolvers } = app([
      { body: { results: [{ ...pageBody('1001'), [field]: value }], _links: { base } } },
    ]);
    assert.deepEqual(
      await history(resolvers, '1001'),
      { ok: false, error: 'Confluence returned unreadable data.' },
      field,
    );
  }
});
