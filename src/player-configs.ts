import { dirname } from "node:path";

/** One cipher config, as InnerTubeX reads it from `player_configs.json`. */
export type PlayerConfigEntry = {
  /** Descrambler call with the scrambled signature as `INPUT`, e.g. `fm(8,3275,INPUT)`. */
  sig: string;
  /** Property of the player namespace `g` whose instances rewrite the `n` parameter. */
  nClass: string;
  /** The player's signatureTimestamp. */
  sts: number;
  /** Other player hashes that resolve to this entry. */
  aliases?: string[];
};

export type PlayerConfigsFile = {
  schemaVersion: number;
  players: Record<string, PlayerConfigEntry>;
};

export type PlayerConfigs = {
  file: PlayerConfigsFile;
  /** Every primary hash and alias, mapped to its entry. */
  byHash: Map<string, PlayerConfigEntry>;
};

export type ParsedPlayerConfigs =
  | ({ ok: true } & PlayerConfigs)
  | { ok: false; reason: string };

export const SCHEMA_VERSION = 1;
export const PLAYER_HASH_RE = /^[a-f0-9]{8}$/;
const IDENTIFIER = "[A-Za-z0-9$_]{1,8}";
export const SIG_EXPRESSION_RE = new RegExp(
  `^${IDENTIFIER}\\(\\d+,\\d+,INPUT\\)$`,
);
export const N_CLASS_RE = new RegExp(`^${IDENTIFIER}$`);
const MAX_INT32 = 2 ** 31 - 1;

export function isPlayerHash(value: unknown): value is string {
  return typeof value === "string" && PLAYER_HASH_RE.test(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function entryProblem(key: string, value: unknown): string | null {
  if (!isPlayerHash(key)) return "key is not a player hash";
  if (!isRecord(value)) return "entry is not an object";
  if (typeof value.sig !== "string" || !SIG_EXPRESSION_RE.test(value.sig)) {
    return "sig is not a descrambler call";
  }
  if (typeof value.nClass !== "string" || !N_CLASS_RE.test(value.nClass)) {
    return "nClass is not an identifier";
  }
  if (
    !Number.isInteger(value.sts) || (value.sts as number) <= 0 ||
    (value.sts as number) > MAX_INT32
  ) {
    return "sts is not a positive 32-bit integer";
  }
  if ("aliases" in value) {
    if (!Array.isArray(value.aliases)) return "aliases is not an array";
    if (!value.aliases.every(isPlayerHash)) {
      return "aliases contains something other than a player hash";
    }
  }
  return null;
}

/**
 * Parses and validates the config table. Any invalid entry or hash used twice
 * rejects the whole file, so Faraday never publishes a table InnerTubeX would
 * read differently.
 */
export function parsePlayerConfigs(jsonText: string): ParsedPlayerConfigs {
  let root: unknown;
  try {
    root = JSON.parse(jsonText);
  } catch (error) {
    return { ok: false, reason: `malformed JSON: ${errorMessage(error)}` };
  }
  if (!isRecord(root)) return { ok: false, reason: "root is not an object" };
  if (root.schemaVersion !== SCHEMA_VERSION) {
    return {
      ok: false,
      reason: `schemaVersion must be ${SCHEMA_VERSION}, got ${
        JSON.stringify(root.schemaVersion)
      }`,
    };
  }
  if (!isRecord(root.players)) {
    return { ok: false, reason: "players is not an object" };
  }

  const byHash = new Map<string, PlayerConfigEntry>();
  for (const [key, value] of Object.entries(root.players)) {
    const problem = entryProblem(key, value);
    if (problem) return { ok: false, reason: `player ${key}: ${problem}` };
    const entry = value as PlayerConfigEntry;
    for (const hash of [key, ...(entry.aliases ?? [])]) {
      if (byHash.has(hash)) {
        return {
          ok: false,
          reason: `player ${key}: hash ${hash} is used twice`,
        };
      }
      byHash.set(hash, entry);
    }
  }
  return { ok: true, file: root as PlayerConfigsFile, byHash };
}

/** Serializes the table in the stable order that keeps registry diffs small. */
export function formatPlayerConfigs(file: PlayerConfigsFile): string {
  const players = Object.fromEntries(
    Object.entries(file.players)
      .sort(([keyA, a], [keyB, b]) => a.sts - b.sts || keyA.localeCompare(keyB))
      .map(([hash, entry]) => [hash, normalizeEntry(entry)]),
  );
  return `${
    JSON.stringify({ schemaVersion: file.schemaVersion, players }, null, 2)
  }\n`;
}

function normalizeEntry(entry: PlayerConfigEntry): PlayerConfigEntry {
  const { sig, nClass, sts, aliases } = entry;
  return aliases?.length ? { sig, nClass, sts, aliases } : { sig, nClass, sts };
}

export function loadPlayerConfigsText(
  jsonText: string,
  label: string,
): PlayerConfigs {
  const parsed = parsePlayerConfigs(jsonText);
  if (!parsed.ok) throw new Error(`invalid ${label}: ${parsed.reason}`);
  return { file: parsed.file, byHash: parsed.byHash };
}

/** Reads and validates the table. A missing file throws Deno.errors.NotFound. */
export async function loadPlayerConfigs(path: string): Promise<PlayerConfigs> {
  return loadPlayerConfigsText(await Deno.readTextFile(path), path);
}

/**
 * Sets `players[playerHash]` in an existing table and rewrites it atomically.
 * The file is left untouched when the result would not validate.
 */
export async function writePlayerConfigEntry(
  path: string,
  playerHash: string,
  entry: PlayerConfigEntry,
): Promise<PlayerConfigsFile> {
  if (!isPlayerHash(playerHash)) {
    throw new Error(`invalid player hash '${playerHash}'`);
  }
  const { file } = await loadPlayerConfigs(path);
  const text = formatPlayerConfigs({
    ...file,
    players: { ...file.players, [playerHash]: entry },
  });
  const updated = loadPlayerConfigsText(text, path).file;
  await writeTextFileAtomic(path, text);
  return updated;
}

/** Finds the entry whose primary hash or aliases include any of `hashes`. */
export function findEntry(
  players: Record<string, PlayerConfigEntry>,
  ...hashes: string[]
): [string, PlayerConfigEntry] | null {
  for (const [key, entry] of Object.entries(players)) {
    if (hashes.some((hash) => hash === key || entry.aliases?.includes(hash))) {
      return [key, entry];
    }
  }
  return null;
}

/** One line ready to paste into `players`, for logs and Discord reports. */
export function formatEntryLine(
  playerHash: string,
  entry: PlayerConfigEntry,
): string {
  return `${JSON.stringify(playerHash)}: ${
    JSON.stringify(normalizeEntry(entry))
  }`;
}

export async function writeTextFileAtomic(
  path: string,
  text: string,
): Promise<void> {
  await Deno.mkdir(dirname(path), { recursive: true });
  const temporary = await Deno.makeTempFile({
    dir: dirname(path),
    prefix: ".faraday-",
  });
  try {
    await Deno.writeTextFile(temporary, text);
    await Deno.rename(temporary, path);
  } catch (error) {
    await Deno.remove(temporary).catch(() => {});
    throw error;
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
