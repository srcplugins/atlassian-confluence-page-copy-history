import type { FetchAPI } from '@forge/api';
import type { kvs as forgeKvs, Sort as ForgeSort } from '@forge/kvs';
import type { privacy as forgePrivacy } from '@forge/api';
import { RefusedError, UserError, confluenceReader } from './shared/confluence.mjs';
import { isRecord } from './shared/response.mjs';
import { isAccountId, isId, type Account, type PageCopy } from './copies';
import { isPageUrl } from './links';

export interface ConfluenceDeps {
  api: Pick<FetchAPI, 'asUser'>;
  route: typeof import('@forge/api').route;
}

export interface StoreDeps {
  kvs: Pick<typeof forgeKvs, 'entity'>;
  Sort: typeof ForgeSort;
}

export interface PrivacyDeps {
  privacy: Pick<typeof forgePrivacy, 'reportPersonalData'>;
  /** Waits before a throttled report request is sent again, and before a closed account goes. */
  wait?: (ms: number) => Promise<void>;
  /** The clock the run's time limit is measured with, in milliseconds; `Date.now` by default. */
  now?: () => number;
}

/** A page as the viewer can read it now. */
export interface VisiblePage {
  id: string;
  title: string;
  spaceId: string;
  /** When the page's current version was made. */
  updated: string;
  /** When the page was made (a Make-a-copy copy: when its draft was), or null if Confluence didn't say. */
  created: string | null;
  /** The page's address in Confluence, or null when Confluence gave none the app accepts. */
  url: string | null;
}

/** A space as the viewer can read it now. */
export interface VisibleSpace {
  id: string;
  name: string;
}

// The v2 list reads return up to 250 results; `limit` defaults to 25, so it is always sent.
export const batch = 250;
const unreadable = () => new UserError('Confluence returned unreadable data.');
// The page statuses the app shows; the page list returns only these by default.
const shownStatuses = new Set(['current', 'archived']);
const isTime = (value: unknown): value is string =>
  typeof value === 'string' && value.length <= 40 && Number.isFinite(Date.parse(value));
// A space ID: REST v2 sends a decimal string, some reads a number.
const spaceIdOf = (value: unknown) =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0
    ? String(value)
    : isId(value)
      ? value
      : undefined;
// Confluence's own site address for the read, and a page path under it: anything else gives no link.
const isBase = (value: unknown): value is string =>
  typeof value === 'string' && /^https:\/\/[a-z0-9.-]+\.[a-z]{2,}(?::\d+)?\/wiki$/i.test(value);
const isPath = (value: unknown): value is string =>
  typeof value === 'string' && /^\/[^\s/\\][^\s\\]*$/.test(value) && !value.startsWith('//');

/** A list read's results; a next link means Confluence left some out, so it is unreadable. */
function results(body: unknown) {
  if (!isRecord(body) || !Array.isArray(body.results)) throw unreadable();
  if (isRecord(body._links) && body._links.next) throw unreadable();
  return { values: body.results as unknown[], links: isRecord(body._links) ? body._links : {} };
}

// Tests substitute the SDK below this boundary, so these exact requests are verified.
export function createConfluence({ api, route }: ConfluenceDeps) {
  const read = confluenceReader(api);
  return {
    /**
     * The pages among `ids` (at most 250) the viewer can read now, current or archived, by ID:
     * restricted, trashed and deleted pages are absent. One request; a malformed entry or a next
     * link fails the read, never shortens it.
     */
    async pages(ids: string[]): Promise<Map<string, VisiblePage>> {
      if (!ids.length) return new Map();
      if (ids.length > batch || !ids.every(isId)) throw Error('Page IDs out of range');
      const { values, links } = results(
        await read(route`/wiki/api/v2/pages?id=${ids.join(',')}&limit=${batch}`),
      );
      const base = isBase(links.base) ? links.base : undefined;
      const found = new Map<string, VisiblePage>();
      for (const value of values) {
        const spaceId = isRecord(value) ? spaceIdOf(value.spaceId) : undefined;
        if (
          !isRecord(value) ||
          !isId(value.id) ||
          typeof value.title !== 'string' ||
          value.title.length > 1000 ||
          typeof value.status !== 'string' ||
          !spaceId ||
          !isRecord(value.version) ||
          !isTime(value.version.createdAt)
        )
          throw unreadable();
        if (!shownStatuses.has(value.status) || !ids.includes(value.id)) continue;
        const webui = isRecord(value._links) ? value._links.webui : undefined;
        const url = base && isPath(webui) ? `${base}${webui}` : null;
        found.set(value.id, {
          id: value.id,
          title: value.title,
          spaceId,
          updated: new Date(Date.parse(value.version.createdAt)).toISOString(),
          created: isTime(value.createdAt)
            ? new Date(Date.parse(value.createdAt)).toISOString()
            : null,
          url: isPageUrl(url) ? url : null,
        });
      }
      return found;
    },
    /**
     * Whether `id` is a page never published, read as the viewer: Confluence answers its own
     * page read with status `draft` only for that (measured, spec), and a page the viewer can't
     * see with 404. A refusal counts as no, so the caller's own refusal stands; a failed read
     * (throttled, an outage, a lost or garbled answer) says nothing about access, so it throws.
     */
    async unpublished(id: string): Promise<boolean> {
      if (!isId(id)) throw Error('Page ID out of range');
      try {
        const value = await read(route`/wiki/api/v2/pages/${id}`);
        return isRecord(value) && value.id === id && value.status === 'draft';
      } catch (error) {
        if (error instanceof RefusedError) return false;
        throw error;
      }
    },
    /** The spaces among `ids` (at most 250) the viewer can read now, by ID. One request. */
    async spaces(ids: string[]): Promise<Map<string, VisibleSpace>> {
      if (!ids.length) return new Map();
      if (ids.length > batch || !ids.every(isId)) throw Error('Space IDs out of range');
      const { values } = results(
        await read(route`/wiki/api/v2/spaces?ids=${ids.join(',')}&limit=${batch}`),
      );
      const found = new Map<string, VisibleSpace>();
      for (const value of values) {
        const id = isRecord(value) ? spaceIdOf(value.id) : undefined;
        if (!isRecord(value) || !id || typeof value.name !== 'string' || value.name.length > 1000)
          throw unreadable();
        found.set(id, { id, name: value.name });
      }
      return found;
    },
  };
}

