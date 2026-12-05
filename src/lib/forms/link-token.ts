// Screening link tokens (server only: uses node:crypto). The candidate's link carries the token; the database stores
// only its SHA-256 (design 5.2 step 1). Kept apart from screening-rules.ts, which browser code imports.
import { createHash, randomBytes } from "node:crypto";

const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

// A new link: 32 random bytes as base64url (43 characters). Only the hash is stored.
export function newLinkToken(): { token: string; hash: string } {
  const token = randomBytes(32).toString("base64url");
  return { token, hash: sha256(token) };
}

export function hashLinkToken(token: string): string | null {
  return TOKEN.test(token) ? sha256(token) : null;
}
