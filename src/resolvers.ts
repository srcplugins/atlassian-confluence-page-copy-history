import { resolveSafely } from './shared/resolver.mjs';
import { isRecord } from './shared/response.mjs';
import { createConfluence, createStore, type ConfluenceDeps, type StoreDeps } from './integration';
import { requireLicense, type AppLicense } from './license';
import { createService, UserError } from './service';

// Forge passes { context, payload }; anything else fails the context check.
type ResolverRequest = { context?: unknown; payload?: unknown } | null | undefined;

function requireUser(context: unknown) {
  if (!isRecord(context) || typeof context.accountId !== 'string' || !context.accountId.trim())
    throw new UserError('Sign in to Confluence to see copy history.');
}

export function registerResolvers({
  Resolver,
  appContext,
  ...deps
}: ConfluenceDeps &
  StoreDeps & {
    Resolver: typeof import('@forge/resolver').default;
    /** This invocation's environment and license, from the Forge runtime. */
    appContext(): AppLicense;
  }) {
  const service = createService({ confluence: createConfluence(deps), store: createStore(deps) });
  const resolver = new Resolver();
  // The page ID comes from the byline's payload, so the service checks it is numeric and reads
  // the page as the viewer before returning its history: the ID is never trusted on its own.
  resolver.define('history', (request: ResolverRequest) =>
    resolveSafely(
      () => {
        requireUser(request?.context);
        requireLicense(appContext());
        const payload = request?.payload;
        return service.history(isRecord(payload) ? payload.pageId : undefined);
      },
      (error) => error instanceof UserError,
    ),
  );
  return resolver.getDefinitions();
}
