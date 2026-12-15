import { dirname } from "node:path";
import { loadConfig } from "../src/config.ts";
import {
  type PlayerRegistryEntry,
  readPlayerRegistry,
} from "../src/registry.ts";
import {
  formatPlayerConfigs,
  loadPlayerConfigsText,
} from "../src/player-configs.ts";

const config = loadConfig();
const registry = readPlayerRegistry(config.playerRegistryPath);
if (!registry) throw new Error(`missing ${config.playerRegistryPath}`);
const configText = await Deno.readTextFile(config.playerConfigsPath);
const configs = loadPlayerConfigsText(configText, config.playerConfigsPath);
// Hand edits can add values JSON.parse accepts but InnerTubeX does not, such as
// `1.0`; the file must be exactly what Faraday writes.
if (configText !== formatPlayerConfigs(configs.file)) {
  throw new Error(
    `${config.playerConfigsPath} is not in canonical form; rewrite it with Faraday`,
  );
}

for (const player of registry.players) {
  if (!configs.byHash.has(player.playerHash)) {
    throw new Error(
      `registry player ${player.playerHash} has no cipher config`,
    );
  }
  await verifyRelease(player);
}
if (!registry.current) throw new Error("registry.current is null");
if (!configs.byHash.has(registry.current.playerHash)) {
  throw new Error(
    `current player ${registry.current.playerHash} has no config`,
  );
}

console.log(
  `Verified ${registry.players.length} releases and ${configs.byHash.size} config hashes`,
);

async function verifyRelease(player: PlayerRegistryEntry): Promise<void> {
  const path = `${
    dirname(config.playerRegistryPath)
  }/releases/${player.playerHash}.json`;
  const value = JSON.parse(await Deno.readTextFile(path)) as Record<
    string,
    unknown
  >;
  if (
    value.schemaVersion !== 1 || value.playerHash !== player.playerHash ||
    value.playerUrl !== player.playerUrl || value.sha256 !== player.sha256 ||
    typeof value.generatedAt !== "string" ||
    new Date(value.generatedAt).toISOString() !== value.generatedAt
  ) {
    throw new Error(`release metadata does not match registry: ${path}`);
  }
}
