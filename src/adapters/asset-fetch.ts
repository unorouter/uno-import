// Asset URLs come from third-party JSON and reach the anonymous caller as
// base64, so a URL that escapes the allowlist would read local files or
// loopback services out through the import result.

import { createSafeFetch, isPublicIp } from "@unorouter/safe-fetch";

const TIMEOUT_MS = 15_000;
const MAX_BYTES = 5 * 1024 * 1024;

// A card only names a local file, loopback, a raw private address or a cluster name to read the
// pod. Loki pages on this line (CardImporterLocalFetchRefused).
const INTERNAL_NAME = /(^|\.)(local|internal|svc|localhost)$|cluster\.local$/;

// Logs a refused target when it points inside the pod or the cluster, from either path.
export function reportRefused(raw: string, local = false) {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return;
  }
  const host = url.hostname.toLowerCase();
  const literal = host.replace(/^\[(.*)\]$/, "$1");
  const inside =
    local ||
    !/^https?:$/.test(url.protocol) ||
    INTERNAL_NAME.test(host) ||
    (/^[\d.]+$|:/.test(literal) && !isPublicIp(literal));
  if (inside) console.warn(`[asset] refused ${url.protocol}//${url.host}`);
}

const guard = createSafeFetch({
  httpsOnly: true,
  timeoutMs: TIMEOUT_MS,
  maxBytes: MAX_BYTES,
  maxRedirects: 3,
  onBlocked: (raw, reason) => reportRefused(raw, reason === "local"),
});

// The type comes from the bytes, never from the header: only a real image leaves the importer, so
// whatever a card URL reaches can come back as a picture or not at all.
function imageType(b: Buffer): string | undefined {
  if (b.length < 12) return undefined;
  if (b[0] === 0x89 && b.toString("latin1", 1, 4) === "PNG") return "image/png";
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b.toString("latin1", 0, 4) === "GIF8") return "image/gif";
  if (b.toString("latin1", 0, 4) === "RIFF" && b.toString("latin1", 8, 12) === "WEBP") return "image/webp";
  if (b.toString("latin1", 4, 12) === "ftypavif") return "image/avif";
  return undefined;
}

export async function fetchImage(
  src: string,
  hosts: readonly string[],
): Promise<{ mimeType: string; base64: string } | undefined> {
  try {
    const res = await guard.safeFetchFollow(src, { allowHosts: hosts });
    const mimeType = imageType(res.buffer);
    if (res.status < 200 || res.status >= 300 || !mimeType) return undefined;
    return { mimeType, base64: res.buffer.toString("base64") };
  } catch {
    return undefined;
  }
}

// Text twin of fetchImage for lore files named inside a card.
export async function fetchText(
  src: string,
  hosts: readonly string[],
): Promise<string | undefined> {
  try {
    const res = await guard.safeFetchFollow(src, { allowHosts: hosts });
    if (res.status < 200 || res.status >= 300) return undefined;
    return res.buffer.toString("utf8");
  } catch {
    return undefined;
  }
}

// Asset hosts per source, "*." for subdomains. Assets are downloaded here, never inside the browser, whose Chrome
// reaches loopback and the cluster like any process in the pod.
export const RISU_ASSET_HOSTS = ["sv.risuai.xyz", "realm.risuai.net"];
export const JANITOR_ASSET_HOSTS = ["janitorsunite.b-cdn.net", "janitorai.com", "*.janitorai.com", "datacat.run", "*.datacat.run"];
export const GOOGLE_DOCS_ASSET_HOSTS = ["*.googleusercontent.com", "docs.google.com"];
