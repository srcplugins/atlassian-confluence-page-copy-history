import React, { useEffect, useState } from 'react';
import ForgeReconciler, {
  DynamicTable,
  Inline,
  Link,
  LoadingButton,
  Lozenge,
  SectionMessage,
  Spinner,
  Stack,
  Text,
  User,
  useProductContext,
} from '@forge/react';
import { invoke } from '@forge/bridge';
import { PublicResponseError, isRecord } from './shared/response.mjs';
import { readHistory, type PageRef } from './client';

// Dates follow the viewer's Confluence language and time zone, set once the product context loads.
let dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
/** The value if `Intl` accepts it, so an unknown language or zone keeps only that one the browser's. */
function accepted<T>(value: T | undefined, check: (value: T) => unknown) {
  try {
    if (value !== undefined) check(value);
    return value;
  } catch {
    return undefined;
  }
}
function setConfluenceDates(locale: unknown, timeZone: unknown) {
  const language = accepted(
    typeof locale === 'string' && locale ? locale.replace('_', '-') : undefined,
    (l) => Intl.getCanonicalLocales(l),
  );
  const zone = accepted(
    typeof timeZone === 'string' && timeZone ? timeZone : undefined,
    (z) => new Intl.DateTimeFormat(undefined, { timeZone: z }),
  );
  dateFormat = new Intl.DateTimeFormat(language, {
    dateStyle: 'medium',
    timeStyle: 'short',
    ...(zone ? { timeZone: zone } : {}),
  });
}
const when = (at: string) => dateFormat.format(new Date(at));

const actor = (id: string | null) => (id ? <User accountId={id} /> : <Text>Unknown</Text>);
/** A page's title, linked to the page when Confluence gave its address. */
const title = (page: PageRef) => (
  <Text>{page.url ? <Link href={page.url}>{page.title}</Link> : page.title}</Text>
);

/**
 * A failed read, with Try again for every cause: access and busy sites change, too. The button
 * stays while it reads again, so keyboard focus stays on it.
 */
function Failure({
  message,
  retrying,
  retry,
}: {
  message: string;
  retrying: boolean;
  retry: () => void;
}) {
  return (
    <SectionMessage appearance="error" title="Copy history couldn't be loaded.">
      <Text>{message}</Text>
      <LoadingButton autoFocus isLoading={retrying} onClick={retry}>
        Try again
      </LoadingButton>
    </SectionMessage>
  );
}

type Answer = ReturnType<typeof readHistory>;
type History = Exclude<Answer, { unpublished: true }>;

/** The app's answer: a refusal or a busy answer carries its own guidance. */
function read(response: unknown): { value?: Answer; error?: string } {
  try {
    return { value: readHistory(response) };
  } catch (error) {
    return {
      error:
        error instanceof PublicResponseError
          ? error.message
          : 'The app returned unreadable data. Try again.',
    };
  }
}

/** Where the page came from: its direct source, and the original when the chain goes further. */
function CopiedFrom({ history }: { history: History }) {
  const { copiedFrom, original } = history;
  if (!copiedFrom) return null;
  return (
    <Stack space="space.050">
      <Inline space="space.100" alignBlock="center" shouldWrap>
        <Text weight="bold">Copied from</Text>
        {title(copiedFrom.page)}
        {copiedFrom.sourceUpdated ? (
          <Lozenge appearance="moved">Source updated since copy</Lozenge>
        ) : null}
      </Inline>
      <Inline space="space.050" alignBlock="center" shouldWrap>
        <Text>Copied by</Text>
        {actor(copiedFrom.actor)}
        <Text>{when(copiedFrom.at)}</Text>
      </Inline>
      {original ? (
        <Inline space="space.100" alignBlock="center" shouldWrap>
          <Text weight="bold">Original</Text>
          {title(original)}
        </Inline>
      ) : null}
    </Stack>
  );
}

