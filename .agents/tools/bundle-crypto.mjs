// Public-key encryption for off-host backup bundles: an X25519 key agreement per bundle, then
// AES-256-GCM in 64 KiB chunks, so every byte is authenticated before anything reads it.
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
} from "node:crypto";
import { Transform } from "node:stream";

const magic = Buffer.from("wildbots-backup-v1\n");
const chunkSize = 64 * 1024;
const tagSize = 16;
// magic | recipient fingerprint (8) | ephemeral public key (32) | salt (16)
const headerSize = magic.length + 8 + 32 + 16;

const rawPublic = (key) => Buffer.from(key.export({ format: "jwk" }).x, "base64url");
const fromRaw = (raw) =>
  createPublicKey({
    key: { kty: "OKP", crv: "X25519", x: raw.toString("base64url") },
    format: "jwk",
  });
/** Names a key pair without revealing anything secret, to say which private key a bundle needs. */
export const fingerprint = (publicKey) =>
  createHash("sha256").update(rawPublic(publicKey)).digest().subarray(0, 8).toString("hex");

export function generateBackupKeys() {
  return generateKeyPairSync("x25519", {
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
}

/** The recipient a server encrypts to. A private key here is refused: it must stay off the server. */
export function readPublicKey(pem) {
  if (pem.includes("PRIVATE KEY"))
    throw new Error(
      "That file holds a private key. Keep it off this server and configure the .pub file instead.",
    );
  const key = createPublicKey(pem);
  if (key.asymmetricKeyType !== "x25519")
    throw new Error("The backup public key must be an X25519 key made with the keygen command.");
  return key;
}

export function readPrivateKey(pem) {
  const key = createPrivateKey(pem);
  if (key.asymmetricKeyType !== "x25519")
    throw new Error("The backup private key must be an X25519 key made with the keygen command.");
  return key;
}

const streamKey = (shared, header, recipient) =>
  Buffer.from(
    hkdfSync(
      "sha256",
      shared,
      header.subarray(-16),
      Buffer.concat([header, rawPublic(recipient)]),
      32,
    ),
  );
// A chunk counter plus a final-chunk flag, so reordered, dropped or appended chunks do not verify.
const nonce = (index, final) => {
  const value = Buffer.alloc(12);
  value.writeBigUInt64BE(BigInt(index), 3);
  value[11] = final ? 1 : 0;
  return value;
};

export function encryptStream(recipient) {
  const ephemeral = generateKeyPairSync("x25519");
  const header = Buffer.concat([
    magic,
    Buffer.from(fingerprint(recipient), "hex"),
    rawPublic(ephemeral.publicKey),
    randomBytes(16),
  ]);
  const key = streamKey(
    diffieHellman({ privateKey: ephemeral.privateKey, publicKey: recipient }),
    header,
    recipient,
  );
  let pending = Buffer.alloc(0),
    index = 0;
  const seal = (plain, final) => {
    const cipher = createCipheriv("aes-256-gcm", key, nonce(index++, final));
    return Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()]);
  };
  const stream = new Transform({
    transform(chunk, _encoding, done) {
      pending = Buffer.concat([pending, chunk]);
      // The last chunk is only known at the end, so always hold something back.
      while (pending.length > chunkSize) {
        this.push(seal(pending.subarray(0, chunkSize), false));
        pending = pending.subarray(chunkSize);
      }
      done();
    },
    flush(done) {
      done(null, seal(pending, true));
    },
  });
  stream.push(header);
  return stream;
}

const damaged = () =>
  new Error("The bundle is damaged or incomplete; it could not be authenticated.");

export function decryptStream(privateKey) {
  const recipient = createPublicKey(privateKey);
  const sealed = chunkSize + tagSize;
  let pending = Buffer.alloc(0),
    index = 0,
    key;
  const readHeader = () => {
    const header = pending.subarray(0, headerSize);
    if (!header.subarray(0, magic.length).equals(magic))
      throw new Error("This is not a WildBots backup bundle, or its start is damaged.");
    const wanted = header.subarray(magic.length, magic.length + 8).toString("hex");
    if (wanted !== fingerprint(recipient))
      throw new Error(
        `Wrong private key: the bundle was encrypted to key ${wanted}, and this is key ${fingerprint(recipient)}.`,
      );
    const ephemeral = fromRaw(header.subarray(magic.length + 8, magic.length + 40));
    key = streamKey(
      diffieHellman({ privateKey, publicKey: ephemeral }),
      Buffer.from(header),
      recipient,
    );
    pending = pending.subarray(headerSize);
  };
  const openChunk = (data, final) => {
    if (data.length < tagSize) throw damaged();
    const decipher = createDecipheriv("aes-256-gcm", key, nonce(index++, final));
    decipher.setAuthTag(data.subarray(-tagSize));
    try {
      return Buffer.concat([decipher.update(data.subarray(0, -tagSize)), decipher.final()]);
    } catch {
      throw damaged();
    }
  };
  return new Transform({
    transform(chunk, _encoding, done) {
      try {
        pending = Buffer.concat([pending, chunk]);
        if (!key && pending.length >= headerSize) readHeader();
        while (key && pending.length > sealed) {
          this.push(openChunk(pending.subarray(0, sealed), false));
          pending = pending.subarray(sealed);
        }
        done();
      } catch (error) {
        done(error);
      }
    },
    flush(done) {
      try {
        if (!key) throw damaged();
        done(null, openChunk(pending, true));
      } catch (error) {
        done(error);
      }
    },
  });
}
