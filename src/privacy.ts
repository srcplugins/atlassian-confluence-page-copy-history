// Atlassian's personal data reporting: the app stores the account ID of each copy's actor, so
// each week it reports those IDs and erases the ones Atlassian says are closed. Each part fails
// alone: a refused request or one account's erasure doesn't stop the rest, and whatever didn't
// finish is reported and erased again next week. Forge doesn't retry a failed scheduled run, so
// the run fails at the end, with counts only, to show in the app's invocation errors.
//
// Erasure has two passes. A closed account is marked first, so a copy recorded from then on
// leaves it out, and its copies are rewritten. A copy event that read the account just before the
// mark can still write its actor, but only within its own invocation's time (Forge's default
// timeout, at most 55 s); so the account's record is deleted only in a second pass, at least two
// minutes after the mark, once the index lists no copy naming it. Work is limited by the run's time, not by a count, so a large account goes as far as
// the 900 s allow and a marked account left over is erased first next week, without reporting.
import type { PrivacyDeps, Store } from './integration';
import type { Account } from './copies';
import { isRecord } from './shared/response.mjs';

// The reporting API takes at most 90 accounts a request; one at a time keeps within its rate.
const perRequest = 90;
// A throttled request waits as asked, within these bounds, and is sent once more; the run waits
// at most a minute in all, well inside its 900 s.
const defaultWaitMs = 10_000;
const maxWaitMs = 30_000;
const runWaitMs = 60_000;
// After a mark, how long before the account's record may go: longer than a copy event can run
// (`copy-event` keeps Forge's default timeout; tests/boundary.test.mjs checks it).
const settleMs = 120_000;
// From the run's start: no first-pass store page is begun after this, nor any after the second.
// A store page takes up to about 20 s, so the run ends well inside its 900 s.
const firstPassMs = 600_000;
const secondPassMs = 800_000;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** The status and Retry-After of a refused request: the SDK rejects with the raw response. */
function refusal(error: unknown) {
  const status = isRecord(error) && typeof error.status === 'number' ? error.status : undefined;
  const headers = isRecord(error) && isRecord(error.headers) ? error.headers : undefined;
  const header = typeof headers?.get === 'function' ? headers.get('retry-after') : undefined;
  const seconds = typeof header === 'string' && /^\d+$/.test(header) ? Number(header) : undefined;
  return {
    status,
    waitMs: seconds === undefined ? defaultWaitMs : Math.min(seconds * 1000, maxWaitMs),
  };
}

export function createPrivacyReport({
  store,
  privacy,
  wait = sleep,
  now = Date.now,
}: { store: Store } & PrivacyDeps) {
  return async () => {
    const start = now();
    const before = (ms: number) => () => now() - start < ms;
    // Accounts to erase: closed in this run's answers, or marked closed by an earlier run.
    const closed: Account[] = [];
    let total = 0;
    let unreported = 0;
    let waited = 0;
    let unread = false;

    /** Reports `accounts` (at most 90), once more after a throttle, in halves after a 400. */
    async function report(accounts: Account[], resent = false): Promise<void> {
      const reported = new Map(accounts.map((a) => [a.accountId, a]));
      try {
        const updates = await privacy.reportPersonalData(
          accounts.map(({ accountId, since }) => ({ accountId, updatedAt: since })),
        );
        // `updated` asks for a fresh copy of personal data the app doesn't keep: only the ID.
        for (const update of updates ?? []) {
          const account = reported.get(update.accountId);
          if (update.status === 'closed' && account) closed.push(account);
        }
      } catch (error) {
        const { status, waitMs } = refusal(error);
        if (status === 429 && !resent && waited + waitMs <= runWaitMs) {
          waited += waitMs;
          await wait(waitMs);
          return report(accounts, true);
        }
        // A request refused as malformed: one account can cause it, so the rest go in halves.
        if (status === 400 && accounts.length > 1) {
          const half = Math.ceil(accounts.length / 2);
          await report(accounts.slice(0, half), resent);
          return report(accounts.slice(half), resent);
        }
        unreported += accounts.length;
      }
    }

    let pending: Account[] = [];
    let cursor: string | undefined;
    do {
      let page;
      try {
        page = await store.accounts(cursor);
      } catch {
        unread = true;
        break;
      }
      // A marked account is known closed: it goes straight to erasure.
      for (const account of page.accounts)
        if (account.closed) closed.push(account);
        else {
          pending.push(account);
          total++;
        }
      cursor = page.cursor;
      // Full requests across store pages.
      while (pending.length >= perRequest) {
        await report(pending.slice(0, perRequest));
        pending = pending.slice(perRequest);
      }
    } while (cursor);
    // What is left, also when the accounts couldn't all be read.
    if (pending.length) await report(pending);
    // Erased after the report, so removing accounts doesn't disturb its cursor. First pass: mark,
    // then rewrite copies; an account whose mark failed stays as it was for next week.
    const marked: Account[] = [];
    let markedAt: number | undefined;
    for (const account of closed) {
      if (!before(firstPassMs)()) break;
      try {
        if (!account.closed) {
          await store.close(account);
          markedAt = now();
        }
        marked.push(account);
      } catch {
        // Counted below.
      }
    }
    const erasures = marked.map(({ accountId }) => ({
      accountId,
      step: store.eraser(accountId),
      state: 'more' as 'done' | 'more' | 'stalled' | 'failed',
    }));
    let erased = 0;
    /**
     * A store page of each account in turn, so a large one doesn't hold up the rest. In the
     * second pass an account the index lists no copy for loses its record at once, inside the
     * pass's time.
     */
    async function pass(untilMs: number, last: boolean) {
      for (const erasure of erasures) erasure.state = 'more';
      let active = erasures;
      while (active.length) {
        for (const erasure of active) {
          if (!before(untilMs)()) return;
          try {
            erasure.state = await erasure.step();
            if (last && erasure.state === 'done') {
              await store.forget(erasure.accountId);
              erased++;
            }
          } catch {
            erasure.state = 'failed';
          }
        }
        active = active.filter((e) => e.state === 'more');
      }
    }
    await pass(firstPassMs, false);
    // Second pass, once no copy event that read an account before its mark can still write: what
    // the first pass left, and a check that the index lists no copy before the record goes.
    if (erasures.length) {
      // Accounts marked by an earlier run need no wait.
      const settled = markedAt === undefined ? 0 : markedAt + settleMs - now();
      if (settled > 0) await wait(settled);
      await pass(secondPassMs, true);
    }
    const unerased = closed.length - erased;
    const problems = [
      unread && 'the stored accounts could not all be read',
      unreported && `${unreported} of ${total} accounts could not be reported`,
      unerased && `${unerased} of ${closed.length} closed accounts not yet erased`,
    ].filter(Boolean);
    if (problems.length)
      throw new Error(`Personal data report: ${problems.join('; ')}. Next week's run continues.`);
  };
}
