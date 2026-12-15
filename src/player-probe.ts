import { dirname } from "node:path";
import type { Config } from "./config.ts";
import { sha256Hex } from "./hash.ts";
import { fetchPlayerJs, normalizePlayerUrl } from "./player-source.ts";
import {
  extractPlayerHash,
  type PlayerRegistry,
  type PlayerReleaseRecord,
  readPlayerRegistry,
  validatePlayerRegistry,
} from "./registry.ts";
import { loadCredentials } from "./credentials.ts";
import {
  type CandidatePair,
  derivedToEntry,
  derivePlayerConfigFromJs,
  enumerateCandidatePairs,
} from "./deriver.ts";
import {
  findEntry,
  formatEntryLine,
  loadPlayerConfigs,
  type PlayerConfigEntry,
  type PlayerConfigs,
  writePlayerConfigEntry,
  writeTextFileAtomic,
} from "./player-configs.ts";
import {
  fetchValidationCiphers,
  validateCandidatePairs,
} from "./stream-validator.ts";
import { candidateForHash, discoverPlayerCandidates } from "./warmup.ts";

export type ProbeStage =
  | "discovery"
  | "state"
  | "fetch"
  | "derivation"
  | "cipher-fetch"
  | "stream-validation"
  | "write";

export type ProbeFailure = {
  stage: ProbeStage;
  playerHash: string;
  playerUrl?: string;
  message: string;
  details?: Record<string, unknown>;
};

export type ProbeSuccess = {
  playerHash: string;
  playerUrl: string;
  action:
    | "unchanged"
    | "new-player"
    | "current-updated"
    | "registry-updated"
    | "stream-validated"
    | "derived-and-written";
  streamMode: "guest" | "authenticated" | null;
  newPlayerHashes?: string[];
  currentPlayerHash?: string;
};

export type ProbeResult =
  | { ok: true; success: ProbeSuccess }
  | { ok: false; failure: ProbeFailure };

