import { forgetSheet, hasAccess, hasSheet, readSheet, startSignIn, takeSignInResult, updateSheet } from "./google.js?v=3";

const ROW_COUNT = 40;
const DAY_MS = 86400000;
const DRAFTS_KEY = "habit-tracker:unsaved-entries";
const SETTINGS_TAB = "Settings";
const DEFAULT_LIGHT_NAME = "Ish";
const COLOURS = {
  dark: { red: 116 / 255, green: 27 / 255, blue: 53 / 255 },
  light: { red: 238 / 255, green: 181 / 255, blue: 198 / 255 },
};
const NUMBER_FIELDS = {
  sleep: { label: "Hours Slept", name: "Hours slept", min: 0, max: 24 },
  eaten: { label: "Kcal Eaten", name: "Kcal eaten", min: 0, max: 15000, whole: true },
  burned: { label: "Kcal Burned", name: "Kcal burned", min: 0, max: 15000, whole: true },
  weight: { label: "Weight", name: "Weight", min: 20, max: 400 },
  mood: { label: "Mood", name: "Mood", min: 1, max: 10, whole: true },
};
const INPUT_IDS = ["sleep", "weight", "eaten", "burned"];

const $ = (id) => document.getElementById(id);
const pad = (n) => String(n).padStart(2, "0");

// Days are "YYYY-MM-DD" strings; arithmetic is done in UTC so clock changes cannot shift a day.
const toUtc = (day) => { const [y, m, d] = day.split("-").map(Number); return Date.UTC(y, m - 1, d); };
const fromUtc = (ms) => new Date(ms).toISOString().slice(0, 10);
const addDays = (day, n) => fromUtc(toUtc(day) + n * DAY_MS);
const localToday = () => { const d = new Date(); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
const yearOf = (day) => day.slice(0, 4);
// Column A holds labels, so 1 January is column index 1 and the index equals the day of the year.
const columnOf = (day) => (toUtc(day) - toUtc(`${yearOf(day)}-01-01`)) / DAY_MS + 1;
const weekOf = (day) => {
  const monday = addDays(day, -((new Date(toUtc(day)).getUTCDay() + 6) % 7));
  return Array.from({ length: 7 }, (_, i) => addDays(monday, i));
};
const formatDay = (day, options) => new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", ...options }).format(toUtc(day));
const columnName = (index) => {
  let name = "";
  for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) name = String.fromCharCode(65 + ((n - 1) % 26)) + name;
  return name;
};

let today = localToday();
let selected = today;
let loadToken = 0;
let saving = false;
let message = "";
let needsAccess = false;
let buttonNames = null;   // habit label -> [blank, light, dark] names, from the Settings tab
const days = new Map();   // day -> what the sheet holds
// Unsaved entries, kept on this device until saved. Both are day -> { fieldKey: value };
// originals holds what the sheet showed when the field was first edited, to detect changes made elsewhere.
const { drafts, originals } = loadUnsaved();

// ---------- Reading the sheet ----------

function markFromColour(colour) {
  if (!colour) return "";
  const { red = 0, green = 0, blue = 0 } = colour;
  const near = (c) => Math.abs(c.red - red) + Math.abs(c.green - green) + Math.abs(c.blue - blue) < 0.12;
  if (near(COLOURS.dark)) return "dark";
  if (near(COLOURS.light)) return "light";
  return red > 0.97 && green > 0.97 && blue > 0.97 ? "" : "other";
}

function textOf(cell) {
  const value = cell?.userEnteredValue;
  if (!value) return "";
  if (value.numberValue !== undefined) return String(value.numberValue);
  if (value.formulaValue !== undefined) return cell.formattedValue ?? "";
  return value.stringValue ?? "";
}

const cellAt = (grid, row, column) => grid?.rowData?.[row - (grid.startRow ?? 0)]?.values?.[column - (grid.startColumn ?? 0)];

function readLayout(labelGrid) {
  const labels = Array.from({ length: ROW_COUNT }, (_, row) => textOf(cellAt(labelGrid, row, 0)).trim());
  const rows = {};
  for (const [key, field] of Object.entries(NUMBER_FIELDS)) {
    rows[key] = labels.indexOf(field.label);
    if (rows[key] < 0) throw { code: "layout", message: `I couldn't find the “${field.label}” row in your sheet.` };
  }
  const habits = [];
  for (let row = 3; row < rows.sleep; row++) if (labels[row]) habits.push({ key: `habit:${labels[row]}`, label: labels[row], row });
  return { rows, habits };
}

