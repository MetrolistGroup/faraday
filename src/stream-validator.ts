import { createHash } from "node:crypto";
import { evaluateCipherCandidate } from "./cipher-runtime.ts";
import { sapisid, type YouTubeCredentials } from "./credentials.ts";
import type { CandidatePair } from "./deriver.ts";
import { entryFor } from "./deriver.ts";
import type { PlayerConfigEntry } from "./player-configs.ts";

export type StreamMode = "guest" | "authenticated";

export type ValidationAttempt = CandidatePair & {
  nProbeValid: boolean | undefined;
  /** HTTP status, `a,b` for several samples, or `deob-fail:<reason>`. */
  status: number | string;
  sampleStatuses: Array<number | string>;
  works: boolean;
};

export type ValidationWinner = CandidatePair & {
  playerHash: string;
  contentHash: string;
  sts: number;
  entry: PlayerConfigEntry;
};

export type ValidationResult = {
  attempts: ValidationAttempt[];
  /** Set only when exactly one pair produced playable streams. */
  winner: ValidationWinner | null;
  ambiguous: boolean;
};

export type CdnProbeResult = {
  status: number | string;
  valid: boolean;
  bytesRead: number;
};

export type PlayerStreamProbe = {
  httpStatus: number;
  playability: string | null;
  audioCipherCount: number;
  signatureCipher: string | null;
  sParam: string | null;
};

type FetchOptions = {
  cred?: YouTubeCredentials | null;
  preferAuth?: boolean;
  timeoutMs?: number;
};

// Same identity InnerTubeX uses for its WEB_REMIX client.
const CLIENT_NAME = "WEB_REMIX";
const CLIENT_ID = "67";
const CLIENT_VERSION = "1.20260707.12.00";
const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:140.0) Gecko/20100101 Firefox/140.0";
const ORIGIN = "https://music.youtube.com";
const PLAYER_ENDPOINT = `${ORIGIN}/youtubei/v1/player?prettyPrint=false`;

const REQUEST_TIMEOUT_MS = 5_000;
const RETRY_TIMEOUT_MS = 15_000;
const RETRY_DELAY_MS = 1_000;
const RUNTIME_TIMEOUT_MS = 15_000;
const VALIDATION_DEADLINE_MS = 120_000;
const MAX_CANDIDATE_PAIRS = 24;
const CDN_ATTEMPTS = 3;
const CDN_RANGE = "bytes=0-131071";
const MIN_STREAM_BYTES = 1_024;
const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;
const CONTENT_RANGE_RE = /^bytes 0-\d+\/(\d+|\*)$/i;

function playerRequest(
  sts: number | null,
  videoId: string,
  credentials: YouTubeCredentials | null,
): { headers: Headers; body: string } {
  const headers = new Headers({
    "Content-Type": "application/json",
    "User-Agent": USER_AGENT,
    "X-Goog-Api-Format-Version": "1",
    "X-YouTube-Client-Name": CLIENT_ID,
    "X-YouTube-Client-Version": CLIENT_VERSION,
    "X-Origin": ORIGIN,
    "Referer": `${ORIGIN}/`,
  });
  const visitorData = credentials?.visitorData || undefined;
  if (visitorData) headers.set("X-Goog-Visitor-Id", visitorData);
  if (credentials?.cookie) {
    headers.set("cookie", credentials.cookie);
    const secret = sapisid(credentials.cookie);
    if (secret) {
      const now = Math.floor(Date.now() / 1000);
      const hash = createHash("sha1").update(`${now} ${secret} ${ORIGIN}`)
        .digest("hex");
      headers.set("Authorization", `SAPISIDHASH ${now}_${hash}`);
    }
  }
  const body = JSON.stringify({
    context: {
      client: {
        clientName: CLIENT_NAME,
        clientVersion: CLIENT_VERSION,
        visitorData,
      },
    },
    videoId,
    playbackContext: {
      contentPlaybackContext: sts === null ? {} : { signatureTimestamp: sts },
    },
  });
  return { headers, body };
}

