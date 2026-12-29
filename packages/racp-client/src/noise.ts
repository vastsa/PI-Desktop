/**
 * `Noise_NK_25519_ChaChaPoly_SHA256` (ADR racp-native-secure-channel): the
 * client knows the Host's static key from the pairing QR code. The same code
 * runs in Node, browsers and React Native.
 */
import { chacha20poly1305 } from "@noble/ciphers/chacha.js";
import { x25519 } from "@noble/curves/ed25519.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, concatBytes } from "@noble/hashes/utils.js";

const PROTOCOL_NAME = "Noise_NK_25519_ChaChaPoly_SHA256";
const KEY_BYTES = 32;
const TAG_BYTES = 16;
/** Largest Noise message; one WebSocket message carries exactly one. */
const MAX_MESSAGE_BYTES = 65_535;
const EMPTY = new Uint8Array(0);

export type NoiseKeyPair = { publicKey: Uint8Array; secretKey: Uint8Array };
/** Needs a secure source; React Native apps must install `crypto.getRandomValues`. */
export const generateNoiseKeyPair = (): NoiseKeyPair => x25519.keygen();
export const noisePublicKey = (secretKey: Uint8Array): Uint8Array => x25519.getPublicKey(secretKey);

class CipherState {
  private counter = 0n;
  constructor(private readonly key: Uint8Array) {}

  private nonce(): Uint8Array {
    const nonce = new Uint8Array(12);
    new DataView(nonce.buffer).setBigUint64(4, this.counter, true);
    this.counter += 1n;
    return nonce;
  }
  encrypt(plaintext: Uint8Array, ad: Uint8Array = EMPTY): Uint8Array {
    return chacha20poly1305(this.key, this.nonce(), ad).encrypt(plaintext);
  }
  /** Throws on a forged, reordered or repeated message: its counter no longer fits. */
  decrypt(ciphertext: Uint8Array, ad: Uint8Array = EMPTY): Uint8Array {
    return chacha20poly1305(this.key, this.nonce(), ad).decrypt(ciphertext);
  }
}

/** Attachment digests; `crypto.subtle` is missing on plain HTTP pages. */
export const sha256Hex = (bytes: Uint8Array): string => bytesToHex(sha256(bytes));

const split2 = (bytes: Uint8Array): [Uint8Array, Uint8Array] => [bytes.slice(0, 32), bytes.slice(32, 64)];

class SymmetricState {
  hash: Uint8Array;
  private chainingKey: Uint8Array;
  private cipher: CipherState | null = null;

  constructor(prologue: Uint8Array) {
    // The protocol name is exactly 32 bytes, so it is the initial hash itself.
    this.hash = new TextEncoder().encode(PROTOCOL_NAME);
    this.chainingKey = this.hash;
    this.mixHash(prologue);
  }
  mixHash(data: Uint8Array): void {
    this.hash = sha256(concatBytes(this.hash, data));
  }
  mixKey(input: Uint8Array): void {
    const [chainingKey, key] = split2(hkdf(sha256, input, this.chainingKey, EMPTY, 64));
    this.chainingKey = chainingKey;
    this.cipher = new CipherState(key);
  }
  encryptAndHash(plaintext: Uint8Array): Uint8Array {
    const ciphertext = this.cipher ? this.cipher.encrypt(plaintext, this.hash) : plaintext;
    this.mixHash(ciphertext);
    return ciphertext;
  }
  decryptAndHash(ciphertext: Uint8Array): Uint8Array {
    const plaintext = this.cipher ? this.cipher.decrypt(ciphertext, this.hash) : ciphertext;
    this.mixHash(ciphertext);
    return plaintext;
  }
  split(): [CipherState, CipherState] {
    const [first, second] = split2(hkdf(sha256, EMPTY, this.chainingKey, EMPTY, 64));
    return [new CipherState(first), new CipherState(second)];
  }
}

/** An established channel. Frames of any size travel as ordered records. */
export class NoiseChannel {
  private readonly parts: Uint8Array[] = [];
  private received = 0;

  constructor(
    private readonly sending: CipherState,
    private readonly receiving: CipherState,
    readonly handshakeHash: Uint8Array,
  ) {}

