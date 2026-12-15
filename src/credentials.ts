/** YouTube Music session used for authenticated `/player` requests. */
export type YouTubeCredentials = {
  cookie: string;
  visitorData: string;
};

/** Reads `YT_COOKIE` and `YT_VISITOR_DATA`; missing values become empty. */
export function loadCredentials(): YouTubeCredentials {
  return {
    cookie: Deno.env.get("YT_COOKIE")?.trim() ?? "",
    visitorData: decodeVisitorData(
      Deno.env.get("YT_VISITOR_DATA")?.trim() ?? "",
    ),
  };
}

/** Visitor data copied from a cookie jar or URL is often still percent-encoded. */
export function decodeVisitorData(value: string): string {
  if (!/%[0-9A-Fa-f]{2}/.test(value)) return value;
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export function describeCredentials(credentials: YouTubeCredentials): string {
  return [
    `cookie=${credentials.cookie ? "set" : "missing"}`,
    `SAPISID=${sapisid(credentials.cookie) ? "set" : "missing"}`,
    `visitorData=${credentials.visitorData ? "set" : "missing"}`,
  ].join(" ");
}

export function sapisid(cookie: string): string | null {
  for (const part of cookie.split(";")) {
    const separator = part.indexOf("=");
    if (separator > 0 && part.slice(0, separator).trim() === "SAPISID") {
      return part.slice(separator + 1).trim() || null;
    }
  }
  return null;
}
