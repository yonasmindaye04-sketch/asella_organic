#!/usr/bin/env node
/**
 * Read-only verification of a Google service-account key for the Sheets
 * integration (ASE-2026-004).
 *
 * It exchanges a signed JWT for an access token with the Sheets read-only
 * scope, then reads the configured spreadsheet's title. It never prints the
 * token or any key material.
 *
 * Usage:
 *   node security/scripts/verify-gcp-key.mjs --key <path-to-key.json>
 *   node security/scripts/verify-gcp-key.mjs --key <old-key.json> --expect-fail
 *
 * Exit codes: 0 = expected result, 1 = unexpected result or error.
 */

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../..");

function arg(name, fallback = null) {
  const i = process.argv.indexOf(name);
  if (i === -1 || i === process.argv.length - 1) return fallback;
  return process.argv[i + 1];
}

function envValue(name) {
  try {
    const text = fs.readFileSync(path.join(repoRoot, ".env"), "utf8");
    const match = text.match(new RegExp("^" + name + "\\s*=\\s*(.*)$", "m"));
    if (!match) return null;
    return match[1].trim().replace(/^["']|["']$/g, "");
  } catch {
    return null;
  }
}

function b64url(value) {
  return Buffer.from(value)
    .toString("base64")
    .replace(/=/g, "")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");
}

function makeAssertion(key, scope) {
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claims = b64url(
    JSON.stringify({
      iss: key.client_email,
      scope,
      aud: "https://oauth2.googleapis.com/token",
      iat: now,
      exp: now + 3600,
    })
  );
  const signer = crypto.createSign("RSA-SHA256");
  signer.update(`${header}.${claims}`);
  return `${header}.${claims}.${b64url(signer.sign(key.private_key))}`;
}

async function main() {
  const keyPath = arg("--key", path.join(repoRoot, "asella-organic-web-afd3fbe2eab3.json"));
  const spreadsheetId = arg("--spreadsheet", envValue("GOOGLE_SPREADSHEET_ID"));
  const expectFail = process.argv.includes("--expect-fail");

  const key = JSON.parse(fs.readFileSync(keyPath, "utf8"));
  if (key.type !== "service_account" || !key.private_key || !key.client_email) {
    throw new Error("Not a service-account JSON key (missing type/private_key/client_email)");
  }
  console.log(`KEY: ${key.client_email} (private_key_id ${key.private_key_id})`);

  const assertion = makeAssertion(
    key,
    "https://www.googleapis.com/auth/spreadsheets.readonly"
  );

  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion,
    }),
  });
  const body = await res.json().catch(() => ({}));

  if (expectFail) {
    if (res.ok) {
      console.error("FAIL: the key still exchanges for a token; do not delete it until the replacement is live");
      process.exit(1);
    }
    console.log(`TOKEN_EXCHANGE: ${res.status} ${body.error || "rejected"} (expected failure)`);
    return;
  }

  if (!res.ok) {
    console.error(`FAIL: token exchange ${res.status} ${body.error || ""}`.trim());
    process.exit(1);
  }
  console.log("TOKEN_EXCHANGE: 200 ok");

  if (!spreadsheetId) {
    console.log("SHEETS_READ: skipped (set GOOGLE_SPREADSHEET_ID or pass --spreadsheet)");
    return;
  }

  const sheetRes = await fetch(
    `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}?fields=properties.title`,
    { headers: { Authorization: `Bearer ${body.access_token}` } }
  );
  const sheetBody = await sheetRes.json().catch(() => ({}));
  if (!sheetRes.ok) {
    console.error(`FAIL: Sheets read ${sheetRes.status} ${sheetBody.error?.message || ""}`.trim());
    process.exit(1);
  }
  console.log(`SHEETS_READ: 200 ok (${sheetBody.properties?.title || "untitled"})`);
}

main().catch((err) => {
  console.error(`ERROR: ${err.message}`);
  process.exit(1);
});
