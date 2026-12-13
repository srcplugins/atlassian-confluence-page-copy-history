// The Playwright fixture for Page Copy History's journeys. `copies` opens a journaled copy run
// (support/copies.mjs) and always cleans it up, also when an assertion failed.
//
// The test's own `page` and `confluence` act as the administrator (the API account);
// `pages.member` and `pages.restricted` are the member's and the restricted user's saved sessions
// as browser pages, and `copies.calls` holds all three as REST calls.
import {
  test as base,
  expect,
  confluenceCall,
  confluenceTarget,
} from '@srcplugins/atlassian-forge-test-framework/confluence';
import { copyRun } from './copies.mjs';

const profiles = ['member', 'restricted'];

export const test = base.extend({
  // Whether the run also writes to the administrator's personal space (space P).
  personalSpace: [false, { option: true }],
  sessions: async ({ browser }, use) => {
    const contexts = {};
    try {
      for (const profile of profiles)
        contexts[profile] = await browser.newContext({
          storageState: `${confluenceTarget().authDirectory}/${profile}.json`,
          viewport: { width: 1440, height: 1100 },
        });
      await use(contexts);
    } finally {
      for (const context of Object.values(contexts)) await context.close();
    }
  },
  pages: async ({ sessions }, use) => {
    const pages = {};
    for (const profile of profiles) {
      pages[profile] = await sessions[profile].newPage();
      pages[profile].setDefaultTimeout(15_000);
    }
    await use(pages);
  },
  copies: async ({ confluence, sessions, page, personalSpace }, use, info) => {
    const copies = await copyRun({
      admin: confluence,
      member: confluenceCall(sessions.member.request),
      restricted: confluenceCall(sessions.restricted.request),
      personal: personalSpace,
    });
    const started = Date.now();
    try {
      await use(copies);
    } finally {
      copies.run.state.title = info.title;
      copies.run.state.exerciseMs = Date.now() - started;
      copies.run.state.testStatus = info.status;
      copies.run.persist();
      if (info.status !== info.expectedStatus)
        await page
          .screenshot({ path: `${confluenceTarget().runs}/${copies.run.state.runId}-failure.png` })
          .catch(() => {});
      await copies.cleanup();
    }
  },
});
export { expect };