/** Who copied and when, on one line that wraps at a narrow width. */
const copiedBy = (id: string | null, at: string) => (
  <Inline space="space.100" alignBlock="center" shouldWrap>
    <Text>Copied by</Text>
    {actor(id)}
    <Text>{when(at)}</Text>
  </Inline>
);
/**
 * One copy as a table row with a single cell: its title on a line of its own, at the popup's
 * full width, and its details beneath, so a narrow popup never squeezes the title.
 */
const entry = (page: PageRef, where: React.ReactNode, by: React.ReactNode) => ({
  key: page.id,
  cells: [
    {
      key: 'copy',
      content: (
        <Stack space="space.050">
          {title(page)}
          {where}
          {by}
        </Stack>
      ),
    },
  ],
});

/** One page's copy history, in the popup under the page's title. */
function PageHistory({ pageId }: { pageId: string }) {
  // The last result stays while the next read runs, so a failure keeps its Try again button.
  const [state, setState] = useState<{ value?: Answer; error?: string; reading: boolean }>({
    reading: true,
  });
  const [round, setRound] = useState(0);
  // Try again is the only way to read again, and it waits for the read before; the page is fixed.
  useEffect(() => {
    setState((s) => ({ ...s, reading: true }));
    invoke<unknown>('history', { pageId }).then(
      (response) => setState({ ...read(response), reading: false }),
      // The app never answered.
      () => setState({ error: 'Connection failed. Try again.', reading: false }),
    );
  }, [pageId, round]);
  if (state.error)
    return (
      <Failure
        message={state.error}
        retrying={state.reading}
        retry={() => !state.reading && setRound((r) => r + 1)}
      />
    );
  if (!state.value) return <Spinner label="Loading copy history…" />;
  // Expected on a new page, so a warning rather than an error, and nothing to try again.
  if ('unpublished' in state.value)
    return (
      <SectionMessage appearance="warning" title="Copy history couldn't be loaded.">
        <Text>Copy history works on published pages only.</Text>
      </SectionMessage>
    );
  const history = state.value;
  const { copies, copiesOfCopies, older, truncated } = history;
  if (!history.copiedFrom && !copies.length && !copiesOfCopies.length)
    return <Text>No copies recorded for this page yet.</Text>;
  return (
    <Stack space="space.200">
      <CopiedFrom history={history} />
      {older ? <Text>The latest 100 copies. Older ones aren&apos;t kept.</Text> : null}
      {truncated ? <Text>Showing the first 250 copies.</Text> : null}
      {copies.length ? (
        <DynamicTable
          caption={`Copies (${copies.length})`}
          rows={copies.map((c) =>
            entry(c.page, <Text>In {c.space}</Text>, copiedBy(c.actor, c.at)),
          )}
          rowsPerPage={25}
        />
      ) : null}
      {copiesOfCopies.length ? (
        <DynamicTable
          caption={`Copies of copies (${copiesOfCopies.length})`}
          rows={copiesOfCopies.map((c) =>
            entry(
              c.page,
              <Inline space="space.100" alignBlock="center" shouldWrap>
                <Text>Copied from</Text>
                {title(c.from)}
              </Inline>,
              copiedBy(c.actor, c.at),
            ),
          )}
          rowsPerPage={25}
        />
      ) : null}
    </Stack>
  );
}

function App() {
  const context = useProductContext();
  useEffect(() => {
    if (context) setConfluenceDates(context.locale, context.timezone);
  }, [context]);
  if (!context) return <Spinner label="Loading copy history…" />;
  // The byline item is the app's only screen; its context names the page.
  const content =
    isRecord(context.extension) && isRecord(context.extension.content)
      ? context.extension.content
      : {};
  // A live doc is a page with a subtype; copies are recorded for pages only.
  if (content.type !== 'page' || content.subtype || typeof content.id !== 'string')
    return <Text>Copy history records pages only.</Text>;
  return <PageHistory pageId={content.id} />;
}
ForgeReconciler.render(<App />);