function readDay(day, sheetId, layout, grid) {
  const column = columnOf(day);
  const weekday = formatDay(day, { weekday: "long" })[0];
  if (textOf(cellAt(grid, 2, column)) !== String(Number(day.slice(8))) || textOf(cellAt(grid, 1, column)) !== weekday) {
    throw { code: "layout", message: "The dates at the top of your sheet aren't where I expected them, so I stopped." };
  }
  const values = {};
  for (const key of Object.keys(NUMBER_FIELDS)) {
    const text = textOf(cellAt(grid, layout.rows[key], column));
    values[key] = text === "?" ? "" : text;
  }
  for (const habit of layout.habits) values[habit.key] = markFromColour(cellAt(grid, habit.row, column)?.userEnteredFormat?.backgroundColor);
  const weightIsBlank = textOf(cellAt(grid, layout.rows.weight, column)) === "";
  return { sheetId, column, layout, values, weightIsBlank };
}

// The Settings tab lists habits that use both shades: Habit | Blank | Pink | Burgundy.
async function fetchButtonNames() {
  try {
    const book = await readSheet([`'${SETTINGS_TAB}'!A2:D60`], ["sheets.data.rowData.values.userEnteredValue"]);
    const rows = book?.sheets?.[0]?.data?.[0]?.rowData ?? [];
    return new Map(rows.map((row) => Array.from({ length: 4 }, (_, i) => textOf(row.values?.[i]).trim()))
      .filter((cells) => cells.every(Boolean))
      .map(([label, ...names]) => [label, names]));
  } catch (error) {
    if (error?.code === "refused") return new Map();   // no Settings tab: every habit is No / Yes
    throw error;
  }
}

async function fetchDays(wanted) {
  const year = yearOf(wanted[0]);
  const range = `'${year}'!${columnName(columnOf(wanted[0]))}1:${columnName(columnOf(wanted.at(-1)))}${ROW_COUNT}`;
  const book = await readSheet([`'${year}'!A1:A${ROW_COUNT}`, range], [
    "sheets.properties.title", "sheets.properties.sheetId",
    "sheets.data.startRow", "sheets.data.startColumn",
    "sheets.data.rowData.values.userEnteredValue", "sheets.data.rowData.values.formattedValue",
    "sheets.data.rowData.values.userEnteredFormat.backgroundColor",
  ]);
  const sheet = book?.sheets?.find((s) => s.properties?.title === year);
  if (!sheet || sheet.data?.length !== 2) throw { code: "layout", message: `I couldn't read the ${year} tab in your sheet.` };
  const grids = [...sheet.data].sort((a, b) => (a.startColumn ?? 0) - (b.startColumn ?? 0));
  const layout = readLayout(grids[0]);
  return new Map(wanted.map((day) => [day, readDay(day, sheet.properties.sheetId ?? 0, layout, grids[1])]));
}

function explain(error, year) {
  switch (error?.code) {
    case "layout": return error.message;
    case "signed_out": return "Google access has run out. Reconnect to continue; your entries are kept.";
    case "no_sheet": return "Choose your habit sheet first.";
    case "sheet_not_found": case "no_permission": return "This page doesn't have access to that sheet. Choose your habit sheet again.";
    case "api_disabled": return "The Google Sheets API isn't switched on in your Google project yet.";
    case "refused": return `Google Sheets refused the request. If the ${year} tab doesn't exist yet, that is why.`;
    default: return "Google Sheets didn't answer. Check your internet connection and try again.";
  }
}

function explainSignIn({ kind, error }) {
  switch (error) {
    case "no_sheet_picked": return "No sheet was chosen. Choose your habit sheet to continue.";
    case "access_denied": return "Google access wasn't allowed. Connect again and choose Allow.";
    case "state_mismatch": return "That sign-in expired or didn't start here. Connect again.";
    default: return kind === "silent" ? "Connect to Google to open your sheet." : `Google sign-in didn't work (${error}). Try again.`;
  }
}

function signIn(kind) {
  if (!navigator.onLine) return showNotice("You're offline. Your unsaved entries are kept.", "Try again", () => signIn(kind));
  showNotice("Connecting to Google…");
  startSignIn(kind, selected);
}

// The button offered after a problem is the one that fixes it.
function actionFor(error) {
  if (error?.code === "signed_out") return ["Reconnect", () => signIn("connect")];
  if (["no_sheet", "sheet_not_found", "no_permission"].includes(error?.code)) return ["Choose sheet", () => signIn("choose")];
  return ["Try again", load];
}

