import { JANITOR_AVATARS, gotoJanitor, onJanitor } from "./janitor-host";
import type { Page } from "rebrowser-puppeteer-core";
import { JANITOR_ASSET_HOSTS, READ_ASSET_IN_PAGE } from "./asset-fetch";
import type { UniformCard } from "../types/uniform-card";
import { toEntries } from "./entries";
import { fetchAdvancedScripts, recoverLorebooks } from "./janitorai";
import { recoverViaProxy } from "./janitorai-proxy";
import { clickTurnstile } from "../worker/browser";

// JanitorAI serves a card datacat has never crawled, and serves the DEFINITION of
// a card whose creator hid it, but only to a signed-in session. Both are why an
// import that goes through datacat alone reports "not indexed" for characters the
// site itself shows fine.
//
// Auth is a Supabase session in cookies, so there is no token endpoint to call
// like saucepan has: the login happens in the page, and the profile directory
// keeps the cookies so this runs once per pod rather than once per job.

const EMAIL = process.env.JANITORAI_EMAIL ?? "";
const PASSWORD = process.env.JANITORAI_PASSWORD ?? "";

export const hasJanitorAuth = () => !!EMAIL && !!PASSWORD;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// A card page is public; a FAVOURITE is not, so this asks something only a real
// session can answer. /hampter/subscriptions/plans looked like a login check and
// is not: it answers 200 to anonymous callers too.
async function hasSession(page: Page): Promise<boolean> {
  try {
    const ok: unknown = await page.evaluate(`(async () => {
      if (!/(^|; )sb-[a-z0-9-]*auth-token\\.0=/.test(document.cookie)) return false;
      const r = await fetch("/hampter/subscriptions/plans", {
        headers: { accept: "application/json" },
      });
      return r.status === 200;
    })()`);
    return ok === true;
  } catch {
    return false;
  }
}

// Reads the Supabase access token back out of the split cookie pair. The API
// wants it as a bearer even though the cookie is already attached. The name
// carries the Supabase project ref, which changed with the move to jani.com
// (sb-auth-auth-token became sb-<ref>-auth-token), so it is matched, not named.
async function bearer(page: Page): Promise<string | null> {
  try {
    const tok: unknown = await page.evaluate(`(() => {
      const parts = document.cookie.split("; ")
        .map((c) => [c.slice(0, c.indexOf("=")), c.slice(c.indexOf("=") + 1)])
        .filter(([n]) => /^sb-[a-z0-9-]*auth-token\\.\\d+$/.test(n))
        .sort(([a], [b]) => Number(a.split(".").pop()) - Number(b.split(".").pop()));
      try {
        const raw = decodeURIComponent(parts.map(([, v]) => v).join(""))
          .replace(/^base64-/, "");
        return JSON.parse(atob(raw)).access_token || null;
      } catch { return null; }
    })()`);
    return typeof tok === "string" && tok ? tok : null;
  } catch {
    return null;
  }
}

export async function ensureJanitorLogin(page: Page): Promise<boolean> {
  if (!hasJanitorAuth()) return false;
  if (!onJanitor(page)) await gotoJanitor(page);
  if (await hasSession(page)) return true;

  await gotoJanitor(page, "/login");
  await sleep(8000);
  try {
    // Input.insertText, NOT page.type: typing the email through key events stops
    // dead at the "@" on this layout, so the field held 11 of 27 characters and
    // the form never submitted. insertText goes through the path React listens to.
    const put = async (selector: string, value: string) => {
      await page.focus(selector);
      const cdp = await page.createCDPSession();
      await cdp.send("Input.insertText", { text: value });
      await cdp.detach().catch(() => {});
    };
    await put("#email", EMAIL);
    await put("#current-password", PASSWORD);

    // The auth call is rejected without the turnstile token ("captcha_failed").
    for (let i = 0; i < 20; i++) {
      await sleep(3000);
      const solved = await page.evaluate(
        `(() => (document.querySelector('[name="cf-turnstile-response"]')?.value || "").length > 0)()`,
      );
      if (solved) break;
      await clickTurnstile(page).catch(() => false);
    }

    for (const b of await page.$$("button")) {
      const text = await page.evaluate(
        (el: Element) => el.textContent?.trim() ?? "",
        b,
      );
      if (/^sign ?in$/i.test(text)) {
        await b.click();
        break;
      }
    }
    for (let i = 0; i < 12; i++) {
      await sleep(3000);
      if (await hasSession(page)) return true;
    }
  } catch {
    // fall through
  }
  return false;
}

