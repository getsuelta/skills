#!/usr/bin/env node
// Call the Suelta API with the credential obtained by login.mjs.
//
//   node api.mjs GET  /flows
//   node api.mjs POST /flows --data '{"name":"..."}'
//   node api.mjs PUT  /flows/abc/draft --data @payload.json
//   echo '{...}' | node api.mjs POST /flows/abc/test-chat --data -
//   node api.mjs POST /tools/voice-upload --file nota.ogg   # file upload
//
// Working on a client's account (the logged-in user administers it):
//
//   node api.mjs GET /api/accounts                       # which accounts
//   node api.mjs GET /flows --account <user_id|email>    # act on one
//
// With --account (or SUELTA_ACCOUNT) every relative path is served for that
// account instead of the user's own; an email is resolved through
// /api/accounts first. The credential is always the user's own key.
//
// Paths are relative to /api/me unless they start with /api. Prints the
// response body to stdout (pretty JSON when possible) and "HTTP <status>" to
// stderr. Exit code: 0 for 2xx, 1 for any other status or a usage/network
// error, 2 when there is no credential (run login.mjs). --data is only valid
// with POST/PUT/PATCH/DELETE. --file uploads one local file as a form part
// named "file" (POST only, at most 5 MB, never together with --data). The key
// itself is never printed.

import { promises as fs } from "node:fs";
import { basename, extname } from "node:path";
import { apiUrl, clean, resolveApiKey } from "./lib.mjs";

const MAX_BODY_BYTES = 5 * 1024 * 1024;
const MAX_FILE_BYTES = 5 * 1024 * 1024;
// Only a hint for the form part: Suelta decides the type from the content.
const FILE_TYPES = {
  ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".webp": "image/webp",
  ".pdf": "application/pdf", ".ogg": "audio/ogg", ".opus": "audio/ogg", ".webm": "audio/webm",
  ".csv": "text/csv",
};
const argv = process.argv.slice(2);
const method = (argv[0] || "").toUpperCase();
const path = argv[1];

if (!["GET", "POST", "PUT", "PATCH", "DELETE"].includes(method) || !path || path.startsWith("-")) {
  usage("usage: node api.mjs <GET|POST|PUT|PATCH|DELETE> <path> [--data <json>|@file|-] [--file <path>] [--account <user_id|email>]");
}
if (argv.indexOf("--file") !== argv.lastIndexOf("--file")) usage("--file given more than once");
if (argv.indexOf("--data") !== argv.lastIndexOf("--data")) usage("--data given more than once");
if (argv.indexOf("--account") !== argv.lastIndexOf("--account")) usage("--account given more than once");

// The flag wins over the environment; an explicit empty flag is an error
// rather than a silent fall back to the user's own account.
let account = (process.env.SUELTA_ACCOUNT || "").trim();
const ai = argv.indexOf("--account");
if (ai !== -1) {
  account = (argv[ai + 1] || "").trim();
  if (!account || account.startsWith("--")) usage("--account needs a value: a user_id or the account's email (see GET /api/accounts)");
}

let data;
const di = argv.indexOf("--data");
if (di !== -1) {
  if (method === "GET") usage("--data cannot be used with GET");
  const v = argv[di + 1];
  if (v === undefined) usage("--data needs a value");
  if (v === "-") {
    if (process.stdin.isTTY) usage("--data - requires piped stdin");
    data = await readStdin();
  } else if (v.startsWith("@")) {
    try { data = await fs.readFile(v.slice(1), "utf8"); }
    catch (e) { usage(`cannot read ${v.slice(1)}: ${e.message}`); }
  } else {
    data = v;
  }
  if (Buffer.byteLength(data, "utf8") > MAX_BODY_BYTES) usage("--data is larger than 5 MB");
  try { JSON.parse(data); } catch { usage("--data is not valid JSON"); }
}