async function load() {
  const token = ++loadToken;
  const day = selected;
  render();
  if (days.has(day) && buttonNames) return;
  showNotice("Opening your sheet…");
  try {
    const wanted = weekOf(day).filter((d) => yearOf(d) === yearOf(day));
    const [fetched, names] = await Promise.all([fetchDays(wanted), buttonNames ?? fetchButtonNames()]);
    buttonNames = names;
    for (const [d, data] of fetched) days.set(d, data);
    if (token === loadToken) render();
  } catch (error) {
    if (token === loadToken) showNotice(explain(error, yearOf(day)), ...actionFor(error));
  }
}

// ---------- Editing ----------

const valueOf = (day, key) => drafts[day]?.[key] ?? days.get(day)?.values[key] ?? "";
const changedKeys = (day) => Object.keys(drafts[day] ?? {});

function edit(key, value) {
  const draft = (drafts[selected] ??= {});
  const original = (originals[selected] ??= {});
  const inSheet = days.get(selected).values[key];
  if (value === inSheet) {
    delete draft[key];
    delete original[key];
  } else {
    draft[key] = value;
    original[key] ??= inSheet;
  }
  if (!Object.keys(draft).length) discardDraft(selected);
  message = "";
  keepDrafts();
  renderStatus();
}

function discardDraft(day) {
  delete drafts[day];
  delete originals[day];
}

// Returns a number, null for empty, or undefined when the text is not acceptable.
function parseField(key, text) {
  const field = NUMBER_FIELDS[key];
  const clean = text.trim().replace(",", ".");
  if (clean === "" || clean === "?") return null;
  if (!/^\d+(\.\d+)?$/.test(clean)) return undefined;
  const number = Number(clean);
  if (number < field.min || number > field.max || (field.whole && !Number.isInteger(number))) return undefined;
  return number;
}

const invalidKeys = (day) => changedKeys(day).filter((key) => key in NUMBER_FIELDS && parseField(key, drafts[day][key]) === undefined);

// ---------- Saving ----------

function buildRequests(day, sheetDay) {
  const { sheetId, column, layout, weightIsBlank } = sheetDay;
  const draft = drafts[day] ?? {};
  const cellRequest = (row, cell, fields) => ({
    repeatCell: { range: { sheetId, startRowIndex: row, endRowIndex: row + 1, startColumnIndex: column, endColumnIndex: column + 1 }, cell, fields },
  });
  const requests = [];
  for (const [key, value] of Object.entries(draft)) {
    if (key in NUMBER_FIELDS) {
      const number = parseField(key, value);
      const blank = key === "weight" ? { userEnteredValue: { stringValue: "?" } } : {};
      requests.push(cellRequest(layout.rows[key], number === null ? blank : { userEnteredValue: { numberValue: number } }, "userEnteredValue"));
    } else {
      const habit = layout.habits.find((h) => h.key === key);
      if (!habit) throw { code: "layout", message: "A habit row was renamed or removed in your sheet. Reload the page before saving." };
      const cell = value ? { userEnteredFormat: { backgroundColorStyle: { rgbColor: COLOURS[value] } } } : {};
      requests.push(cellRequest(habit.row, cell, "userEnteredFormat.backgroundColorStyle"));
    }
  }
  if (weightIsBlank && !("weight" in draft)) {
    requests.push(cellRequest(layout.rows.weight, { userEnteredValue: { stringValue: "?" } }, "userEnteredValue"));
  }
  return requests;
}

const normalise = (key, value) => (key in NUMBER_FIELDS ? parseField(key, value) : value);
const isSaved = (sheetDay, draft) => Object.entries(draft).every(([key, value]) => normalise(key, sheetDay.values[key] ?? "") === normalise(key, value));

