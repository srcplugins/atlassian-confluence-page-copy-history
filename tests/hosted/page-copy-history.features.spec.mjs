// Hosted journeys for Page Copy History for Confluence on the development installation. Each
// journey makes its own disposable pages in the marked fixture spaces (A, this app's; B, Label
// History's; PC-10 also the administrator's personal space, P), copies them through Confluence's REST API as the administrator or the member, then
// opens the "Copy history" item under a page's title as a person would: the administrator, the
// member, or the restricted user, an ordinary user with no access beyond the spaces' own.
import { test, expect } from './support/fixture.mjs';
import { bylineHistory, copiesTable, historyWhen, redirectHistory } from './support/app.mjs';

// Confluence delivers a copy event a few seconds after the copy; journeys wait for several.
test.setTimeout(300_000);

const refusal = {
  ok: false,
  error: "This page isn't available to you. It may be restricted, in the trash or deleted.",
};
const ids = (rows) => rows.map((r) => r.page.id);
const actors = (rows) => rows.map((r) => r.actor);
const titled = ({ id, title }) => ({ id, title });
const ref = (page) => page && { id: page.id, title: page.title };

/** The space's name, read independently as the administrator. */
async function spaceName(confluence, space) {
  const { status, body } = await confluence(`/wiki/api/v2/spaces/${space.id}`);
  expect(status).toBe(200);
  return body.name;
}

/**
 * Opens `open`'s byline history but asks for `hidden`'s, as a direct request would, and checks the
 * refusal the popup shows: its text and Try again, and no table.
 */
async function historyOf(page, spaceKey, open, hidden) {
  const stop = await redirectHistory(page, hidden);
  try {
    const answer = await bylineHistory(page, spaceKey, open);
    await expect(page.getByText(refusal.error)).toBeVisible();
    await expect(page.getByRole('button', { name: 'Try again' })).toBeVisible();
    await expect(page.getByRole('table')).toHaveCount(0);
    return answer;
  } finally {
    await stop();
  }
}

test('PC-01 a page shows its copies, newest first, with who copied them; each copy shows where it came from', async ({
  page,
  pages,
  confluence,
  copies,
}) => {
  const { A } = copies.spaces;
  const { admin, member } = copies.accounts;
  const source = await copies.createPage('A', 'Runbook');
  const first = await copies.copy('admin', source.id, 'A', 'Runbook copy by admin');
  const second = await copies.copy('member', source.id, 'A', 'Runbook copy by member');
  const name = await spaceName(confluence, A);

  // The member sees both copies, though the administrator made one of them.
  const history = await historyWhen(pages.member, A.key, source.id, (h) =>
    expect(ids(h.copies)).toEqual([second.id, first.id]),
  );
  expect(actors(history.copies)).toEqual([member, admin]);
  expect(history.copies.map((c) => [titled(c.page), c.space])).toEqual([
    [titled(second), name],
    [titled(first), name],
  ]);
  expect(history).toMatchObject({ copiedFrom: null, original: null, copiesOfCopies: [] });
  const table = copiesTable(pages.member, 'Copies (2)');
  await expect(table.locator('tbody tr')).toHaveCount(2);
  await expect(table.locator('tbody tr').nth(0)).toContainText(second.title);
  await expect(table.locator('tbody tr').nth(1)).toContainText(first.title);
  await expect(pages.member.getByRole('link', { name: first.title })).toBeVisible();

  // The member's copy, opened by the administrator, names its source and its copier.
  const copy = await historyWhen(page, A.key, second.id, (h) =>
    expect(ref(h.copiedFrom?.page)).toEqual(titled(source)),
  );
  expect(copy.copiedFrom).toMatchObject({ actor: member, sourceUpdated: false });
  expect(copy.original).toBeNull();
  await expect(page.getByText('Copied from', { exact: true })).toBeVisible();
  await expect(page.getByRole('link', { name: source.title })).toBeVisible();
  await expect(page.getByText('Source updated since copy')).toHaveCount(0);
  await expect(page.getByText('No copies recorded for this page yet.')).toHaveCount(0);

  // A page with nothing recorded says so.
  const plain = await copies.createPage('A', 'Never copied');
  const none = await bylineHistory(pages.member, A.key, plain.id);
  expect(none.ok).toBe(true);
  await expect(pages.member.getByText('No copies recorded for this page yet.')).toBeVisible();
});

