/** Unpadded base64url without `Buffer` or `atob`, which React Native may lack. */
const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

export const base64urlnopad = {
  encode(bytes: Uint8Array): string {
    let text = "";
    for (let index = 0; index < bytes.length; index += 3) {
      const group = (bytes[index]! << 16) | ((bytes[index + 1] ?? 0) << 8) | (bytes[index + 2] ?? 0);
      const chars = [18, 12, 6, 0].map((shift) => ALPHABET[(group >> shift) & 63]).join("");
      text += chars.slice(0, Math.min(4, bytes.length - index + 1));
    }
    return text;
  },
  decode(text: string): Uint8Array {
    if (text.length % 4 === 1) throw new Error("invalid base64url");
    const bytes = new Uint8Array(Math.floor((text.length * 3) / 4));
    let buffer = 0;
    let bits = 0;
    let offset = 0;
    for (const char of text) {
      const value = ALPHABET.indexOf(char);
      if (value < 0) throw new Error("invalid base64url");
      buffer = ((buffer << 6) | value) & 0xffff;
      bits += 6;
      if (bits >= 8) { bits -= 8; bytes[offset++] = (buffer >> bits) & 0xff; }
    }
    return bytes;
  },
};