export async function runPlayerProbe(
  config: Config,
  options: {
    checkOnly?: boolean;
    playerHash?: string;
    updateCurrent?: boolean;
  } = {},
): Promise<ProbeResult> {
  const now = new Date().toISOString();
  const registryPath = config.playerRegistryPath;
  const registryDir = dirname(registryPath);

  let candidates;
  try {
    candidates = options.playerHash
      ? [candidateForHash(options.playerHash, "configured")]
      : await discoverPlayerCandidates(config);
  } catch (error) {
    return fail(
      "discovery",
      "unknown",
      error instanceof Error ? error.message : String(error),
    );
  }

  let registry: PlayerRegistry;
  let configs: PlayerConfigs;
  try {
    registry = readPlayerRegistry(registryPath) ??
      ({
        schemaVersion: 1,
        updatedAt: now,
        current: null,
        players: [],
      } satisfies PlayerRegistry);
    configs = await loadPlayerConfigs(config.playerConfigsPath);
  } catch (error) {
    return fail(
      "state",
      "unknown",
      error instanceof Error ? error.message : String(error),
    );
  }

  const candidate =
    candidates.find((item) => !configs.byHash.has(item.playerHash)) ??
      candidates.find((item) => item.source === "configured") ??
      candidates[0];
  if (!candidate) return fail("discovery", "unknown", "no player candidate");
  const playerUrl = normalizePlayerUrl(candidate.playerUrl, true);
  const playerHash = extractPlayerHash(playerUrl);

  if (configs.byHash.has(playerHash)) {
    const existing = registry.players.find((player) =>
      player.playerHash === playerHash
    );
    if (
      !options.checkOnly && options.updateCurrent !== false && existing &&
      (registry.current?.playerHash !== playerHash ||
        registry.current.playerUrl !== playerUrl)
    ) {
      registry.current = { playerHash, playerUrl, discoveredAt: now };
      registry.updatedAt = now;
      try {
        await writeRegistry(registryPath, registry);
      } catch (error) {
        return fail(
          "write",
          playerHash,
          error instanceof Error ? error.message : String(error),
          { playerUrl, registryPath },
        );
      }
      return {
        ok: true,
        success: {
          playerHash,
          playerUrl,
          action: "current-updated",
          streamMode: null,
        },
      };
    }
    return {
      ok: true,
      success: {
        playerHash,
        playerUrl,
        action: "unchanged",
        streamMode: null,
      },
    };
  }
  if (options.checkOnly) {
    const newPlayerHashes = candidates
      .filter((item) => !configs.byHash.has(item.playerHash))
      .map((item) => item.playerHash);
    return {
      ok: true,
      success: {
        playerHash,
        playerUrl,
        action: "new-player",
        streamMode: null,
        newPlayerHashes,
        currentPlayerHash: candidates[0]?.playerHash,
      },
    };
  }

  let playerJs: string;
  try {
    playerJs = await fetchPlayerJs(playerUrl, config);
  } catch (error) {
    return fail(
      "fetch",
      playerHash,
      error instanceof Error ? error.message : String(error),
      { playerUrl },
    );
  }

  const sha256 = sha256Hex(playerJs);
  const derived = derivePlayerConfigFromJs(playerJs);
  if (!derived.sts) {
    return fail(
      "derivation",
      playerHash,
      "could not extract sts from player.js",
      {
        playerUrl,
        derived,
      },
    );
  }

  const committed = findEntry(
    configs.file.players,
    playerHash,
    derived.contentHash,
  );

  let signatureCiphers: string[];
  let streamMode: "guest" | "authenticated";
  try {
    const cred = loadCredentials();
    const samples = await fetchValidationCiphers(
      derived.sts,
      config.validationVideoIds,
      {
        cred,
        preferAuth: !!cred.cookie,
        timeoutMs: config.fetchTimeoutMs,
      },
    );
    signatureCiphers = samples.ciphers;
    streamMode = samples.mode;
  } catch (error) {
    return fail(
      "cipher-fetch",
      playerHash,
      error instanceof Error ? error.message : String(error),
      { playerUrl, sts: derived.sts },
    );
  }

  if (committed) {
    const [primaryHash, committedEntry] = committed;
    let validation;
    try {
      validation = await validateCandidatePairs(
        playerJs,
        playerHash,
        derived.contentHash,
        derived.sts,
        signatureCiphers,
        [{ sig: committedEntry.sig, nClass: committedEntry.nClass }],
        { timeoutMs: config.fetchTimeoutMs },
      );
    } catch (error) {
      return fail(
        "stream-validation",
        playerHash,
        error instanceof Error ? error.message : String(error),
        { playerUrl, source: candidate.source },
      );
    }
    if (!validation.winner) {
      return fail(
        "stream-validation",
        playerHash,
        validation.ambiguous
          ? "committed player config validation was ambiguous"
          : "committed player config failed strict HTTP 206 stream checks",
        {
          playerUrl,
          sts: derived.sts,
          config: committedEntry,
          attempts: validation.attempts,
          streamMode,
        },
      );
    }

    const aliases = [
      ...new Set([
        ...(committedEntry.aliases ?? []),
        playerHash,
        derived.contentHash,
      ].filter((hash) => hash !== primaryHash)),
    ];
    const repairedEntry: PlayerConfigEntry = {
      ...committedEntry,
      sts: derived.sts,
      ...(aliases.length > 0 ? { aliases } : {}),
    };
    const needsConfigUpdate = JSON.stringify(repairedEntry) !==
      JSON.stringify(committedEntry);
    if (needsConfigUpdate) {
      try {
        await writePlayerConfigEntry(
          config.playerConfigsPath,
          primaryHash,
          repairedEntry,
        );
      } catch (error) {
        return fail(
          "write",
          playerHash,
          error instanceof Error ? error.message : String(error),
          { playerUrl, primaryHash, repairedEntry },
        );
      }
    }

    const existing = registry.players.find((player) =>
      player.playerHash === playerHash
    );
    const releasePath = releasePathFor(registryDir, playerHash);
    const releaseTag = `player-${playerHash}`;
    const needsRegistryUpdate = needsConfigUpdate || !existing ||
      (options.updateCurrent !== false &&
        (registry.current?.playerHash !== playerHash ||
          registry.current?.playerUrl !== playerUrl)) ||
      existing.playerUrl !== playerUrl ||
      existing.sha256 !== sha256 ||
      existing.configPath !== config.playerConfigsPath ||
      existing.releaseTag !== releaseTag ||
      existing.status !== "validated" ||
      existing.validator !== "faraday";

    if (!needsRegistryUpdate) {
      return {
        ok: true,
        success: {
          playerHash,
          playerUrl,
          action: "unchanged",
          streamMode,
        },
      };
    }

    if (options.updateCurrent !== false) {
      registry.current = { playerHash, playerUrl, discoveredAt: now };
    }
    if (existing) {
      existing.playerUrl = playerUrl;
      existing.sha256 = sha256;
      existing.configPath = config.playerConfigsPath;
      existing.releaseTag = releaseTag;
      existing.status = "validated";
      existing.validator = "faraday";
    } else {
      registry.players.push({
        playerHash,
        playerUrl,
        sha256,
        firstSeenAt: now,
        status: "validated",
        validator: "faraday",
        configPath: config.playerConfigsPath,
        releaseTag,
      });
    }
    registry.players.sort((a, b) => a.playerHash.localeCompare(b.playerHash));
    registry.updatedAt = now;
    try {
      await writeReleaseAndRegistry(
        releasePath,
        {
          schemaVersion: 1,
          generatedAt: now,
          playerHash,
          playerUrl,
          sha256,
        },
        registryPath,
        registry,
      );
    } catch (error) {
      return fail(
        "write",
        playerHash,
        error instanceof Error ? error.message : String(error),
        { playerUrl, releasePath, registryPath },
      );
    }

    return {
      ok: true,
      success: {
        playerHash,
        playerUrl,
        action: existing ? "registry-updated" : "stream-validated",
        streamMode,
      },
    };
  }

  const derivedEntry = derivedToEntry(derived, playerHash);
  const enumerated = enumerateCandidatePairs(playerJs);
  const pairs = derivedEntry
    ? [
      { sig: derivedEntry.sig, nClass: derivedEntry.nClass },
      ...enumerated.pairs,
    ]
    : enumerated.pairs;
  const uniquePairs = dedupePairs(pairs);

  if (!uniquePairs.length) {
    return fail(
      "derivation",
      playerHash,
      "no sig/nClass candidates extracted",
      {
        playerUrl,
        derived,
      },
    );
  }

  let validation;
  try {
    validation = await validateCandidatePairs(
      playerJs,
      playerHash,
      derived.contentHash,
      derived.sts,
      signatureCiphers,
      uniquePairs,
      { timeoutMs: config.fetchTimeoutMs },
    );
  } catch (error) {
    return fail(
      "stream-validation",
      playerHash,
      error instanceof Error ? error.message : String(error),
      { playerUrl, candidateCount: uniquePairs.length },
    );
  }

  if (!validation.winner) {
    return fail(
      "stream-validation",
      playerHash,
      validation.ambiguous
        ? "multiple candidate pairs passed strict stream validation"
        : "no candidate passed strict HTTP 206 stream validation",
      {
        playerUrl,
        derived,
        derivedEntry,
        attempts: validation.attempts,
        streamMode,
        pasteReady: derivedEntry
          ? formatEntryLine(playerHash, derivedEntry)
          : null,
      },
    );
  }

  try {
    await writePlayerConfigEntry(
      config.playerConfigsPath,
      validation.winner.playerHash,
      validation.winner.entry,
    );
  } catch (error) {
    return fail(
      "write",
      playerHash,
      error instanceof Error ? error.message : String(error),
      { playerUrl, winner: validation.winner },
    );
  }

  const existing = registry.players.find((player) =>
    player.playerHash === playerHash
  );
  if (options.updateCurrent !== false) {
    registry.current = { playerHash, playerUrl, discoveredAt: now };
  }
  const releasePath = releasePathFor(registryDir, playerHash);
  const releaseTag = `player-${playerHash}`;
  if (existing) {
    existing.playerUrl = playerUrl;
    existing.sha256 = sha256;
    existing.configPath = config.playerConfigsPath;
    existing.releaseTag = releaseTag;
    existing.status = "validated";
    existing.validator = "faraday";
  } else {
    registry.players.push({
      playerHash,
      playerUrl,
      sha256,
      firstSeenAt: now,
      status: "validated",
      validator: "faraday",
      configPath: config.playerConfigsPath,
      releaseTag,
    });
  }
  registry.players.sort((a, b) => a.playerHash.localeCompare(b.playerHash));
  registry.updatedAt = now;
  try {
    await writeReleaseAndRegistry(
      releasePath,
      {
        schemaVersion: 1,
        generatedAt: now,
        playerHash,
        playerUrl,
        sha256,
      },
      registryPath,
      registry,
    );
  } catch (error) {
    return fail(
      "write",
      playerHash,
      error instanceof Error ? error.message : String(error),
      { playerUrl, releasePath, registryPath },
    );
  }

  return {
    ok: true,
    success: {
      playerHash,
      playerUrl,
      action: "derived-and-written",
      streamMode,
    },
  };
}

