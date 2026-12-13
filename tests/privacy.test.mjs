// The weekly personal data report and erasure: what one run must do when parts of it fail, and a
// many-week simulation that injects faults, kills runs part-way and lags the index, checking after
// every run that nothing is lost or left unreported, and that every closed account is erased once
// the faults stop.
import './support/typescript-loader.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { confluenceContract } from './support/confluence-contract.mjs';
import { memoryEntities } from './support/entities.mjs';
const { createCopyEventHandler, createPrivacyReportHandler } = await import('../src/events.ts');

/**
 * Atlassian's reporting API as `privacy.reportPersonalData` reaches it: at most 90 accounts a
 * request (more is refused), each answered from `statuses`. `refuse(n)` makes request n reject
 * with HTTP 429 (and `retryAfter` seconds, when given), and a request naming one of `bad` with 400,
 * as the SDK does with the raw response on any status but 200 and 204.
 */
function reportingApi(
  statuses = {},
  { refuse = () => false, stray = [], retryAfter, bad = [] } = {},
) {
  const requests = [];
  return {
    requests,
    privacy: {
      async reportPersonalData(accounts) {
        const n = requests.length;
        requests.push(accounts.map((a) => a.accountId));
        if (accounts.length > 90 || accounts.some((a) => bad.includes(a.accountId)))
          throw { status: 400, headers: new Headers() };
        if (refuse(n))
          throw {
            status: 429,
            headers: new Headers(retryAfter === undefined ? {} : { 'Retry-After': retryAfter }),
          };
        return [
          ...accounts
            .filter((a) => statuses[a.accountId])
            .map((a) => ({ accountId: a.accountId, status: statuses[a.accountId] })),
          // Answers about accounts this request didn't name.
          ...stray.filter((s) => !accounts.some((a) => a.accountId === s.accountId)),
        ];
      },
    },
  };
}

/**
 * Each wait a run makes, in milliseconds; the double waits no real time. The run's clock moves
 * only by its waits and by `msPerCall` for each store call, so `elapsed` is the run's own time.
 */
const waits = [];
let elapsed = 0;
const run = (storage, api, { msPerCall = 0, during } = {}) => {
  const start = storage.calls.length;
  let waited = 0;
  const now = () => (elapsed = (storage.calls.length - start) * msPerCall + waited);
  return createPrivacyReportHandler({
    kvs: storage.kvs,
    Sort: storage.Sort,
    privacy: api.privacy,
    wait: async (ms) => {
      waits.push(ms);
      waited += ms;
      await during?.(ms);
    },
    now,
  })().finally(now);
};
const record = (storage, kvs = storage.kvs) =>
  createCopyEventHandler({ ...confluenceContract(), kvs, Sort: storage.Sort });
const throttleWaits = () => waits.filter((ms) => ms <= 30_000);

const time = (i) => new Date(Date.UTC(2026, 0, 1, 0, 0, 0, i)).toISOString();
/** Stores `n` copies by `actor` of its own source page, and registers the account. */
let copies = 0;
function seed(storage, actor, n, { since = time(0) } = {}) {
  storage.setRaw(actor, { accountId: actor, since }, 'account');
  const sourceId = String(1000 + [...actor].reduce((h, c) => (h * 31 + c.charCodeAt(0)) % 9e6, 7));
  for (let i = 0; i < n; i++) {
    const copyId = String(10_000_000 + ++copies);
    storage.setRaw(copyId, { copyId, sourceId, at: time(i), actor });
  }
}
const named = (storage, actor) => storage.values().filter((c) => c.actor === actor).length;
const accountIds = (storage) => storage.values('account').map((a) => a.accountId);

test('accounts are reported in full requests of 90 across store pages, in sequence, oldest first', async () => {
  const storage = memoryEntities();
  for (let i = 0; i < 230; i++) seed(storage, `acct-${i}`, 0, { since: time(i) });
  const api = reportingApi();
  await run(storage, api);
  assert.deepEqual(
    api.requests,
    [0, 90, 180].map((start) =>
      Array.from({ length: Math.min(90, 230 - start) }, (_, i) => `acct-${start + i}`),
    ),
  );
});

