import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  buttons,
  click,
  close,
  count,
  links,
  lozenges,
  messages,
  open,
  settle,
  tables,
  text,
} from './support/popup.mjs';

afterEach(close);

const base = 'https://example.atlassian.net/wiki';
const page = (id, title = `Page ${id}`) => ({ id, title, url: `${base}/pages/${id}` });
const at = (minute) => `2026-11-21T10:${String(minute).padStart(2, '0')}:00.000Z`;
const empty = {
  copiedFrom: null,
  original: null,
  copies: [],
  copiesOfCopies: [],
  older: false,
  truncated: false,
};
const answer = (value) => () => ({ ok: true, value: { ...empty, ...value } });

test('a page with nothing recorded says so, reading its history once', async () => {
  await open({ history: answer({}) });
  assert.equal(text(), 'No copies recorded for this page yet.');
  assert.equal(count('history'), 1);
});

test('the popup shows a spinner until the history arrives', async () => {
  let reply;
  await open({ history: () => new Promise((r) => (reply = r)) });
  assert.equal(text(), '');
  assert.deepEqual(tables(), []);
  reply(answer({})());
  await settle();
  assert.equal(text(), 'No copies recorded for this page yet.');
});

test('a copy shows where it came from, who copied it and when, and the original', async () => {
  await open({
    history: answer({
      copiedFrom: {
        page: page('2001', 'Runbook'),
        at: at(5),
        actor: 'admin-1',
        sourceUpdated: true,
      },
      original: page('1001', 'Runbook template'),
    }),
  });
  assert.equal(
    text(),
    'Copied fromRunbookSource updated since copyCopied byadmin-1Nov 21, 2026, 10:05 AM' +
      'OriginalRunbook template',
  );
  assert.deepEqual(lozenges(), ['Source updated since copy']);
  assert.deepEqual(links(), [
    ['Runbook', `${base}/pages/2001`],
    ['Runbook template', `${base}/pages/1001`],
  ]);
  assert.deepEqual(tables(), []);
});

test('an unchanged source shows no lozenge, an unknown copier shows as Unknown, no link without an address', async () => {
  await open({
    history: answer({
      copiedFrom: {
        page: { id: '2001', title: 'Runbook', url: null },
        at: at(5),
        actor: null,
        sourceUpdated: false,
      },
    }),
  });
  assert.equal(text(), 'Copied fromRunbookCopied byUnknownNov 21, 2026, 10:05 AM');
  assert.deepEqual(lozenges(), []);
  assert.deepEqual(links(), []);
});

test('copies and copies of copies are two tables, in the order the app sends them', async () => {
  await open({
    history: answer({
      copies: [
        { page: page('2002'), space: 'Operations', at: at(2), actor: 'member-1' },
        { page: page('2001'), space: 'Engineering', at: at(1), actor: null },
      ],
      copiesOfCopies: [{ page: page('3001'), from: page('2001'), at: at(3), actor: 'admin-1' }],
    }),
  });
  // One cell a row, so the title has the popup's whole width: the title on its own line, then
  // where the copy is (or what it was copied from), then who copied it and when.
  assert.deepEqual(tables(), [
    {
      caption: 'Copies (2)',
      rows: [
        [['Page 2002', 'In Operations', 'Copied bymember-1Nov 21, 2026, 10:02 AM']],
        [['Page 2001', 'In Engineering', 'Copied byUnknownNov 21, 2026, 10:01 AM']],
      ],
    },
    {
      caption: 'Copies of copies (1)',
      rows: [[['Page 3001', 'Copied fromPage 2001', 'Copied byadmin-1Nov 21, 2026, 10:03 AM']]],
    },
  ]);
  // No "Copied from" line on a page that isn't itself a copy: the popup opens on the first table.
  assert.equal(text().startsWith('Page 2002'), true);
});

test('trimmed and truncated histories say so', async () => {
  const copies = [{ page: page('2001'), space: 'Engineering', at: at(1), actor: null }];
  await open({ history: answer({ copies, older: true }) });
  assert.equal(text().startsWith("The latest 100 copies. Older ones aren't kept."), true);
  assert.equal(text().includes('Showing the first 250 copies.'), false);
  await open({ history: answer({ copies, truncated: true }) });
  assert.equal(text().startsWith('Showing the first 250 copies.'), true);
  assert.equal(text().includes('Older ones'), false);
});

