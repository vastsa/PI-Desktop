# Scope the embedded browser by deployment

Pie Code intranets can approve a small set of sites. Checking the address
bar alone misses redirects, background tabs and requests from local HTML.
Changing every existing browser profile would disrupt unmanaged installations.

The optional `PI_CODE_BROWSER_ALLOWED_ORIGINS` setting belongs to the main
process. The shared guest partition filters network requests, and navigation
and popup handlers check the same origins before handoff. Unset deployments
retain the existing policy. An empty configured list permits no web traffic.
Local files, agent workspace restrictions and TLS verification keep their
existing gates. There is no new plugin permission or user data migration.

This deliberately keeps retained pages alive. Recreating a discarded tab
from its URL loses form input, history and scroll state. A deployment policy
limits guest URLs only. Network isolation for the whole process tree still
belongs to the deployment.