test('a throttled request waits as Atlassian asks, at most 30 s, and is sent once more', async () => {
  for (const [retryAfter, wait] of [
    ['5', 5000],
    ['600', 30_000],
    [undefined, 10_000],
    ['soon', 10_000],
  ]) {
    const storage = memoryEntities();
    for (let i = 0; i < 100; i++) seed(storage, `acct-${i}`, 0, { since: time(i) });
    seed(storage, 'closed-1', 2, { since: time(200) });
    waits.length = 0;
    const api = reportingApi({ 'closed-1': 'closed' }, { refuse: (n) => n === 0, retryAfter });
    await run(storage, api);
    assert.deepEqual(throttleWaits(), [wait], String(retryAfter));
    // Every account was reported in this run, and the closed one erased.
    assert.equal(new Set(api.requests.flat()).size, 101);
    assert.equal(named(storage, 'closed-1'), 0);
  }
});

test('a request throttled twice is left for next week; the run waits at most 60 s in all', async () => {
  const storage = memoryEntities();
  for (let i = 0; i < 900; i++) seed(storage, `acct-${i}`, 0, { since: time(i) });
  waits.length = 0;
  const api = reportingApi({}, { refuse: () => true, retryAfter: '30' });
  await assert.rejects(run(storage, api), (error) => {
    assert.match(error.message, /900 of 900 accounts could not be reported/);
    assert.doesNotMatch(error.message, /acct/);
    return true;
  });
  assert.deepEqual(throttleWaits(), [30_000, 30_000]);
  // Ten requests, two of them sent again.
  assert.equal(api.requests.length, 12);
});

test('a request Atlassian refuses for one account is split until only that account is left', async () => {
  const storage = memoryEntities();
  for (let i = 0; i < 90; i++) seed(storage, `acct-${i}`, 0, { since: time(i) });
  seed(storage, 'closed-1', 2, { since: time(1) });
  const api = reportingApi({ 'closed-1': 'closed' }, { bad: ['acct-7'] });
  await assert.rejects(run(storage, api), /1 of 91 accounts could not be reported/);
  assert.deepEqual([...new Set(api.requests.flat())].length, 91);
  assert.equal(named(storage, 'closed-1'), 0);
  // Halving 90 to one account takes at most 2 log2(90) more requests.
  assert.ok(api.requests.length <= 2 + 2 * 7, String(api.requests.length));
});

test('closures on the first store page: every account is reported exactly once', async () => {
  const storage = memoryEntities();
  const statuses = {};
  for (let i = 0; i < 250; i++) {
    seed(storage, `acct-${i}`, i < 10 ? 1 : 0, { since: time(i) });
    if (i < 10) statuses[`acct-${i}`] = 'closed';
  }
  const api = reportingApi(statuses);
  await run(storage, api);
  const reported = api.requests.flat();
  assert.equal(reported.length, 250);
  assert.equal(new Set(reported).size, 250);
  assert.equal(accountIds(storage).length, 240);
});

test('only an answer about an account its own request named can close it', async () => {
  const storage = memoryEntities();
  for (let i = 0; i < 100; i++) seed(storage, `acct-${i}`, 0, { since: time(i) });
  seed(storage, 'acct-95', 3, { since: time(95) });
  // Every request also answers that acct-95 is closed; its own request says it isn't.
  const api = reportingApi({}, { stray: [{ accountId: 'acct-95', status: 'closed' }] });
  await run(storage, api);
  assert.equal(named(storage, 'acct-95'), 3);
  assert.ok(accountIds(storage).includes('acct-95'));
});

test('a refused request fails the run, and the closed accounts other requests named are erased', async () => {
  const storage = memoryEntities();
  for (let i = 0; i < 100; i++) seed(storage, `acct-${i}`, 0, { since: time(i) });
  seed(storage, 'acct-95', 3, { since: time(95) });
  seed(storage, 'acct-5', 3, { since: time(5) });
  const statuses = { 'acct-5': 'closed', 'acct-95': 'closed' };
  // The first request (acct-0 to acct-89) is refused, and again when sent once more; the next
  // names acct-95.
  const api = reportingApi(statuses, { refuse: (n) => n <= 1 });
  await assert.rejects(run(storage, api), (error) => {
    assert.match(error.message, /90 of 100 accounts could not be reported/);
    assert.doesNotMatch(error.message, /acct/);
    return true;
  });
  assert.equal(named(storage, 'acct-95'), 0);
  assert.ok(!accountIds(storage).includes('acct-95'));
  assert.equal(named(storage, 'acct-5'), 3);
  // Next week's report sends the refused accounts again.
  await run(storage, reportingApi(statuses));
  assert.equal(named(storage, 'acct-5'), 0);
  assert.ok(!accountIds(storage).includes('acct-5'));
});