/** POSTs to `/player`; the timeout also covers reading the body. */
async function postPlayer(
  headers: Headers,
  body: string,
  timeoutMs: number,
): Promise<{ status: number; text: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(PLAYER_ENDPOINT, {
      method: "POST",
      headers,
      body,
      signal: controller.signal,
    });
    return { status: response.status, text: await response.text() };
  } catch (error) {
    if (controller.signal.aborted) {
      throw new Error(`player request timed out after ${timeoutMs} ms`);
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

type PlayerResponse = {
  playabilityStatus?: { status?: string; reason?: string };
  streamingData?: {
    adaptiveFormats?: Array<{ mimeType?: string; signatureCipher?: string }>;
  };
};

function audioCiphers(response: PlayerResponse): string[] {
  return (response.streamingData?.adaptiveFormats ?? [])
    .filter((format) =>
      format.signatureCipher && format.mimeType?.startsWith("audio/")
    )
    .map((format) => format.signatureCipher!);
}

async function fetchCipher(
  sts: number,
  videoId: string,
  credentials: YouTubeCredentials | null,
  timeoutMs: number,
): Promise<string> {
  const request = playerRequest(sts, videoId, credentials);
  const { status, text } = await postPlayer(
    request.headers,
    request.body,
    timeoutMs,
  );
  if (status < 200 || status >= 300) {
    throw new Error(`player request failed: HTTP ${status}`);
  }
  if (!text) throw new Error("player response was empty");
  const response = JSON.parse(text) as PlayerResponse;
  const playability = response.playabilityStatus;
  if (playability?.status && playability.status !== "OK") {
    throw new Error(
      `player response not OK: ${playability.status} ${
        playability.reason ?? ""
      }`
        .trim(),
    );
  }
  const cipher = audioCiphers(response)[0];
  if (!cipher) {
    throw new Error("player response has no audio signatureCipher");
  }
  return cipher;
}

export function fetchSignatureCipherGuest(
  sts: number,
  videoId: string,
  timeoutMs = REQUEST_TIMEOUT_MS,
): Promise<string> {
  return fetchCipher(sts, videoId, null, timeoutMs);
}

/**
 * Fetches one audio signatureCipher, trying each mode twice. Authenticated
 * mode goes first when `preferAuth` is set and a cookie is available.
 */
export async function fetchSignatureCipher(
  sts: number,
  options: FetchOptions & { videoId?: string } = {},
): Promise<{ cipher: string; mode: StreamMode }> {
  const videoId = options.videoId ?? Deno.env.get("WARMUP_VIDEO_ID") ??
    "dQw4w9WgXcQ";
  const credentials = options.cred?.cookie ? options.cred : null;
  const modes: StreamMode[] = credentials && options.preferAuth
    ? ["authenticated", "guest"]
    : credentials
    ? ["guest", "authenticated"]
    : ["guest"];
  const timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
  const errors: string[] = [];

  for (const mode of modes) {
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt > 0) await delay(RETRY_DELAY_MS);
      try {
        const cipher = await fetchCipher(
          sts,
          videoId,
          mode === "authenticated" ? credentials : null,
          attempt > 0 ? Math.max(timeoutMs, RETRY_TIMEOUT_MS) : timeoutMs,
        );
        return { cipher, mode };
      } catch (error) {
        if (attempt > 0) errors.push(`${mode}: ${errorMessage(error)}`);
      }
    }
  }
  if (!credentials) errors.push("authenticated: YT_COOKIE is not configured");
  throw new Error(
    `could not fetch signatureCipher for ${videoId} (${errors.join("; ")})`,
  );
}

/**
 * Collects ciphers with two different signatures from the first videos that
 * work, so one lucky descrambler output cannot pass validation.
 */
