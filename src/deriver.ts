import { playerContentHash } from "./hash.ts";
import type { PlayerConfigEntry } from "./player-configs.ts";

export type CandidatePair = { sig: string; nClass: string };

export type DerivedPlayerConfig = {
  contentHash: string;
  sts: number | null;
  /** Best guess from the URL-signing function; null when it was not found. */
  sig: string | null;
  nClass: string | null;
};

export type CandidateEnumeration = {
  sigExprs: string[];
  nClasses: string[];
  pairs: CandidatePair[];
};

const ID = "[A-Za-z0-9$_]{1,8}";
const NUM = "\\d+";

// The player's stream-URL signer creates the URL object with
// `X=new g.<nClass>(X,!0)`, marks it with `X.set("alr","yes")`, then stores the
// signature as `S=<sig>(a,b,<decode>(c,d,S))`. The validator confirms every
// guess against real streams, so these patterns only need to find candidates.
const SIGNER_RE = new RegExp(
  `new g\\.(${ID})\\([A-Za-z0-9$_]+,!0\\);[A-Za-z0-9$_]+\\.set\\("alr","yes"\\);` +
    `[^;]{0,40}?=(${ID})\\((${NUM}),(${NUM}),${ID}\\(${NUM},${NUM},`,
  "g",
);
const ALR_RE = /\.set\("alr","yes"\)/g;
const SIG_CALL_RE = new RegExp(
  `=(${ID})\\((${NUM}),(${NUM}),${ID}\\(${NUM},${NUM},`,
);
// URL classes whose instances are read back for the `n` parameter.
const N_CLASS_RE = new RegExp(
  `new g\\.(${ID})\\([^()]{0,80}\\)\\)?\\.get\\("n"\\)`,
  "g",
);
const STS_RE = /signatureTimestamp["']?\s*:\s*(\d{4,6})\b/;

function sigExpression(name: string, a: string, b: string): string {
  return `${name}(${a},${b},INPUT)`;
}

export function extractSignatureTimestamp(playerJs: string): number | null {
  const value = Number(STS_RE.exec(playerJs)?.[1] ?? 0);
  return value > 0 ? value : null;
}

export function derivePlayerConfigFromJs(
  playerJs: string,
): DerivedPlayerConfig {
  const signer = SIGNER_RE.exec(playerJs);
  SIGNER_RE.lastIndex = 0;
  const candidates = signer ? null : enumerateCandidatePairs(playerJs);
  return {
    contentHash: playerContentHash(playerJs),
    sts: extractSignatureTimestamp(playerJs),
    sig: signer
      ? sigExpression(signer[2], signer[3], signer[4])
      : candidates?.sigExprs[0] ?? null,
    nClass: signer ? signer[1] : candidates?.nClasses[0] ?? null,
  };
}

/** Every plausible sig and nClass, for the stream validator to try. */
export function enumerateCandidatePairs(
  playerJs: string,
): CandidateEnumeration {
  const sigExprs = new Set<string>();
  const nClasses = new Set<string>();

  for (const match of playerJs.matchAll(SIGNER_RE)) {
    sigExprs.add(sigExpression(match[2], match[3], match[4]));
    nClasses.add(match[1]);
  }
  for (const match of playerJs.matchAll(ALR_RE)) {
    const after = playerJs.slice(match.index, match.index + 200);
    const call = SIG_CALL_RE.exec(after);
    if (call) sigExprs.add(sigExpression(call[1], call[2], call[3]));
  }
  for (const match of playerJs.matchAll(N_CLASS_RE)) nClasses.add(match[1]);

  const pairs = [...sigExprs].flatMap((sig) =>
    [...nClasses].map((nClass) => ({ sig, nClass }))
  );
  return { sigExprs: [...sigExprs], nClasses: [...nClasses], pairs };
}

export function derivedToEntry(
  derived: DerivedPlayerConfig,
  playerHash: string,
): PlayerConfigEntry | null {
  if (!derived.sig || !derived.nClass || !derived.sts) return null;
  return entryFor(
    derived.sig,
    derived.nClass,
    derived.sts,
    playerHash,
    derived.contentHash,
  );
}

export function entryFor(
  sig: string,
  nClass: string,
  sts: number,
  playerHash: string,
  contentHash: string,
): PlayerConfigEntry {
  return contentHash === playerHash
    ? { sig, nClass, sts }
    : { sig, nClass, sts, aliases: [contentHash] };
}
