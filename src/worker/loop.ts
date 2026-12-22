import { fetchPerchance, matchesPerchance } from "../adapters/perchance";
import type { Browser, Page } from "rebrowser-puppeteer-core";
import { openBrowser } from "./browser";
import * as datacat from "../adapters/datacat";
import * as png from "../adapters/png-sources";
import {
  fetchChubLorebook,
  matchesChubLorebook,
} from "../adapters/chub-lorebook";
import { fetchGoogleDoc, matchesGoogleDocs } from "../adapters/google-docs";
import { fetchRisu, matchesRisu } from "../adapters/risurealm";
import {
  fetchBotbooru,
  fetchBotbooruLorebook,
  matchesBotbooru,
  matchesBotbooruLorebook,
} from "../adapters/botbooru";
import {
  fetchCharacterTavern,
  matchesCharacterTavern,
} from "../adapters/character-tavern";
import {
  fetchSaucepan,
  fetchSaucepanLorebook,
  matchesSaucepan,
  matchesSaucepanLorebook,
} from "../adapters/saucepan";
import {
  fetchSpicychat,
  fetchSpicychatLorebook,
  matchesSpicychat,
  matchesSpicychatLorebook,
} from "../adapters/spicychat";
import {
  fetchLorebook,
  matchesLorebook,
  recoverLorebooks,
} from "../adapters/janitorai";
import {
  completeFromJanitor,
  fetchJanitorCard,
  hasJanitorAuth,
} from "../adapters/janitorai-auth";
import { toEntries } from "../adapters/entries";
import type { ImportResult, ImportResults } from "../types/uniform-card";
import {
  findUsableExit,
  gracefulShutdown,
  probeExit,
  registerBrowserForShutdown,
  rotateVpn,
} from "./page-tools";
import * as queue from "./queue";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// How long one job may keep trying. Generous, because the alternative is
// failing a request that a few more rolls would have served, and the client is
// polling rather than holding a connection open.
const JOB_DEADLINE_MS = 15 * 60_000;
// What one job may spend while others are queued behind it.
const BUSY_JOB_DEADLINE_MS = 90_000;
// Rolls per failure before re-attempting the fetch. Small: a fresh exit is
// worth trying the actual request on rather than spending the budget proving
// exits good with the probe.
const ROLLS_PER_ATTEMPT = 3;
// The exit pool is large and a rejected exit is not a rejected card, so the
// deadline is the ONLY thing that ends a job: capping attempts throws away a
// pool that would have served the request a few rolls later.
//
// What the deadline does not bound is MEMORY. Each attempt loads pages in a
// real Chrome and the tab never gives that back, which is how one job reached
// 1.1GB and OOM-killed the container. Replacing the tab periodically returns
// it, so a long retry costs time instead of the process.
const ATTEMPTS_PER_PAGE = 8;
// Failures that are the upstream's answer rather than the exit's, so a reroll
// cannot change them.
const PERMANENT =
  /^(datacat: (character not indexed|downloads disabled by creator|creator account dormant)|janitorai: (lorebook has no importable|lorebook is private|script is empty)|google-docs: (document is not public|no importable content)|chub: lorebook has no entries|perchance: (empty character|character file too large)|png carries no character card|unsupported source)|\bin url$|\b(404|410)$/;
// Failures another exit can fix: a blocked, challenged or broken connection.
const EXIT_FAULT =
  /navigation to|landed on|page drifted|\b(0|401|403|407|408|429|5\d\d)\b|time(d )?out|net::|context|detached|target closed|protocol error|fetch failed|socket|econn/i;
// Any other answer that repeats on this many working exits is the source's own.
const SAME_ANSWER_LIMIT = 3;

// Swapping tabs alone did not hold memory: on 2026-11-04 the container went from
// 436MB to its 3Gi limit in an hour of SUCCESSFUL jobs (the swap above only ran
// on failures) and was OOM-killed five times, dropping the in-memory queue each
// time. Between jobs the tab is always replaced, and past this share of the
// cgroup limit Chrome itself is restarted, which also returns its browser-wide
// caches. A restart costs one JanitorAI re-login, which ensureJanitorLogin does
// on demand.
const BROWSER_RESTART_AT = 0.6;

let browser: Browser | null = null;
let page: Page | null = null;
let newPage: (() => Promise<Page>) | null = null;
let ready = false;
let failStreak = 0;

// The awaited call the loop is in, so a hang names the call that never returned.
let current = { name: "idle", since: Date.now(), job: "" };
const SLOW_STEP_MS = 30_000;
const STUCK_STEP_MS = 5 * 60_000;

