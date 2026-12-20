import assert from "node:assert/strict";

const LOOPBACK = /^(?:(?:::ffff:)?127\.|::1$)/i;
const CHROMIUM_ROUTE_CHECK = "2001:4860:4860::8888";

export function checkEgressTrace(trace) {
  let loopback = 0;
  let routeChecks = 0;
  const outside = new Set();

  for (const line of trace.split("\n")) {
    // A connected datagram socket can send using write() without a sockaddr.
    // strace -yy labels both IPv4 and IPv6 sockets with their connected peer.
    for (const [, details] of line.matchAll(/<UDP(?:v6)?:\[(.*?)\]>/g)) {
      const arrow = details.lastIndexOf("->");
      if (arrow < 0) continue;
      const peer = details.slice(arrow + 2).trim();
      const ip = peer.startsWith("[")
        ? peer.slice(1, peer.indexOf("]"))
        : peer.slice(0, peer.lastIndexOf(":"));
      assert.ok(ip, "Unrecognized connected datagram peer: " + line);
      if (!LOOPBACK.test(ip)) outside.add(ip);
    }
    const families = line.match(/\bsa_family=AF_INET6?\b/g);
    if (!families) continue;
    const addresses = [
      ...line.matchAll(/inet_addr\("([^"]+)"\)|inet_pton\(AF_INET6, "([^"]+)"/g),
    ];
    assert.equal(
      addresses.length,
      families.length,
      "Unrecognized network address: " + line,
    );
    for (const [, ipv4, ipv6] of addresses) {
      const ip = ipv4 ?? ipv6;
      if (LOOPBACK.test(ip)) {
        loopback += 1;
      } else if (
        ip === CHROMIUM_ROUTE_CHECK &&
        /\bconnect\(\d+<UDPv6:.*sin6_port=htons\(443\)/.test(line)
      ) {
        // Chromium probes the IPv6 route without sending a packet. Any send
        // to that address is still treated as egress and appears above.
        routeChecks += 1;
      } else {
        outside.add(ip);
      }
    }
  }

  assert.deepEqual([...outside], [], "Non-loopback network attempts");
  assert.ok(loopback > 0, "Trace did not capture any loopback traffic");
  return { loopback, routeChecks, outside: [] };
}
