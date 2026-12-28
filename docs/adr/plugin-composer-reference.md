# DS-04: Keep reference appends inside the live composer

A work view cannot safely read, modify and replace a remote draft: concurrent
edits can be lost and the view would learn unrelated content. Reserve an
append-only async bridge operation under existing renderer write authority
plus view permission. Main authenticates the view and correlates a short-lived
shell acknowledgement. The shell checks selection again and commits against
live state synchronously, using the existing mark format. Reject overflow
rather than rewriting a fold. No persistence migration or SDK change is needed.