async function step<T>(name: string, fn: () => Promise<T>): Promise<T> {
  const outer = current;
  current = { name, since: Date.now(), job: outer.job };
  try {
    return await fn();
  } finally {
    const ms = Date.now() - current.since;
    if (ms > SLOW_STEP_MS)
      console.warn(
        `[step] ${name} took ${Math.round(ms / 1000)}s job ${current.job}`,
      );
    current = outer;
  }
}

export const currentStep = () => ({
  step: current.name,
  stepAgeS: Math.round((Date.now() - current.since) / 1000),
  job: current.job,
});

export const workerReady = () => ready;

// A pod whose tunnel is broken still answers /api/health, so the liveness probe
// kept passing through an outage where EVERY import failed: 82 VPN rerolls, 0
// successes, and gluetun restarting itself three times in 20 seconds. Health has
// to reflect egress or it cannot restart the one thing that fixes this.
//
// Keyed on consecutive whole-JOB failures rather than a live probe: a single
// challenged exit is normal and recoverable per job (which is why ok was a
// literal), but nothing legitimate fails this many jobs back to back.
const DEAD_AFTER_CONSECUTIVE_JOB_FAILURES = 5;

// The streak above only moves when a job SETTLES, and a job retries until its
// deadline: with the tunnel down every attempt burns ~50s in rotateVpn, so one
// job can hold the loop for its full 15 minutes while failStreak sits at 0 and
// liveness stays green. That is the shape of the 2026-09-04 outage, where the
// route install failed silently ("Linux route add command failed" followed by
// "Initialization Sequence Completed"), gluetun restarted itself 119 times, and
// jobs queued for hours behind a worker that never took another one.
//
// So track attempts that found no working exit too. Counting every failed attempt
// let one dead link restart the pod and drop everyone's queue (9 times in the week to
// 2026-12-21): only an exit that cannot load a page says the tunnel is gone. Each
// search already tries ROLLS_PER_ATTEMPT + 1 exits.
const DEAD_AFTER_CONSECUTIVE_ATTEMPT_FAILURES = 4;
let attemptFailStreak = 0;

export const egressHealthy = () =>
  failStreak < DEAD_AFTER_CONSECUTIVE_JOB_FAILURES &&
  attemptFailStreak < DEAD_AFTER_CONSECUTIVE_ATTEMPT_FAILURES;

// Neither streak moves when the loop itself hangs or never started: on
// 2026-12-16 jobs queued for 16 hours behind an idle browser while both sat at
// 0 and liveness stayed green. Longer than any job's deadline.
const STALLED_AFTER_MS = 25 * 60_000;
let lastProgressAt = Date.now();

export const loopStalled = () =>
  queue.queueDepth() > 0 && Date.now() - lastProgressAt > STALLED_AFTER_MS;

export const consecutiveJobFailures = () => failStreak;
export const consecutiveAttemptFailures = () => attemptFailStreak;