export async function fetchValidationCiphers(
  sts: number,
  videoIds: string[],
  options: FetchOptions = {},
): Promise<{ ciphers: string[]; mode: StreamMode }> {
  const pool = [...new Set(videoIds)];
  if (pool.length < 2 || !pool.every((id) => VIDEO_ID_RE.test(id))) {
    throw new Error(
      "validation requires at least two distinct YouTube video IDs",
    );
  }

  const ciphers: string[] = [];
  const signatures = new Set<string>();
  const errors: string[] = [];
  let mode: StreamMode = "guest";
  for (const videoId of pool) {
    try {
      const result = await fetchSignatureCipher(sts, { ...options, videoId });
      const signature = new URLSearchParams(result.cipher).get("s");
      if (!signature || signatures.has(signature)) {
        throw new Error("player response did not provide a new signature");
      }
      signatures.add(signature);
      ciphers.push(result.cipher);
      if (result.mode === "authenticated") mode = "authenticated";
      if (ciphers.length === 2) return { ciphers, mode };
    } catch (error) {
      console.warn(
        `Skipping validation video ${videoId}: ${errorMessage(error)}`,
      );
      errors.push(`${videoId}: ${errorMessage(error)}`);
    }
  }
  throw new Error(
    `could not fetch two distinct validation ciphers (got ${ciphers.length}; ${
      errors.join("; ")
    })`,
  );
}

/** Guest `/player` call that reports what came back instead of throwing. */
export async function probePlayerStream(
  sts: number | null,
  videoId: string,
  options: { malformedBody?: boolean } = {},
): Promise<PlayerStreamProbe> {
  const request = playerRequest(sts, videoId, null);
  const { status, text } = await postPlayer(
    request.headers,
    options.malformedBody ? '{"invalid":true}' : request.body,
    REQUEST_TIMEOUT_MS,
  );
  let response: PlayerResponse = {};
  try {
    response = JSON.parse(text) as PlayerResponse;
  } catch {
    // Reported as no playability and no ciphers.
  }
  const ciphers = audioCiphers(response);
  return {
    httpStatus: status,
    playability: response.playabilityStatus?.status ?? null,
    audioCipherCount: ciphers.length,
    signatureCipher: ciphers[0] ?? null,
    sParam: ciphers[0] ? new URLSearchParams(ciphers[0]).get("s") : null,
  };
}

function isStreamUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "https:" &&
      url.hostname.endsWith(".googlevideo.com") &&
      url.pathname === "/videoplayback";
  } catch {
    return false;
  }
}

/**
 * Requests the first bytes of a stream. Only an HTTP 206 audio response from
 * googlevideo with at least 1 KiB of body proves the URL was signed correctly.
 */
export async function probeCdnStream(
  url: string,
  range = CDN_RANGE,
  timeoutMs = REQUEST_TIMEOUT_MS,
): Promise<CdnProbeResult> {
  if (!isStreamUrl(url)) {
    return {
      status: "ERR:not a googlevideo stream URL",
      valid: false,
      bytesRead: 0,
    };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      headers: { "User-Agent": USER_AGENT, "Range": range },
      signal: controller.signal,
    });
    const contentType = response.headers.get("content-type") ?? "";
    const contentRange = response.headers.get("content-range") ?? "";
    if (
      response.status !== 206 || !/^audio\//i.test(contentType) ||
      !CONTENT_RANGE_RE.test(contentRange) || !isStreamUrl(response.url) ||
      !response.body
    ) {
      await response.body?.cancel();
      return { status: response.status, valid: false, bytesRead: 0 };
    }
    const reader = response.body.getReader();
    let bytesRead = 0;
    while (bytesRead < MIN_STREAM_BYTES) {
      const { done, value } = await reader.read();
      if (done) break;
      bytesRead += value.byteLength;
    }
    await reader.cancel();
    return {
      status: response.status,
      valid: bytesRead >= MIN_STREAM_BYTES,
      bytesRead,
    };
  } catch (error) {
    return {
      status: `ERR:${errorMessage(error).slice(0, 30)}`,
      valid: false,
      bytesRead: 0,
    };
  } finally {
    clearTimeout(timer);
  }
}

class DeadlineError extends Error {
  constructor() {
    super("candidate validation deadline exceeded");
  }
}

/**
 * Signs every cipher with each candidate pair in the sandbox and requests the
 * resulting streams. A pair works only when its n transform looks valid and
 * every stream answers with audio bytes.
 */
