import { assertEquals } from "@std/assert";
import { derivedToEntry, derivePlayerConfigFromJs } from "../src/deriver.ts";

// Shaped like the stream-URL signer and n reader in YouTube's player_ias builds.
const PLAYER = `var _yt_player={};(function(g){var window=this;
var cfg={signatureTimestamp:20796};
sXa=function(a){try{var b=(new g.Ab(a,!0)).get("n");return b}catch(c){}};
PP=function(a,b,c){b=b===void 0?"":b;c=c===void 0?"":c;a=new g.Xo(a,!0);a.set("alr","yes");c&&(c=fm(8,3275,gm(11,1187,c)),a[da[11]](b,Lr(5,3899,c)));return a};
})(_yt_player);`;

Deno.test("derives sig, nClass and sts from the stream-URL signer", () => {
  const derived = derivePlayerConfigFromJs(PLAYER);
  assertEquals(
    { sig: derived.sig, nClass: derived.nClass, sts: derived.sts },
    { sig: "fm(8,3275,INPUT)", nClass: "Xo", sts: 20796 },
  );
  assertEquals(derivedToEntry(derived, derived.contentHash), {
    sig: "fm(8,3275,INPUT)",
    nClass: "Xo",
    sts: 20796,
  });
  assertEquals(derivedToEntry(derived, "aaaa1111")?.aliases, [
    derived.contentHash,
  ]);
});

Deno.test("a player without a signer yields no entry", () => {
  const derived = derivePlayerConfigFromJs(
    "(function(g){var x={signatureTimestamp:20796};})(_yt_player);",
  );
  assertEquals(derived.sig, null);
  assertEquals(derivedToEntry(derived, "aaaa1111"), null);
});