/** App storage failed; the trigger asks Forge to deliver the event again. */
export class StorageUnavailable extends UserError {
  constructor() {
    super('App storage is unavailable. Try again shortly.');
  }
}

async function stored<T>(operation: () => Promise<T>) {
  try {
    return await operation();
  } catch {
    throw new StorageUnavailable();
  }
}

// Custom Entity Store returns at most 100 entities per query, and a cursor must be reused with the
// query's original parameters, so every query asks for a full page.
const queryPage = 100;

export function createStore({ kvs, Sort }: StoreDeps) {
  const entity = () => kvs.entity<PageCopy>('page-copy');
  const accounts = () => kvs.entity<Account>('account');
  /** One store page of a partition of entity `page-copy`'s indexes (manifest.yml), newest first. */
  async function query(index: 'by-source' | 'by-actor', partition: string, cursor?: string) {
    let builder = entity()
      .query()
      .index(index, { partition: [partition] })
      .sort(Sort.DESC)
      .limit(queryPage);
    if (cursor) builder = builder.cursor(cursor);
    const page = await stored(() => builder.getMany());
    return {
      copies: page.results.map((r) => r.value),
      keys: page.results.map((r) => r.key),
      cursor: page.nextCursor,
    };
  }
  return {
    /**
     * Writes one copy under its copy ID; a repeat delivery overwrites itself. Its actor is added
     * to the accounts reported to Atlassian first, so no stored account ID goes unreported, and
     * an actor whose account is being erased is left out.
     */
    async put(copy: PageCopy) {
      const { actor, ...rest } = copy;
      if (actor) {
        const account = await stored(() => accounts().get(actor));
        if (account?.closed) return stored(() => entity().set(copy.copyId, rest));
        if (!account)
          await stored(() =>
            accounts().set(actor, { accountId: actor, since: new Date().toISOString() }),
          );
      }
      await stored(() => entity().set(copy.copyId, copy));
    },
    /** The recorded copy that made this page, if any. */
    get: (copyId: string) => stored(() => entity().get(copyId)),
    remove: (copyId: string) => stored(() => entity().delete(copyId)),
    /** Up to `limit` of a source's recorded copies, newest first. */
    async copiesOf(sourceId: string, limit: number) {
      const copies: PageCopy[] = [];
      let cursor: string | undefined;
      do {
        const page = await query('by-source', sourceId, cursor);
        copies.push(...page.copies);
        cursor = page.cursor;
      } while (cursor && copies.length < limit);
      return copies.slice(0, limit);
    },
    /** One store page of the stored accounts, oldest first. */
    async accounts(cursor?: string) {
      let builder = accounts().query().index('by-since').sort(Sort.ASC).limit(queryPage);
      if (cursor) builder = builder.cursor(cursor);
      const page = await stored(() => builder.getMany());
      return {
        accounts: page.results.map((r) => r.value).filter((a) => isAccountId(a.accountId)),
        cursor: page.nextCursor,
      };
    },
    /** Marks an account Atlassian reported closed, so copies recorded from now on leave it out. */
    close: (account: Account) =>
      stored(() => accounts().set(account.accountId, { ...account, closed: true })),
    /** Deletes a closed account's own record, once no copy names it. */
    forget: (accountId: string) => stored(() => accounts().delete(accountId)),
    /**
     * Removes a closed account's ID from the copies that name it, one store page per call of the
     * function returned: `done` when the index lists no copy naming it, `more` after a page,
     * `stalled` when the index lists only copies already rewritten. Its copies stay, by an
     * unknown actor. Each copy is reread before it is rewritten, so one removed or changed
     * meanwhile is left alone, and rewritten once: the index can still list a rewritten copy for a
     * while.
     */
    eraser(accountId: string) {
      const rewritten = new Set<string>();
      return async (): Promise<'done' | 'more' | 'stalled'> => {
        const { keys } = await query('by-actor', accountId);
        if (!keys.length) return 'done';
        const fresh = keys.filter((key) => !rewritten.has(key));
        if (!fresh.length) return 'stalled';
        for (const key of fresh) {
          const copy = await stored(() => entity().get(key));
          if (copy?.actor === accountId) {
            delete copy.actor;
            await stored(() => entity().set(key, copy));
          }
          // Only once done, so a failed rewrite is tried again by the next pass.
          rewritten.add(key);
        }
        return 'more';
      };
    },
  };
}

export type Confluence = ReturnType<typeof createConfluence>;
export type Store = ReturnType<typeof createStore>;