function dedupePairs(pairs: CandidatePair[]): CandidatePair[] {
  const seen = new Set<string>();
  const out: CandidatePair[] = [];
  for (const pair of pairs) {
    const key = `${pair.sig}\0${pair.nClass}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(pair);
  }
  return out;
}

function releasePathFor(registryDir: string, hash: string): string {
  const prefix = registryDir === "." ? "" : `${registryDir}/`;
  return `${prefix}releases/${hash}.json`;
}

function fail(
  stage: ProbeStage,
  playerHash: string,
  message: string,
  details?: Record<string, unknown>,
): ProbeResult {
  return {
    ok: false,
    failure: {
      stage,
      playerHash,
      playerUrl: typeof details?.playerUrl === "string"
        ? details.playerUrl
        : undefined,
      message,
      details,
    },
  };
}

async function writeReleaseAndRegistry(
  releasePath: string,
  release: PlayerReleaseRecord,
  registryPath: string,
  registry: PlayerRegistry,
): Promise<void> {
  await writeTextFileAtomic(
    releasePath,
    `${JSON.stringify(release, null, 2)}\n`,
  );
  await writeRegistry(registryPath, registry);
}

async function writeRegistry(
  registryPath: string,
  registry: PlayerRegistry,
): Promise<void> {
  validatePlayerRegistry(registry, registryPath);
  await writeTextFileAtomic(
    registryPath,
    `${JSON.stringify(registry, null, 2)}\n`,
  );
}
