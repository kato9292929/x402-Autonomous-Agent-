/** The WebCrypto ciphertext decrypts to the entity secret exactly as the node:crypto one does. */
import { test } from "node:test";
import assert from "node:assert/strict";
import * as nodeCrypto from "node:crypto";
import { encryptEntitySecretWeb } from "../circle/web-ciphertext";
import { encryptEntitySecret } from "../circle/client";

const { publicKey, privateKey } = nodeCrypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const pem = publicKey.export({ type: "spki", format: "pem" }).toString();
const secret = nodeCrypto.randomBytes(32).toString("hex");
const decrypt = (b64: string) =>
  nodeCrypto
    .privateDecrypt({ key: privateKey, padding: nodeCrypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" }, Buffer.from(b64, "base64"))
    .toString("hex");

test("WebCrypto RSA-OAEP/SHA-256 ciphertext decrypts to the entity secret", async () => {
  const a = await encryptEntitySecretWeb(secret, pem);
  const b = await encryptEntitySecretWeb(secret, pem);
  assert.equal(decrypt(a), secret);
  assert.notEqual(a, b, "fresh ciphertext every call");
  assert.equal(decrypt(encryptEntitySecret(secret, pem)), secret, "same scheme as the node:crypto path");
});

test("a non-hex entity secret is refused", async () => {
  await assert.rejects(encryptEntitySecretWeb("not-hex", pem), /not hex/);
});