test('PC-02 a copy into another space shows that space, and its source from there', async ({
  page,
  confluence,
  copies,
}) => {
  const { A, B } = copies.spaces;
  const source = await copies.createPage('A', 'Policy');
  // Quotes, an angle bracket and a long non-Latin title: whatever page address Confluence gives,
  // the popup shows the row.
  const copy = await copies.copy(
    'admin',
    source.id,
    'B',
    `Policy in B, it's "x" <y> & ${'漢'.repeat(170)}`,
  );
  const read = await confluence(`/wiki/api/v2/pages/${copy.id}`);
  expect(String(read.body.spaceId)).toBe(B.id);
  const webui = String(read.body._links?.webui ?? '');
  test.info().annotations.push({
    type: 'webui',
    description: `length ${webui.length}; raw quote or angle bracket: ${/["'<>]/.test(webui)}`,
  });

  const history = await historyWhen(page, A.key, source.id, (h) =>
    expect(ids(h.copies)).toEqual([copy.id]),
  );
  expect(history.copies[0].space).toBe(await spaceName(confluence, B));
  expect(history.copies[0].page.title).toBe(copy.title);
  await expect(copiesTable(page, 'Copies (1)').locator('tbody tr')).toContainText(copy.title);
  await expect(page.getByText("Copy history couldn't be loaded.")).toHaveCount(0);
  const fromB = await historyWhen(page, B.key, copy.id, (h) =>
    expect(ref(h.copiedFrom?.page)).toEqual(titled(source)),
  );
  expect(fromB.copies).toEqual([]);
});

test('PC-03 each page of a copied tree is a copy of its own source, with nothing grouping them', async ({
  page,
  confluence,
  copies,
}) => {
  const { A, B } = copies.spaces;
  const root = await copies.createPage('A', 'tree root');
  const child = await copies.createPage('A', 'tree child', root.id);
  const sibling = await copies.createPage('A', 'tree sibling', root.id);
  const grandchild = await copies.createPage('A', 'tree grandchild', child.id);
  const destination = await copies.createPage('B', 'Tree destination');
  const tree = await copies.copyTree(
    root.id,
    [child.id, sibling.id, grandchild.id],
    'B',
    destination.id,
  );
  // Confluence keeps the tree's shape in the copy.
  const parent = async (id) => (await confluence(`/wiki/api/v2/pages/${id}`)).body.parentId;
  expect(String(await parent(tree[grandchild.id].id))).toBe(tree[child.id].id);
  expect(String(await parent(tree[child.id].id))).toBe(tree[root.id].id);

  for (const source of [root, child, grandchild]) {
    const history = await historyWhen(page, A.key, source.id, (h) =>
      expect(ids(h.copies)).toEqual([tree[source.id].id]),
    );
    // A child's copy is a copy of the child, not a copy of the root's copy.
    expect(history.copiesOfCopies).toEqual([]);
  }
  const copied = await historyWhen(page, B.key, tree[child.id].id, (h) =>
    expect(ref(h.copiedFrom?.page)).toEqual(titled(child)),
  );
  expect(copied.original).toBeNull();
});

