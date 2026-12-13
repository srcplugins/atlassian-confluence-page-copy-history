// A journaled page run for Page Copy History's journeys: marked pages in this app's fixture space (A),
// Label History's fixture space (B) and, for a run that asks for it, the administrator's own
// personal space (P), and the copies Confluence makes of them. Confluence creates the personal
// space unmarked, so only the run's marked pages are written there (as Label History's LH-08). Every
// page the run creates, or expects Confluence to create as a copy, is in the run's FixtureRun
// journal before the request that makes it, and cleanup rechecks each page's marker and space
// before it purges it. Copies, edits, restrictions, trashes and purges are sent once and never
// repeated; an uncertain answer is settled by a read.
import { randomUUID } from 'node:crypto';
import { FixtureRun, markers } from '@srcplugins/atlassian-forge-test-framework/core';
import {
  confluenceTarget,
  findSpace,
  journalFile,
  pageAdapter,
  personalSpace,
  restrictPage,
} from '@srcplugins/atlassian-forge-test-framework/confluence';

const app = 'page-copy-history';
const other = 'label-history';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const isId = (value) => /^[1-9]\d*$/.test(String(value ?? ''));
// No attachments, labels, properties or restrictions: a copy with its source's restrictions
// excludes the app user, and Confluence reports no event for it (spec, Verified APIs).
const copyOptions = {
  copyAttachments: false,
  copyPermissions: false,
  copyProperties: false,
  copyLabels: false,
  copyCustomContents: false,
};

/**
 * A never-published page in `space`, made by the administrator: the page adapter's reads and
 * ownership check, with a draft create and a draft delete. A space's page search refuses
 * status=draft, so a create whose answer was lost isn't found: cleanup leaves it for a read-only
 * reconciliation by hand rather than guess.
 */
function draftAdapter(call, space, runId) {
  const pages = pageAdapter(call, space, runId);
  const ok = (status) => status >= 200 && status < 300;
  return {
    ...pages,
    async create(expected) {
      const { status, body } = await call('/wiki/api/v2/pages', 'POST', {
        spaceId: space.id,
        status: 'draft',
        title: expected.title,
        body: { representation: 'storage', value: '<p>Synthetic data only.</p>' },
      });
      if (!ok(status)) {
        const error = Error(`Draft create refused (HTTP ${status}).`);
        if ([400, 403, 404].includes(status)) Object.assign(error, { definitiveRejection: true });
        throw error;
      }
      return { id: body?.id };
    },
    async find() {
      throw Error('A draft whose create was not answered needs a read-only check by hand.');
    },
    absent: async () => false,
    // A draft is deleted outright: it has no trash to go through.
    async remove(entry) {
      const { status } = await call(`/wiki/api/v2/pages/${entry.id}?draft=true`, 'DELETE');
      if (!ok(status) && status !== 404) throw Error(`Draft delete refused (HTTP ${status}).`);
    },
  };
}

async function accountId(call) {
  const { status, body } = await call('/wiki/rest/api/user/current');
  if (status !== 200 || typeof body?.accountId !== 'string' || body.type !== 'known')
    throw Error('Signed-in account unavailable.');
  return body.accountId;
}

/**
 * Opens a copy run as the administrator (`admin`), with the member's and the restricted user's
 * REST calls, or reopens a journaled one (`recover: runId`) to clean it up. `personal` adds the
 * administrator's personal space as space P.
 * @param {{ admin: any, member: any, restricted: any, recover?: string, personal?: boolean }} calls
 */