  encryptMessage(plaintext: Uint8Array): Uint8Array {
    return this.sending.encrypt(plaintext);
  }
  decryptMessage(ciphertext: Uint8Array): Uint8Array {
    return this.receiving.decrypt(ciphertext);
  }

  /** Encrypt one text frame. The first plaintext byte marks the last record. */
  seal(frame: string): Uint8Array[] {
    const bytes = new TextEncoder().encode(frame);
    const room = MAX_MESSAGE_BYTES - TAG_BYTES - 1;
    const records: Uint8Array[] = [];
    for (let offset = 0; offset === 0 || offset < bytes.length; offset += room) {
      const last = offset + room >= bytes.length;
      records.push(this.encryptMessage(concatBytes(Uint8Array.of(last ? 1 : 0), bytes.subarray(offset, offset + room))));
    }
    return records;
  }

  /** Feed one record; returns the frame it completes. Throws when it is not authentic or too large. */
  open(record: Uint8Array, maxFrameBytes: number): string | null {
    const plaintext = this.decryptMessage(record);
    this.received += plaintext.length - 1;
    if (plaintext.length === 0 || this.received > maxFrameBytes) throw new Error("invalid Noise record");
    this.parts.push(plaintext.subarray(1));
    if (plaintext[0] !== 1) return null;
    const frame = concatBytes(...this.parts);
    this.parts.length = 0;
    this.received = 0;
    return new TextDecoder("utf-8", { fatal: true }).decode(frame);
  }
}

type HandshakeOptions = { prologue: Uint8Array; ephemeral?: NoiseKeyPair };

/** The client side: `-> e, es` then `<- e, ee`. */
export class NoiseInitiator {
  private readonly state: SymmetricState;
  private readonly ephemeral: NoiseKeyPair;

  constructor(private readonly remoteStatic: Uint8Array, options: HandshakeOptions) {
    this.state = new SymmetricState(options.prologue);
    this.state.mixHash(remoteStatic);
    this.ephemeral = options.ephemeral ?? generateNoiseKeyPair();
  }
  /** Leave the payload empty in production: the first message can be replayed. */
  start(payload: Uint8Array = EMPTY): Uint8Array {
    this.state.mixHash(this.ephemeral.publicKey);
    this.state.mixKey(x25519.getSharedSecret(this.ephemeral.secretKey, this.remoteStatic));
    return concatBytes(this.ephemeral.publicKey, this.state.encryptAndHash(payload));
  }
  /** Throws unless the Host holds the expected static key. */
  finish(message: Uint8Array): { channel: NoiseChannel; payload: Uint8Array } {
    const remote = message.slice(0, KEY_BYTES);
    this.state.mixHash(remote);
    this.state.mixKey(x25519.getSharedSecret(this.ephemeral.secretKey, remote));
    const payload = this.state.decryptAndHash(message.slice(KEY_BYTES));
    const [sending, receiving] = this.state.split();
    return { channel: new NoiseChannel(sending, receiving, this.state.hash), payload };
  }
}

/** The Host side: answers one initiator message. */
export function respondNoise(
  message: Uint8Array, local: NoiseKeyPair, options: HandshakeOptions & { payload?: Uint8Array },
): { reply: Uint8Array; channel: NoiseChannel; payload: Uint8Array } {
  const state = new SymmetricState(options.prologue);
  state.mixHash(local.publicKey);
  const remote = message.slice(0, KEY_BYTES);
  state.mixHash(remote);
  state.mixKey(x25519.getSharedSecret(local.secretKey, remote));
  const payload = state.decryptAndHash(message.slice(KEY_BYTES));
  const ephemeral = options.ephemeral ?? generateNoiseKeyPair();
  state.mixHash(ephemeral.publicKey);
  state.mixKey(x25519.getSharedSecret(ephemeral.secretKey, remote));
  const reply = concatBytes(ephemeral.publicKey, state.encryptAndHash(options.payload ?? EMPTY));
  const [receiving, sending] = state.split();
  return { reply, channel: new NoiseChannel(sending, receiving, state.hash), payload };
}

/** Binds the handshake to this protocol and one Host. */
export function noisePrologue(subprotocol: string, hostId: string): Uint8Array {
  return new TextEncoder().encode(`${subprotocol}\0${hostId}`);
}
