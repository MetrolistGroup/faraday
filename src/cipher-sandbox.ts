// Child process for cipher-runtime.ts. It runs without file, network or
// subprocess permissions: it reads one CipherRequest on stdin and writes one
// CipherEvaluation on stdout.
import { JSDOM, VirtualConsole } from "jsdom";
import {
  assertCandidate,
  type CipherEvaluation,
  type CipherRequest,
  type NProbe,
} from "./cipher-runtime.ts";

type Hooks = {
  sig(input: string): unknown;
  n(input: string): unknown;
};

const PLAYER_CLOSE = "})(_yt_player);";
const N_PROBE_INPUT = "Faraday0nProbe7x";
const N_VALUE_RE = /^[A-Za-z0-9_-]{5,}$/;

function evaluate(request: CipherRequest): CipherEvaluation {
  assertCandidate(request.sigExpr, request.nClass);
  const closeAt = request.playerJs.lastIndexOf(PLAYER_CLOSE);
  if (closeAt < 0) {
    return {
      initError: "player closure not found",
      nProbe: { input: N_PROBE_INPUT, output: null, valid: false },
      error: "cipher functions unavailable",
    };
  }

  // The hooks go inside the player's closure, where `g` and the descrambler
  // functions are in scope, and hang off the exported `_yt_player` object.
  const hooks = `g.__faraday={sig:function(INPUT){return ${request.sigExpr}},` +
    `n:function(v){return new g.${request.nClass}(` +
    `"https://rr1---sn-faraday.googlevideo.com/videoplayback?n="+v,!0).get("n")}};`;
  const code = request.playerJs.slice(0, closeAt) + hooks +
    request.playerJs.slice(closeAt);

  const { window } = new JSDOM("", {
    url: "https://www.youtube.com/",
    runScripts: "outside-only",
    pretendToBeVisual: true,
    virtualConsole: new VirtualConsole(),
  });
  Object.assign(window, { TextEncoder, TextDecoder, _yt_player: {} });

  let initError: string | null = null;
  try {
    window.eval(code);
  } catch (error) {
    initError = errorMessage(error);
  }

  const exported = (window as unknown as { _yt_player?: { __faraday?: Hooks } })
    ._yt_player?.__faraday;
  const nProbe = probeN(exported);
  if (!exported) {
    return { initError, nProbe, error: "cipher functions unavailable" };
  }
  try {
    return {
      initError,
      nProbe,
      urls: request.signatureCiphers.map((cipher) => signUrl(cipher, exported)),
    };
  } catch (error) {
    return { initError, nProbe, error: errorMessage(error) };
  }
}

function probeN(hooks: Hooks | undefined): NProbe {
  if (!hooks) return { input: N_PROBE_INPUT, output: null, valid: false };
  try {
    const output = hooks.n(N_PROBE_INPUT);
    return {
      input: N_PROBE_INPUT,
      output: output == null ? null : String(output),
      valid: isTransformedN(N_PROBE_INPUT, output),
    };
  } catch (error) {
    return {
      input: N_PROBE_INPUT,
      output: null,
      valid: false,
      error: errorMessage(error),
    };
  }
}

function isTransformedN(input: string, output: unknown): output is string {
  return typeof output === "string" && output !== input &&
    N_VALUE_RE.test(output);
}

/** Builds the playable URL from a signatureCipher, like a client would. */
function signUrl(cipher: string, hooks: Hooks): string {
  const params = new Map<string, string>();
  for (const part of cipher.split("&")) {
    const split = part.indexOf("=");
    const key = decodeURIComponent(split < 0 ? part : part.slice(0, split));
    if (key && !params.has(key)) {
      params.set(
        key,
        split < 0 ? "" : decodeURIComponent(part.slice(split + 1)),
      );
    }
  }
  const scrambled = params.get("s");
  const baseUrl = params.get("url");
  if (!scrambled || !baseUrl) {
    throw new Error("signatureCipher missing s or url");
  }

  const signature = hooks.sig(scrambled);
  if (typeof signature !== "string" || !signature) {
    throw new Error("sig did not return a signature");
  }
  let url = `${baseUrl}${baseUrl.includes("?") ? "&" : "?"}${
    encodeURIComponent(params.get("sp") || "signature")
  }=${encodeURIComponent(signature)}`;

  const nParam = /([?&]n=)([^&#]*)/.exec(url);
  if (nParam) {
    const input = decodeURIComponent(nParam[2]);
    // The n probe already checks that the transform changes values.
    const output = hooks.n(input);
    if (typeof output !== "string" || !N_VALUE_RE.test(output)) {
      throw new Error("n did not return a URL-safe value");
    }
    const start = nParam.index + nParam[1].length;
    url = url.slice(0, start) + encodeURIComponent(output) +
      url.slice(start + nParam[2].length);
  }
  return url;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const request = JSON.parse(
  await new Response(Deno.stdin.readable).text(),
) as CipherRequest;
const result = evaluate(request);
await new Response(JSON.stringify(result)).body!.pipeTo(Deno.stdout.writable);
// Timers the player scheduled would otherwise keep the process alive until the
// parent's timeout kills it and discards this result.
Deno.exit(0);
