// Inputs for the shared needs-consent contract (tests/consent.test.mjs): what reaches each host
// request. History reads the page and its recorded sources as the viewer, then its recorded
// copies, then their spaces; a page the first read leaves out is read once more to tell a draft
// from a refusal.
const pageId = '1001';
const copyId = '2001';
const page = (id, title) => ({
  id,
  title,
  status: 'current',
  spaceId: '9',
  version: { createdAt: '2026-11-01T00:00:00.000Z' },
});
const list = (...results) => ({ body: { results, _links: {} } });

export const context = { accountId: 'consent-user' };
export const resolvers = {
  history: [
    {
      payload: { pageId },
      storage: [
        {
          entityName: 'page-copy',
          key: copyId,
          value: { copyId, sourceId: pageId, at: '2026-11-02T00:00:00.000Z', actor: 'account-1' },
        },
      ],
      answers: [list(page(pageId, 'Runbook')), list(page(copyId, 'Runbook copy'))],
    },
    { payload: { pageId }, answers: [list()] },
  ],
};
export const exempt = {
  copyEvent: 'page copied trigger: records the copy in app storage only',
  privacyReport: 'scheduled personal data report: app storage and the privacy API, as the app',
};
