import crypto from "node:crypto";

export function generateToken(prefix: "ahadm" | "ahkey"): string {
  return `${prefix}_${crypto.randomBytes(32).toString("base64url")}`;
}

export function hashToken(token: string, pepper: string): string {
  return crypto.createHmac("sha256", pepper).update(token, "utf8").digest("hex");
}

export function safeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function tokenPrefix(token: string): string {
  return token.slice(0, 14);
}
