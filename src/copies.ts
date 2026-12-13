// What a copy event becomes in storage, and the checks every ID passes first.
import { isRecord } from './shared/response.mjs';

/**
 * One recorded page copy, stored in Custom Entity Store entity `page-copy` under the copy's page
 * ID, so a repeated delivery of the same copy overwrites itself.
 */
export interface PageCopy {
  copyId: string;
  /** The page the copy was made from: always the immediate source. */
  sourceId: string;
  /** `eventCreatedDate` as fixed-width UTC, so it sorts as text. */
  at: string;
  /** The account that made the copy; absent when Confluence didn't name one. */
  actor?: string;
}

// Confluence IDs are 64-bit, kept as decimal strings (REST v2 returns them so).
export const isId = (value: unknown): value is string =>
  typeof value === 'string' && /^[1-9]\d{0,19}$/.test(value);
// `unknown` stands for no account, and Atlassian's reporting API refuses it.
export const isAccountId = (value: unknown): value is string =>
  typeof value === 'string' && value !== 'unknown' && /^[\w:-]{1,128}$/.test(value);

/** An event ID: a decimal string, or a safe integer. */
function eventId(value: unknown) {
  const id = typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : value;
  return isId(id) ? id : undefined;
}

function eventTime(value: unknown) {
  if (typeof value !== 'string' && typeof value !== 'number') return undefined;
  const ms = typeof value === 'number' ? value : Date.parse(value);
  return Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : undefined;
}

/** A page that isn't a live doc: version 1 records pages only. */
function plainPage(content: unknown) {
  return (
    isRecord(content) &&
    content.type === 'page' &&
    (content.subType === undefined || content.subType === null)
  );
}

/**
 * The copy a copy event records, or undefined for one version 1 doesn't record (live docs and
 * other content) or can't read. Reads only the fields it stores: never the context token, titles
 * or the copy's space.
 */
export function pageCopy(event: unknown): PageCopy | undefined {
  if (!isRecord(event) || event.eventType !== 'avi:confluence:copied:page') return undefined;
  const { content } = event;
  if (!plainPage(content)) return undefined;
  const copyId = eventId((content as Record<string, unknown>).id);
  const sourceId = eventId(event.originContentId);
  const at = eventTime(event.eventCreatedDate);
  if (!copyId || !sourceId || !at || copyId === sourceId) return undefined;
  return {
    copyId,
    sourceId,
    at,
    ...(isAccountId(event.atlassianId) ? { actor: event.atlassianId } : {}),
  };
}

/**
 * An account whose ID the app stores, reported to Atlassian each week (entity `account`). `since`
 * is when the app first stored it: the age of its copy of the personal data. `closed` marks an
 * account Atlassian reported closed while its erasure runs: a copy recorded meanwhile is stored
 * without it.
 */
export interface Account {
  accountId: string;
  since: string;
  closed?: boolean;
}
