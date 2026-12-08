---
title: flue docs
description: Browse the documentation bundled with the Flue CLI. List every page, print one as markdown, or search the full text.
lastReviewedAt: 2026-07-21
---

## Synopsis

```bash
flue docs
flue docs read <path>
flue docs search <query>
```

## Description

`flue docs` browses the documentation that ships inside the `@flue/cli` package, the same pages published on this site. With no arguments it prints usage on stderr and every page on stdout as `<path> -- <title>`, followed by an indented description for pages outside `ecosystem/`. `read` prints one page as markdown. `search` runs a full-text query and prints JSON results.

The command reads from the local installation and makes no network requests, so the content matches the installed CLI version.

## flue docs read

`flue docs read <path>` prints one page to stdout as markdown. `<path>` accepts the catalog path as printed by the listing (`guide/sandboxes`), the website URL or absolute path (`https://flueframework.com/docs/guide/sandboxes/`, `/docs/guide/sandboxes/`), or the source filename (`guide/sandboxes.md`).

## flue docs search

`flue docs search <query>` searches page titles, headings, descriptions, and body text. Everything after `search` is joined into a single query, so quoting a multi-word query is optional. Results print to stdout as JSON, best match first, at most 8. Matching is prefix and fuzzy, and `description` is omitted when the page has none.

```json
{
  "query": "sandbox",
  "results": [
    {
      "path": "guide/sandboxes",
      "title": "Sandboxes",
      "description": "…",
      "excerpt": "…",
      "score": 35.8
    }
  ]
}
```

Pass a result's `path` to `flue docs read`.

## Examples

```bash
# List every page with its path and description
flue docs

# Print one page as markdown
flue docs read guide/sandboxes

# Search, then read the top result
flue docs search sandbox
flue docs read guide/sandboxes
```

For coding agents, the typical loop is `flue docs search <query>` to find a page, then `flue docs read <path>` to read it.

See the [CLI overview](/docs/cli/overview/) for the other `flue` commands.