async function save() {
  const day = selected;
  if (saving || !drafts[day]) return;
  const invalid = invalidKeys(day);
  if (invalid.length) {
    message = `Check ${invalid.map((key) => NUMBER_FIELDS[key].name.toLowerCase()).join(", ")}.`;
    renderStatus();
    return;
  }
  if (!hasAccess()) { signIn("silent"); return; }
  saving = true;
  needsAccess = false;
  message = "Saving…";
  render();
  let sent = false;
  try {
    // Re-read first: the sheet may have been edited directly since this page loaded it.
    const before = (await fetchDays([day])).get(day);
    const clash = changedKeys(day).filter((key) => before.values[key] !== originals[day]?.[key]);
    days.set(day, before);
    if (clash.length) {
      originals[day] = Object.fromEntries(changedKeys(day).map((key) => [key, before.values[key]]));
      keepDrafts();
      message = "The sheet changed since you opened this day. Your entries are still here: check them, then save again.";
      return;
    }
    const requests = buildRequests(day, before);
    sent = true;
    await updateSheet(requests);
    await confirmSaved(day);
  } catch (error) {
    needsAccess = error?.code === "signed_out";
    if (!sent) { message = `Not saved. ${explain(error, yearOf(day))}`; return; }
    // A failed reply does not prove the write failed, so look at the sheet before saying so.
    try { await confirmSaved(day); }
    catch { message = `I couldn't confirm the save. ${explain(error, yearOf(day))}`; }
  } finally {
    saving = false;
    render();
  }
}

async function confirmSaved(day) {
  const after = (await fetchDays([day])).get(day);
  if (!isSaved(after, drafts[day] ?? {})) throw { code: "layout", message: "The sheet doesn't show your entries yet. Try saving again." };
  days.set(day, after);
  discardDraft(day);
  message = "Saved to your sheet.";
  keepDrafts();
}

// ---------- Drawing ----------

function showNotice(text, actionLabel, action) {
  $("notice").hidden = false;
  $("notice-text").textContent = text;
  $("retry").hidden = !actionLabel;
  $("retry").textContent = actionLabel ?? "";
  $("retry").onclick = action ?? null;
  $("form").hidden = $("bar").hidden = true;
}

function button(text, pressed, onClick, mark) {
  const el = document.createElement("button");
  el.type = "button";
  el.textContent = text;
  el.setAttribute("aria-pressed", String(pressed));
  if (mark) el.dataset.mark = mark;
  el.addEventListener("click", onClick);
  return el;
}

function renderHabits() {
  $("habits").replaceChildren(...days.get(selected).layout.habits.map(({ key, label }) => {
    const current = valueOf(selected, key);
    const names = buttonNames.get(label);
    const options = names ? [["", names[0]], ["light", names[1]], ["dark", names[2]]] : [["", "No"], ["dark", "Yes"]];
    if (current === "light" && !names) options.splice(1, 0, ["light", DEFAULT_LIGHT_NAME]);
    const row = document.createElement("div");
    row.className = "habit";
    const name = document.createElement("span");
    name.textContent = label;
    const choice = document.createElement("div");
    choice.className = "choice";
    choice.setAttribute("role", "group");
    choice.setAttribute("aria-label", label);
    const buttons = options.map(([mark, text]) => button(text, current === mark, () => {
      edit(key, mark);
      buttons.forEach((b, i) => b.setAttribute("aria-pressed", String(options[i][0] === mark)));
    }, mark));
    choice.append(...buttons);
    row.append(name, choice);
    return row;
  }));
}

function renderMoods() {
  const buttons = Array.from({ length: 10 }, (_, i) => String(i + 1)).map((mood) =>
    button(mood, valueOf(selected, "mood") === mood, () => {
      edit("mood", valueOf(selected, "mood") === mood ? "" : mood);
      buttons.forEach((b) => b.setAttribute("aria-pressed", String(b.textContent === valueOf(selected, "mood"))));
    }));
  $("moods").replaceChildren(...buttons);
}

function renderWeek() {
  $("week").replaceChildren(...weekOf(selected).map((day) => {
    const el = document.createElement("button");
    el.type = "button";
    const filled = Boolean(days.get(day)?.values.mood && days.get(day)?.values.sleep);
    const [name, number, dot] = ["small", "b", "i"].map((tag) => document.createElement(tag));
    name.textContent = formatDay(day, { weekday: "short" });
    number.textContent = String(Number(day.slice(8)));
    el.append(name, number, dot);
    el.classList.toggle("filled", filled);
    el.classList.toggle("unsaved", Boolean(drafts[day]));
    el.setAttribute("aria-label", `${formatDay(day, { weekday: "long", day: "numeric", month: "long" })}${filled ? ", filled in" : ""}${drafts[day] ? ", not saved" : ""}`);
    if (day === selected) el.setAttribute("aria-current", "date");
    el.disabled = saving || day > today;
    el.addEventListener("click", () => select(day));
    return el;
  }));
}

