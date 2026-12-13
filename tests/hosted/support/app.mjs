// Page Copy History's surface in Confluence, driven as a person would, and the app's resolver answers
// observed on the wire. A resolver answer is what the app shows; the journeys still prove every
// Confluence fact with their own independent reads.
import {
  expect,
  confluenceTarget,
  installation,
  pagePath,
} from '@srcplugins/atlassian-forge-test-framework/confluence';

const app = 'page-copy-history';

// The Forge invocation request for one resolver function of this installation, or null.
function invocation(request) {
  try {
    const input = request.postDataJSON()?.variables?.input;
    const t = installation(app);
    if (
      typeof input?.payload?.call?.functionKey !== 'string' ||
      input.payload.context?.environmentId !== t.environmentId ||
      !String(input.extensionId ?? '').includes(t.appId)
    )
      return null;
    return input;
  } catch {
    return null;
  }
}

/**
 * Runs `exercise` and returns the envelope (`{ ok, value }` or `{ ok, error }`) of the first
 * `action` resolver answer it causes, successful or not.
 */
async function answer(page, action, exercise, { timeout = 45_000 } = {}) {
  /** @type {any} The envelope, set by the response predicate. */
  let result;
  const response = page.waitForResponse(
    async (candidate) => {
      if (invocation(candidate.request())?.payload.call.functionKey !== action) return false;
      try {
        const body = (await candidate.json())?.data?.invokeExtension?.response?.body;
        if (typeof body?.ok !== 'boolean') return false;
        result = body;
        return true;
      } catch {
        return false;
      }
    },
    { timeout },
  );
  await Promise.all([response, exercise()]);
  return result;
}

/**
 * Sends the page's next `history` request for `pageId` instead of the page it asked for: the same
 * signed-in call a direct request for that page's history would make. Returns a function that
 * stops rewriting.
 */
export async function redirectHistory(page, pageId) {
  const handler = async (route) => {
    const request = route.request();
    if (invocation(request)?.payload.call.functionKey !== 'history') return route.fallback();
    const data = request.postDataJSON();
    data.variables.input.payload.call.payload = {
      ...data.variables.input.payload.call.payload,
      pageId,
    };
    await route.continue({ postData: JSON.stringify(data) });
  };
  await page.route('**/gateway/api/graphql**', handler);
  return () => page.unroute('**/gateway/api/graphql**', handler);
}

/** The page in Confluence, then its Copy history byline item. Resolves with the answer. */
export async function bylineHistory(page, spaceKey, pageId) {
  await page.goto(`${confluenceTarget().site}${pagePath(spaceKey, pageId)}`, {
    waitUntil: 'domcontentloaded',
  });
  // This installation's item only: Confluence shows one per installed environment, and names every
  // one but production's with its environment ("Copy history (Development)").
  const name =
    installation(app).environment === 'production' ? 'Copy history' : 'Copy history (Development)';
  const item = page.getByRole('button', { name, exact: true });
  return answer(page, 'history', () => item.click({ timeout: 45_000 }));
}

/** The popup's copies table, or its copies of copies table, by its caption. */
export const copiesTable = (page, caption) => page.getByRole('table', { name: caption });

/**
 * Waits until the page's byline history passes `check(value)`, reopening it between attempts:
 * Confluence delivers copy events a few seconds after the copy. Resolves with that history.
 */
export async function historyWhen(page, spaceKey, pageId, check, { timeout = 120_000 } = {}) {
  /** @type {any} The last observed history, set inside the retried check. */
  let history;
  await expect(async () => {
    const result = await bylineHistory(page, spaceKey, pageId);
    if (!result?.ok) throw Error(`Resolver history failed: ${result?.error ?? 'no answer'}`);
    history = result.value;
    check(history);
  }).toPass({ timeout, intervals: [3000, 5000, 10_000] });
  return history;
}