test('PC-04 generations: the original up to 3 steps back, copies of copies 3 generations down', async ({
  page,
  pages,
  copies,
}) => {
  const { A, B } = copies.spaces;
  const source = await copies.createPage('A', 'Checklist');
  const g1 = await copies.copy('admin', source.id, 'A', 'Checklist g1');
  const g2 = await copies.copy('member', g1.id, 'B', 'Checklist g2');
  const g3 = await copies.copy('admin', g2.id, 'A', 'Checklist g3');
  const g4 = await copies.copy('admin', g3.id, 'A', 'Checklist g4');

  // The source: one direct copy, then its copies' copies down to the third generation.
  const top = await historyWhen(pages.restricted, A.key, source.id, (h) => {
    expect(ids(h.copies)).toEqual([g1.id]);
    expect(ids(h.copiesOfCopies)).toEqual([g3.id, g2.id]);
  });
  expect(top.copiesOfCopies.map((c) => ref(c.from))).toEqual([titled(g2), titled(g1)]);
  await expect(copiesTable(pages.restricted, 'Copies (1)').locator('tbody tr')).toHaveCount(1);
  await expect(
    copiesTable(pages.restricted, 'Copies of copies (2)').locator('tbody tr'),
  ).toHaveCount(2);

  // A copy two steps down names its source and the original.
  const middle = await historyWhen(page, B.key, g2.id, (h) =>
    expect(ref(h.copiedFrom?.page)).toEqual(titled(g1)),
  );
  expect(ref(middle.original)).toEqual(titled(source));
  expect(ids(middle.copies)).toEqual([g3.id]);
  expect(ids(middle.copiesOfCopies)).toEqual([g4.id]);
  await expect(page.getByText('Original', { exact: true })).toBeVisible();
  await expect(page.getByRole('link', { name: source.title })).toBeVisible();

  // Four steps down, the original shown is the furthest within 3: the first copy.
  const bottom = await historyWhen(page, A.key, g4.id, (h) =>
    expect(ref(h.copiedFrom?.page)).toEqual(titled(g3)),
  );
  expect(ref(bottom.original)).toEqual(titled(g1));
});

test('PC-05 "Source updated since copy" shows on the copy once its source is edited after it', async ({
  page,
  pages,
  copies,
}) => {
  const { A } = copies.spaces;
  const source = await copies.createPage('A', 'Kick-off');
  const copy = await copies.copy('member', source.id, 'A', 'Kick-off copy');
  const before = await historyWhen(pages.member, A.key, copy.id, (h) =>
    expect(ref(h.copiedFrom?.page)).toEqual(titled(source)),
  );
  expect(before.copiedFrom.sourceUpdated).toBe(false);

  const edited = await copies.edit(source.id);
  // Confluence's own times: the edit is after the copy.
  expect(Date.parse(edited)).toBeGreaterThan(Date.parse(before.copiedFrom.at));
  const after = await historyWhen(pages.member, A.key, copy.id, (h) =>
    expect(h.copiedFrom?.sourceUpdated).toBe(true),
  );
  expect(ref(after.copiedFrom.page)).toEqual(titled(source));
  await expect(pages.member.getByText('Source updated since copy')).toBeVisible();

  // The source's own popup lists the copy without it.
  await historyWhen(page, A.key, source.id, (h) => expect(ids(h.copies)).toEqual([copy.id]));
  await expect(page.getByText('Source updated since copy')).toHaveCount(0);
});

