// Readers for resolver responses: the UI renders only values of the expected shape.
import { isRecord, isText, unwrapResponse } from './shared/response.mjs';
import { isPageUrl } from './links';

export interface PageRef {
  id: string;
  title: string;
  url: string | null;
}
interface Copy {
  page: PageRef;
  space: string;
  at: string;
  actor: string | null;
}
interface CopyOfCopy {
  page: PageRef;
  from: PageRef;
  at: string;
  actor: string | null;
}
export interface CopiedFrom {
  page: PageRef;
  at: string;
  actor: string | null;
  sourceUpdated: boolean;
}

const invalid = () => Error('Invalid response');
const isId = (value: unknown): value is string =>
  typeof value === 'string' && /^[1-9]\d{0,19}$/.test(value);
const isTime = (value: unknown): value is string =>
  isText(value, 30) && Number.isFinite(Date.parse(value));
const isActor = (value: unknown): value is string | null =>
  value === null || (isText(value, 128) && value !== '');
const isUrl = (value: unknown): value is string | null => value === null || isPageUrl(value);

function page(value: unknown): PageRef {
  if (!isRecord(value) || !isId(value.id) || !isText(value.title, 1000) || !isUrl(value.url))
    throw invalid();
  return { id: value.id, title: value.title, url: value.url };
}

function record(value: unknown) {
  if (!isRecord(value) || !isTime(value.at) || !isActor(value.actor)) throw invalid();
  return { value, at: value.at, actor: value.actor };
}

function copy(value: unknown): Copy {
  const { value: v, at, actor } = record(value);
  if (!isText(v.space, 1000)) throw invalid();
  return { page: page(v.page), space: v.space, at, actor };
}

function copyOfCopy(value: unknown): CopyOfCopy {
  const { value: v, at, actor } = record(value);
  return { page: page(v.page), from: page(v.from), at, actor };
}

function copiedFrom(value: unknown): CopiedFrom | null {
  if (value === null) return null;
  const { value: v, at, actor } = record(value);
  if (typeof v.sourceUpdated !== 'boolean') throw invalid();
  return { page: page(v.page), at, actor, sourceUpdated: v.sourceUpdated };
}

/**
 * One page's copy history: where it was copied from (and its original, when further back), its
 * copies, the copies of those, and whether the page's copies or the whole set were cut short.
 */
export function readHistory(response: unknown) {
  const value = unwrapResponse(response);
  // A page never published: nothing to show yet.
  if (isRecord(value) && value.unpublished === true && Object.keys(value).length === 1)
    return { unpublished: true as const };
  if (
    !isRecord(value) ||
    !Array.isArray(value.copies) ||
    !Array.isArray(value.copiesOfCopies) ||
    typeof value.older !== 'boolean' ||
    typeof value.truncated !== 'boolean'
  )
    throw invalid();
  return {
    copiedFrom: copiedFrom(value.copiedFrom),
    original: value.original === null ? null : page(value.original),
    copies: value.copies.map(copy),
    copiesOfCopies: value.copiesOfCopies.map(copyOfCopy),
    older: value.older,
    truncated: value.truncated,
  };
}
