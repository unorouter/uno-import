import { Elysia } from "elysia";

// The pod's own view of its network, which no route from outside can see: the VPN
// exit, whether datacat answers through it, and what the worker's Chrome has open.
// Behind the API token like every route that is not health or jobs.

type Probe = { status?: number; body?: string; error?: string; ms: number };

async function probe(url: string, timeoutMs: number): Promise<Probe> {
  const start = performance.now();
  try {
    // fetch-ok: callers pass fixed probe URLs only
    const res = await fetch(url, {
      signal: AbortSignal.timeout(timeoutMs),
      redirect: "manual",
    });
    const body = (await res.text()).slice(0, 300);
    return { status: res.status, body, ms: Math.round(performance.now() - start) };
  } catch (err) {
    return { error: String(err), ms: Math.round(performance.now() - start) };
  }
}

async function browserTargets() {
  const base = process.env.BROWSER_URL;
  if (!base) return { error: "BROWSER_URL is not set" };
  try {
    // fetch-ok: fixed loopback URL of our own browser container
    const res = await fetch(`${base}/json`, {
      signal: AbortSignal.timeout(5_000),
    });
    const list: Array<{ type?: string; url?: string }> = await res.json();
    return { targets: list.map((t) => ({ type: t.type, url: t.url })) };
  } catch (err) {
    return { error: String(err) };
  }
}

export const diagRoutes = new Elysia().get("/api/diag", async () => {
  const [publicIp, datacat, browser] = await Promise.all([
    probe("http://127.0.0.1:8000/v1/publicip/ip", 8_000),
    probe("https://datacat.run/fresh", 20_000),
    browserTargets(),
  ]);
  return {
    publicIp,
    datacat: { status: datacat.status, error: datacat.error, ms: datacat.ms },
    browser,
  };
});