test('PC-06 a source restricted after its copy shows nothing about itself to anyone who cannot view it', async ({
  page,
  pages,
  copies,
}) => {
  const { A } = copies.spaces;
  const source = await copies.createPage('A', 'Restricted later');
  const copy = await copies.copy('admin', source.id, 'A', 'Copy of restricted');
  const recorded = (h) => expect(ref(h.copiedFrom?.page)).toEqual(titled(source));
  await historyWhen(pages.restricted, A.key, copy.id, recorded);

  await copies.restrictToAdmin(source.id);
  for (const role of ['member', 'restricted']) {
    // Confluence itself now refuses the source to them, and still shows them the copy.
    const read = await copies.calls[role](`/wiki/api/v2/pages/${source.id}`);
    expect([403, 404]).toContain(read.status);
    expect((await copies.calls[role](`/wiki/api/v2/pages/${copy.id}`)).status).toBe(200);
    // The copy's popup has no "Copied from" line, and nothing else to show.
    const answer = await bylineHistory(pages[role], A.key, copy.id);
    expect(answer).toEqual({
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
    await expect(pages[role].getByText('No copies recorded for this page yet.')).toBeVisible();
    await expect(pages[role].getByText(source.title)).toHaveCount(0);
    // Asking for the source's history directly is refused.
    expect(await historyOf(pages[role], A.key, copy.id, source.id)).toEqual(refusal);
  }
  // The administrator, who can still view it, still sees it.
  await historyWhen(page, A.key, copy.id, recorded);
  await historyWhen(page, A.key, source.id, (h) => expect(ids(h.copies)).toEqual([copy.id]));
});

test('PC-07 a copy restricted after it was made is left out, with every copy below it, and stops the line', async ({
  page,
  pages,
  copies,
}) => {
  const { A } = copies.spaces;
  const source = await copies.createPage('A', 'Template');
  const hidden = await copies.copy('admin', source.id, 'A', 'Template hidden copy');
  const open = await copies.copy('admin', source.id, 'A', 'Template open copy');
  const below = await copies.copy('admin', hidden.id, 'A', 'Template copy of hidden');
  await historyWhen(page, A.key, source.id, (h) => {
    expect(ids(h.copies)).toEqual([open.id, hidden.id]);
    expect(ids(h.copiesOfCopies)).toEqual([below.id]);
  });

  await copies.restrictToAdmin(hidden.id);
  for (const role of ['member', 'restricted']) {
    // The copy below the hidden one is still readable in Confluence, but stays out.
    expect((await copies.calls[role](`/wiki/api/v2/pages/${below.id}`)).status).toBe(200);
    const history = await bylineHistory(pages[role], A.key, source.id);
    expect(history.ok).toBe(true);
    expect(ids(history.value.copies)).toEqual([open.id]);
    expect(history.value.copiesOfCopies).toEqual([]);
    await expect(copiesTable(pages[role], 'Copies (1)').locator('tbody tr')).toHaveCount(1);
    await expect(pages[role].getByText(hidden.title)).toHaveCount(0);
    // From below, the line stops before the hidden copy: no source, no original.
    const up = await bylineHistory(pages[role], A.key, below.id);
    expect(up.value).toMatchObject({ copiedFrom: null, original: null });
  }
  // The administrator still sees the whole line.
  const whole = await historyWhen(page, A.key, below.id, (h) =>
    expect(ref(h.copiedFrom?.page)).toEqual(titled(hidden)),
  );
  expect(ref(whole.original)).toEqual(titled(source));
});

test('PC-08 a trashed or purged source shows no "Copied from" line, the administrator included', async ({
  page,
  copies,
}) => {
  const { A } = copies.spaces;
  const trashed = await copies.createPage('A', 'Trashed later');
  const purged = await copies.createPage('A', 'Purged later');
  const fromTrashed = await copies.copy('admin', trashed.id, 'A', 'Copy of trashed');
  const fromPurged = await copies.copy('admin', purged.id, 'A', 'Copy of purged');
  for (const [copy, source] of [
    [fromTrashed, trashed],
    [fromPurged, purged],
  ])
    await historyWhen(page, A.key, copy.id, (h) =>
      expect(ref(h.copiedFrom?.page)).toEqual(titled(source)),
    );

  await copies.trash(trashed.id);
  await copies.purge(purged.id);
  for (const copy of [fromTrashed, fromPurged]) {
    const answer = await bylineHistory(page, A.key, copy.id);
    expect(answer.ok).toBe(true);
    expect(answer.value).toMatchObject({ copiedFrom: null, original: null });
    await expect(page.getByText('No copies recorded for this page yet.')).toBeVisible();
  }
  // The trashed source's own history is refused, though the administrator can open the trash.
  expect(await historyOf(page, A.key, fromTrashed.id, trashed.id)).toEqual(refusal);
});

test('PC-09 a page never published shows a warning, not a failure, as its creator sees it', async ({
  page,
  copies,
}) => {
  const { A } = copies.spaces;
  const draft = await copies.createDraft('Never published');
  // Confluence opens a never-published page in its editor, where the byline item still shows.
  const answer = await bylineHistory(page, A.key, draft.id);
  expect(answer).toEqual({ ok: true, value: { unpublished: true } });
  const message = page.getByText('Copy history works on published pages only.');
  await expect(message).toBeVisible();
  await expect(page.getByText("Copy history couldn't be loaded.")).toBeVisible();
  await expect(page.getByRole('button', { name: 'Try again' })).toHaveCount(0);
});

test.describe('in a personal space', () => {
  // The administrator's personal space (P), which Confluence creates unmarked: only the run's
  // marked pages go there. On this site every personal space is readable by every user, so a
  // personal page is made private the way its owner would: restricted to the administrator.
  test.use({ personalSpace: true });

  test('PC-10 a page in a personal space, once private, shows nothing about itself to anyone else', async ({
    page,
    pages,
    confluence,
    copies,
  }) => {
    const { A, P } = copies.spaces;
    const source = await copies.createPage('P', 'Personal notes');
    const kept = await copies.copy('admin', source.id, 'P', 'Personal notes, kept copy');
    const shared = await copies.copy('admin', source.id, 'A', 'Personal notes, shared copy');
    const names = { A: await spaceName(confluence, A), P: await spaceName(confluence, P) };

    // While the personal pages are open, the member sees both copies, each with its space's name.
    const open = await historyWhen(pages.member, P.key, source.id, (h) =>
      expect(ids(h.copies)).toEqual([shared.id, kept.id]),
    );
    expect(open.copies.map((c) => c.space)).toEqual([names.A, names.P]);
    await expect(copiesTable(pages.member, 'Copies (2)').locator('tbody tr')).toHaveCount(2);
    await historyWhen(pages.member, A.key, shared.id, (h) =>
      expect(ref(h.copiedFrom?.page)).toEqual(titled(source)),
    );

    // Until then Confluence lets both of them read the personal pages.
    for (const role of ['member', 'restricted'])
      for (const personal of [source, kept])
        expect((await copies.calls[role](`/wiki/api/v2/pages/${personal.id}`)).status).toBe(200);

    await copies.restrictToAdmin(source.id);
    await copies.restrictToAdmin(kept.id);
    for (const role of ['member', 'restricted']) {
      // Confluence itself now refuses both personal pages to them, and still shows them the copy
      // outside the personal space.
      for (const hidden of [source, kept]) {
        const read = await copies.calls[role](`/wiki/api/v2/pages/${hidden.id}`);
        expect([403, 404]).toContain(read.status);
      }
      expect((await copies.calls[role](`/wiki/api/v2/pages/${shared.id}`)).status).toBe(200);
      // The shared copy's popup says nothing about its personal source.
      const answer = await bylineHistory(pages[role], A.key, shared.id);
      expect(answer).toEqual({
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
      await expect(pages[role].getByText('No copies recorded for this page yet.')).toBeVisible();
      await expect(pages[role].getByText(source.title)).toHaveCount(0);
      // Asking directly for either personal page's history is refused.
      for (const hidden of [source, kept])
        expect(await historyOf(pages[role], A.key, shared.id, hidden.id)).toEqual(refusal);
    }

    // The administrator, who can still view them, still sees the whole history.
    const all = await historyWhen(page, P.key, source.id, (h) =>
      expect(ids(h.copies)).toEqual([shared.id, kept.id]),
    );
    expect(all.copies.map((c) => c.space)).toEqual([names.A, names.P]);
    await historyWhen(page, A.key, shared.id, (h) =>
      expect(ref(h.copiedFrom?.page)).toEqual(titled(source)),
    );
  });
});
