import { createHash } from "node:crypto";

export function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

// YouTube serves one player build under several URL hashes. The registry keys
// aliases by this hash of the build's opening, so its definition must not
// change: MD5 of the first 10,000 UTF-16 code units, first 4 bytes as hex.
export function playerContentHash(playerJs: string): string {
  return createHash("md5").update(playerJs.slice(0, 10_000)).digest("hex")
    .slice(0, 8);
}
