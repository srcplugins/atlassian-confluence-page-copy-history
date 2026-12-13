/**
 * A page address the popup links: https, at most 2,000 characters, and nothing that could leave a
 * link's attribute. The resolver and the popup both use it, so the resolver sends any other
 * address as no link at all, and the popup never refuses one it was sent.
 */
export const isPageUrl = (value: unknown): value is string =>
  typeof value === 'string' && value.length <= 2000 && /^https:\/\/[^\s"'<>\\]+$/.test(value);