// The avatar is a bare filename on the character row, and the bytes live on a
// different host. Fetched in the page so the request carries the same clearance
// as everything else here, and base64 because binary cannot cross page.evaluate.
async function fetchAvatar(
  page: Page,
  avatar: string,
): Promise<{ name: string; mimeType: string; base64: string } | undefined> {
  if (!avatar) return undefined;
  try {
    const got: unknown = await page.evaluate(`(async () => {
      const a = ${JSON.stringify(avatar)};
      const src = /^https?:/.test(a)
        ? a
        : ${JSON.stringify(JANITOR_AVATARS)} + a;
      const got = await (${READ_ASSET_IN_PAGE})(src, "image/webp", ${JSON.stringify(JANITOR_ASSET_HOSTS)});
      return got && JSON.stringify({ name: "avatar", ...got });
    })()`);
    if (typeof got !== "string") return undefined;
    const parsed: unknown = JSON.parse(got);
    if (
      parsed &&
      typeof parsed === "object" &&
      typeof (parsed as { base64?: unknown }).base64 === "string"
    ) {
      return parsed as { name: string; mimeType: string; base64: string };
    }
  } catch {
    // an avatar is not worth failing the import over
  }
  return undefined;
}

type JanitorMeta = {
  name?: string;
  description?: string;
  personality?: string;
  scenario?: string;
  first_message?: string;
  example_dialogs?: string;
  creator_name?: string;
  allow_proxy?: boolean;
  first_messages?: unknown;
  tags?: unknown;
  avatar?: unknown;
  scripts?: { type?: string; id?: string; title?: string }[];
};

async function fetchMeta(
  page: Page,
  id: string,
  token: string | null,
): Promise<JanitorMeta | null> {
  const raw: unknown = await page.evaluate(`(async () => {
    const token = ${JSON.stringify(token)};
    const r = await fetch("/hampter/characters/" + ${JSON.stringify(id)}, {
      headers: {
        accept: "application/json",
        ...(token ? { authorization: "Bearer " + token } : {}),
      },
    });
    return r.ok ? await r.json() : null;
  })()`);
  return raw && typeof raw === "object" ? (raw as JanitorMeta) : null;
}

const str = (v: unknown) => (typeof v === "string" ? v : "");