let form;
const fi = argv.indexOf("--file");
if (fi !== -1) {
  if (method !== "POST") usage("--file can only be used with POST");
  if (di !== -1) usage("--file and --data cannot be used together");
  const fp = argv[fi + 1];
  if (!fp || fp.startsWith("--")) usage("--file needs a path");
  let bytes;
  try { bytes = await fs.readFile(fp); }
  catch (e) { usage(`cannot read ${fp}: ${e.message}`); }
  if (bytes.length === 0) usage(`${fp} is empty`);
  if (bytes.length > MAX_FILE_BYTES) usage("--file is larger than 5 MB");
  const type = FILE_TYPES[extname(fp).toLowerCase()] || "application/octet-stream";
  form = new FormData();
  form.append("file", new Blob([bytes], { type }), basename(fp));
}

const cred = await resolveApiKey();
if (!cred) {
  await writeOut(JSON.stringify({ error: "not_logged_in", fix: "run: node scripts/login.mjs" }) + "\n");
  process.exit(2);
}

const headers = { Authorization: `Bearer ${cred.key}`, Accept: "application/json" };
const relative = !path.startsWith("/api/");
let base = "/api/me";
if (account && relative) {
  const accountId = account.includes("@") ? await resolveAccountByEmail(account) : account;
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(accountId)) usage(`--account: "${clean(account, 80)}" is not a user_id or an email`);
  base = `/api/accounts/${accountId}`;
}
const url = apiUrl() + (relative ? base + (path.startsWith("/") ? path : "/" + path) : path);
let res;
try {
  res = await fetch(url, {
    method,
    headers: { ...headers, ...(data !== undefined ? { "Content-Type": "application/json" } : {}) },
    body: form ?? data,
  });
} catch (e) {
  process.stderr.write(`network error calling ${url}: ${e.message}\n`);
  process.exit(1);
}

const raw = await res.text();
process.stderr.write(`HTTP ${res.status}\n`);
let printed;
try { printed = JSON.stringify(JSON.parse(raw), null, 2) + "\n"; }
catch { printed = raw + (raw.endsWith("\n") ? "" : "\n"); }
await writeOut(printed);
process.exit(res.ok ? 0 : 1);

// An email names an account only among the ones this user administers, so the
// lookup is the list itself. Exits with the choices when it does not match:
// guessing here would run the command on the wrong business.
async function resolveAccountByEmail(email) {
  let list;
  try {
    const r = await fetch(`${apiUrl()}/api/accounts`, { headers });
    if (r.status === 401) {
      process.stderr.write("HTTP 401\n");
      await writeOut(JSON.stringify({ error: "unauthorized", fix: "run: node scripts/login.mjs --force" }) + "\n");
      process.exit(1);
    }
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    list = (await r.json())?.accounts ?? [];
  } catch (e) {
    process.stderr.write(`could not list the accounts you administer: ${e.message}\n`);
    process.exit(1);
  }
  const wanted = email.toLowerCase();
  const matches = list.filter((a) => String(a.email || "").toLowerCase() === wanted);
  if (matches.length === 1) return String(matches[0].user_id);
  await writeOut(JSON.stringify({
    error: matches.length ? "ambiguous_account" : "not_account_admin",
    message: matches.length
      ? "More than one account has that email; pass its user_id instead."
      : "You do not administer an account with that email.",
    accounts: list.map((a) => ({ user_id: a.user_id, email: a.email, name: a.name })),
  }, null, 2) + "\n");
  process.exit(1);
}

function writeOut(s) {
  return new Promise((resolve) => process.stdout.write(s, () => resolve()));
}

function usage(msg) {
  process.stderr.write(msg + "\n");
  process.exit(1);
}

function readStdin() {
  return new Promise((resolve, reject) => {
    let buf = "";
    let gotData = false;
    const guard = setTimeout(() => {
      if (!gotData) usage("--data - requires piped stdin (nothing arrived in 3s)");
    }, 3000);
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (c) => {
      gotData = true;
      buf += c;
      if (buf.length > MAX_BODY_BYTES) usage("stdin body is larger than 5 MB");
    });
    process.stdin.on("end", () => { clearTimeout(guard); resolve(buf); });
    process.stdin.on("error", (e) => { clearTimeout(guard); reject(e); });
  });
}
