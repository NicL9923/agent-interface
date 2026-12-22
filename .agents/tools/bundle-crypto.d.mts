import type { KeyObject } from "node:crypto";
import type { Transform } from "node:stream";

export function fingerprint(publicKey: KeyObject): string;
export function generateBackupKeys(): { publicKey: string; privateKey: string };
export function readPublicKey(pem: string): KeyObject;
export function readPrivateKey(pem: string): KeyObject;
export function encryptStream(recipient: KeyObject): Transform;
export function decryptStream(privateKey: KeyObject): Transform;
