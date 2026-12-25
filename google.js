// Google sign-in and Google Sheets access. Errors are thrown as { code, message? }.

// Public identifier from Google Cloud (Clients page). Never put a client secret in this file.
const CLIENT_ID = "559807816211-g40tiismers195j7fpde67irgg0a62rb.apps.googleusercontent.com";
// Limits access to files the user explicitly picks for this app.
const SCOPE = "https://www.googleapis.com/auth/drive.file";
const AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const SHEETS_URL = "https://sheets.googleapis.com/v4/spreadsheets";
const REDIRECT_URI = location.origin + location.pathname.replace(/index\.html$/, "");
const PENDING_KEY = "habit-tracker:pending-sign-in";
const SHEET_KEY = "habit-tracker:sheet-id";
const PENDING_LIFETIME_MS = 10 * 60 * 1000;
const EXPIRY_MARGIN_MS = 60 * 1000;
const REQUEST_TIMEOUT_MS = 20 * 1000;

// The access token lives in memory only, so closing the app discards it.
let access = null;

export const hasAccess = () => access !== null && Date.now() < access.expiresAt;
export const hasSheet = () => localStorage.getItem(SHEET_KEY) !== null;
export const forgetSheet = () => localStorage.removeItem(SHEET_KEY);

const randomState = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");

/**
 * Leaves the page for Google; the answer is read by takeSignInResult() after Google redirects back.
 * kind: "silent" (no screens, may fail), "connect" (sign in) or "choose" (sign in and pick the sheet).
 */
export function startSignIn(kind, day) {
  const state = randomState();
  // localStorage, because an iPhone Home Screen app can lose sessionStorage on the way to Google and back.
  localStorage.setItem(PENDING_KEY, JSON.stringify({ state, kind, day, startedAt: Date.now() }));
  const params = new URLSearchParams({ client_id: CLIENT_ID, redirect_uri: REDIRECT_URI, response_type: "token", scope: SCOPE, state });
  if (kind === "silent") params.set("prompt", "none");
  if (kind === "choose") {
    params.set("prompt", "consent");
    params.set("trigger_onepick", "true");
    params.set("mimetypes", "application/vnd.google-apps.spreadsheet");
  }
  location.assign(`${AUTH_URL}?${params}`);
}

/** Returns null when the page was opened normally, otherwise { kind, day, error? }. */
export function takeSignInResult() {
  const reply = new URLSearchParams(location.hash.slice(1));
  for (const [key, value] of new URLSearchParams(location.search)) if (!reply.has(key)) reply.set(key, value);
  if (!reply.has("state") && !reply.has("error")) return null;
  // Remove the access token from the address bar and history straight away.
  history.replaceState(null, "", REDIRECT_URI);

  const pending = JSON.parse(localStorage.getItem(PENDING_KEY) ?? "null");
  localStorage.removeItem(PENDING_KEY);
  if (!pending || pending.state !== reply.get("state") || Date.now() - pending.startedAt > PENDING_LIFETIME_MS) {
    return { kind: "connect", error: "state_mismatch" };
  }
  const { kind, day } = pending;
  if (reply.has("error")) return { kind, day, error: reply.get("error") };
  const token = reply.get("access_token");
  if (!token) return { kind, day, error: "no_token" };
  access = { token, expiresAt: Date.now() + Number(reply.get("expires_in")) * 1000 - EXPIRY_MARGIN_MS };

  if (kind === "choose") {
    const picked = reply.get("picked_file_ids")?.split(",")[0];
    if (!picked) return { kind, day, error: "no_sheet_picked" };
    localStorage.setItem(SHEET_KEY, picked);
  }
  return { kind, day };
}

async function request(path, options = {}) {
  if (!hasAccess()) throw { code: "signed_out" };
  const sheetId = localStorage.getItem(SHEET_KEY);
  if (!sheetId) throw { code: "no_sheet" };
  let response;
  try {
    response = await fetch(`${SHEETS_URL}/${encodeURIComponent(sheetId)}${path}`, {
      ...options,
      headers: { Authorization: `Bearer ${access.token}`, "Content-Type": "application/json" },
      cache: "no-store",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch {
    throw { code: "unreachable" };
  }
  const body = await response.json().catch(() => null);
  if (response.ok) return body;
  if (response.status === 401) { access = null; throw { code: "signed_out" }; }
  if (response.status === 403) {
    const disabled = body?.error?.details?.some((detail) => detail.reason === "SERVICE_DISABLED");
    throw { code: disabled ? "api_disabled" : "no_permission" };
  }
  if (response.status === 404) throw { code: "sheet_not_found" };
  if (response.status === 400) throw { code: "refused" };
  throw { code: "unreachable" };
}

export function readSheet(ranges, fields) {
  const params = new URLSearchParams({ fields: fields.join(",") });
  for (const range of ranges) params.append("ranges", range);
  return request(`?${params}`);
}

export const updateSheet = (requests) => request(":batchUpdate", { method: "POST", body: JSON.stringify({ requests }) });
