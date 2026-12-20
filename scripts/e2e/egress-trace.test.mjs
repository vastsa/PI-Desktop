import assert from "node:assert/strict";
import test from "node:test";

import { checkEgressTrace } from "./egress-trace.mjs";

const LOOPBACK_TCP =
  'connect(7<TCP:[1]>, {sa_family=AF_INET, sin_port=htons(43123), sin_addr=inet_addr("127.0.0.1")}, 16) = 0';
const CHROMIUM_ROUTE_CHECK =
  'connect(8<UDPv6:[2]>, {sa_family=AF_INET6, sin6_port=htons(443), inet_pton(AF_INET6, "2001:4860:4860::8888", &sin6_addr)}, 28) = -1 ENETUNREACH';
const LOOPBACK_UDP =
  'write(9<UDP:[192.168.64.3:42737->127.0.0.1:53]>, "probe", 5) = 5';

test("accepts loopback TCP and Chromium's IPv6 route check", () => {
  assert.deepEqual(
    checkEgressTrace(
      `${LOOPBACK_TCP}\n${LOOPBACK_UDP}\n${CHROMIUM_ROUTE_CHECK}`,
    ),
    { loopback: 1, routeChecks: 1, outside: [] },
  );
});

test("rejects a connected IPv4 UDP write to a non-loopback peer", () => {
  assert.throws(
    () =>
      checkEgressTrace(
        `${LOOPBACK_TCP}\n` +
          'write(9<UDP:[192.168.64.3:42738->192.0.2.1:53]>, "probe", 5) = 5',
      ),
    /Non-loopback network attempts[\s\S]*192\.0\.2\.1/,
  );
});

test("rejects a non-loopback IPv6 connection", () => {
  assert.throws(
    () =>
      checkEgressTrace(
        `${LOOPBACK_TCP}\n` +
          'connect(9<TCPv6:[4]>, {sa_family=AF_INET6, sin6_port=htons(443), inet_pton(AF_INET6, "2001:db8::1", &sin6_addr)}, 28) = -1 ENETUNREACH',
      ),
    /Non-loopback network attempts[\s\S]*2001:db8::1/,
  );
});

test("rejects a send to the Chromium route-check address", () => {
  assert.throws(
    () =>
      checkEgressTrace(
        `${LOOPBACK_TCP}\n` +
          'sendto(10<UDPv6:[5]>, "probe", 5, 0, {sa_family=AF_INET6, sin6_port=htons(443), inet_pton(AF_INET6, "2001:4860:4860::8888", &sin6_addr)}, 28) = 5',
      ),
    /Non-loopback network attempts[\s\S]*2001:4860:4860::8888/,
  );
});

test("rejects a connected IPv6 UDP write in strace 4.26 notation", () => {
  assert.throws(
    () =>
      checkEgressTrace(
        `${LOOPBACK_TCP}\n` +
          'write(10<UDPv6:[fd00::1:42739->2001:db8::1:443]>, "probe", 5) = 5',
      ),
    /Non-loopback network attempts[\s\S]*2001:db8::1/,
  );
});

test("accepts a bracketed connected IPv6 loopback peer", () => {
  const trace =
    `${LOOPBACK_TCP}\n` +
    'write(10<UDPv6:[fd00::1:42739->[::1]:443]>, "probe", 5) = 5';
  assert.deepEqual(checkEgressTrace(trace), {
    loopback: 1,
    routeChecks: 0,
    outside: [],
  });
});

test("rejects an address family line without a parseable address", () => {
  assert.throws(
    () =>
      checkEgressTrace(
        `${LOOPBACK_TCP}\nconnect(9, {sa_family=AF_INET}, 16) = -1`,
      ),
    /Unrecognized network address/,
  );
});