test('a refusal or an outage shows its message with Try again, which reads again', async () => {
  let reads = 0;
  const refused =
    "This page isn't available to you. It may be restricted, in the trash or deleted.";
  await open({
    history: () => {
      reads++;
      if (reads === 1) return { ok: false, error: refused };
      if (reads === 2) return Promise.reject(Error('PRIVATE network'));
      return answer({})();
    },
  });
  assert.deepEqual(messages(), [['error', "Copy history couldn't be loaded."]]);
  assert.equal(text().includes(refused), true);
  assert.equal(buttons('Try again')[0].props.autoFocus, true);
  await click('Try again');
  assert.equal(text().includes('Connection failed. Try again.'), true);
  assert.equal(text().includes('PRIVATE'), false);
  await click('Try again');
  assert.equal(count('history'), 3);
  assert.equal(text(), 'No copies recorded for this page yet.');
});

test('a page not yet published is a warning, not a failure, with nothing to try again', async () => {
  await open({ history: () => ({ ok: true, value: { unpublished: true } }) });
  assert.deepEqual(messages(), [['warning', "Copy history couldn't be loaded."]]);
  assert.equal(text(), 'Copy history works on published pages only.');
  assert.deepEqual(buttons('Try again'), []);
  // Only that exact answer: anything more is malformed, so a failure.
  await open({ history: () => ({ ok: true, value: { unpublished: true, copies: [] } }) });
  assert.deepEqual(messages(), [['error', "Copy history couldn't be loaded."]]);
});

test('Try again keeps its place and shows it is working until the read settles', async () => {
  let reply;
  let reads = 0;
  await open({
    history: () => {
      reads++;
      if (reads === 1)
        return { ok: false, error: 'Confluence is busy (HTTP 429). Try again in a minute.' };
      return new Promise((r) => (reply = r));
    },
  });
  await click('Try again');
  // The pressed button stays, so keyboard focus stays on it.
  const [button] = buttons('Try again');
  assert.equal(button?.props.isLoading, true);
  assert.equal(button.props.autoFocus, true);
  reply(answer({})());
  await settle();
  assert.equal(text(), 'No copies recorded for this page yet.');
});

test('a bad language or time zone drops only itself', async () => {
  const copiedFrom = { page: page('2001'), at: at(5), actor: null, sourceUpdated: false };
  await open({ history: answer({ copiedFrom }) }, undefined, {
    locale: 'de_DE',
    timezone: 'Not/AZone',
  });
  // The language stays: a German date, in the browser's zone.
  assert.match(text(), /21\.11\.2026, \d{2}:05/);
  // And a bad language keeps the time zone.
  await open({ history: answer({ copiedFrom }) }, undefined, {
    locale: 'not a language!',
    timezone: 'Asia/Kolkata',
  });
  assert.match(text(), /3:35/);
});

test('a malformed answer is a failure, never a partial history', async () => {
  await open({ history: () => ({ ok: true, value: { ...empty, copies: [{ page: 'x' }] } }) });
  assert.deepEqual(messages(), [['error', "Copy history couldn't be loaded."]]);
  assert.deepEqual(tables(), []);
  // The app answered, so it isn't a lost connection.
  assert.equal(text().includes('The app returned unreadable data. Try again.'), true);
  assert.equal(text().includes('Connection failed'), false);
});

test('a live doc, a blog post or a missing page reads nothing', async () => {
  for (const content of [
    { id: '1001', type: 'page', subtype: 'live' },
    { id: '1001', type: 'blogpost' },
    { type: 'page' },
    {},
  ]) {
    await open({ history: answer({}) }, { content });
    assert.equal(text(), 'Copy history records pages only.');
    assert.equal(count('history'), 0);
  }
});

test('the popup asks for the page in its byline context', async () => {
  let asked;
  await open(
    {
      history: (payload) => {
        asked = payload;
        return answer({})();
      },
    },
    { content: { id: '4242', type: 'page' } },
  );
  assert.deepEqual(asked, { pageId: '4242' });
});