test("one closed account's failed erasure doesn't stop the others", async () => {
  const storage = memoryEntities();
  seed(storage, 'closed-1', 3, { since: time(1) });
  seed(storage, 'closed-2', 3, { since: time(2) });
  const api = reportingApi({ 'closed-1': 'closed', 'closed-2': 'closed' });
  // Every rewrite of one of closed-1's copies fails in this run, in both passes.
  storage.failWhen(
    ({ call, entity, key }) =>
      call === 'set' &&
      entity === 'page-copy' &&
      storage.values().some((c) => c.actor === 'closed-1' && c.copyId === key),
  );
  await assert.rejects(run(storage, api), /1 of 2 closed accounts not yet erased/);
  storage.failWhen();
  assert.equal(named(storage, 'closed-2'), 0);
  assert.deepEqual(accountIds(storage), ['closed-1']);
  await run(storage, api);
  assert.equal(named(storage, 'closed-1'), 0);
  assert.deepEqual(accountIds(storage), []);
});

test('a closed account named by 5,000 copies is erased in one run, at 50 ms a store call', async () => {
  const storage = memoryEntities();
  seed(storage, 'closed-big', 5000, { since: time(1) });
  seed(storage, 'acct-1', 2, { since: time(2) });
  await run(storage, reportingApi({ 'closed-big': 'closed' }), { msPerCall: 50 });
  assert.equal(named(storage, 'closed-big'), 0);
  assert.deepEqual(accountIds(storage), ['acct-1']);
  assert.equal(named(storage, 'acct-1'), 2);
  assert.ok(elapsed < 800_000, String(elapsed));
});

test('an erasure longer than one run stops inside the time limit and continues next week, after the others', async () => {
  const storage = memoryEntities();
  seed(storage, 'closed-big', 20_000, { since: time(1) });
  seed(storage, 'closed-2', 3, { since: time(2) });
  const api = reportingApi({ 'closed-big': 'closed', 'closed-2': 'closed' });
  let runs = 0;
  let last;
  do {
    runs++;
    last = await run(storage, api, { msPerCall: 50 }).then(
      () => undefined,
      (error) => error,
    );
    // Well inside the 900 s timeout, whatever is left.
    assert.ok(elapsed < 850_000, String(elapsed));
    assert.equal(named(storage, 'closed-2'), 0);
  } while (last && runs < 10);
  assert.equal(last, undefined);
  assert.ok(runs > 1 && runs <= 4, String(runs));
  assert.equal(named(storage, 'closed-big'), 0);
  assert.deepEqual(accountIds(storage), []);
  assert.equal(storage.values().length, 20_003);
});

test('3,000 accounts closed in one week: the run ends inside its time limit, and the next finishes', async () => {
  const storage = memoryEntities();
  const statuses = {};
  for (let i = 0; i < 3000; i++) {
    seed(storage, `closed-${i}`, 1, { since: time(i) });
    statuses[`closed-${i}`] = 'closed';
  }
  const api = reportingApi(statuses);
  let runs = 0;
  let last;
  do {
    runs++;
    last = await run(storage, api, { msPerCall: 50 }).then(
      () => undefined,
      (error) => error,
    );
    assert.ok(elapsed < 850_000, String(elapsed));
  } while (last && runs < 5);
  assert.equal(last, undefined);
  assert.deepEqual(accountIds(storage), []);
  assert.equal(storage.values().filter((c) => c.actor).length, 0);
});

test('a rewrite that fails once is done again by the second pass of the same run', async () => {
  const storage = memoryEntities();
  seed(storage, 'closed-1', 3, { since: time(1) });
  storage.failNext('set', 'page-copy');
  await run(storage, reportingApi({ 'closed-1': 'closed' }));
  assert.equal(named(storage, 'closed-1'), 0);
  assert.deepEqual(accountIds(storage), []);
});

