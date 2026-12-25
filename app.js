"use strict";
{
  // Public identifier from Google Cloud (Clients page). Never put a client secret in this file.
  const CLIENT_ID = "559807816211-g40tiismers195j7fpde67irgg0a62rb.apps.googleusercontent.com";
  // Limits access to files the user explicitly picks for this app; signing in alone opens none.
  const SCOPE = "https://www.googleapis.com/auth/drive.file";
  const AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
  const PENDING_KEY = "habit-tracker:pending-sign-in";
  const REDIRECT_URI = location.origin + location.pathname.replace(/index\.html$/, "");

  const $ = (id) => document.getElementById(id);
  const show = (text) => { $("status").textContent = text; };

  function randomState() {
    return Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");
  }

  // Leaves the page for Google and comes back, because pop-ups are unreliable in Home Screen apps.
  function signIn(silent) {
    const state = randomState();
    sessionStorage.setItem(PENDING_KEY, JSON.stringify({ state, silent }));
    const params = new URLSearchParams({
      client_id: CLIENT_ID, redirect_uri: REDIRECT_URI, response_type: "token", scope: SCOPE, state,
    });
    if (silent) params.set("prompt", "none");
    location.assign(`${AUTH_URL}?${params}`);
  }

  function readReturn() {
    const reply = new URLSearchParams(location.hash.slice(1));
    if (!reply.has("state") && !reply.has("error")) return;
    // Remove the access token from the address bar and history straight away.
    history.replaceState(null, "", REDIRECT_URI);
    const pending = JSON.parse(sessionStorage.getItem(PENDING_KEY) ?? "null");
    sessionStorage.removeItem(PENDING_KEY);
    if (!pending || reply.get("state") !== pending.state) return show("Stopped: this sign-in didn't start on this page. Try again.");
    if (reply.has("error")) return show(`${pending.silent ? "Reconnect" : "Sign-in"} didn't work: ${reply.get("error")}`);
    if (!reply.get("access_token")) return show("Google didn't send access. Try again.");
    const minutes = Math.round(Number(reply.get("expires_in")) / 60);
    show(`${pending.silent ? "Reconnected without asking" : "Connected"}. Access lasts ${minutes} minutes.`);
  }

  const standalone = matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;
  $("mode").textContent = standalone ? "Opened from the Home Screen icon." : "Opened in a browser.";
  $("connect").addEventListener("click", () => signIn(false));
  $("reconnect").addEventListener("click", () => signIn(true));
  if (CLIENT_ID) readReturn();
  else {
    show("Setup isn't finished: the Google client ID is missing.");
    $("connect").disabled = $("reconnect").disabled = true;
  }
}
