# Page Copy History for Confluence

[![Check](https://github.com/srcplugins/atlassian-confluence-page-copy-history/actions/workflows/check.yml/badge.svg?branch=main)](https://github.com/srcplugins/atlassian-confluence-page-copy-history/actions/workflows/check.yml?query=branch%3Amain)

**Copy history for your Confluence pages.**

When you update a runbook, find the pages copied from it. On a copy, you can trace it back to its source and see whether the source has changed.

[Watch the demo](https://youtu.be/CSngs1oYwHs) · [Atlassian Marketplace](https://marketplace.atlassian.com/apps/19952377/page-copy-history-for-confluence) · [Website](https://srcplugins.com/plugins/atlassian/page-copy-history-for-confluence/)

## Features

- **Find a page's copies.** Select **Copy history** under the page title. **Copies** lists direct copies by space, copier and date, newest first. **Copies of copies** follows them through the third generation.
- **Trace a copy to its source.** **Copied from** links to the immediate source. When the chain continues, **Original** links to the furthest source you can reach, up to three steps back.
- **Check for source edits.** **Source updated since copy** appears when someone has edited the immediate source since the copy was made. You decide whether to update the copy.

Works in global and personal spaces. History starts at installation and covers Confluence Cloud pages. Each page in a copied tree links to its own source. A **Make a copy** draft is recorded at publication. Source edits made while it was a draft can already trigger **Source updated since copy**.

For usage and troubleshooting, see the [website documentation](https://srcplugins.com/plugins/atlassian/page-copy-history-for-confluence/).

## Changes to Confluence

Installation adds **Copy history** under the content title. It shows history for published pages only. Recording and viewing copies leave pages and spaces unchanged, as does uninstalling the app.

## Permissions

The app records copy events that Confluence sends it. A view restriction that excludes the app prevents recording. When you open **Copy history**, Confluence checks your access to the pages and spaces. A hidden page also hides the branch below it. If you cannot view the immediate source, **Copied from** is omitted.

| Scope | Purpose |
| --- | --- |
| `read:confluence-content.summary` | Receive page copied events. |
| `read:page:confluence` | Read the titles, status and last update of the pages in a copy history, as you. |
| `read:space:confluence` | Read the names of the spaces a page's copies are in, as you. |
| `report:personal-data` | Report the stored account IDs to Atlassian each week, as its user privacy rules require, and learn which accounts were closed. |
| `storage:app` | Store recorded copies, including the account ID of the person who copied each page. |

## Data

For each copy, Atlassian Forge stores the source and copy page IDs, the time of the copy and the copier's account ID when available. Titles, space names and creation and update times are read when you open the history. The app stores no page content, display names or email addresses.

Each source retains its newest 101 copy records. Up to 100 direct copies and 250 copies across three generations can appear in one view. Restricted pages take up places within those limits. Copy records have no time-based expiry. Once a record is trimmed, the copy loses its link to the source. Deleting a page hides it from history.

The app stores when it first recorded each account ID and reports stored IDs to Atlassian weekly. When Atlassian reports a closed account, the app removes the ID and the copier appears as **Unknown**. Anyone who gains access to a page and its copies can see earlier copy activity.

The app declares no external network access and logs no page content or identifiers. Forge retains app data for 28 days after uninstall. Reinstalling does not automatically restore it.

## Support

For questions, bug reports, or feature requests, email **support@srcplugins.com** or open an issue on [**GitHub**](https://github.com/srcplugins/atlassian-confluence-page-copy-history/issues).

## License

Licensed under the [Apache License 2.0](LICENSE.md).

Third-party components and licenses are listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
