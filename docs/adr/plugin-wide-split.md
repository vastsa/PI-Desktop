# ADR: A transient wide split for docked plugin editors

Status: Accepted. Extends ADR 0151 and plugin view placement and scope.

An editor needs the widest dock without removing the conversation. Maximized preview unmounts chat, and committing a large width changes all other tools. The host therefore accepts an optional `wideSplit` hint on a work-panel view. Only the visible local chat's active, available tab can own a split. The shell folds the sidebar and uses its measured column budget. Manual resizing, preview and sidebar toggles remain available. Split widths are temporary; leaving the view restores the ordinary preference. This never changes the native window bounds.

A sidebar view can declare `dockTarget` naming a sibling work-panel view. An explicit navigation click resolves it against the currently granted view list in a local conversation. Otherwise the existing sidebar page is the fallback. Neither hint adds privileges, exposes a window-control API, or permits selecting a different session. Older hosts ignore the hints.