// A list because one URL can hold many items: a Google Docs character book has
// 29, and chub lorebook pages already carried several
// that had to be flattened into one result to fit. Single-item sources wrap
// here rather than in nine adapters, so each adapter stays single-purpose.
async function runJob(job: queue.Job): Promise<ImportResults> {
  const url = new URL(job.url);
  // A standalone lorebook link, checked before the character adapters: both
  // live on the JanitorAI site and only the path tells them apart.
  if (matchesLorebook(url)) return [await fetchLorebook(page!, url, toEntries)];
  // chub /lorebooks/ before the character adapter: both live on chub.ai and only
  // the first path segment tells them apart.
  if (matchesChubLorebook(url))
    return [await fetchChubLorebook(page!, url, toEntries)];
  if (png.matchesChub(url)) return [await png.fetchChub(page!, url, toEntries)];
  if (matchesRisu(url)) return [await fetchRisu(page!, url, toEntries)];
  // The only source that returns MANY characters from one URL.
  if (matchesGoogleDocs(url)) return fetchGoogleDoc(page!, url);
  if (matchesBotbooruLorebook(url)) return [await fetchBotbooruLorebook(url)];
  if (matchesBotbooru(url)) return [await fetchBotbooru(url)];
  if (matchesCharacterTavern(url)) return [await fetchCharacterTavern(url)];
  if (matchesPerchance(url)) return [await fetchPerchance(url)];
  if (matchesSaucepanLorebook(url)) return [await fetchSaucepanLorebook(url)];
  if (matchesSaucepan(url)) return [await fetchSaucepan(url)];
  if (matchesSpicychatLorebook(url)) return [await fetchSpicychatLorebook(url)];
  if (matchesSpicychat(url)) return [await fetchSpicychat(url)];
  if (!datacat.matches(url)) throw new Error("unsupported source");

  let fetched;
  try {
    fetched = await step("datacat.fetchCard", () =>
      datacat.fetchCard(page!, url),
    );
  } catch (err) {
    // datacat only knows what it has crawled, so a character published recently
    // or never indexed 404s there while JanitorAI serves it fine. Ask the source
    // directly before giving up; it signs in only for a card that answers 401
    // to anonymous. A creator block is datacat's own policy, not the source's.
    const missing =
      err instanceof Error &&
      /character not indexed|downloads disabled by creator|creator account dormant/.test(
        err.message,
      );
    const id = datacat.characterId(url.href);
    if (!missing || !id) throw err;
    const direct = await step("fetchJanitorCard", () =>
      fetchJanitorCard(page!, id, url),
    );
    // Rethrow datacat's error rather than inventing one: falling back is a bonus
    // path, and its failure says nothing new about the card.
    if (!direct) throw err;
    return [direct];
  }
  const { card, retryIds } = fetched;

  // Ask JanitorAI for the books datacat could not fetch. Anything still missing
  // stays in `skipped`, which is what the UI shows the user by name.
  if (retryIds.length > 0) {
    const recovered = await step("recoverLorebooks", () =>
      recoverLorebooks(page!, retryIds, toEntries),
    );
    for (const book of recovered) {
      card.lorebooks.push(book);
      const i = card.skipped.findIndex((s) => s.title === book.name);
      if (i >= 0) card.skipped.splice(i, 1);
    }
  }
  const id = datacat.characterId(url.href);
  if (id && hasJanitorAuth()) {
    await step("completeFromJanitor", () =>
      completeFromJanitor(page!, id, card),
    ).catch((err) => console.warn(`[job] janitorai completion failed: ${err}`));
  }
  return [card];
}

// How full the browser container is, by its own account; null disables the guard.
async function memoryShare(): Promise<number | null> {
  const url = process.env.BROWSER_STATUS_URL;
  if (!url) return null;
  try {
    // fetch-ok: fixed loopback URL of our own browser container
    const res = await fetch(url, { signal: AbortSignal.timeout(3_000) });
    const body: { memoryShare?: unknown } = await res.json();
    return typeof body.memoryShare === "number" ? body.memoryShare : null;
  } catch {
    return null;
  }
}

async function launch(): Promise<Page> {
  const b = await openBrowser();
  browser = b;
  registerBrowserForShutdown(b);

  // Work on our own tab, not Chrome's startup tab.
  newPage = async () => {
    const fresh = await b.newPage();
    // Confirm datacat's 18+ gate before their scripts run. Its Exit button sets
    // location to disney.com, so an unconfirmed overlay that gets clicked walks
    // the tab off the site about a second after the load succeeds; every
    // relative fetch then 404s from disney.de and reads like the API rejecting
    // us. This sets the same flag Confirm would.
    await fresh.evaluateOnNewDocument(`
      try {
        localStorage.setItem("age_gate_ok", "true");
        sessionStorage.setItem("age_gate_ok", "true");
      } catch (e) {}
    `);
    return fresh;
  };
  const fresh = await newPage();
  // Chrome outlives a restart of this container, and so would its old tabs.
  for (const old of await b.pages())
    if (old !== fresh) await old.close().catch(() => {});
  page = fresh;
  return fresh;
}

async function recycle() {
  if (browser && !browser.connected) {
    console.warn("[worker] chrome is gone, connecting to the next one");
    await step("launch", launch);
    return;
  }
  const share = await memoryShare();
  if (share !== null && share > BROWSER_RESTART_AT) {
    console.warn(
      `[worker] memory at ${Math.round(share * 100)}% of the limit, restarting chrome`,
    );
    try {
      await step("browser.close", async () => browser?.close());
    } catch {}
    // let the old Chrome give up its port, or the next connect reaches the dying one
    await sleep(3000);
    await step("launch", launch);
    return;
  }
  if (!newPage) return;
  const open = newPage;
  try {
    const stale = page;
    page = await step("newPage", open);
    await step("closeStalePage", async () => stale?.close());
  } catch {
    // a failed swap leaves the old tab in place, which still works
  }
}

