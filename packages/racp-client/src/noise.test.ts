import { describe, expect, it } from "vitest";

import { NoiseInitiator, formatPairingUri, generateNoiseKeyPair, noisePublicKey, parsePairingUri, respondNoise } from "./index.js";

/** `Noise_NK_25519_ChaChaPoly_SHA256` from the published cacophony vectors. */
const vector = {
  "init_prologue": "4a6f686e2047616c74",
  "init_ephemeral": "893e28b9dc6ca8d611ab664754b8ceb7bac5117349a4439a6b0569da977c464a",
  "init_remote_static": "31e0303fd6418d2f8c0e78b91f22e8caed0fbe48656dcf4767e4834f701b8f62",
  "resp_static": "4a3acbfdb163dec651dfa3194dece676d437029c62a408b4c5ea9114246e4893",
  "resp_ephemeral": "bbdb4cdbd309f1a1f2e1456967fe288cadd6f712d65dc7b7793d5e63da6b375b",
  "handshake_hash": "2efa38a9c7c93ac98f3a097af25c2f58b9e7673787717bc27e98827118c2c1a5",
  "messages": [
    {
      "payload": "4c756477696720766f6e204d69736573",
      "ciphertext": "ca35def5ae56cec33dc2036731ab14896bc4c75dbb07a61f879f8e3afa4c79448134d00711fdb390a0d178fa008f6d47d2891e5ea18ae136c3b4c23ac384efb0"
    },
    {
      "payload": "4d757272617920526f746862617264",
      "ciphertext": "95ebc60d2b1fa672c1f46a8aa265ef51bfe38e7ccb39ec5be34069f1448088438ea16e3701bc0d77744f117bee22451c9afa7f4cdbbcff00c04a8ee0913c88"
    },
    {
      "payload": "462e20412e20486179656b",
      "ciphertext": "a62de29ce27cb80245d440d986ed816c156e9d757d7008df2198b0"
    },
    {
      "payload": "4361726c204d656e676572",
      "ciphertext": "174a35f11c689f4530d7208618e0564ae12f2f50ba8eb4df5382ff"
    },
    {
      "payload": "4a65616e2d426170746973746520536179",
      "ciphertext": "337e475ebb8eae60f91974c4e455a5af38d1d8628d1803b160d60442874b0a1777"
    },
    {
      "payload": "457567656e2042f6686d20766f6e2042617765726b",
      "ciphertext": "047e80e060b7bb08b53c5a23dfe9920cae135b9d1dc6302fc475003062723700366346ac9d"
    }
  ]
};

const hex = (text: string) => new Uint8Array(text.match(/../g)!.map((byte) => parseInt(byte, 16)));
const toHex = (bytes: Uint8Array) => [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
const pairOf = (secret: string) => ({ secretKey: hex(secret), publicKey: noisePublicKey(hex(secret)) });
const prologue = new TextEncoder().encode("test");

function establish() {
  const host = generateNoiseKeyPair();
  const initiator = new NoiseInitiator(host.publicKey, { prologue });
  const answer = respondNoise(initiator.start(), host, { prologue });
  return { client: initiator.finish(answer.reply).channel, host: answer.channel };
}

describe("Noise NK", () => {
  it("reproduces the published vector on both sides", () => {
    const messages = vector.messages.map(({ payload, ciphertext }) => ({ payload: hex(payload), ciphertext }));
    const initiator = new NoiseInitiator(hex(vector.init_remote_static), { prologue: hex(vector.init_prologue), ephemeral: pairOf(vector.init_ephemeral) });
    const first = initiator.start(messages[0]!.payload);
    expect(toHex(first)).toBe(messages[0]!.ciphertext);
    const host = respondNoise(first, pairOf(vector.resp_static), {
      prologue: hex(vector.init_prologue), ephemeral: pairOf(vector.resp_ephemeral), payload: messages[1]!.payload,
    });
    expect(toHex(host.payload)).toBe(vector.messages[0]!.payload);
    expect(toHex(host.reply)).toBe(messages[1]!.ciphertext);
    const client = initiator.finish(host.reply);
    expect(toHex(client.payload)).toBe(vector.messages[1]!.payload);
    expect(toHex(client.channel.handshakeHash)).toBe(vector.handshake_hash);
    expect(toHex(host.channel.handshakeHash)).toBe(vector.handshake_hash);
    messages.slice(2).forEach(({ payload, ciphertext }, index) => {
      const [from, to] = index % 2 === 0 ? [client.channel, host.channel] : [host.channel, client.channel];
      const sealed = from.encryptMessage(payload);
      expect(toHex(sealed)).toBe(ciphertext);
      expect(to.decryptMessage(sealed)).toEqual(payload);
    });
  });

  it("refuses a Host without the expected key or with another prologue", () => {
    const expected = generateNoiseKeyPair();
    const start = () => new NoiseInitiator(expected.publicKey, { prologue }).start();
    expect(() => respondNoise(start(), generateNoiseKeyPair(), { prologue })).toThrow();
    expect(() => respondNoise(start(), expected, { prologue: new TextEncoder().encode("other") })).toThrow();
    const initiator = new NoiseInitiator(expected.publicKey, { prologue });
    const reply = respondNoise(initiator.start(), expected, { prologue }).reply;
    reply[40]! ^= 1;
    expect(() => initiator.finish(reply)).toThrow();
  });

  it("carries frames of any size and refuses changed, repeated or oversized records", () => {
    for (const frame of ["", "{}", "\u4f60\u597d".repeat(60_000)]) {
      const { client, host } = establish();
      const opened = client.seal(frame).map((record) => { expect(record.length).toBeLessThanOrEqual(65_535); return host.open(record, 1_000_000); });
      expect(opened.at(-1)).toBe(frame);
      expect(opened.slice(0, -1).every((part) => part === null)).toBe(true);
    }
    const tampered = establish();
    const [record] = tampered.client.seal("hello");
    record![3]! ^= 1;
    expect(() => tampered.host.open(record!, 1_000)).toThrow();
    const replayed = establish();
    const [once] = replayed.client.seal("hello");
    expect(replayed.host.open(once!, 1_000)).toBe("hello");
    expect(() => replayed.host.open(once!, 1_000)).toThrow();
    const large = establish();
    expect(() => large.host.open(large.client.seal("x".repeat(2_000))[0]!, 1_000)).toThrow();
  });
});

it("round-trips a pairing code and ignores foreign ones", () => {
  const pairing = {
    endpoints: ["ws://192.168.1.5:37180/v1/racp/ws"], hostId: "host_1", hostPublicKey: "A".repeat(43),
    pairingToken: "ppt1.x", expiresAt: "2026-12-29T00:00:00.000Z",
  };
  expect(parsePairingUri(formatPairingUri(pairing))).toEqual(pairing);
  for (const uri of ["https://example.com", "aiuo://pair#", "aiuo://pair#e30", formatPairingUri({ ...pairing, endpoints: ["http://x"] }), formatPairingUri({ ...pairing, hostPublicKey: "AA" })]) {
    expect(parsePairingUri(uri)).toBeNull();
  }
});