export async function copyRun({ admin, member, restricted, recover, personal = false }) {
  const runId = recover ?? randomUUID();
  const journal = journalFile(runId);
  const state = recover ? journal.load() : null;
  const spaceA = await findSpace(admin, app);
  const spaceB = await findSpace(admin, other);
  if (!spaceA || !spaceB) throw Error('Fixture spaces missing: run forge-test prepare.');
  // The personal space only for a run that asks for it, or a journal that has pages there.
  const spaceP =
    personal || state?.resources?.some((r) => r.kind === 'pageP')
      ? await personalSpace(admin)
      : null;
  const spaces = { A: spaceA, B: spaceB, ...(spaceP && { P: spaceP }) };
  const adapters = {
    pageA: pageAdapter(admin, spaceA, runId),
    pageB: pageAdapter(admin, spaceB, runId),
    draftA: draftAdapter(admin, spaceA, runId),
    ...(spaceP && { pageP: pageAdapter(admin, spaceP, runId) }),
  };
  const run = recover
    ? new FixtureRun({ state, save: journal.save, adapters })
    : FixtureRun.create({
        app,
        site: confluenceTarget().host,
        projectId: spaceA.id,
        save: journal.save,
        adapters,
        runId,
      });
  if (run.state.app !== app || run.state.runId !== runId || run.state.projectId !== spaceA.id)
    throw Error('Journal is not a Page Copy History run in its space.');
  if (recover) return { run, cleanup: () => run.cleanup({ absentAfterMs: 120_000 }) };

  const calls = { admin, member, restricted };
  const accounts = {
    admin: await accountId(admin),
    member: await accountId(member),
    restricted: await accountId(restricted),
  };
  if (new Set(Object.values(accounts)).size !== 3)
    throw Error('Three distinct Confluence identities required.');
  let count = 0;
  const kinds = { A: 'pageA', B: 'pageB', P: 'pageP' };
  const kind = (key) => {
    if (!spaces[key]) throw Error(`Space ${key} is not in this run.`);
    return kinds[key];
  };
  const named = (name) => {
    const marker = markers.runMarker(runId, ++count);
    return { marker, title: `${marker} ${name}` };
  };
  const owned = (pageId) =>
    run.state.resources.find((r) => r.id === pageId && Object.values(kinds).includes(r.kind));
  /** A page Confluence will create (a copy), journaled before the request. */
  const intend = (key, expected) => {
    const entry = {
      kind: kind(key),
      expected,
      status: 'creating',
      id: null,
      intended: new Date().toISOString(),
    };
    run.state.resources.push(entry);
    run.persist();
    return entry;
  };
  const settle = async (entry, id) => {
    if (!isId(id)) throw Error('Copy ID unavailable; cleanup reconciles it.');
    entry.id = String(id);
    entry.status = 'created';
    run.persist();
    await run.adapters[entry.kind].verify(entry);
    return { id: entry.id, title: entry.expected.title };
  };
  const applied = (result, what) => {
    if (result.outcome !== 'applied') throw Error(`${what} not applied (${result.outcome}).`);
  };

  return {
    run,
    spaces,
    accounts,
    calls,
    /** A disposable page in space A, B or P, created by the administrator, under `parentId` if given. */
    async createPage(key, name, parentId) {
      const entry = await run.create(kind(key), named(name));
      if (parentId) {
        // The adapter creates at the space root.
        run.check(`move ${entry.id} under ${parentId}`, 'sending');
        const moved = await admin(
          `/wiki/rest/api/content/${entry.id}/move/append/${parentId}`,
          'PUT',
        );
        run.check(`move ${entry.id} under ${parentId}`, moved.status);
        if (moved.status !== 200) throw Error(`Move under parent refused (HTTP ${moved.status}).`);
      }
      return { id: entry.id, title: entry.expected.title };
    },
    /** A page in space A the administrator started and never published. */
    async createDraft(name) {
      const entry = await run.create('draftA', named(name));
      return { id: entry.id, title: entry.expected.title };
    },
    /** One REST copy of a run page, as `role`, to the root of space `key`, under a new marked title. */
    async copy(role, sourceId, key, name) {
      if (!owned(sourceId)) throw Error('Only a run page can be copied.');
      const expected = named(name);
      const entry = intend(key, expected);
      let status = null;
      let body;
      try {
        ({ status, body } = await calls[role](`/wiki/rest/api/content/${sourceId}/copy`, 'POST', {
          ...copyOptions,
          destination: { type: 'space', value: spaces[key].key },
          pageTitle: expected.title,
        }));
      } catch {
        // Settled below.
      }
      run.check(`${role} copy ${sourceId} to ${key}`, status);
      if (status !== null && [400, 403, 404].includes(status)) {
        entry.status = 'rejected';
        run.persist();
        throw Error(`Copy refused (HTTP ${status}).`);
      }
      // A lost answer: the copy, if Confluence made it, is found by its marked title.
      const id = status === 200 ? body?.id : (await run.adapters[entry.kind].find(expected))[0]?.id;
      return settle(entry, id);
    },
    /**
     * Copies a run page and all its descendants under `parentId` in space `key`, as the
     * administrator, in one Confluence long task. Each page's copy is journaled first under the
     * title Confluence gives it (its source's, with "tree" made "treecopy"). Returns each source's
     * copy by source ID.
     */
    async copyTree(rootId, tree, key, parentId) {
      if (![rootId, ...tree, parentId].every(owned)) throw Error('Only run pages can be copied.');
      const entries = {};
      for (const id of [rootId, ...tree]) {
        const source = owned(id).expected;
        if (!source.title.includes(' tree ')) throw Error('Tree pages are titled "tree".');
        entries[id] = intend(key, {
          marker: source.marker,
          title: source.title.replace(' tree ', ' treecopy '),
        });
      }
      run.check(`copy tree ${rootId} under ${parentId}`, 'sending');
      const task = await admin(`/wiki/rest/api/content/${rootId}/pagehierarchy/copy`, 'POST', {
        ...copyOptions,
        copyDescendants: true,
        destinationPageId: parentId,
        titleOptions: { search: ' tree ', replace: ' treecopy ' },
      });
      run.check(`copy tree ${rootId} under ${parentId}`, task.status);
      if (task.status < 200 || task.status > 299 || !task.body?.id)
        throw Error(`Tree copy refused (HTTP ${task.status}).`);
      let done = null;
      for (let i = 0; i < 40 && !done; i++) {
        await sleep(3000);
        const progress = await admin(`/wiki/rest/api/longtask/${task.body.id}`);
        if (progress.body?.finished) done = progress.body;
      }
      run.check(`copy tree ${rootId} finished`, done?.successful ?? null);
      const copies = {};
      for (const [sourceId, entry] of Object.entries(entries)) {
        const [found] = await run.adapters[entry.kind].find(entry.expected);
        if (found) copies[sourceId] = await settle(entry, found.id);
      }
      if (!done?.successful || Object.keys(copies).length !== Object.keys(entries).length)
        throw Error('Tree copy unfinished.');
      return copies;
    },
    /** Edits a run page's body as the administrator: a new version, after its copies. */
    async edit(pageId) {
      if (!owned(pageId)) throw Error('Only a run page can be edited.');
      const current = await admin(`/wiki/api/v2/pages/${pageId}?body-format=storage`);
      if (current.status !== 200) throw Error(`Page read refused (HTTP ${current.status}).`);
      const version = current.body.version.number;
      run.check(`edit ${pageId}`, 'sending');
      let status = null;
      try {
        ({ status } = await admin(`/wiki/api/v2/pages/${pageId}`, 'PUT', {
          id: pageId,
          status: 'current',
          title: current.body.title,
          body: { representation: 'storage', value: '<p>Synthetic data only. Edited.</p>' },
          version: { number: version + 1 },
        }));
      } catch {
        // Settled by the read below.
      }
      const after = await admin(`/wiki/api/v2/pages/${pageId}`);
      run.check(`edit ${pageId}`, after.body?.version?.number ?? after.status);
      if (after.body?.version?.number !== version + 1)
        throw Error(`Edit not applied (HTTP ${status}).`);
      return after.body.version.createdAt;
    },
    /** Lets only the administrator view and edit a run page. */
    async restrictToAdmin(pageId) {
      if (!owned(pageId)) throw Error('Only a run page can be restricted.');
      const result = await restrictPage(admin, pageId, { read: [accounts.admin] });
      run.check(`restrict ${pageId}`, result.outcome);
      applied(result, 'Restriction');
    },
    /** Moves a run page to the trash as the administrator; cleanup purges it from there. */
    async trash(pageId) {
      if (!owned(pageId)) throw Error('Only a run page can be trashed.');
      run.check(`trash ${pageId}`, 'sending');
      let status = null;
      try {
        ({ status } = await admin(`/wiki/api/v2/pages/${pageId}`, 'DELETE'));
      } catch {
        // Settled by the read below.
      }
      // Confluence can still read the page as current just after a 204 (CI run 45297337041):
      // read again a few times, never delete again.
      let read = await admin(`/wiki/api/v2/pages/${pageId}?status=trashed&status=current`);
      for (let tries = 1; read.body?.status === 'current' && tries < 5; tries++) {
        await sleep(1000);
        read = await admin(`/wiki/api/v2/pages/${pageId}?status=trashed&status=current`);
      }
      run.check(`trash ${pageId}`, read.body?.status ?? read.status);
      if (read.body?.status !== 'trashed') throw Error(`Trash not applied (HTTP ${status}).`);
    },
    /** Purges a run page now, through the run's own cleanup step for it. */
    async purge(pageId) {
      const entry = owned(pageId);
      if (!entry) throw Error('Only a run page can be purged.');
      run.check(`purge ${pageId}`, 'sending');
      entry.status = 'deleting';
      run.persist();
      await run.adapters[entry.kind].remove(entry);
      if ((await run.adapters[entry.kind].read(pageId)) !== null)
        throw Error('Purge not confirmed.');
      entry.status = 'removed';
      run.check(`purge ${pageId}`, 'removed');
    },
    cleanup: () => run.cleanup(),
  };
}