function renderStatus() {
  for (const id of INPUT_IDS) $(id).setAttribute("aria-invalid", String(parseField(id, $(id).value) === undefined));
  const [eaten, burned] = ["eaten", "burned"].map((key) => parseField(key, valueOf(selected, key)));
  $("net").textContent = typeof eaten === "number" && typeof burned === "number" ? `Net: ${eaten - burned}` : "";
  const count = changedKeys(selected).length;
  $("status").textContent = message || (count ? `${count} unsaved ${count === 1 ? "change" : "changes"}` : "Matches your sheet");
  $("save").disabled = $("undo").disabled = saving || !count;
  $("save").textContent = needsAccess ? "Reconnect" : "Save day";
}

function render() {
  $("title").textContent = selected === today ? "Today" : formatDay(selected, { weekday: "short", day: "numeric", month: "short", year: yearOf(selected) === yearOf(today) ? undefined : "numeric" });
  $("prev").disabled = $("back-week").disabled = saving;
  $("next").disabled = saving || selected >= today;
  $("today").disabled = saving || selected === today;
  renderWeek();
  if (!days.has(selected) || !buttonNames) return;
  $("notice").hidden = true;
  $("form").hidden = $("bar").hidden = false;
  $("form").disabled = saving;
  renderHabits();
  renderMoods();
  for (const id of INPUT_IDS) $(id).value = valueOf(selected, id);
  renderStatus();
}

function select(day) {
  if (saving || day > today) return;
  selected = day;
  message = "";
  keepDrafts();
  load();
}

// ---------- Start ----------

function loadUnsaved() {
  let stored = null;
  try { stored = JSON.parse(localStorage.getItem(DRAFTS_KEY)); } catch { /* unreadable: start empty */ }
  return { drafts: stored?.drafts ?? {}, originals: stored?.originals ?? {} };
}

function keepDrafts() {
  if (Object.keys(drafts).length) localStorage.setItem(DRAFTS_KEY, JSON.stringify({ drafts, originals }));
  else localStorage.removeItem(DRAFTS_KEY);
}

$("prev").addEventListener("click", () => select(addDays(selected, -1)));
$("next").addEventListener("click", () => select(addDays(selected, 1)));
$("back-week").addEventListener("click", () => select(addDays(selected, -7)));
$("today").addEventListener("click", () => select(today));
$("change-sheet").addEventListener("click", () => signIn("choose"));
$("forget").addEventListener("click", forgetDevice);
$("save").addEventListener("click", save);
$("undo").addEventListener("click", () => { discardDraft(selected); message = ""; keepDrafts(); render(); });
for (const id of INPUT_IDS) {
  $(id).addEventListener("input", () => edit(id, $(id).value));
  $(id).addEventListener("focus", () => $(id).select());
}
let hadAccess = false;
document.addEventListener("visibilitychange", () => {
  if (document.hidden || saving) return;
  const now = localToday();
  if (now !== today) {
    const wasOnToday = selected === today && !drafts[selected];
    today = now;
    if (wasOnToday) selected = today;
    if (hasAccess()) load();
  }
  // Renew after a long pause, but only if this visit was connected: a failed renewal must not repeat.
  if (hadAccess && !hasAccess()) signIn("silent");
});

// Removes everything this page stored on the device. The sheet itself is not touched.
function forgetDevice() {
  if (Object.keys(drafts).length && !$("forget").dataset.confirmed) {
    $("forget").dataset.confirmed = "true";
    $("forget").textContent = "Unsaved entries will be lost. Tap again to forget";
    return;
  }
  for (const day of Object.keys(drafts)) discardDraft(day);
  keepDrafts();
  forgetSheet();
  location.reload();
}

function start() {
  const result = takeSignInResult();
  if (result?.day && result.day <= today) selected = result.day;
  hadAccess = hasAccess();
  render();
  if (result?.error) {
    const kind = result.error === "no_sheet_picked" || !hasSheet() ? "choose" : "connect";
    showNotice(explainSignIn(result), kind === "choose" ? "Choose sheet" : "Connect to Google", () => signIn(kind));
  } else if (!hasSheet()) {
    showNotice("Connect to Google and choose your habit sheet. This page can only open the sheet you choose.", "Choose sheet", () => signIn("choose"));
  } else if (!result) {
    signIn("silent");
  } else {
    if (drafts[selected]) message = "Not saved yet. Tap Save day.";
    load();
  }
}

// Swiping back from Google can restore this page frozen while it was leaving.
window.addEventListener("pageshow", (event) => {
  if (event.persisted && !hasAccess()) showNotice("Connect to Google to open your sheet.", "Connect to Google", () => signIn(hasSheet() ? "connect" : "choose"));
});

start();