test('a copy recorded while its actor is being erased never keeps an unregistered account ID', async () => {
  const storage = memoryEntities();
  seed(storage, 'closed-1', 2, { since: time(1) });
  // The copy event reads the account before the erasure starts, and its write is held until the
  // erasure's query has found nothing more (the old race) or, at the latest, until the run's
  // first wait: a trigger's invocation ends within its 25 s timeout.
  let release;
  const held = new Promise((resolve) => (release = resolve));
  const slow = {
    entity: (name) => {
      const real = storage.kvs.entity(name);
      if (name !== 'page-copy') return real;
      return { ...real, set: async (key, value) => (await held, real.set(key, value)) };
    },
  };
  const recorded = record(
    storage,
    slow,
  )({
    eventType: 'avi:confluence:copied:page',
    atlassianId: 'closed-1',
    eventCreatedDate: time(5),
    originContentId: '1001',
    content: { id: '7001', type: 'page' },
  });
  await new Promise((resolve) => setImmediate(resolve));
  let empty = 0;
  storage.failWhen(({ call, entity }) => {
    if (call === 'query' && entity === 'page-copy' && named(storage, 'closed-1') === 0)
      if (++empty === 1) setImmediate(release);
    return false;
  });
  await run(storage, reportingApi({ 'closed-1': 'closed' }), {
    during: async () => {
      release();
      await recorded;
    },
  }).catch(() => undefined);
  await recorded;
  storage.failWhen();
  const registered = new Set(accountIds(storage));
  for (const c of storage.values())
    if (c.actor) assert.ok(registered.has(c.actor), `${c.copyId} names an unregistered account`);
  // Whatever the run left, the next one finishes it.
  await run(storage, reportingApi({ 'closed-1': 'closed' }));
  assert.equal(named(storage, 'closed-1'), 0);
  assert.deepEqual(accountIds(storage), []);
});

test('a copy recorded for an account marked closed is stored without its actor', async () => {
  const storage = memoryEntities();
  storage.setRaw('closed-1', { accountId: 'closed-1', since: time(1), closed: true }, 'account');
  await record(storage)({
    eventType: 'avi:confluence:copied:page',
    atlassianId: 'closed-1',
    eventCreatedDate: time(5),
    originContentId: '1001',
    content: { id: '7001', type: 'page' },
  });
  assert.deepEqual(storage.values(), [{ copyId: '7001', sourceId: '1001', at: time(5) }]);
  // The marked account is erased without being reported again.
  const api = reportingApi();
  await run(storage, api);
  assert.deepEqual(api.requests, []);
  assert.deepEqual(accountIds(storage), []);
});

test('a lagging index rewrites no copy twice and finishes the account on a later run', async () => {
  const storage = memoryEntities({ lag: 50 });
  seed(storage, 'closed-1', 30);
  storage.settle();
  const api = reportingApi({ 'closed-1': 'closed' });
  const sets = () => storage.calls.filter((c) => c === 'set').length;
  await assert.rejects(run(storage, api), /not yet erased/);
  // The account's mark, then each copy once.
  assert.equal(sets(), 31);
  // One query for the accounts, one that finds the copies, then one in each pass that lists only
  // rewritten ones.
  assert.equal(storage.calls.filter((c) => c === 'query').length, 4);
  assert.equal(named(storage, 'closed-1'), 0);
  assert.deepEqual(accountIds(storage), ['closed-1']);
  storage.settle();
  await run(storage, api);
  assert.deepEqual(accountIds(storage), []);
  assert.equal(sets(), 31);
});

test('erasure rewrites only a copy that still names the account, as stored now', async () => {
  // The index still lists the copy under closed-1; the store already holds it without them.
  const storage = memoryEntities({ lag: 10 });
  seed(storage, 'closed-1', 1);
  storage.settle();
  const [key] = storage.keys();
  storage.setRaw(key, { ...storage.values()[0], actor: 'other-1' });
  storage.setRaw('other-1', { accountId: 'other-1', since: time(1) }, 'account');
  await run(storage, reportingApi({ 'closed-1': 'closed' })).catch(() => undefined);
  assert.equal(named(storage, 'other-1'), 1);
});

test('erasure never brings back a copy removed meanwhile', async () => {
  const storage = memoryEntities();
  seed(storage, 'closed-1', 3);
  const [first, second] = storage.keys();
  // Between the erasure's query and its writes, a trim removes one copy.
  storage.failWhen(({ call }) => {
    if (call === 'get' && storage.keys().includes(first)) storage.setRaw(first, undefined);
    return false;
  });
  await run(storage, reportingApi({ 'closed-1': 'closed' }));
  assert.equal(storage.keys().includes(first), false);
  assert.equal(storage.keys().length, 2);
  assert.equal(named(storage, 'closed-1'), 0);
  assert.ok(storage.keys().includes(second));
});

