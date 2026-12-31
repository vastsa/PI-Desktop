# ADR: Password access behind a local HTTPS reverse proxy

- Status: Accepted
- Date: 2026-12-20
- Related: [LAN pairing](lan-webui-code-pairing.md), [ADR 0205](0205-remote-agent-control-boundary.md), [WebUI spec](../spec/01-product/03-lan-webui-mvp.md)

> [Unified control](racp-unified-control.md) replaces the "no RACP role" and "no new Host
> transport" clauses when the WebUI migrates: a password sign-in then creates an
> `owner` device over `RACP-WS` by default. The loopback bind, dynamic
> authority, proxy trust, password and retry rules here stay in force. Until that
> migration ships, this record describes current behavior.

## Context

An operator may have a changing HTTPS address and want to reach a running
Desktop from outside the LAN. The private listener deliberately rejects a
different Host or Origin. Trusting forwarded headers on it would silently
change the exposure of existing installations and make the short LAN code
an Internet login credential. Pinning one external URL would break dynamic
addresses. Shipping a public TLS server in Main would instead make Desktop
responsible for certificates, routing and a public network interface.

## Decision

Offer a separate, explicit password-based profile on IPv4 loopback behind
an operator-managed, same-machine HTTPS reverse proxy. Only this listener
accepts a dynamic authority. The proxy owns TLS and must preserve Host and
Origin and replace the forwarded scheme. The browser authenticates directly
with a long password; no LAN code, LAN device cookie or RACP role is accepted.
Both profiles use the same scoped WebUI workspace and existing Desktop
permission enforcement. There is no new Host transport or generic RPC proxy.

## Consequences

Existing profiles need no migration. Changing the site does not require
Desktop configuration, but sessions do not move to another authority. The
operator must trust the local machine and proxy, dedicate the site to WebUI,
secure the external endpoint, and remove the route when it is unused. A
forwarded scheme is an assertion by the proxy, not proof of TLS. A shared
password is not per-user identity: revoking one session cannot exclude a
password holder. Rotation invalidates all public sessions. Password retries
are limited per client address: the proxy must append the real client address
to `X-Forwarded-For`, and only the rightmost valid entry is read, so without
that header every client shares the loopback bucket. The failure count is an
in-memory, bounded map (1024 addresses, oldest evicted first) that a restart
or password change clears, so a blocked client does not delay other clients;
the proxy should still add its own source-aware throttling.
