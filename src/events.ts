import { InvocationError, InvocationErrorCode } from '@forge/events';
import { createStore, StorageUnavailable, type PrivacyDeps, type StoreDeps } from './integration';
import { createPrivacyReport } from './privacy';
import { createRecording } from './service';
import { isRecord } from './shared/response.mjs';

// Forge retries an event only when the handler returns this; a thrown error drops the event. It
// allows four retries, each at most 900 s later, so the waits grow to ride out a longer outage.
const retryAfterSeconds = [60, 180, 600, 900] as const;

/** The wait before the next delivery: retries already made are in the event's `retryContext`. */
function retries(event: unknown) {
  const context = isRecord(event) && isRecord(event.retryContext) ? event.retryContext : {};
  return Number.isInteger(context.retryCount) ? Math.max(context.retryCount as number, 0) : 0;
}
const retryAfter = (count: number) =>
  retryAfterSeconds[Math.min(count, retryAfterSeconds.length - 1)] ?? 900;

/**
 * Trigger for Confluence's page copied event. Reads nothing from Confluence. Recording is
 * idempotent (keyed by the copy's page ID), so after a storage failure Forge may deliver the event
 * again. The event's context token is a credential: only the fields a copy needs are read.
 */
export function createCopyEventHandler(deps: StoreDeps) {
  const { record } = createRecording(createStore(deps));
  return async (event: unknown) => {
    try {
      await record(event);
    } catch (error) {
      if (!(error instanceof StorageUnavailable)) throw error;
      const count = retries(event);
      // Forge delivers no retry past the fourth: say so, with nothing about the copy.
      if (count >= retryAfterSeconds.length)
        // eslint-disable-next-line no-console -- a fixed line with no IDs; the shared logger has only the resolver's category
        console.error(JSON.stringify({ event: 'copy_event_dropped', category: 'storage' }));
      return new InvocationError({
        retryAfter: retryAfter(count),
        retryReason: InvocationErrorCode.FUNCTION_RETRY_REQUEST,
        retryData: {},
      });
    }
  };
}

/**
 * Weekly scheduled trigger: Atlassian's personal data report. It runs with or without a license,
 * and what didn't finish waits for next week.
 */
export function createPrivacyReportHandler(deps: StoreDeps & PrivacyDeps) {
  const report = createPrivacyReport({
    store: createStore(deps),
    privacy: deps.privacy,
    ...(deps.wait ? { wait: deps.wait } : {}),
    ...(deps.now ? { now: deps.now } : {}),
  });
  return async () => {
    await report();
  };
}
