import { UserError } from './shared/confluence.mjs';
import { isId, pageCopy, type PageCopy } from './copies';
import { batch, type Confluence, type Store, type VisiblePage } from './integration';
export { UserError };

// Each source keeps its newest 100 copies plus one, so the popup can say older ones were removed.
const shown = 100;
const kept = shown + 1;
// Generations followed either way from the page: its source's source's source, and its copies'
// copies' copies.
const generations = 3;
// Copies of a page's copies are read in groups of this many sources at a time.
const parallel = 10;

const ref = (page: VisiblePage) => ({ id: page.id, title: page.title, url: page.url });
const byNewest = (a: { at: string }, b: { at: string }) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0);

/** A recorded copy found under the page, with its generation (1 for a direct copy). */
interface Descendant {
  copy: PageCopy;
  generation: number;
}

export function createService({ confluence, store }: { confluence: Confluence; store: Store }) {
  /**
   * The page's recorded sources, nearest first, up to 3 steps. A loop in the records (which
   * Confluence can't make) ends the walk.
   */
  async function sources(pageId: string) {
    const chain: PageCopy[] = [];
    const seen = new Set([pageId]);
    for (let id = pageId; chain.length < generations;) {
      const copy = await store.get(id);
      if (!copy || seen.has(copy.sourceId)) break;
      chain.push(copy);
      seen.add(copy.sourceId);
      id = copy.sourceId;
    }
    return chain;
  }

  /**
   * The page's recorded copies, 3 generations down, direct copies first and newest first, at most
   * 250 in all (one page read), and whether more were left out. `older` says the page's own
   * copies were trimmed to the newest 100.
   */
  async function descendants(pageId: string, excluded: Set<string>) {
    const direct = await store.copiesOf(pageId, kept);
    const older = direct.length > shown;
    const found: Descendant[] = [];
    const seen = new Set(excluded);
    let truncated = false;
    let level = direct.slice(0, shown);
    for (let generation = 1; level.length; generation++) {
      const next: PageCopy[] = [];
      for (const copy of level) {
        if (seen.has(copy.copyId)) continue;
        if (found.length === batch) {
          truncated = true;
          break;
        }
        seen.add(copy.copyId);
        found.push({ copy, generation });
      }
      if (truncated || generation === generations) break;
      const parents = found.filter((d) => d.generation === generation);
      for (let i = 0; i < parents.length; i += parallel) {
        const groups = await Promise.all(
          parents.slice(i, i + parallel).map((d) => store.copiesOf(d.copy.copyId, shown)),
        );
        for (const group of groups) next.push(...group);
      }
      level = next;
    }
    return { found, older, truncated };
  }

  return {
    /**
     * The byline's copy history of a page, as the viewer may see it now. The page must be one the
     * viewer can read. Every other page is read as the viewer too, and one they can't read is
     * neither shown nor counted: a hidden source ends the "Copied from" line before it, and a
     * hidden copy is left out with every copy below it.
     */
    async history(pageId: unknown) {
      if (!isId(pageId)) throw new UserError('Choose a Confluence page.');
      const chain = await sources(pageId);
      const upward = await confluence.pages([pageId, ...chain.map((c) => c.sourceId)]);
      const self = upward.get(pageId);
      // A page not yet published is an expected state, not a failure: it has no history yet.
      if (!self && (await confluence.unpublished(pageId))) return { unpublished: true as const };
      if (!self)
        throw new UserError(
          "This page isn't available to you. It may be restricted, in the trash or deleted.",
        );

      // Readable sources, nearest first, up to the first the viewer can't read.
      const readable: VisiblePage[] = [];
      for (const copy of chain) {
        const source = upward.get(copy.sourceId);
        if (!source) break;
        readable.push(source);
      }
      const [record] = chain;
      const [source] = readable;
      const copiedFrom =
        record && source
          ? {
              page: ref(source),
              at: record.at,
              actor: record.actor ?? null,
              // The source's current version is newer than the copy (spec, Verified APIs). A
              // Make-a-copy copy is recorded when its draft is published, but holds the source as
              // it was when the draft was made: the earlier of the two counts.
              sourceUpdated:
                Date.parse(source.updated) >
                Math.min(
                  Date.parse(record.at),
                  self.created === null ? Infinity : Date.parse(self.created),
                ),
            }
          : null;
      const top = readable.length > 1 ? readable[readable.length - 1] : undefined;

      const excluded = new Set([pageId, ...chain.map((c) => c.sourceId)]);
      const { found, older, truncated } = await descendants(pageId, excluded);
      const visible = await confluence.pages(found.map((d) => d.copy.copyId));
      // A copy shows only when it and every copy above it, up to the page, are readable. Found
      // copies come a generation at a time, so each one's source is settled before it.
      const shownPages = new Map<string, VisiblePage>([[pageId, self]]);
      const rows: (Descendant & { page: VisiblePage; from: VisiblePage })[] = [];
      for (const d of found) {
        const page = visible.get(d.copy.copyId);
        const from = shownPages.get(d.copy.sourceId);
        if (!page || !from) continue;
        shownPages.set(page.id, page);
        rows.push({ ...d, page, from });
      }
      const direct = rows.filter((r) => r.generation === 1);
      // The limit messages speak only of copies the viewer can read: older copies went only when
      // all 100 shown are readable, and more were left out only when all 250 read are.
      const olderShown = older && direct.length === shown;
      const truncatedShown = truncated && rows.length === found.length;
      const spaces = await confluence.spaces([...new Set(direct.map((r) => r.page.spaceId))]);
      const space = (id: string) => {
        const named = spaces.get(id);
        // A page the viewer can read is in a space they can read.
        if (!named) throw new UserError('Confluence returned unreadable data.');
        return named.name;
      };
      return {
        copiedFrom,
        original: top ? ref(top) : null,
        copies: direct
          .map(({ copy, page }) => ({
            page: ref(page),
            space: space(page.spaceId),
            at: copy.at,
            actor: copy.actor ?? null,
          }))
          .sort(byNewest),
        copiesOfCopies: rows
          .filter((r) => r.generation > 1)
          .map(({ copy, page, from }) => ({
            page: ref(page),
            from: ref(from),
            at: copy.at,
            actor: copy.actor ?? null,
          }))
          .sort(byNewest),
        older: olderShown,
        truncated: truncatedShown,
      };
    },
  };
}

/** What Confluence's copy events change in storage, as the app. */
export function createRecording(store: Store) {
  return {
    /** Stores one copy event's copy, or ignores an event version 1 doesn't record. */
    async record(event: unknown) {
      const copy = pageCopy(event);
      if (!copy) return 'ignored' as const;
      await store.put(copy);
      // Best effort: a failed trim leaves an extra copy, which the source's next copy removes.
      try {
        const all = await store.copiesOf(copy.sourceId, kept + 25);
        for (const old of all.slice(kept)) await store.remove(old.copyId);
      } catch {
        // The copy itself is stored, so the event needs no retry.
      }
      return 'recorded' as const;
    },
  };
}
