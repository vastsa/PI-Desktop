# ADR: Release Browser pages that sit hidden and idle

- Status: Accepted (issue #2798)
- Date: 2026-12-07
- Amends: [retained resource pages](retained-browser-pages-per-tab.md) and
  [background lifecycle](browser-background-lifecycle.md)

## Context

Main keeps one live guest per conversation and resource tab, and hidden guests
stay parked in the backing window until their tab or conversation closes. Each
guest is a Chromium renderer process; a long-running app that has visited many
conversations keeps every page it ever showed. Four hidden real sites measured
844 MB for the whole app and 355 MB once they were closed. Most of those pages
are never looked at again, but some are still in use: the agent works in hidden
pages, and a user may come back to a half-filled form.

## Decision

`BrowserHost` records when each page was last used: shown by the user, hidden
by a switch, or operated on by the agent through the page's trusted session.
Every agent page call goes through one entry point that counts calls in flight.
The minute sweep runs only while a loaded page exists. Successful navigation
or restoration starts it again. A page is released only when all of these hold:

- it is not the selected page;
- no agent call is in flight on it and its conversation has no running turn;
- it is neither loading nor playing sound;
- nobody has used it for 30 minutes.

Releasing closes the guest and detaches its debugger. The page entry, its tab,
URL, last title, and mute choice remain, so the side-panel tab list is
unchanged. When the user switches to the tab, the page reopens at its URL in
view. When the agent calls the page, it reopens hidden first and the call then
runs as usual; concurrent calls share one reopen. Back, forward, and reload on a
released page reopen it, because its history is gone.

## Consequences

- Memory of pages nobody uses returns to the system after 30 minutes; pages in
  use are unaffected, and only a hidden page that runs out its idle time
  reloads.
- A released page loses what its URL does not hold: scroll position, unsaved
  form input, single-page-app state, and history. Cookies and storage in the
  browser partition are kept, so sign-ins survive.
- Pages that update themselves in the background, such as a dashboard, stop
  when released; reopening loads them fresh.
- No contract, permission, partition, or persisted state changes.

## Alternatives

- Release only beyond a number of hidden pages: a burst of pages would release
  one used a minute ago, while a few pages would be kept forever.
- Keep pages until their tab closes: rejected; memory grows for the life of the
  app (#2798).
- Throttle or freeze hidden pages instead: they already run under background
  throttling, and a frozen renderer still holds its memory.