// The recovered persona block repeats the description the card already has;
// whitespace differs between the two, so the match ignores it.
function withoutText(text: string, part: string): string {
  const needle = part.replace(/\s+/g, " ").trim();
  if (needle.length < 200) return text;
  let flat = "";
  const at: number[] = [];
  for (let i = 0; i < text.length; i++) {
    const ws = /\s/.test(text[i]!);
    if (ws && (flat === "" || flat.endsWith(" "))) continue;
    flat += ws ? " " : text[i];
    at.push(i);
  }
  const start = flat.indexOf(needle);
  if (start < 0) return text;
  const from = at[start]!;
  const to = at[start + needle.length - 1]! + 1;
  return (text.slice(0, from) + text.slice(to))
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

// Every read endpoint strips a hidden definition and a private lorebook alike,
// and both survive only in the prompt JanitorAI assembles for a proxy.
async function completeCard(
  page: Page,
  id: string,
  token: string,
  meta: JanitorMeta,
  card: UniformCard,
) {
  const data = card.card.data;
  const books = (meta.scripts ?? []).flatMap((s) =>
    s.type === "lorebook" && s.id
      ? [{ id: s.id, title: s.title || "Untitled" }]
      : [],
  );
  const scripts = (meta.scripts ?? []).flatMap((s) =>
    s.type !== "lorebook" && s.id
      ? [{ id: s.id, title: s.title || "Untitled" }]
      : [],
  );
  const fetchedScripts =
    scripts.length > 0
      ? await fetchAdvancedScripts(
          page,
          scripts.map((s) => s.id),
        ).catch(() => [])
      : [];
  if (fetchedScripts.length > 0) {
    card.plugins = fetchedScripts.map((p) => ({
      name: p.name,
      script: p.script,
    }));
  }
  const gotIds = new Set(fetchedScripts.map((p) => p.id));
  const privateScripts = scripts.filter((s) => !gotIds.has(s.id));
  if (privateScripts.length > 0) {
    card.skippedScripts = privateScripts.map((s) => s.title);
  }
  const have = new Set(card.lorebooks.map((b) => b.name));
  let missing = books.filter((b) => !have.has(b.title));
  if (missing.length > 0) {
    const direct = await recoverLorebooks(
      page,
      missing.map((b) => b.id),
      toEntries,
    ).catch(() => []);
    card.lorebooks.push(...direct);
    const fetched = new Set(direct.map((b) => b.name));
    missing = missing.filter((b) => !fetched.has(b.title));
  }
  const hidden = !str(meta.personality);
  if (
    !hidden &&
    missing.length === 0 &&
    privateScripts.length === 0 &&
    str(data.first_mes)
  )
    return;

  const withheld = () => {
    for (const b of missing) {
      if (!card.skipped.some((s) => s.title === b.title)) {
        card.skipped.push({ title: b.title, reason: "private" });
      }
    }
  };
  // With the proxy off, one prompt still yields the greeting a hidden
  // definition withholds, which opening the chat materialises.
  const proxy = meta.allow_proxy !== false;
  const got = await recoverViaProxy(page, id, token, {
    probes: !proxy
      ? 1
      : missing.length > 0 || privateScripts.length > 0
        ? // More private books hide more entries. Five hit a flat 25 cap still finding new ones.
          Math.min(60, 15 + 10 * Math.max(1, missing.length))
        : books.length > 0
          ? 8
          : 1,
    seedText: [
      ...missing.map((b) => b.title),
      ...privateScripts.map((s) => s.title),
      str(meta.description).replace(/<[^>]+>/g, " "),
      str(data.first_mes),
      str(data.scenario),
    ].join("\n"),
    known: !str(data.personality)
      ? undefined
      : [
          data.description,
          data.personality,
          data.scenario,
          data.mes_example,
          data.first_mes,
        ]
          .map((v) => str(v))
          .join("\n"),
  }).catch(() => null);
  if (got?.greeting && !str(data.first_mes)) data.first_mes = got.greeting;
  if (!got || !proxy) return withheld();
  if (hidden) {
    if (got.personality)
      data.personality = withoutText(got.personality, str(data.description));
    if (got.scenario) data.scenario = got.scenario;
    if (got.examples) data.mes_example = got.examples;
  }
  if (missing.length === 0 && privateScripts.length === 0) return;
  if (got.entries.length === 0) return withheld();
  const [only] = missing;
  // Private scripts run server side, so only what they write into the prompt
  // comes back, which lands here alongside any private book's entries.
  const title =
    missing.length === 1 && only && privateScripts.length === 0
      ? only.title
      : `${str(data.name)} lorebook`;
  // Marked because its keys come from each entry's heading, not the author's.
  card.lorebooks.push({ name: `${title} (recovered)`, entries: got.entries });
  const gone = new Set(missing.map((b) => b.title));
  card.skipped = card.skipped.filter((s) => !gone.has(s.title));
}

// datacat never lists some books, and serves a hidden definition as whatever
// one prompt happened to hold, so a signed-in session completes its card.
export async function completeFromJanitor(
  page: Page,
  id: string,
  card: UniformCard,
): Promise<void> {
  if (!(await ensureJanitorLogin(page))) return;
  const token = await bearer(page);
  if (!token) return;
  const meta = await fetchMeta(page, id, token);
  if (meta) await completeCard(page, id, token, meta, card);
}

// Returns null rather than throwing: this is a fallback for what datacat could
// not serve, and its failure says nothing new about the card.
export async function fetchJanitorCard(
  page: Page,
  id: string,
  url: URL,
): Promise<UniformCard | null> {
  if (!onJanitor(page)) await gotoJanitor(page);
  // Most cards answer anonymously; only the explicit kind needs a session.
  let token: string | null = null;
  let meta = await fetchMeta(page, id, null);
  if (!meta?.name) {
    if (!(await ensureJanitorLogin(page))) return null;
    token = await bearer(page);
    if (!token) return null;
    meta = await fetchMeta(page, id, token);
    if (!meta?.name) return null;
  }

  const firstMessage = str(meta.first_message);
  // A hidden definition takes the MAIN greeting with it, and only that one:
  // first_messages keeps its length and turns entry 0 into null, so the
  // alternates still arrive. Dropping the hole instead of filling it promoted
  // the first alternate to greeting, and a card whose only greeting was the
  // hidden one imported with none at all.
  const list = Array.isArray(meta.first_messages) ? meta.first_messages : [];
  const greetings = list.filter((m): m is string => typeof m === "string");
  const head: unknown = list[0];
  const greeting = firstMessage || (typeof head === "string" ? head : "");
  // Whatever became the greeting is not also an alternate.
  const alternates = greetings.filter((g) => g !== greeting);

  const avatar = await fetchAvatar(
    page,
    typeof meta.avatar === "string" ? meta.avatar : "",
  );

  const card: UniformCard = {
    source: "janitorai",
    sourceUrl: url.href,
    avatar,
    card: {
      spec: "chara_card_v2",
      spec_version: "2.0",
      data: {
        name: meta.name,
        description: str(meta.description),
        personality: str(meta.personality),
        scenario: str(meta.scenario),
        first_mes: greeting,
        mes_example: str(meta.example_dialogs),
        creator: str(meta.creator_name),
        alternate_greetings: alternates,
        tags: Array.isArray(meta.tags)
          ? meta.tags
              .map((t) =>
                typeof t === "string"
                  ? t
                  : str((t as { name?: unknown })?.name),
              )
              .filter(Boolean)
          : [],
        system_prompt: "",
        post_history_instructions: "",
        character_version: "",
        extensions: {},
      },
    },
    lorebooks: [],
    skipped: [],
  };
  // Recovering a hidden definition or private lorebook goes through the proxy
  // prompt, which needs a session; without one the public fields still import.
  if (!token && (await ensureJanitorLogin(page))) token = await bearer(page);
  // The anonymous answer leaves private lorebooks out of `scripts`, so the
  // recovery would see none to look for.
  if (token)
    await completeCard(
      page,
      id,
      token,
      (await fetchMeta(page, id, token)) ?? meta,
      card,
    );
  return card;
}
