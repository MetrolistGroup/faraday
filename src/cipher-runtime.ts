import { fileURLToPath } from "node:url";
import { N_CLASS_RE, SIG_EXPRESSION_RE } from "./player-configs.ts";

export type CipherRequest = {
  playerJs: string;
  sigExpr: string;
  nClass: string;
  /** `signatureCipher` values from InnerTube `/player` responses. */
  signatureCiphers: string[];
};

export type NProbe = {
  input: string;
  output: string | null;
  /** The output is a new, URL-safe value of plausible length. */
  valid: boolean;
  error?: string;
};

export type CipherEvaluation = {
  /** Message of the error the player threw while loading, if any. */
  initError: string | null;
  nProbe: NProbe;
  /** One signed stream URL per input cipher, in order, when all succeeded. */
  urls?: string[];
  error?: string;
};

const STDOUT_LIMIT = 64 * 1024;
const STDERR_LIMIT = 32 * 1024;
const SANDBOX_SCRIPT = fileURLToPath(
  new URL("./cipher-sandbox.ts", import.meta.url),
);
const DENO_CONFIG = fileURLToPath(new URL("../deno.json", import.meta.url));

export function assertCandidate(sigExpr: string, nClass: string): void {
  if (!SIG_EXPRESSION_RE.test(sigExpr)) {
    throw new Error(`unsupported sig expression '${sigExpr}'`);
  }
  if (!N_CLASS_RE.test(nClass)) {
    throw new Error(`unsupported nClass '${nClass}'`);
  }
}

/**
 * Runs untrusted player code in a separate Deno process that has no file,
 * network or subprocess permissions, with bounded memory, output and time.
 */
export async function evaluateCipherCandidate(
  request: CipherRequest,
  timeoutMs = 15_000,
): Promise<CipherEvaluation> {
  assertCandidate(request.sigExpr, request.nClass);
  const denoDir = Deno.env.get("DENO_DIR");
  const child = new Deno.Command(Deno.execPath(), {
    args: [
      "run",
      "--quiet",
      "--cached-only",
      `--config=${DENO_CONFIG}`,
      "--allow-env",
      "--v8-flags=--max-old-space-size=256",
      SANDBOX_SCRIPT,
    ],
    clearEnv: true,
    env: denoDir ? { DENO_DIR: denoDir } : {},
    stdin: "piped",
    stdout: "piped",
    stderr: "piped",
  }).spawn();

  let failure: Error | null = null;
  const abort = (error: Error) => {
    if (failure) return;
    failure = error;
    try {
      child.kill("SIGKILL");
    } catch {
      // The process already exited.
    }
  };
  const timer = setTimeout(
    () => abort(new Error(`cipher runtime timed out after ${timeoutMs} ms`)),
    timeoutMs,
  );

  try {
    const [, stdout, stderr, status] = await Promise.all([
      writeAndClose(child.stdin, JSON.stringify(request)),
      readLimited(child.stdout, STDOUT_LIMIT, abort),
      readLimited(child.stderr, STDERR_LIMIT, abort),
      child.status,
    ]);
    if (failure) throw failure;
    if (!status.success) {
      const detail = stderr.trim();
      throw new Error(
        `cipher sandbox exited ${status.code}${detail ? `: ${detail}` : ""}`,
      );
    }
    return JSON.parse(stdout) as CipherEvaluation;
  } finally {
    clearTimeout(timer);
  }
}

async function writeAndClose(
  stream: WritableStream<Uint8Array>,
  text: string,
): Promise<void> {
  const writer = stream.getWriter();
  try {
    await writer.write(new TextEncoder().encode(text));
    await writer.close();
  } catch {
    // The sandbox exited before reading all input; its status reports why.
  }
}

async function readLimited(
  stream: ReadableStream<Uint8Array>,
  limit: number,
  abort: (error: Error) => void,
): Promise<string> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of stream) {
    total += chunk.byteLength;
    if (total > limit) {
      abort(new Error(`cipher sandbox output exceeded ${limit} bytes`));
      continue;
    }
    chunks.push(chunk);
  }
  const bytes = new Uint8Array(Math.min(total, limit));
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}
