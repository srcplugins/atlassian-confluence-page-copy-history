// Shared srcplugins file, synchronized across repositories.
// @ts-check
// Confluence reads use the invoking user; event payloads never establish viewer access. Where a
// plugin has a space page, its trusted space context is in confluence-space.mjs.
import { logOperational } from './logging.mjs';

export class UserError extends Error {}
/**
 * Confluence refused the request (401, 403 or 404: it answers 404 for content the user can't
 * see). Only this means "no access"; any other failure (throttling, an outage, a dropped
 * connection) says nothing about access, so a caller checking access reports it as a failure.
 */
export class RefusedError extends UserError {}

/**
 * The error for a non-2xx Confluence response, read or write, with its user message. A refusal is
 * about access and never worth retrying; throttling and outages are. A 429 also logs the fixed
 * `confluence_throttled` line, so the vendor sees the quota run out.
 * @param {number} status
 * @param {string | null | undefined} retryAfter the response's Retry-After header
 */
export function confluenceFailure(status, retryAfter) {
  if (status === 429) logOperational('confluence_throttled', {});
  const message = failureMessage(status, retryAfter);
  return [401, 403, 404].includes(status) ? new RefusedError(message) : new UserError(message);
}

/**
 * @param {number} status
 * @param {string | null | undefined} retryAfter
 */
function failureMessage(status, retryAfter) {
  if ([401, 403, 404].includes(status))
    return `Confluence refused the request (HTTP ${status}). Check your Confluence access.`;
  if (status === 429) {
    // Only Confluence's own Retry-After (whole seconds) names a wait: the app's quota can reset
    // hourly, so no default time is promised.
    const seconds = /^\d{1,6}$/.test(retryAfter ?? '') ? Number(retryAfter) : null;
    if (seconds === null) return 'Confluence is busy (HTTP 429). Try again later.';
    const minutes = Math.max(1, Math.ceil(seconds / 60));
    return `Confluence is busy (HTTP 429). Try again in ${minutes === 1 ? '1 minute' : `${minutes} minutes`}.`;
  }
  if (status >= 500) return `Confluence is unavailable (HTTP ${status}). Try again later.`;
  return `Confluence request failed (HTTP ${status}).`;
}

/**
 * GET only, with no implicit retries. Never treats denied or malformed data as empty. Forge's
 * missing-access error (`NEEDS_AUTHENTICATION_ERR`) passes through unchanged so Forge can prompt.
 * @param {Pick<import('@forge/api').FetchAPI, 'asUser'>} api
 */
export function confluenceReader(api) {
  /** @param {import('@forge/api').Route} path */
  return async (path) => {
    let response;
    try {
      response = await api
        .asUser()
        .requestConfluence(path, { method: 'GET', headers: { Accept: 'application/json' } });
    } catch (error) {
      if (error instanceof Error && error.name === 'NEEDS_AUTHENTICATION_ERR') throw error;
      throw new UserError('Confluence connection failed. Try again.');
    }
    if (!response.ok)
      throw confluenceFailure(response.status, response.headers?.get?.('Retry-After'));
    try {
      return await response.json();
    } catch {
      throw new UserError('Confluence returned unreadable data.');
    }
  };
}
