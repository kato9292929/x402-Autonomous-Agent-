/**
 * Entity Secret ciphertext with WebCrypto (RSA-OAEP, SHA-256) — the same
 * encryption as client.ts encryptEntitySecret (node:crypto), for runtimes
 * without node:crypto's publicEncrypt (Cloudflare Workers). A fresh ciphertext
 * comes out of every call (OAEP padding is random), as Circle requires.
 */

const pemToDer = (pem: string): ArrayBuffer => {
  const b64 = pem.replace(/-----(BEGIN|END) [^-]+-----/g, "").replace(/\s+/g, "");
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out.buffer;
};

const hexToBytes = (hex: string): Uint8Array => {
  const h = hex.replace(/^0x/, "");
  if (!/^[0-9a-fA-F]*$/.test(h) || h.length % 2) throw new Error("entity secret is not hex");
  const out = new Uint8Array(h.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(h.slice(i * 2, i * 2 + 2), 16);
  return out;
};

const toB64 = (buf: ArrayBuffer): string => {
  const bytes = new Uint8Array(buf);
  let s = "";
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s);
};

export async function encryptEntitySecretWeb(entitySecretHex: string, publicKeyPem: string): Promise<string> {
  const key = await crypto.subtle.importKey("spki", pemToDer(publicKeyPem), { name: "RSA-OAEP", hash: "SHA-256" }, false, ["encrypt"]);
  const ct = await crypto.subtle.encrypt({ name: "RSA-OAEP" }, key, hexToBytes(entitySecretHex));
  return toB64(ct);
}
