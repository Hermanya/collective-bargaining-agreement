#!/usr/bin/env node
// Poll the Bluesky Shams mirror (@shamsbot.bsky.social) for material
// NBA transactions since the last cursor. Zero-dep Node fetch against
// the public AT Protocol API (public.api.bsky.app, no auth).
//
// Herman, Dec 30, 2026: "I like the bluesky shams idea". This is the
// trigger layer for snapshot freshness (docs/snapshot-refresh.md):
// a material post means verify against official/public sources and
// refresh if confirmed. A Shams post alone NEVER auto-applies data.
//
// Usage:
//   node tools/poll-shams-bluesky.mjs [--state=PATH] [--since=ISO]
//        [--limit=N] [--no-write] [--force] [--strict]
//
// Output: one JSON object on stdout:
//   { ok, checkedAt, handle, did, since, newPosts, material[], noise,
//     cursor: { lastSeenUri, lastSeenCreatedAt } , error? }
// Exit 0 even on network failure (fail soft; ok:false + error set),
// unless --strict. State (cursor) lives outside the repo by default:
// the cba goal workspace hidden_files, since it is runtime state,
// not source.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { classifyShamsPost } from "./shams-classifier.mjs";

const HANDLE = "shamsbot.bsky.social";
const API = "https://public.api.bsky.app/xrpc";
const args = process.argv.slice(2);
const arg = (name) =>
  args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const statePath =
  arg("state") ??
  join(
    homedir(),
    "workspace/goals/cba-lib-publish-hosted-mcp-deploy/hidden_files/shams-bluesky-cursor.json",
  );
const pageLimit = Math.min(Number(arg("limit") ?? 50) || 50, 100);
const noWrite = args.includes("--no-write");
const force = args.includes("--force");
const strict = args.includes("--strict");
const MIN_INTERVAL_MS = 5 * 60_000; // cache guard: deadline-hourly is fine

const readState = () => {
  try {
    return existsSync(statePath)
      ? JSON.parse(readFileSync(statePath, "utf8"))
      : null;
  } catch {
    return null;
  }
};
const state = readState();
const now = new Date();

const emit = (obj, code = 0) => {
  console.log(JSON.stringify(obj, null, 2));
  process.exit(strict && !obj.ok ? 2 : code);
};

// Cache guard: a check moments ago already covered this window.
if (
  !force &&
  state?.lastCheckedAt &&
  now - new Date(state.lastCheckedAt) < MIN_INTERVAL_MS
) {
  emit({
    ok: true,
    cached: true,
    checkedAt: state.lastCheckedAt,
    handle: HANDLE,
    newPosts: 0,
    material: [],
    noise: 0,
    cursor: {
      lastSeenUri: state.lastSeenUri ?? null,
      lastSeenCreatedAt: state.lastSeenCreatedAt ?? null,
    },
  });
}

// First run (no cursor): look back 7 days so a known-stale snapshot
// still sees the Davis-class move that prompted the check.
const sinceIso =
  arg("since") ??
  state?.lastSeenCreatedAt ??
  new Date(now - 7 * 86_400_000).toISOString();
const since = new Date(sinceIso);

async function fetchJson(url) {
  // connection: close + retry: undici keep-alive reuse through this
  // VM's egress proxy dies on the second request (UND_ERR_SOCKET,
  // "other side closed" — diagnosed Jan 1, 2027, after the poller
  // failed Dec 31 + Jan 1 while curl succeeded). One fresh socket
  // per request, and a socket error still gets two more tries.
  let lastErr;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(url, {
        headers: {
          "user-agent": "collective-bargaining-agreement snapshot poller",
          connection: "close",
        },
        signal: AbortSignal.timeout(15_000),
      });
      if (res.status === 429) {
        const retry = Number(res.headers.get("retry-after") ?? 0);
        throw new Error(`rate limited (429), retry-after ${retry || "?"}s`);
      }
      if (!res.ok) throw new Error(`HTTP ${res.status} from ${url}`);
      return res.json();
    } catch (err) {
      lastErr = err;
      const code = err?.cause?.code;
      if (!code) throw err; // HTTP/429 errors above: no retry
      if (attempt < 2)
        await new Promise((r) => setTimeout(r, 500 * (attempt + 1)));
    }
  }
  throw new Error(
    `${lastErr.message} (${lastErr.cause?.code ?? "network"}, 3 attempts)`,
  );
}

try {
  const profile = await fetchJson(
    `${API}/app.bsky.actor.getProfile?actor=${HANDLE}`,
  );
  const posts = [];
  let cursor;
  for (let page = 0; page < 5; page++) {
    const url =
      `${API}/app.bsky.feed.getAuthorFeed?actor=${HANDLE}` +
      `&limit=${pageLimit}&filter=posts_no_replies` +
      (cursor ? `&cursor=${encodeURIComponent(cursor)}` : "");
    const feed = await fetchJson(url);
    let reachedOld = false;
    for (const item of feed.feed ?? []) {
      const post = item.post;
      const createdAt = post?.record?.createdAt;
      if (!createdAt) continue;
      if (state?.lastSeenUri && post.uri === state.lastSeenUri) {
        reachedOld = true;
        break;
      }
      if (new Date(createdAt) <= since) {
        reachedOld = true;
        break;
      }
      posts.push({
        uri: post.uri,
        createdAt,
        indexedAt: post.indexedAt ?? null,
        text: post.record.text ?? "",
      });
    }
    cursor = feed.cursor;
    if (reachedOld || !cursor || (feed.feed ?? []).length === 0) break;
    await new Promise((r) => setTimeout(r, 300)); // pace pages
  }

  posts.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const classified = posts.map((p) => ({ ...p, ...classifyShamsPost(p.text) }));
  const material = classified.filter((p) => p.material);
  const latest = posts[posts.length - 1];
  const nextCursor = {
    lastSeenUri: latest?.uri ?? state?.lastSeenUri ?? null,
    lastSeenCreatedAt: latest?.createdAt ?? state?.lastSeenCreatedAt ?? null,
  };

  if (!noWrite) {
    mkdirSync(dirname(statePath), { recursive: true });
    writeFileSync(
      statePath,
      JSON.stringify(
        { handle: HANDLE, did: profile.did, ...nextCursor, lastCheckedAt: now.toISOString() },
        null,
        2,
      ) + "\n",
    );
  }

  emit({
    ok: true,
    checkedAt: now.toISOString(),
    handle: HANDLE,
    did: profile.did,
    followersCount: profile.followersCount ?? null,
    since: sinceIso,
    newPosts: posts.length,
    material,
    noise: classified.length - material.length,
    cursor: nextCursor,
    statePath: noWrite ? null : statePath,
  });
} catch (err) {
  // Fail soft: the daily cron must not die because Bluesky hiccuped.
  // Cursor is NOT advanced, so nothing is skipped next run.
  emit({
    ok: false,
    checkedAt: now.toISOString(),
    handle: HANDLE,
    since: sinceIso,
    newPosts: 0,
    material: [],
    noise: 0,
    cursor: {
      lastSeenUri: state?.lastSeenUri ?? null,
      lastSeenCreatedAt: state?.lastSeenCreatedAt ?? null,
    },
    error: String(err?.message ?? err),
  });
}
