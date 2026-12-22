import { readFileSync } from "node:fs";
import { launchBrowser } from "./browser";

// Runs in the browser container. Chrome renders pages from strangers without its own
// sandbox, so whatever breaks out of it lands here: no secret in the environment, no root,
// and another user than the API, whose /proc entries it cannot read.

const CDP_PORT = 9222;
const STATUS_PORT = 4001;
// Launches in a row that never came up before the kubelet gets to restart the container.
const MAX_FAILED_LAUNCHES = 5;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// cgroup v2 on Talos; null when unlimited or unreadable, which disables the guard.
function memoryShare(): number | null {
  try {
    const max = readFileSync("/sys/fs/cgroup/memory.max", "utf8").trim();
    if (max === "max") return null;
    const current = readFileSync("/sys/fs/cgroup/memory.current", "utf8");
    return Number(current) / Number(max);
  } catch {
    return null;
  }
}

export async function runBrowserHost(): Promise<void> {
  Bun.serve({
    port: STATUS_PORT,
    hostname: "127.0.0.1",
    fetch: () => Response.json({ memoryShare: memoryShare() }),
  });

  let stopping = false;
  let failed = 0;
  for (;;) {
    try {
      const browser = await launchBrowser(CDP_PORT);
      failed = 0;
      console.log(`[browser] chrome up on :${CDP_PORT}`);
      const stop = () => {
        stopping = true;
        void browser.close().catch(() => {});
      };
      process.once("SIGTERM", stop);
      process.once("SIGINT", stop);
      // The worker ends Chrome on purpose to hand memory back, a crash looks the same.
      await new Promise<void>((resolve) =>
        browser.once("disconnected", () => resolve()),
      );
      process.off("SIGTERM", stop);
      process.off("SIGINT", stop);
      if (stopping) process.exit(0);
      console.log("[browser] chrome ended, starting it again");
    } catch (err) {
      failed++;
      console.error(`[browser] launch ${failed} failed: ${err}`);
      if (failed >= MAX_FAILED_LAUNCHES) process.exit(1);
    }
    await sleep(1000);
  }
}
