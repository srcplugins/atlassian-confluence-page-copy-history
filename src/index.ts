import Resolver from '@forge/resolver';
import api, { route, getAppContext, privacy } from '@forge/api';
import { kvs, Sort } from '@forge/kvs';
import { createCopyEventHandler, createPrivacyReportHandler } from './events';
import { registerResolvers } from './resolvers';

const sdk = { api, route, kvs, Sort };
const appContext = () => {
  const c = getAppContext();
  return { environmentType: c.environmentType, license: c.license };
};
export const handler = registerResolvers({ Resolver, appContext, ...sdk });
// Without an active license Forge skips the copy trigger (`appIsLicensed` in the manifest), so a
// lapsed site's history has a gap; the weekly personal data report runs regardless.
export const copyEvent = createCopyEventHandler(sdk);
export const privacyReport = createPrivacyReportHandler({ ...sdk, privacy });
