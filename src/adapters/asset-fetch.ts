// Asset URLs come from third-party JSON and reach the anonymous caller as
// base64, so a URL that escapes the allowlist would read local files or
// loopback services out through the import result.

import { createSafeFetch } from "@unorouter/safe-fetch";

const TIMEOUT_MS = 15_000;
const MAX_BYTES = 5 * 1024 * 1024;

// A card only names a local file, loopback, a raw private address or a cluster name to read the
// pod. Loki pages on this line (CardImporterLocalFetchRefused).
const INTERNAL_NAME = /(^|\.)(local|internal|svc|localhost)$|cluster\.local$/;

const guard = createSafeFetch({
  httpsOnly: true,
  timeoutMs: TIMEOUT_MS,
  maxBytes: MAX_BYTES,
  maxRedirects: 3,
  onBlocked: (raw, reason) => {
    let target = raw.slice(0, 80);
    try {
      const url = new URL(raw);
      target = `${url.protocol}//${url.host}`;
      if (reason !== "local" && !INTERNAL_NAME.test(url.hostname.toLowerCase())) return;
    } catch {
      return;
    }
    console.warn(`[asset] refused ${target}`);
  },
});

export async function fetchImage(
  src: string,
  hosts: readonly string[],
): Promise<{ mimeType: string; base64: string } | undefined> {
  try {
    const res = await guard.safeFetchFollow(src, { allowHosts: hosts });
    const mimeType = res.contentType ?? "";
    if (res.status < 200 || res.status >= 300 || !/^image\//i.test(mimeType)) return undefined;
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

// Same limits for fetches that run inside the page. Interpolated into
// page.evaluate sources as `(<this>)(src, fallbackType, init)`; resolves to
// { mimeType, base64 } or null.
export const READ_ASSET_IN_PAGE = `async (src, fallbackType, init) => {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), ${TIMEOUT_MS});
  try {
    const r = await fetch(src, Object.assign({}, init, { signal: ctl.signal }));
    if (!r.ok || !r.body) return null;
    if (Number(r.headers.get("content-length")) > ${MAX_BYTES}) return null;
    const reader = r.body.getReader();
    const parts = [];
    let total = 0;
    for (;;) {
      const step = await reader.read();
      if (step.done) break;
      total += step.value.byteLength;
      if (total > ${MAX_BYTES}) return null;
      parts.push(step.value);
    }
    let bin = "";
    for (const part of parts) {
      for (let i = 0; i < part.length; i += 8192) {
        bin += String.fromCharCode.apply(null, part.subarray(i, i + 8192));
      }
    }
    return { mimeType: r.headers.get("content-type") || fallbackType, base64: btoa(bin) };
  } catch (e) {
    return null;
  } finally {
    clearTimeout(timer);
    ctl.abort();
  }
}`;