export async function startWorker() {
  setInterval(() => {
    const age = Date.now() - current.since;
    if (current.name !== "idle" && age > STUCK_STEP_MS)
      console.warn(
        `[watchdog] ${current.name} running ${Math.round(age / 60_000)}m job ${current.job}`,
      );
  }, 60_000);

  const first = await step("launch", launch);

  // Probe once, but do NOT roll at startup. Rotating rebuilds gluetun's
  // firewall, and inbound rules go with it, so a pod that rolls on boot is
  // unreachable from the cluster for as long as the search runs and reports
  // itself unhealthy the whole time. Jobs roll on demand instead.
  ready = await step("probeExit", () => probeExit(first));
  if (!ready)
    console.warn(
      "[worker] startup exit is challenged; jobs will roll on demand",
    );

  setInterval(() => queue.sweep(), 60_000);

  for (;;) {
    lastProgressAt = Date.now();
    const job = queue.take();
    if (!job) {
      await sleep(400);
      continue;
    }
    current.job = job.id;
    console.log(`[job] ${job.id} start`);
    // Keep rolling until the job succeeds or runs out of time. A fixed number of
    // attempts is the wrong bound here: exits are drawn from a shared pool that
    // is largely flagged at some hours and mostly clean at others, so "5 rolls"
    // is not a measure of anything, and giving up on a working request because
    // the pool was bad for a minute is the failure users actually see.
    //
    // But the full deadline is only affordable when nobody is waiting. There is
    // ONE browser, so a job that retries for fifteen minutes holds every other
    // caller behind it, and the per-user cap does not help: the queue in front of
    // you is other people. Jobs with company get the short deadline, which is
    // still ~20 rolls, and the wait is reported rather than looking like a hang.
    const alone = queue.queueDepth() === 0;
    const deadline =
      Date.now() + (alone ? JOB_DEADLINE_MS : BUSY_JOB_DEADLINE_MS);
    let lastError = "";
    let sameAnswer = 0;
    let exitWorks = true;
    for (let attempt = 1; ; attempt++) {
      try {
        queue.finish(
          job,
          await step(`runJob ${new URL(job.url).host}`, () => runJob(job)),
        );
        failStreak = 0;
        attemptFailStreak = 0;
        break;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        sameAnswer = message === lastError ? sameAnswer + 1 : 1;
        lastError = message;
        // These are fetched directly rather than through the page, so
        // their failures say something about the request and nothing about the
        // exit, and rerolling one would burn the whole deadline on a card that
        // is simply not there.
        const direct = /^(saucepan|botbooru|character-tavern|spicychat):/.test(
          lastError,
        );
        // A verdict the upstream gave us at HTTP 200 does not change on a
        // fresh exit, so rerolling one only delays the same answer to the
        // deadline.
        const settled =
          PERMANENT.test(lastError) ||
          (sameAnswer >= SAME_ANSWER_LIMIT && !EXIT_FAULT.test(lastError));
        if (Date.now() > deadline || direct || settled) {
          // Only a job that ran out of time without a working exit counts: an
          // upstream verdict (private card, 404) says nothing about egress.
          if (!direct && !settled && !exitWorks) failStreak++;
          // Say WHICH deadline ran out. Giving up early because other callers
          // were waiting is a queue problem the user can retry out of, and it
          // reads nothing like the card being missing or private, so reporting
          // the last upstream error alone sends them chasing the wrong thing.
          const gaveUpEarly = !direct && !settled && !alone;
          queue.fail(job, gaveUpEarly ? `busy: ${lastError}` : lastError);
          break;
        }
        console.warn(`[job] attempt ${attempt} failed: ${lastError}`);
        // Hand the tab's memory back rather than the job's remaining time.
        if (attempt % ATTEMPTS_PER_PAGE === 0) await step("recycle", recycle);
        // Move FIRST, then find a usable exit. The probe only proves the exit
        // can reach the open web, not that the TARGET still accepts it, so
        // leaving on a passing probe pinned the loop to one rejected address
        // for 200+ attempts. Rotating AFTER the search is worse still: it
        // discards the exit just validated and runs the next attempt while the
        // tunnel is still coming up.
        //
        // A false return means the roll produced no exit IP at all. Rerolling
        // cannot fix that, so end the job now and let the attempt streak carry
        // the pod to a restart instead of spending the deadline on dead time.
        if (!(await step("rotateVpn", rotateVpn))) {
          failStreak++;
          attemptFailStreak++;
          queue.fail(job, `no egress: ${lastError}`);
          break;
        }
        exitWorks = await step("findUsableExit", () =>
          findUsableExit(page!, ROLLS_PER_ATTEMPT),
        );
        attemptFailStreak = exitWorks ? 0 : attemptFailStreak + 1;
        if (exitWorks) failStreak = 0;
      }
    }
    await step("recycle", recycle);
    current.job = "";
  }
}

process.on("unhandledRejection", (e) => {
  console.error("[worker] unhandled", e);
  void gracefulShutdown(1);
});