export async function validateCandidatePairs(
  playerJs: string,
  playerHash: string,
  contentHash: string,
  sts: number,
  signatureCiphers: string | string[],
  pairs: CandidatePair[],
  options: {
    timeoutMs?: number;
    runtimeTimeoutMs?: number;
    deadlineMs?: number;
  } = {},
): Promise<ValidationResult> {
  if (pairs.length > MAX_CANDIDATE_PAIRS) {
    throw new Error(
      `refusing to validate ${pairs.length} candidate pairs (max ${MAX_CANDIDATE_PAIRS})`,
    );
  }
  const ciphers = typeof signatureCiphers === "string"
    ? [signatureCiphers]
    : signatureCiphers;
  if (ciphers.length === 0) {
    throw new Error("at least one signatureCipher is required");
  }
  const signatures = ciphers.map((cipher) =>
    new URLSearchParams(cipher).get("s")
  );
  if (signatures.some((signature) => !signature)) {
    throw new Error("signatureCipher missing s");
  }
  if (new Set(signatures).size !== signatures.length) {
    throw new Error("validation signatureCipher samples must be distinct");
  }

  const timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
  const deadline = Date.now() + (options.deadlineMs ?? VALIDATION_DEADLINE_MS);
  const timeLeft = () => deadline - Date.now();
  const attempts: ValidationAttempt[] = [];
  let complete = true;

  for (const pair of pairs) {
    const attempt: ValidationAttempt = {
      ...pair,
      nProbeValid: undefined,
      status: "",
      sampleStatuses: [],
      works: false,
    };
    attempts.push(attempt);
    try {
      if (timeLeft() <= 0) throw new DeadlineError();
      const evaluation = await evaluateCipherCandidate(
        {
          playerJs,
          sigExpr: pair.sig,
          nClass: pair.nClass,
          signatureCiphers: ciphers,
        },
        Math.min(options.runtimeTimeoutMs ?? RUNTIME_TIMEOUT_MS, timeLeft()),
      );
      attempt.nProbeValid = evaluation.nProbe.valid;
      if (evaluation.error || !evaluation.urls) {
        throw new Error(evaluation.error ?? "cipher returned no URLs");
      }
      const probes = [];
      for (const url of evaluation.urls) {
        probes.push(await probeWithRetry(url, timeoutMs, timeLeft));
      }
      attempt.sampleStatuses = probes.map((probe) => probe.status);
      attempt.status = probes.length === 1
        ? probes[0].status
        : attempt.sampleStatuses.join(",");
      attempt.works = evaluation.nProbe.valid &&
        probes.length === ciphers.length && probes.every((probe) =>
          probe.valid
        );
    } catch (error) {
      attempt.status = `deob-fail:${errorMessage(error).slice(0, 60)}`;
      attempt.sampleStatuses = [attempt.status];
      attempt.works = false;
      if (error instanceof DeadlineError) complete = false;
    }
  }

  // A pair cut off by the deadline might also have worked, so a run that did
  // not finish cannot prove that a single pair is the only working one.
  const working = attempts.filter((attempt) => attempt.works);
  const winner = complete && working.length === 1
    ? {
      playerHash,
      contentHash,
      sts,
      sig: working[0].sig,
      nClass: working[0].nClass,
      entry: entryFor(
        working[0].sig,
        working[0].nClass,
        sts,
        playerHash,
        contentHash,
      ),
    }
    : null;
  return { attempts, winner, ambiguous: working.length > 1 };
}

/** Retries transport errors only; an HTTP answer is final. */
async function probeWithRetry(
  url: string,
  timeoutMs: number,
  timeLeft: () => number,
): Promise<CdnProbeResult> {
  let result: CdnProbeResult | null = null;
  for (let attempt = 0; attempt < CDN_ATTEMPTS; attempt++) {
    if (attempt > 0) {
      const wait = Math.min(RETRY_DELAY_MS, timeLeft());
      if (wait > 0) await delay(wait);
    }
    if (timeLeft() <= 0) throw new DeadlineError();
    const limit = attempt > 0
      ? Math.max(timeoutMs, RETRY_TIMEOUT_MS)
      : timeoutMs;
    result = await probeCdnStream(url, CDN_RANGE, Math.min(limit, timeLeft()));
    if (result.valid || typeof result.status === "number") return result;
  }
  return result!;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