test('"unknown" and malformed actors are never stored, registered or reported', async () => {
  const storage = memoryEntities();
  const handler = record(storage);
  const event = (atlassianId, minute) => ({
    eventType: 'avi:confluence:copied:page',
    atlassianId,
    eventCreatedDate: `2026-11-02T10:0${minute}:00.000Z`,
    originContentId: '1001',
    content: { id: `200${minute}`, type: 'page', space: { id: 42 } },
  });
  await handler(event('unknown', 1));
  await handler(event('bad id!', 2));
  assert.deepEqual(
    storage.values().map((c) => c.actor),
    [undefined, undefined],
  );
  assert.deepEqual(storage.values('account'), []);
  storage.setRaw('unknown', { accountId: 'unknown', since: time(0) }, 'account');
  const api = reportingApi();
  await run(storage, api);
  assert.deepEqual(api.requests, []);
});

/** A small deterministic random source, so a failing seed can be replayed. */
function random(start) {
  let s = start >>> 0 || 1;
  return () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return (s >>> 0) / 2 ** 32;
  };
}

test('over many weeks of faults, killed runs and a lagging index, erasure is safe and converges', async () => {
  for (let seedNo = 1; seedNo <= 60; seedNo++) {
    const rand = random(seedNo);
    const storage = memoryEntities({ lag: Math.floor(rand() * 40) });
    const statuses = {};
    const accounts = Array.from({ length: 1 + Math.floor(rand() * 5) }, (_, i) => `acct-${i}`);
    let biggest = 0;
    for (const [i, id] of accounts.entries()) {
      const n = rand() < 0.15 ? 2000 + Math.floor(rand() * 300) : Math.floor(rand() * 60);
      biggest = Math.max(biggest, n);
      seed(storage, id, n, { since: time(i) });
      const roll = rand();
      if (roll < 0.5) statuses[id] = 'closed';
      else if (roll < 0.7) statuses[id] = 'updated';
    }
    const total = storage.values().length;
    const before = Object.fromEntries(accounts.map((id) => [id, named(storage, id)]));
    const replay = `seed ${seedNo}`;
    /** What must hold after every run, however it ended. */
    const safe = (api) => {
      assert.equal(storage.values().length, total, `${replay}: a copy was lost or added`);
      const registered = new Set(accountIds(storage));
      for (const c of storage.values())
        if (c.actor)
          assert.ok(registered.has(c.actor), `${replay}: ${c.actor} stored unregistered`);
      for (const id of accounts)
        if (statuses[id] !== 'closed') {
          assert.ok(registered.has(id), `${replay}: ${id} is open but unregistered`);
          assert.equal(named(storage, id), before[id], `${replay}: ${id} is open but erased`);
        }
      for (const r of api.requests) assert.ok(r.length <= 90 && !r.includes('unknown'), replay);
    };
    // Three weeks with faults: random store failures, refused requests, a run killed part-way.
    for (let week = 0; week < 3; week++) {
      let callNo = 0;
      const killAt = rand() < 0.5 ? Math.floor(rand() * 3000) : Infinity;
      const p = rand() * 0.05;
      storage.failWhen(() => ++callNo >= killAt || rand() < p);
      const api = reportingApi(statuses, { refuse: () => rand() < 0.3 });
      await run(storage, api).catch(() => undefined);
      storage.failWhen();
      safe(api);
    }
    // Then no faults: every closed account is erased within the runs its size needs (a lagging
    // index can halve a run's progress), plus one for the index to catch up, and the last run
    // succeeds.
    const weeks = Math.ceil(biggest / 1000) + 2;
    let last;
    for (let week = 0; week < weeks; week++) {
      const api = reportingApi(statuses);
      last = await run(storage, api).then(
        () => undefined,
        (error) => error,
      );
      safe(api);
      storage.settle();
    }
    assert.equal(last, undefined, `${replay}: the last run failed: ${last?.message}`);
    for (const id of accounts) {
      const closed = statuses[id] === 'closed';
      assert.equal(named(storage, id) === 0 && !accountIds(storage).includes(id), closed, replay);
    }
  }
});
