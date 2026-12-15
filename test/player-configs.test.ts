import { assertEquals, assertRejects } from "@std/assert";
import {
  formatPlayerConfigs,
  parsePlayerConfigs,
  type PlayerConfigsFile,
  writePlayerConfigEntry,
} from "../src/player-configs.ts";

const ENTRY = { sig: "fm(8,3275,INPUT)", nClass: "Xo", sts: 20796 };

function table(players: Record<string, unknown>): string {
  return JSON.stringify({ schemaVersion: 1, players });
}

Deno.test("aliases resolve to the same entry", () => {
  const parsed = parsePlayerConfigs(
    table({ fab9d203: { ...ENTRY, aliases: ["8241ad7e", "6a2b8527"] } }),
  );
  if (!parsed.ok) throw new Error(parsed.reason);
  assertEquals(parsed.byHash.size, 3);
  assertEquals(parsed.byHash.get("6a2b8527"), parsed.byHash.get("fab9d203"));
});

Deno.test("tables InnerTubeX would read differently are rejected", () => {
  const rejected = [
    "[]",
    '{"schemaVersion":2,"players":{}}',
    '{"schemaVersion":"1","players":{}}',
    '{"schemaVersion":1,"players":[]}',
    '{"schemaVersion":1,"players":',
    table({ FAB9D203: ENTRY }),
    table({ fab9d203: { ...ENTRY, sig: "fm(8,3275,INPUT);alert(1)" } }),
    table({ fab9d203: { ...ENTRY, nClass: "g.Xo" } }),
    table({ fab9d203: { ...ENTRY, sts: "20796" } }),
    table({ fab9d203: { ...ENTRY, sts: 2 ** 31 } }),
    table({ fab9d203: { ...ENTRY, aliases: null } }),
    table({ fab9d203: { ...ENTRY, aliases: ["fab9d203"] } }),
    table({ fab9d203: ENTRY, aaaa1111: { ...ENTRY, aliases: ["fab9d203"] } }),
  ];
  for (const text of rejected) {
    assertEquals(parsePlayerConfigs(text).ok, false, text);
  }
});

Deno.test("writing an entry keeps the table sorted and leaves it intact on conflict", async () => {
  const path = await Deno.makeTempFile({ suffix: ".json" });
  try {
    const initial: PlayerConfigsFile = {
      schemaVersion: 1,
      players: {
        bbbb2222: { ...ENTRY, sts: 20800 },
        aaaa1111: { ...ENTRY, sts: 20700, aliases: ["cccc3333"] },
      },
    };
    await Deno.writeTextFile(path, formatPlayerConfigs(initial));
    const before = await Deno.readTextFile(path);

    await assertRejects(() =>
      writePlayerConfigEntry(path, "dddd4444", {
        ...ENTRY,
        aliases: ["cccc3333"],
      })
    );
    assertEquals(await Deno.readTextFile(path), before);

    const updated = await writePlayerConfigEntry(path, "dddd4444", {
      ...ENTRY,
      sts: 20750,
    });
    assertEquals(Object.keys(updated.players), [
      "aaaa1111",
      "dddd4444",
      "bbbb2222",
    ]);
    assertEquals(await Deno.readTextFile(path), formatPlayerConfigs(updated));
  } finally {
    await Deno.remove(path);
  }
});
