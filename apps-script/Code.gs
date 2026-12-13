// ═══════════════════════════════════════════════════════════════════════
//  BBA SPORTS ACADEMY — Google Apps Script v7.1
//
//  ── WHAT v7.1 CHANGES (27 Sep 2026) ─────────────────────────────────
//  • Website-only intake. The legacy Google Forms are closed and unlinked,
//    their onFormSubmit triggers removed, and LEGACY_FORMS_ENABLED = false
//    makes onFeeFormSubmit / onRegistrationFormSubmit refuse to write even
//    if a trigger is ever re-created.
//  • Fee_Status centre names: the website writes Firestore's names
//    ("Dadar Railway Officers Colony", "Ruia College Matunga") while
//    Centre_Config uses short names. canonicalCentre() maps both to one
//    name, so the expected-fee lookup works and the report groups cleanly.
//  • Expected fee: plan columns are now looked up by Centre_Config HEADER
//    name (the old index map was off by one: 5-Day read Fee_4Day, Games Day
//    read Fee_5Day, Bundle read Fee_GamesDay, 4-Day was missing). Batches
//    with no day-count (e.g. "DADAR (Monday - Friday)") fall back to the
//    student's last monthly invoice amount.
//  • Paid matching: an invoice whose Student_ID is not in Player_Directory
//    (Firestore issued a different ID to a pre-website student) is matched
//    by name + centre when that pair is unique among active students.
//  • runMonthlyFeeCheck is safe to run daily (trigger changed to daily) —
//    it only rebuilds the report and never emails anyone.
//  • FIREBASE_API_KEY removed from source; read from Script Properties.
//    Only the (now disabled) legacy form path used it.
//  • sendFeeReminders is UNCHANGED and deliberately has NO trigger (on hold).
//
//  SOURCE OF TRUTH. Edit here, commit, then paste into the Apps Script
//  editor. v6 and earlier lived only in the editor with no history, which
//  is how a silent breakage survived two full months unnoticed.
//
//  ── WHAT v7 FIXES ────────────────────────────────────────────────────
//  Monthly rows were never cleared, and paid students still showed as
//  unpaid, because of ONE root cause:
//
//  The website (bbashuttle.com/fees → Cloud Function sheetsSync.ts) writes
//  to Sheets with valueInputOption 'USER_ENTERED', which parses values as
//  if typed by a human. "Aug 2026" parses as a DATE. So the Month cell held
//  a date serial, and Apps Script read it back as a Date object — never a
//  string. Every comparison of the form
//        String(cell).trim() === "Jul 2026"
//  was therefore false forever. clearCentreMonthRows() found 0 matching
//  rows and returned SILENTLY (no log at all), so both the 1st-of-month
//  trigger and the manual menu item appeared to succeed while doing
//  nothing. The same mismatch made runMonthlyFeeCheck mark every
//  website-paid student as unpaid.
//
//  Fixed on both sides:
//   • Cloud Function now writes the month as forced text ('Aug 2026).
//   • This script no longer string-compares raw cells. canonicalMonth()
//     normalises Date objects, "Aug 2026", "August 2026", "2026-08" and
//     stray non-breaking spaces to one canonical "Aug 2026".
//   • Nothing no-ops silently any more — every path writes to admin_logs.
//   • monthlyRollover CATCHES UP: it rolls every month older than the
//     current one, so a missed month (June is still sitting there) heals
//     itself on the next run instead of lingering forever.
//
//  Centres: Dadar · Ruia · Bandra · RBI Colony
// ═══════════════════════════════════════════════════════════════════════


// ───────────────────────────────────────────────────────────────────────
//  CONSTANTS
// ───────────────────────────────────────────────────────────────────────

var LOGO_FILE_ID   = "1i-xmnnsTngJY19YE6qyjQGkUyvaMFnI8";
var CONTACT_NAME   = "Prathamesh";
var CONTACT_MOBILE = "90221 02921";

// WEBSITE is plain display text. Do NOT put markdown "[text](url)" syntax
// here — Apps Script does not render markdown, so parents would see raw
// brackets in every invoice. This has silently regressed twice; some
// editors auto-linkify domains on paste. Check this line after pasting.
// Built by concatenation so no editor or chat can auto-linkify it on paste.
var WEBSITE      = "www" + ".bbashuttle" + ".com";
var WEBSITE_URL  = "https://www.bbashuttle.com";
var FEE_URL      = "https://www.bbashuttle.com/fees";

var FIREBASE_SYNC_URL = "https://asia-south1-bba-sports-prod.cloudfunctions.net/submitFeePayment";
// Personal fee links (Student_ID → link), so each reminder opens that
// student's own payment page. Same API key as the sync above.
var FEE_LINKS_URL = "https://asia-south1-bba-sports-prod.cloudfunctions.net/feeLinkAdmin";
// ⚠️ SECURITY: the old key is in git history and should be rotated — generate
// a new random string, set it as SHEETS_API_KEY in functions/.env, redeploy
// the Cloud Functions, THEN set the same value in Script Properties.
// Read at call time from Project Settings → Script Properties
// (key: FIREBASE_API_KEY). Never hard-code it here — this file is in git.
function getFirebaseApiKey() {
  return PropertiesService.getScriptProperties().getProperty("FIREBASE_API_KEY") || "";
}

// Website (bbashuttle.com/fees) is the ONLY intake. Flip to true only if the
// legacy Google Forms are deliberately re-opened and re-linked.
// Fees are due by this day of the month — matches the app (FEE_GRACE_DAY).
var FEE_DUE_DAY = 5;
// Centres whose fees are paid to the venue, not through our form. Fee_Status
// marks them EXEMPT instead of "NO", and they are never sent reminders.
var FEE_EXEMPT_CENTRES = { "Bandra Gymkhana": "Paid to gymkhana" };

var LEGACY_FORMS_ENABLED = false;

var SHEETS = {
  CONFIG     : "Centre_Config",
  PLAYERS    : "Player_Directory",
  INVOICES   : "Invoice_Log",
  ADMIN      : "admin_logs",
  // Court hire. Deliberately NOT in PAYMENTS below: the rollover clears those
  // tabs monthly, whereas rental rows are the permanent record of what was
  // sold. Written by the onCourtBookingSheetSync Cloud Function, which
  // upserts one row per booking keyed on Booking_ID — so a row is updated as
  // a booking moves from held to confirmed, never appended twice.
  COURT      : "Court_Rentals",
  // The monthly-plan arrangements themselves. The sessions a plan books show
  // up in Court_Rentals like any other booking; this tab is what says the
  // five of them were one purchase.
  COURT_PLANS: "Court_Plans",
  // Gate passes issued for a single day — a discretionary admission, so the
  // trail of who asked and who approved lives next to the fee tabs.
  PASSES     : "Gate_Passes",
  PAYMENTS   : {
    "Dadar"            : "Payments_Dadar",
    "Ruia College"     : "Payments_Ruia",
    "Bandra Gymkhana"  : "Payments_Bandra",
    "RBI Colony"       : "Payments_RBI"
  }
};

// Court tab headers. The Cloud Function writes rows in exactly this order and
// keys on the last column of Court_Rentals / the second of Court_Plans, so a
// change here is a change there — see functions/src/slots/courtSheetSync.ts.
var COURT_HEADERS = [
  "Synced_At", "Date", "Start", "Hours", "Booker", "Phone", "Email",
  "Rate", "Court_Amount", "Extras", "Extras_Amount",
  "Players", "Guest_Amount", "Total",
  "Source", "Plan_ID", "Status", "Verified_At", "Screenshot", "Booking_ID"
];
var GATE_PASS_HEADERS = [
  "Synced_At", "Valid_Date", "Centre", "Name", "Phone", "Email",
  "Reason", "Notes", "Status", "Raised_By", "Approved_By", "Pass_ID"
];

var COURT_PLAN_HEADERS = [
  "Synced_At", "Plan_ID", "Month", "Weekday", "Hour", "Hours",
  "Booker", "Phone", "Email", "Rate", "Sessions", "Total",
  "Status", "Booked_Dates", "Clash_Dates"
];

// Column indexes, named so an off-by-one is visible rather than buried.
var PAY_COL   = { TIMESTAMP:0, INVOICE:1, STUDENT_ID:2, NAME:3, BATCH:4, AMOUNT:5, MONTH:6, MODE:7, STATUS:8,
                  SCREENSHOT:9, CYCLE:10, COVERS_UNTIL:11 };
var INV_COL   = { INVOICE:0, DATE:1, STUDENT_ID:2, NAME:3, CENTRE:4, MONTH:5, BATCH:6, AMOUNT:7, MODE:8,
                  RECEIPT:9, COACH:10, SCREENSHOT:11, NOTES:12, CYCLE:13, COVERS_UNTIL:14 };

var MONTHS = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];


// ───────────────────────────────────────────────────────────────────────
//  APPEARANCE & STATUS OPTIONS — safe to edit, no logic depends on colours
// ───────────────────────────────────────────────────────────────────────

var HEADER_BG = "#0A0A0A";   // header row background
var HEADER_FG = "#E84C1E";   // header row text

/**
 * The Status dropdown.
 *
 * "Pending Verification" MUST stay spelled exactly like this — it is the
 * literal string that BOTH writers put on every new payment: the website
 * (functions/src/fees/sheetsSync.ts) and the legacy Google Form path in
 * this file. Change or reorder the wording and every incoming row lands
 * outside the dropdown and gets flagged invalid.
 *
 * Adding a third option (e.g. "Rejected") is safe — just append it here
 * and give it a colour below, then re-run the menu item.
 */
// Refunded / Waived / Deleted are written by the app when a payment changes
// after the fact (functions/src/fees/onPaymentSheetMirror.ts).
var STATUS_OPTIONS = ["Pending Verification", "Verified", "Refunded", "Waived", "Deleted"];

var STATUS_COLORS = {
  "Pending Verification": { bg: "#FFF4E5", fg: "#B26A00" },  // amber
  "Verified"            : { bg: "#E6F4EA", fg: "#137333" },  // green
  "Refunded"            : { bg: "#F1F3F4", fg: "#5F6368" },  // grey
  "Waived"              : { bg: "#E8F0FE", fg: "#1967D2" },  // blue
  "Deleted"             : { bg: "#FCE8E6", fg: "#C5221F" }   // red
};


// ───────────────────────────────────────────────────────────────────────
//  MONTH NORMALISATION — the heart of the v7 fix.
//
//  A Month cell can legitimately contain any of these, depending on which
//  system wrote it and when:
//    • a Date object      (website rows written before the USER_ENTERED fix)
//    • "Aug 2026"         (legacy Google Form rows, and website rows after it)
//    • "2026-08"          (if anything ever writes the raw YearMonth)
//    • "August 2026"      (a human typing into the sheet)
//    • any of the above with a non-breaking space
//
//  Everything downstream compares canonicalMonth(cell) === canonicalMonth(x),
//  never the raw values. Never reintroduce a raw === comparison on a month.
// ───────────────────────────────────────────────────────────────────────

function canonicalMonth(v) {
  if (v === null || v === undefined || v === "") return "";

  // Real Date — Sheets parsed the text into a date under USER_ENTERED.
  if (Object.prototype.toString.call(v) === "[object Date]") {
    if (isNaN(v.getTime())) return "";
    return MONTHS[v.getMonth()] + " " + v.getFullYear();
  }

  var s = String(v).replace(/\u00a0/g, " ").trim();
  if (!s) return "";

  // "2026-08" / "2026-08-15"
  var iso = s.match(/^(\d{4})-(\d{1,2})/);
  if (iso) {
    var mi = Number(iso[2]) - 1;
    if (mi >= 0 && mi < 12) return MONTHS[mi] + " " + iso[1];
  }

  // "Aug 2026" / "August 2026" / "aug-2026" / "Aug, 2026"
  var named = s.match(/^([A-Za-z]+)[\s\-,]+(\d{4})$/);
  if (named) {
    var abbr = named[1].toLowerCase().slice(0, 3);
    for (var i = 0; i < 12; i++) {
      if (MONTHS[i].toLowerCase() === abbr) return MONTHS[i] + " " + named[2];
    }
  }

  // Last resort — let JS try (covers "1 Aug 2026", full date strings).
  var d = new Date(s);
  if (!isNaN(d.getTime())) return MONTHS[d.getMonth()] + " " + d.getFullYear();

  // Unrecognised: return as-is so it shows up verbatim in diagnostics
  // instead of being silently swallowed.
  return s;
}

/** Sortable rank for a canonical month. -1 when unparseable. */
function monthRank(v) {
  var c = canonicalMonth(v);
  var m = c.match(/^([A-Za-z]{3}) (\d{4})$/);
  if (!m) return -1;
  var idx = MONTHS.indexOf(m[1]);
  return idx < 0 ? -1 : (Number(m[2]) * 12 + idx);
}

/**
 * Does an invoice row's paid period include the given month?
 *
 * A quarterly payment made in September covers Sep, Oct and Nov but is filed
 * under a single Month of "Sep 2026". Comparing Month alone would mark that
 * student unpaid in October and November and send them a dunning email for
 * fees they have already paid — so the Covers_Until column is what decides.
 *
 * Rows written before quarterly existed have no Covers_Until at all; they were
 * all single-month, so an empty value falls back to Month and behaves exactly
 * as before.
 */
function invoiceCoversMonth(row, targetMonth) {
  var start = monthRank(row[INV_COL.MONTH]);
  if (start < 0) return false;
  var endRaw = row[INV_COL.COVERS_UNTIL];
  var end = (endRaw === undefined || endRaw === null || String(endRaw).trim() === "")
    ? start
    : monthRank(endRaw);
  if (end < start) end = start;   // malformed → treat as single month, never negative coverage
  var t = monthRank(targetMonth);
  return t >= start && t <= end;
}

/**
 * Current month label. Built from the MONTHS array rather than
 * toLocaleString("default", ...), whose output depends on the script's
 * locale setting and can silently become "August 2026" or "08/2026".
 */
function getMonthLabel(date) {
  var d = date || new Date();
  return MONTHS[d.getMonth()] + " " + d.getFullYear();
}

// ───────────────────────────────────────────────────────────────────────
//  CENTRE NORMALISATION
//  Two writers, two naming schemes: the website writes Firestore's full
//  names, Centre_Config / SHEETS.PAYMENTS use the short ones. Compare
//  canonicalCentre(a) === canonicalCentre(b), never raw centre strings.
// ───────────────────────────────────────────────────────────────────────

var CENTRE_ALIASES = {
  "dadar"                         : "Dadar",
  "dadar railway officers colony" : "Dadar",
  "ruia"                          : "Ruia College",
  "ruia college"                  : "Ruia College",
  "ruia college matunga"          : "Ruia College",
  "bandra"                        : "Bandra Gymkhana",
  "bandra gymkhana"               : "Bandra Gymkhana",
  "rbi"                           : "RBI Colony",
  "rbi colony"                    : "RBI Colony"
};

function canonicalCentre(v) {
  var raw = String(v === null || v === undefined ? "" : v)
    .replace(/\u00a0/g, " ").replace(/\s+/g, " ").trim();
  return CENTRE_ALIASES[raw.toLowerCase()] || raw;
}

/** Lower-cased, whitespace-collapsed name for matching. */
function normName(v) {
  return String(v === null || v === undefined ? "" : v)
    .replace(/\u00a0/g, " ").replace(/\s+/g, " ").trim().toLowerCase();
}

/** Month label for the month before the given date (default: now). */
function getPrevMonthLabel(date) {
  var d = new Date((date || new Date()).getTime());
  d.setDate(1);          // avoid the 31st→short-month rollover trap
  d.setMonth(d.getMonth() - 1);
  return getMonthLabel(d);
}


// ───────────────────────────────────────────────────────────────────────
//  ADMIN MENU
// ───────────────────────────────────────────────────────────────────────

function onOpen() {
  SpreadsheetApp.getUi()
    .createMenu("BBA Admin")
    .addItem("Run monthly fee check now", "runMonthlyFeeCheck")
    .addItem("Run monthly rollover now (catches up)", "runRolloverFromMenu")
    .addSeparator()
    .addItem("Diagnose month values…", "diagnoseMonths")
    .addItem("Label new columns (Cycle / Covers_Until)", "ensureNewColumnHeaders")
    .addItem("Apply table styling (safe)", "applySafeStyling")
    .addItem("Set up Status dropdown + colours", "applyStatusSetup")
    .addItem("Rebuild a tab as a plain sheet…", "promptRebuildTab")
    .addItem("Clear one centre's month…", "promptClearCentreMonth")
    .addSeparator()
    .addItem("Back up now", "runBackupNow")
    .addItem("Retry failed Firebase syncs", "retryFailedSyncs")
    .addItem("One-time setup (new spreadsheet)", "setupSpreadsheet")
    .addToUi();
}


// ───────────────────────────────────────────────────────────────────────
//  DIAGNOSTICS — shows exactly what is in every Month cell.
//
//  Exists because the v6 failure was invisible: the sheet looked fine, the
//  trigger reported success, and admin_logs was empty. Run this whenever a
//  month "won't clear" and the answer is on screen in seconds.
// ───────────────────────────────────────────────────────────────────────

function diagnoseMonths() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var out = [];

  Object.keys(SHEETS.PAYMENTS).forEach(function (centre) {
    var tab = SHEETS.PAYMENTS[centre];
    var sheet = ss.getSheetByName(tab);
    if (!sheet) { out.push(tab + ": TAB MISSING"); return; }

    var data = sheet.getDataRange().getValues();
    if (data.length < 2) { out.push(tab + ": empty (header only)"); return; }

    var counts = {};
    for (var r = 1; r < data.length; r++) {
      var raw = data[r][PAY_COL.MONTH];
      var key = canonicalMonth(raw) || "(blank)";
      var type = Object.prototype.toString.call(raw) === "[object Date]" ? "Date" : "text";
      var label = key + "  [stored as " + type + "]";
      counts[label] = (counts[label] || 0) + 1;
    }

    var lines = Object.keys(counts).sort().map(function (k) {
      return "   " + counts[k] + " × " + k;
    });
    out.push(tab + "  (" + (data.length - 1) + " rows)\n" + lines.join("\n"));
  });

  var inv = getSheet(SHEETS.INVOICES).getDataRange().getValues().slice(1);
  var invCounts = {};
  inv.forEach(function (row) {
    var key = canonicalMonth(row[INV_COL.MONTH]) || "(blank)";
    invCounts[key] = (invCounts[key] || 0) + 1;
  });
  var invLines = Object.keys(invCounts).sort().map(function (k) {
    return "   " + invCounts[k] + " × " + k;
  });
  out.push("Invoice_Log  (" + inv.length + " rows)\n" + invLines.join("\n"));

  out.push("\nToday reads as: " + getMonthLabel() + "\nPrevious month: " + getPrevMonthLabel());

  var text = out.join("\n\n");
  Logger.log(text);
  SpreadsheetApp.getUi().alert("Month values by tab", text, SpreadsheetApp.getUi().ButtonSet.OK);
}


// ───────────────────────────────────────────────────────────────────────
//  SAFE TABLE STYLING
//
//  Gives the machine-written tabs the banded, easy-to-scan look of a real
//  Google Sheets Table — frozen bold header, alternating row colours,
//  auto-sized columns — WITHOUT converting them to actual Tables.
//
//  Why not real Tables on these four tabs: a Table enforces a column TYPE,
//  and Sheets would auto-detect Month as a Date column because every row
//  currently holds a date. Re-typing a machine-written column is the exact
//  mechanism that broke the rollover for two months. This is pure
//  formatting — it cannot change how any value is stored or read.
//
//  Fee_Status_* and Fee_Status_Archive are read-only reports; converting
//  THOSE to real Tables is safe and worth doing if you like the filters.
// ───────────────────────────────────────────────────────────────────────

function applySafeStyling() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var done = [];

  var targets = Object.keys(SHEETS.PAYMENTS).map(function (c) {
    return { name: SHEETS.PAYMENTS[c], monthIdx: PAY_COL.MONTH };
  });
  targets.push({ name: SHEETS.INVOICES, monthIdx: INV_COL.MONTH });
  targets.push({ name: SHEETS.COURT,       monthIdx: -1 });
  targets.push({ name: SHEETS.COURT_PLANS, monthIdx: -1 });
  targets.push({ name: SHEETS.PASSES,      monthIdx: -1 });
  targets.push({ name: SHEETS.PLAYERS,  monthIdx: -1 });
  targets.push({ name: SHEETS.ADMIN,    monthIdx: -1 });

  targets.forEach(function (t) {
    var sheet = ss.getSheetByName(t.name);
    if (!sheet) return;

    var lastRow = sheet.getLastRow();
    var lastCol = sheet.getLastColumn();
    if (lastRow < 1 || lastCol < 1) return;

    sheet.setFrozenRows(1);
    sheet.getRange(1, 1, 1, lastCol)
         .setBackground(HEADER_BG).setFontColor(HEADER_FG).setFontWeight("bold");

    // Re-applying banding on a range that already has it throws, so clear first.
    var body = sheet.getRange(1, 1, Math.max(lastRow, 2), lastCol);
    body.getBandings().forEach(function (b) { b.remove(); });
    body.applyRowBanding(SpreadsheetApp.BandingTheme.LIGHT_GREY, true, false);

    // Keep the Month column as plain text so nothing re-parses it to a date.
    if (t.monthIdx >= 0) {
      sheet.getRange(2, t.monthIdx + 1, Math.max(sheet.getMaxRows() - 1, 1), 1)
           .setNumberFormat("@");
    }

    sheet.autoResizeColumns(1, lastCol);
    done.push(t.name);
  });

  adminLog("Styling applied", "—", "—", done.join(", "));
  SpreadsheetApp.getUi().alert(
    "Styled " + done.length + " tabs:\n\n" + done.join("\n") +
    "\n\nFrozen bold header, banded rows, auto-sized columns. " +
    "Month columns forced to plain text.\n\n" +
    "Fee_Status_* report tabs are safe to convert to real Tables if you want filters there.");
}


// ───────────────────────────────────────────────────────────────────────
//  LABEL THE NEW COLUMNS
//
//  setupSpreadsheet() only writes a header row when it CREATES a tab, so an
//  existing tab never gets labels for columns added later. The Cloud Function
//  already writes Cycle and Covers_Until into those positions; this just names
//  them.
//
//  Deliberately surgical: it writes ONLY the specific header cells for the new
//  columns and never touches the existing ones, because the older headers were
//  authored by hand over time and are not worth risking to a bulk rewrite.
//  Data rows are never touched at all.
// ───────────────────────────────────────────────────────────────────────

/**
 * Create a court tab, or bring an existing one's headers up to date.
 *
 * Court_Rentals shipped with 11 columns and now has 18, so this has to widen
 * an existing tab rather than only creating a new one — and it must do so
 * without touching a single data row, because those rows are the permanent
 * record of what was sold.
 *
 * textCols are 1-based columns holding a date or month LABEL. They are forced
 * to plain text: the Cloud Function already writes them apostrophe-prefixed,
 * but a later paste or manual edit would otherwise be silently re-parsed into
 * a serial number, which is exactly how the monthly rollover broke before.
 */
function ensureCourtTab(ss, tabName, headers, textCols) {
  var sheet = ss.getSheetByName(tabName);
  var created = false;
  if (!sheet) {
    sheet = ss.insertSheet(tabName);
    created = true;
  }

  sheet.getRange(1, 1, 1, headers.length)
       .setValues([headers])
       .setBackground(HEADER_BG).setFontColor(HEADER_FG).setFontWeight("bold");
  sheet.setFrozenRows(1);

  (textCols || []).forEach(function (col) {
    sheet.getRange(2, col, Math.max(sheet.getMaxRows() - 1, 1), 1).setNumberFormat("@");
  });

  Logger.log((created ? "Created: " : "Headers ensured: ") + tabName);
  return created;
}


function ensureNewColumnHeaders() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var changed = [];

  function setHeader(sheet, colIdx, label) {
    var cell = sheet.getRange(1, colIdx + 1);
    if (String(cell.getValue()).trim() === label) return false;
    cell.setValue(label)
        .setBackground(HEADER_BG).setFontColor(HEADER_FG).setFontWeight("bold");
    return true;
  }

  Object.keys(SHEETS.PAYMENTS).forEach(function (centre) {
    var sheet = ss.getSheetByName(SHEETS.PAYMENTS[centre]);
    if (!sheet) return;
    var hits = 0;
    if (setHeader(sheet, PAY_COL.SCREENSHOT,   "Screenshot"))   hits++;
    if (setHeader(sheet, PAY_COL.CYCLE,        "Cycle"))        hits++;
    if (setHeader(sheet, PAY_COL.COVERS_UNTIL, "Covers_Until")) hits++;
    // Covers_Until holds a month label, so it must resist the same
    // date-coercion that broke the Month column.
    sheet.getRange(2, PAY_COL.COVERS_UNTIL + 1, Math.max(sheet.getMaxRows() - 1, 1), 1)
         .setNumberFormat("@");
    if (hits) changed.push(SHEETS.PAYMENTS[centre] + " (" + hits + ")");
  });

  var inv = ss.getSheetByName(SHEETS.INVOICES);
  if (inv) {
    var n = 0;
    if (setHeader(inv, INV_COL.CYCLE,        "Cycle"))        n++;
    if (setHeader(inv, INV_COL.COVERS_UNTIL, "Covers_Until")) n++;
    inv.getRange(2, INV_COL.COVERS_UNTIL + 1, Math.max(inv.getMaxRows() - 1, 1), 1)
       .setNumberFormat("@");
    if (n) changed.push(SHEETS.INVOICES + " (" + n + ")");
  }

  // Court tabs too — Court_Rentals gained seven columns (email, the add-on
  // split, plan id, verified-at, screenshot) and Court_Plans is new.
  ensureCourtTab(ss, SHEETS.COURT,       COURT_HEADERS,      [2]);
  ensureCourtTab(ss, SHEETS.COURT_PLANS, COURT_PLAN_HEADERS, [3]);
  ensureCourtTab(ss, SHEETS.PASSES,      GATE_PASS_HEADERS,  [2]);
  changed.push(SHEETS.COURT + " + " + SHEETS.COURT_PLANS + " + " + SHEETS.PASSES);

  adminLog("Column headers ensured", "—", "—", changed.join(", ") || "already correct");
  SpreadsheetApp.getUi().alert(
    changed.length
      ? "Labelled new columns in:\n\n" + changed.join("\n") +
        "\n\nNo data rows were touched."
      : "All column headers were already correct — nothing to do.");
}


// ───────────────────────────────────────────────────────────────────────
//  STATUS DROPDOWN + COLOUR CODING
//
//  Turns the Status column into a two-option dropdown so verifying a
//  payment is one click instead of retyping "Pending Verification" — and
//  colours the cell by value so a tab can be scanned at a glance.
//
//  Applied to the whole column, not just existing rows, so payments that
//  arrive later get the dropdown automatically.
//
//  Nothing reads this column programmatically; it is written by the
//  website and the legacy form, and read only by a human. Flipping a row
//  to "Verified" is therefore purely a bookkeeping act and cannot affect
//  invoices, the rollover, or Firestore.
// ───────────────────────────────────────────────────────────────────────

function applyStatusSetup() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var done = [];
  var offList = {};

  Object.keys(SHEETS.PAYMENTS).forEach(function (centre) {
    var tab   = SHEETS.PAYMENTS[centre];
    var sheet = ss.getSheetByName(tab);
    if (!sheet) return;

    var col     = PAY_COL.STATUS + 1;
    var lastRow = sheet.getLastRow();

    // Surface any existing value that is not in the dropdown, rather than
    // letting it silently acquire a red "invalid" corner.
    if (lastRow > 1) {
      sheet.getRange(2, col, lastRow - 1, 1).getValues().forEach(function (r) {
        var v = String(r[0]).trim();
        if (v && STATUS_OPTIONS.indexOf(v) === -1) {
          offList[v] = (offList[v] || 0) + 1;
        }
      });
    }

    var fullCol = sheet.getRange(2, col, Math.max(sheet.getMaxRows() - 1, 1), 1);

    fullCol.setDataValidation(
      SpreadsheetApp.newDataValidation()
        .requireValueInList(STATUS_OPTIONS, true)
        .setAllowInvalid(false)
        .setHelpText("Pick one: " + STATUS_OPTIONS.join(" or "))
        .build()
    );

    // Colour the Status CELL only — not the whole row — so the row banding
    // from applySafeStyling stays visible underneath.
    var kept = sheet.getConditionalFormatRules().filter(function (rule) {
      return !rule.getRanges().some(function (rg) {
        return rg.getColumn() === col && rg.getNumColumns() === 1;
      });
    });

    STATUS_OPTIONS.forEach(function (opt) {
      var c = STATUS_COLORS[opt];
      if (!c) return;
      kept.push(
        SpreadsheetApp.newConditionalFormatRule()
          .whenTextEqualTo(opt)
          .setBackground(c.bg)
          .setFontColor(c.fg)
          .setBold(true)
          .setRanges([fullCol])
          .build()
      );
    });

    sheet.setConditionalFormatRules(kept);
    done.push(tab);
  });

  var msg = "Status dropdown + colours applied to:\n" + done.join("\n") +
            "\n\nOptions: " + STATUS_OPTIONS.join("  |  ");

  var odd = Object.keys(offList);
  if (odd.length > 0) {
    msg += "\n\n⚠ These existing values are NOT in the dropdown and will show a red " +
           "flag until changed:\n" +
           odd.map(function (v) { return "   " + offList[v] + ' × "' + v + '"'; }).join("\n");
  }

  adminLog("Status dropdown applied", "—", "—",
    done.join(", ") + (odd.length ? " · off-list values: " + odd.join(", ") : ""));
  SpreadsheetApp.getUi().alert(msg);
}


// ───────────────────────────────────────────────────────────────────────
//  REBUILD A TAB AS A PLAIN SHEET
//
//  Escape hatch for a tab that was converted to a Google Sheets Table and
//  needs to go back. Copies the values into a brand-new plain sheet, so it
//  does not depend on any "convert to range" menu item existing.
//
//  It also NORMALISES the Month column to canonical text on the way
//  through, which fixes the underlying date-typed data rather than just
//  the container. That is a genuine improvement over a UI revert.
//
//  Non-destructive: the original is renamed <name>_OLD_<stamp> and kept.
//  Nothing is deleted — verify the rebuilt tab, then remove the old one
//  by hand when you are satisfied.
// ───────────────────────────────────────────────────────────────────────

function rebuildTabAsPlainSheet(tabName, monthIdx) {
  var ss  = SpreadsheetApp.getActiveSpreadsheet();
  var src = ss.getSheetByName(tabName);
  if (!src) throw new Error("Tab not found: " + tabName);

  var values = src.getDataRange().getValues();
  if (values.length === 0) throw new Error(tabName + " is empty — nothing to rebuild.");

  var rows = values.length;
  var cols = values[0].length;

  // Normalise the Month column to canonical text (row 0 is the header).
  var converted = 0;
  if (monthIdx >= 0 && monthIdx < cols) {
    for (var r = 1; r < rows; r++) {
      var canon = canonicalMonth(values[r][monthIdx]);
      if (canon && String(values[r][monthIdx]) !== canon) converted++;
      if (canon) values[r][monthIdx] = canon;
    }
  }

  var stamp   = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), "yyyyMMdd_HHmmss");
  var tempName = tabName + "_REBUILD_" + stamp;
  var dest = ss.insertSheet(tempName);

  // Force the Month column to text BEFORE writing, so the write cannot be
  // re-parsed into a date on its way in.
  if (monthIdx >= 0 && monthIdx < cols) {
    dest.getRange(1, monthIdx + 1, dest.getMaxRows(), 1).setNumberFormat("@");
  }

  dest.getRange(1, 1, rows, cols).setValues(values);
  dest.setFrozenRows(1);
  dest.getRange(1, 1, 1, cols)
      .setBackground(HEADER_BG).setFontColor(HEADER_FG).setFontWeight("bold");
  dest.getRange(1, 1, Math.max(rows, 2), cols)
      .applyRowBanding(SpreadsheetApp.BandingTheme.LIGHT_GREY, true, false);
  dest.autoResizeColumns(1, cols);

  // Verify before touching the original.
  if (dest.getLastRow() !== rows) {
    throw new Error("Rebuild verification failed for " + tabName +
      " — expected " + rows + " rows, got " + dest.getLastRow() + ". Original untouched.");
  }

  src.setName(tabName + "_OLD_" + stamp);
  dest.setName(tabName);

  adminLog("Tab rebuilt as plain sheet", "—", tabName,
    rows - 1 + " data rows copied · " + converted + " month cells normalised to text · " +
    "original kept as " + tabName + "_OLD_" + stamp);

  return { rows: rows - 1, converted: converted, oldName: tabName + "_OLD_" + stamp };
}


function promptRebuildTab() {
  var ui = SpreadsheetApp.getUi();

  // Month column index per tab, so the rebuild knows what to normalise.
  var known = {};
  Object.keys(SHEETS.PAYMENTS).forEach(function (c) {
    known[SHEETS.PAYMENTS[c]] = PAY_COL.MONTH;
  });
  known[SHEETS.INVOICES] = INV_COL.MONTH;
  known[SHEETS.PLAYERS]  = -1;
  known[SHEETS.ADMIN]    = -1;

  var names = Object.keys(known);

  var resp = ui.prompt("Rebuild a tab as a plain sheet",
    "Tab name, exactly one of:\n" + names.join("\n") +
    "\n\nOr type ALL-PAYMENTS to rebuild all four Payments tabs.",
    ui.ButtonSet.OK_CANCEL);
  if (resp.getSelectedButton() !== ui.Button.OK) return;

  var input = resp.getResponseText().trim();
  var targets;

  if (input.toUpperCase() === "ALL-PAYMENTS") {
    targets = Object.keys(SHEETS.PAYMENTS).map(function (c) { return SHEETS.PAYMENTS[c]; });
  } else if (known[input] !== undefined) {
    targets = [input];
  } else {
    ui.alert('Unknown tab "' + input + '".\n\nMust be one of:\n' + names.join("\n"));
    return;
  }

  var confirm = ui.alert("Confirm",
    "Rebuild as plain sheet(s):\n" + targets.join("\n") +
    "\n\nEach original is RENAMED and kept (nothing deleted). " +
    "Month cells are normalised to text.",
    ui.ButtonSet.YES_NO);
  if (confirm !== ui.Button.YES) return;

  var lines = [];
  targets.forEach(function (t) {
    try {
      var res = rebuildTabAsPlainSheet(t, known[t]);
      lines.push("✓ " + t + " — " + res.rows + " rows, " + res.converted + " months → text");
    } catch (e) {
      lines.push("✗ " + t + " — " + e.message);
      adminLog("Tab rebuild FAILED", "—", t, e.toString());
    }
  });

  ui.alert("Rebuild result\n\n" + lines.join("\n") +
    "\n\nOriginals kept as *_OLD_<timestamp>. Check the rebuilt tabs, then delete the old ones by hand.");
}


// ───────────────────────────────────────────────────────────────────────
//  ONE-TIME SETUP
// ───────────────────────────────────────────────────────────────────────

function setupSpreadsheet() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();

  var paymentHeaders = [
    "Timestamp", "Invoice_No", "Student_ID", "Student_Name",
    "Batch", "Amount", "Month", "Payment_Mode", "Status",
    "Screenshot", "Cycle", "Covers_Until"
  ];

  Object.keys(SHEETS.PAYMENTS).forEach(function(centre) {
    var tabName = SHEETS.PAYMENTS[centre];
    var sheet   = ss.getSheetByName(tabName);
    if (!sheet) {
      sheet = ss.insertSheet(tabName);
      sheet.appendRow(paymentHeaders);
      sheet.setFrozenRows(1);
      sheet.getRange(1, 1, 1, paymentHeaders.length)
           .setBackground(HEADER_BG)
           .setFontColor(HEADER_FG)
           .setFontWeight("bold");
      Logger.log("Created: " + tabName);
    } else {
      Logger.log("Already exists: " + tabName);
    }
    // Force the Month column to plain text so a future paste or edit can
    // never be silently re-parsed into a date again.
    sheet.getRange(2, PAY_COL.MONTH + 1, sheet.getMaxRows() - 1, 1)
         .setNumberFormat("@");
  });

  // Court_Rentals and Court_Plans — created here so the Cloud Functions have
  // somewhere to append. Both are safe to re-run: an existing tab has its
  // headers brought up to date and its data left alone.
  ensureCourtTab(ss, SHEETS.COURT,       COURT_HEADERS,      [2]);
  ensureCourtTab(ss, SHEETS.COURT_PLANS, COURT_PLAN_HEADERS, [3]);
  ensureCourtTab(ss, SHEETS.PASSES,      GATE_PASS_HEADERS,  [2]);

  var logSheet = ss.getSheetByName(SHEETS.ADMIN);
  if (!logSheet) {
    logSheet = ss.insertSheet(SHEETS.ADMIN);
    logSheet.appendRow(["Timestamp", "Action", "Student_Name", "Centre", "Notes"]);
    logSheet.setFrozenRows(1);
    Logger.log("Created: admin_logs");
  }

  var invSheet = ss.getSheetByName(SHEETS.INVOICES);
  if (invSheet) {
    invSheet.setFrozenRows(1);
    invSheet.getRange(2, INV_COL.MONTH + 1, invSheet.getMaxRows() - 1, 1)
            .setNumberFormat("@");
  }

  var plSheet = ss.getSheetByName(SHEETS.PLAYERS);
  if (plSheet) plSheet.setFrozenRows(1);

  Logger.log("Setup complete.");
  SpreadsheetApp.getUi().alert("Setup complete! Month columns are now forced to text.");
}


// ───────────────────────────────────────────────────────────────────────
//  HELPERS
// ───────────────────────────────────────────────────────────────────────

function getSheet(name) {
  var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(name);
  if (!sheet) throw new Error("Sheet not found: " + name);
  return sheet;
}

function todayFormatted() {
  var d = new Date();
  return ("0" + d.getDate()).slice(-2) + "-" + MONTHS[d.getMonth()] + "-" + d.getFullYear();
}

function adminLog(action, name, centre, notes) {
  try {
    getSheet(SHEETS.ADMIN).appendRow([new Date(), action, name, centre, notes || ""]);
  } catch(e) {
    Logger.log("adminLog failed: " + e);
  }
}

function getLogo() {
  var blob = DriveApp.getFileById(LOGO_FILE_ID).getBlob();
  return "data:image/png;base64," + Utilities.base64Encode(blob.getBytes());
}

function cleanBatchLabel(raw) {
  if (!raw) return "";
  var s = raw.toLowerCase();
  if (s.indexOf("bundle") !== -1)     return "Bundle";
  if (s.indexOf("games day") !== -1)  return "Games Day";
  if (s.indexOf("5 day") !== -1 || s.indexOf("5 days") !== -1) return "5-Day";
  if (s.indexOf("4 day") !== -1 || s.indexOf("4 days") !== -1) return "4-Day";
  if (s.indexOf("3 day") !== -1 || s.indexOf("3 days") !== -1) return "3-Day";
  if (s.indexOf("2 day") !== -1 || s.indexOf("2 days") !== -1) return "2-Day";
  return raw;
}


// ───────────────────────────────────────────────────────────────────────
//  CENTRE CONFIG — LEGACY, Google Form path only.
//
//  This counter (Centre_Config cols M/N) is SEPARATE from and does NOT
//  drive bbashuttle.com/fees — that page's numbers come from Firestore
//  (functions/src/fees/invoiceCounter.ts), which is authoritative.
//  Confusing the two was the root of a multi-day debugging effort.
// ───────────────────────────────────────────────────────────────────────

function getCentreConfig(centreName) {
  var sheet = getSheet(SHEETS.CONFIG);
  var data  = sheet.getDataRange().getValues();
  for (var i = 1; i < data.length; i++) {
    if (data[i][0].toString().trim() === centreName.toString().trim()) {
      return { rowIndex: i + 1, data: data[i] };
    }
  }
  throw new Error("Centre not found in Centre_Config: " + centreName);
}

function generateInvoiceNo(centreName) {
  var sheet   = getSheet(SHEETS.CONFIG);
  var config  = getCentreConfig(centreName);
  var prefix  = config.data[1];
  var lastNo  = Number(config.data[12]) || 0;
  var newNo   = lastNo + 1;
  sheet.getRange(config.rowIndex, 13).setValue(newNo);
  return prefix + "-" + String(newNo).padStart(3, "0");
}

function generateStudentID(centreName) {
  var sheet   = getSheet(SHEETS.CONFIG);
  var config  = getCentreConfig(centreName);
  var prefix  = config.data[1].replace("BBA-", "");
  var lastNo  = Number(config.data[13]) || 0;
  var newNo   = lastNo + 1;
  sheet.getRange(config.rowIndex, 14).setValue(newNo);
  return prefix + "-" + String(newNo).padStart(3, "0");
}

function findOrCreateStudent(name, mobile, email, centre, batch) {
  var sheet = getSheet(SHEETS.PLAYERS);
  var data  = sheet.getDataRange().getValues();

  for (var i = 1; i < data.length; i++) {
    var sameMobile = String(data[i][2]).trim() === String(mobile).trim();
    var sameName   = String(data[i][1]).trim().toLowerCase() === String(name).trim().toLowerCase();
    // Match only if BOTH match — siblings share a mobile number.
    if (sameMobile && sameName) {
      if (batch && data[i][5] !== batch) {
        sheet.getRange(i + 1, 6).setValue(batch);
        adminLog("Batch updated", name, centre, "From: " + data[i][5] + " → To: " + batch);
      }
      return data[i][0];
    }
  }

  var studentID = generateStudentID(centre);
  sheet.appendRow([
    studentID, name, mobile, email,
    centre, batch, todayFormatted(), "Active",
    "Auto-created via fee form"
  ]);
  adminLog("New student auto-created", name, centre, "ID: " + studentID + " | Batch: " + batch);
  return studentID;
}


// ═══════════════════════════════════════════════════════════════════════
//  TRIGGER 1 — FEE FORM SUBMISSION (legacy Google Form path)
// ═══════════════════════════════════════════════════════════════════════

function onFeeFormSubmit(e) {
  if (!LEGACY_FORMS_ENABLED) {
    adminLog("LEGACY FORM IGNORED", (e && e.values && e.values[2]) || "Unknown", "—",
      "Fee form submission ignored — intake is bbashuttle.com/fees only");
    return;
  }
  var r = e.values;

  var timestamp = r[0];
  var email     = r[1];
  var name      = r[2];
  var mobile    = r[3];
  var centre    = r[4] ? r[4].toString().trim() : "";

  if (!centre) {
    adminLog("ERROR", name || "Unknown", "Unknown", "Centre field empty in fee form");
    return;
  }

  var centreMap = {
    "Dadar"            : { batch: 5,  amount: 6,  payMode: 7,  screenshot: 8,  coach: 9,  screenshotFile: null },
    "Ruia College"     : { batch: 10, amount: 11, payMode: 12, screenshot: 13, coach: 14, screenshotFile: 25   },
    "Bandra Gymkhana"  : { batch: 15, amount: 16, payMode: 17, screenshot: 18, coach: 19, screenshotFile: 26   },
    "RBI Colony"       : { batch: 20, amount: 21, payMode: 22, screenshot: 23, coach: 24, screenshotFile: 27   }
  };

  var cols = centreMap[centre] || centreMap[centre.trim()];
  if (!cols) {
    adminLog("ERROR", name, centre || "Unknown", "Centre not recognised: " + centre);
    return;
  }

  var batch      = r[cols.batch]      || "";
  var amount     = r[cols.amount]     || "";
  var payMode    = r[cols.payMode]    || "UPI";
  var screenshot = r[cols.screenshotFile] ? r[cols.screenshotFile] : (r[cols.screenshot] || "");
  var coach      = r[cols.coach]      || "";
  var batchClean = cleanBatchLabel(batch);

  if (!amount) {
    adminLog("ERROR", name, centre, "Amount empty — check form column map");
    return;
  }

  var month   = getMonthLabel();
  var dateStr = todayFormatted();

  var studentID = findOrCreateStudent(name, mobile, email, centre, batchClean);
  var invoiceNo = generateInvoiceNo(centre);

  // The legacy Google Form has no quarterly option, so these rows are always
  // MONTHLY covering their own month. Written explicitly rather than left
  // blank so the columns line up with rows from bbashuttle.com/fees.
  appendMonthSafeRow(getSheet(SHEETS.INVOICES), [
    invoiceNo, dateStr, studentID, name,
    centre, month, batchClean, amount,
    payMode, "", coach, screenshot, "", "MONTHLY", month
  ], INV_COL.MONTH);

  var payTab = SHEETS.PAYMENTS[centre] || SHEETS.PAYMENTS[centre.trim()];
  if (payTab) {
    appendMonthSafeRow(getSheet(payTab), [
      timestamp, invoiceNo, studentID, name,
      batchClean, amount, month, payMode,
      "Pending Verification", screenshot || "", "MONTHLY", month
    ], PAY_COL.MONTH);
  } else {
    adminLog("WARNING", name, centre, "No Payments tab found for: " + centre);
  }

  try {
    var logo    = getLogo();
    var subject = "Fee Invoice " + invoiceNo + " — " + month + " | BBA Sports Academy";
    var html    = buildInvoiceEmail({
      name: name, amount: amount, invoiceNo: invoiceNo,
      studentID: studentID, dateStr: dateStr, month: month,
      batch: batchClean, payMode: payMode, coach: coach,
      centre: centre, logo: logo
    });
    GmailApp.sendEmail(email, subject, "", { htmlBody: html, from: "hello@bbashuttle.com" });
    adminLog("Invoice sent", name, centre, invoiceNo + " · Rs." + amount + " · " + month);
  } catch (err) {
    adminLog("Invoice email FAILED", name, centre, err.toString());
  }

  var centreCodeMap = {
    "Dadar"           : "DAD",
    "Ruia College"    : "RUI",
    "Bandra Gymkhana" : "BAN",
    "RBI Colony"      : "RBI"
  };

  syncPaymentToFirebase({
    source            : "SHEETS_FORM",
    centreCode        : centreCodeMap[centre] || "",
    centreName        : centre,
    studentName       : name,
    mobile            : String(mobile),
    email             : email,
    batch             : batchClean,
    month             : new Date().toISOString().slice(0, 7),
    amountRupees      : Number(amount),
    method            : payMode === "UPI" ? "UPI" : payMode === "Cash" ? "CASH" : "BANK_TRANSFER",
    paymentMode       : payMode,
    screenshotUrl     : screenshot || null,
    coachName         : coach || null,
    preferredDays     : null,
    externalStudentId : studentID,
    externalInvoiceNo : invoiceNo
  });
}

/**
 * appendRow, but the Month cell is written as explicit text afterwards.
 *
 * appendRow can let Sheets coerce a "Aug 2026" string into a date exactly
 * the way USER_ENTERED does from the API side. Setting the cell format to
 * text and re-writing the value guarantees it stays a string, so the
 * rollover can match it.
 */
function appendMonthSafeRow(sheet, values, monthIdx) {
  sheet.appendRow(values);
  var row = sheet.getLastRow();
  var cell = sheet.getRange(row, monthIdx + 1);
  cell.setNumberFormat("@");
  cell.setValue(String(values[monthIdx]));
}


// ═══════════════════════════════════════════════════════════════════════
//  TRIGGER 2 — REGISTRATION FORM SUBMISSION (legacy Google Form path)
// ═══════════════════════════════════════════════════════════════════════

function onRegistrationFormSubmit(e) {
  if (!LEGACY_FORMS_ENABLED) {
    adminLog("LEGACY FORM IGNORED", (e && e.values && e.values[1]) || "Unknown", "—",
      "Registration form submission ignored — intake is bbashuttle.com/fees only");
    return;
  }
  var r = e.values;

  var name      = r[1];
  var mobile    = r[2];
  var email     = r[3];
  var dob       = r[4]  || "";
  var emergName = r[5]  || "";
  var emergMob  = r[6]  || "";
  var referral  = r[7]  || "";
  var regBy     = r[8]  || "";
  var centre    = r[9] ? r[9].toString().trim() : "";

  var batchRaw = r[10] || r[11] || r[12] || r[13] || "";
  var batch    = cleanBatchLabel(batchRaw);
  var preferredDays = r[14] || r[15] || "";

  var sheet = getSheet(SHEETS.PLAYERS);
  var data  = sheet.getDataRange().getValues();

  for (var i = 1; i < data.length; i++) {
    var sameMobile = String(data[i][2]).trim() === String(mobile).trim();
    var sameName   = String(data[i][1]).trim().toLowerCase() === String(name).trim().toLowerCase();
    if (sameMobile && sameName) {
      adminLog("Reg duplicate skipped", name, centre,
        "Name + Mobile match — already exists as " + data[i][0]);
      if (email) sendWelcomeEmail(email, name, centre, batch, data[i][0]);
      return;
    }
  }

  var studentID = generateStudentID(centre);
  var notes = [
    regBy         ? "Reg by: " + regBy                  : "",
    dob           ? "DOB: " + dob                       : "",
    emergName     ? "Emergency: " + emergName + " " + emergMob : "",
    referral      ? "Ref: " + referral                  : "",
    preferredDays ? "Preferred days: " + preferredDays  : ""
  ].filter(Boolean).join(" | ");

  sheet.appendRow([
    studentID, name, mobile, email,
    centre, batch, todayFormatted(), "Active",
    notes || "Registered via form"
  ]);

  adminLog("New registration", name, centre, "ID: " + studentID + " · Batch: " + batch);

  if (email) sendWelcomeEmail(email, name, centre, batch, studentID);
}


function sendWelcomeEmail(email, name, centre, batch, studentID) {
  try {
    var logo    = getLogo();
    var subject = "Welcome to BBA Sports Academy — " + centre;
    var html    = buildWelcomeEmail({
      name: name, centre: centre, batch: batch, studentID: studentID, logo: logo
    });
    GmailApp.sendEmail(email, subject, "", { htmlBody: html, from: "hello@bbashuttle.com" });
    adminLog("Welcome email sent", name, centre, "ID: " + studentID);
  } catch (err) {
    adminLog("Welcome email FAILED", name, centre, err.toString());
  }
}


// ═══════════════════════════════════════════════════════════════════════
//  MONTHLY FEE CHECK — trigger on the 6th
//  Produces Fee_Status_<Month>_<Year>: every active student, paid or not.
// ═══════════════════════════════════════════════════════════════════════

function runMonthlyFeeCheck() {
  var ss      = SpreadsheetApp.getActiveSpreadsheet();
  var month   = getMonthLabel();
  var tabName = "Fee_Status_" + month.replace(" ", "_");

  var statusSheet = ss.getSheetByName(tabName);
  if (!statusSheet) statusSheet = ss.insertSheet(tabName);
  else statusSheet.clear();   // contents AND stale row colours

  var headers = [
    "Centre", "Student_ID", "Student_Name", "Batch",
    "Expected_Fee", "Paid", "Invoice_No", "Month", "Paid_Through"
  ];
  statusSheet.appendRow(headers);
  statusSheet.setFrozenRows(1);
  statusSheet.getRange(1, 1, 1, headers.length)
             .setBackground(HEADER_BG).setFontColor(HEADER_FG).setFontWeight("bold");

  var players  = getSheet(SHEETS.PLAYERS).getDataRange().getValues().slice(1);
  var invoices = getSheet(SHEETS.INVOICES).getDataRange().getValues().slice(1);
  var config   = getSheet(SHEETS.CONFIG).getDataRange().getValues();

  // ── Centre_Config fee columns, by HEADER NAME (v7 used a hard-coded
  //    index map that was off by one column).
  var cfgHeader = config[0].map(function (h) { return String(h).trim(); });
  var PLAN_COL = {
    "2-Day": "Fee_2Day", "3-Day": "Fee_3Day", "4-Day": "Fee_4Day", "5-Day": "Fee_5Day",
    "Games Day": "Fee_GamesDay", "Bundle": "Fee_Bundle"
  };
  var feeMap = {};
  config.slice(1).forEach(function (row) { feeMap[canonicalCentre(row[0])] = row; });

  // ── Player indexes. byNameCentre resolves invoices whose Student_ID is not
  //    in Player_Directory (Firestore gave a pre-website student a new ID).
  //    Only used when the name+centre pair is unique among active students.
  var knownIds = {};
  var byNameCentre = {};
  players.forEach(function (p) {
    var id = String(p[0]).trim();
    if (!id) return;
    knownIds[id] = true;
    if (String(p[7]).trim() !== "Active") return;
    var key = normName(p[1]) + "|" + canonicalCentre(p[4]);
    byNameCentre[key] = byNameCentre[key] ? "__AMBIGUOUS__" : id;
  });

  function resolveStudentId(row) {
    var id = String(row[INV_COL.STUDENT_ID]).trim();
    if (knownIds[id]) return id;
    var hit = byNameCentre[normName(row[INV_COL.NAME]) + "|" + canonicalCentre(row[INV_COL.CENTRE])];
    return (hit && hit !== "__AMBIGUOUS__") ? hit : id;
  }

  // Coverage-aware: a quarterly payment counts for all three of its months.
  // (canonicalMonth on BOTH sides — the v6 raw === here is why every student
  // who paid through the website still showed as unpaid.)
  var target   = canonicalMonth(month);
  var paidMap  = {};
  var cycleMap = {};
  var lastMonthly = {};   // studentId → { rank, amount } — expected-fee fallback
  invoices.forEach(function (row) {
    if (!row[INV_COL.INVOICE]) return;
    // Refunded / waived / deleted in the app (marker written by onPaymentSheetMirror).
    if (/\[(REFUNDED|WAIVED|DELETED|PENDING)\]/.test(String(row[INV_COL.NOTES] || ""))) return;
    var sid = resolveStudentId(row);
    if (invoiceCoversMonth(row, target)) {
      paidMap[sid]  = row[INV_COL.INVOICE];
      cycleMap[sid] = canonicalMonth(row[INV_COL.COVERS_UNTIL]) || target;
    }
    var cycle = String(row[INV_COL.CYCLE] || "").trim().toUpperCase();
    var amt   = Number(row[INV_COL.AMOUNT]);
    var rank  = monthRank(row[INV_COL.MONTH]);
    if (cycle !== "QUARTERLY" && amt > 0 && rank >= 0 &&
        (!lastMonthly[sid] || rank >= lastMonthly[sid].rank)) {
      lastMonthly[sid] = { rank: rank, amount: amt };
    }
  });

  function expectedFeeFor(studentID, centre, batch) {
    var plan = cleanBatchLabel(String(batch || ""));
    var col  = PLAN_COL[plan] ? cfgHeader.indexOf(PLAN_COL[plan]) : -1;
    var row  = feeMap[centre];
    var fee  = (row && col >= 0) ? row[col] : "";
    if (fee === "" || fee === null || fee === undefined) {
      fee = lastMonthly[studentID] ? lastMonthly[studentID].amount : "";
    }
    return fee;
  }

  var results = [];
  players.forEach(function (p) {
    if (String(p[7]).trim() !== "Active") return;

    var studentID   = String(p[0]).trim();
    var centre      = canonicalCentre(p[4]);
    var batch       = p[5];

    // Fees here are paid to the venue, never through our form — "NO" would be wrong.
    if (FEE_EXEMPT_CENTRES[centre]) {
      results.push([centre, studentID, p[1], batch, "—", "EXEMPT", FEE_EXEMPT_CENTRES[centre], month, "—"]);
      return;
    }

    var expectedFee = expectedFeeFor(studentID, centre, batch);
    var invoiceNo   = paidMap[studentID] || "";

    results.push([
      centre, studentID, p[1], batch,
      expectedFee ? "₹" + expectedFee : "—",
      invoiceNo ? "YES" : "NO",
      invoiceNo || "—",
      month,
      invoiceNo ? (cycleMap[studentID] || month) : "—"
    ]);
  });

  results.sort(function (a, b) {
    return String(a[0]).localeCompare(String(b[0])) || String(a[2]).localeCompare(String(b[2]));
  });

  if (results.length > 0) {
    var width = results[0].length;
    var range = statusSheet.getRange(2, 1, results.length, width);
    // Month + Paid_Through are labels — keep them text so Sheets can't date-parse them.
    statusSheet.getRange(2, 8, results.length, 2).setNumberFormat("@");
    range.setValues(results);
    range.setBackgrounds(results.map(function (row) {
      var c = row[5] === "YES" ? "#e8f5e9" : row[5] === "EXEMPT" ? "#eef2f7" : "#fff8f5";
      var line = [];
      for (var i = 0; i < width; i++) line.push(c);
      return line;
    }));
  }

  var paidCount = results.filter(function (r) { return r[5] === "YES" || r[5] === "EXEMPT"; }).length;
  adminLog("Monthly fee check", "All centres", month,
    results.length + " active students · " + paidCount + " paid · " + (results.length - paidCount) + " pending");
}


// ═══════════════════════════════════════════════════════════════════════
//  FEE REMINDERS
//
//  Fees are due on the 5th (FEE_DUE_DAY), with a ₹250 late fee after that. Reminders go
//  out on three fixed days only — the day after it's due, the 15th and 25th.
//
//  This deliberately does NOT send "every day after the due date", which is what
//  the previous version did: on a daily trigger an unpaid parent received an
//  email every single day until month end, roughly 23 of them. Three firm
//  reminders is a collections process; twenty-three is harassment and gets
//  the sending domain marked as spam, which would then silently break
//  invoice delivery too.
//
//  Quarterly payers are never chased: runMonthlyFeeCheck is coverage-aware,
//  so someone paid through November shows Paid=YES in October.
// ═══════════════════════════════════════════════════════════════════════

var REMINDER_DAYS = [FEE_DUE_DAY + 1, 15, 25];

function sendFeeReminders() {
  var today = new Date();
  var dom   = today.getDate();

  if (REMINDER_DAYS.indexOf(dom) === -1) {
    Logger.log("Not a reminder day (" + dom + ") — skipping.");
    return;
  }

  // Rebuild the snapshot first — a stale one would email someone who has
  // already paid, or whose Student_ID was corrected since the last run.
  runMonthlyFeeCheck();

  var month     = getMonthLabel();
  var tabName   = "Fee_Status_" + month.replace(" ", "_");
  var statSheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(tabName);
  if (!statSheet) { Logger.log("No Fee_Status tab — aborting."); return; }

  var data    = statSheet.getDataRange().getValues();
  var headers = data[0];
  var rows    = data.slice(1);

  var centreCol = headers.indexOf("Centre");
  var idCol     = headers.indexOf("Student_ID");
  var nameCol   = headers.indexOf("Student_Name");
  var paidCol   = headers.indexOf("Paid");
  var feeCol    = headers.indexOf("Expected_Fee");

  // Idempotency: if the trigger fires twice in a day, or someone runs this
  // by hand after it has already run, nobody is emailed twice.
  var todayKey = Utilities.formatDate(today, Session.getScriptTimeZone(), "yyyy-MM-dd");
  var alreadySentToday = {};
  getSheet(SHEETS.ADMIN).getDataRange().getValues().forEach(function (r) {
    if (r[1] !== "Fee reminder sent") return;
    var when = r[0] instanceof Date
      ? Utilities.formatDate(r[0], Session.getScriptTimeZone(), "yyyy-MM-dd")
      : String(r[0]).slice(0, 10);
    if (when === todayKey) alreadySentToday[String(r[4])] = true;  // notes col holds the Student_ID
  });

  var feeLinks = fetchFeeLinks();

  var contactMap = {};
  getSheet(SHEETS.PLAYERS).getDataRange().getValues().slice(1).forEach(function(p) {
    contactMap[p[0]] = { email: p[3], mobile: p[2] };
  });

  var sent = 0, skipped = 0, failed = 0;

  rows.forEach(function(row) {
    if (row[paidCol] === "YES" || row[paidCol] === "EXEMPT") return;

    var studentID = row[idCol];
    if (alreadySentToday[studentID]) { skipped++; return; }

    var contact = contactMap[studentID];
    if (!contact || !contact.email) { skipped++; return; }

    var isLate  = dom > FEE_DUE_DAY;
    var feeText = row[feeCol] && row[feeCol] !== "—" ? " of " + row[feeCol] : "";

    try {
      var subject = (isLate ? "Overdue: " : "") +
        "Coaching Fee — " + month + " | BBA Sports Academy";
      var body =
        "Hi " + row[nameCol] + ",\n\n" +
        "Your coaching fee" + feeText + " for " + month + " is still pending.\n\n" +
        (isLate
          ? "Fees were due on the " + FEE_DUE_DAY + "th. A late fee of ₹250 applies to payments after the due date.\n\n"
          : "") +
        (feeLinks[studentID]
          ? "Pay here (your own link, everything is filled in): " + feeLinks[studentID] + "\n\n" +
            "Already paid by UPI? Open the same link and tap \"I've already paid\".\n" +
            "Paying cash? Hand it to your coach at the court. They record it and you get a receipt.\n\n"
          : "Pay here: " + FEE_URL + "\n\n" +
            "Already paid? Please make sure you filled the form at " + FEE_URL +
            " — a payment that isn't logged there is not recorded against your name.\n\n") +
        "For queries contact " + CONTACT_NAME + " at " + CONTACT_MOBILE + ".\n\n" +
        "Regards,\n" + CONTACT_NAME + "\nBBA Sports Academy";

      GmailApp.sendEmail(contact.email, subject, body, { from: "hello@bbashuttle.com" });
      // Student_ID goes in the notes column — that is what the idempotency
      // check above reads back.
      adminLog("Fee reminder sent", row[nameCol], row[centreCol], String(studentID));
      sent++;
    } catch (err) {
      adminLog("Reminder FAILED", row[nameCol], row[centreCol], err.toString());
      failed++;
    }
  });

  adminLog("Fee reminders run", "All centres", month,
    "Day " + dom + " · sent " + sent + " · skipped " + skipped + " · failed " + failed);
}


// ═══════════════════════════════════════════════════════════════════════
//  MONTHLY BACKUP
//
//  Takes a dated copy of the whole spreadsheet into a "BBA Backups" Drive
//  folder before the rollover deletes anything.
//
//  Ordering is the entire point: the rollover permanently removes rows from
//  the Payments tabs. Invoice_Log keeps the permanent record, but a bad paste
//  or a mis-run clear had no undo beyond Google's version history. The copy
//  is taken FIRST, and if it fails the rollover is abandoned rather than
//  proceeding unprotected.
//
//  Keeps the most recent BACKUP_RETENTION copies and trashes older ones, so
//  Drive doesn't fill with years of snapshots.
// ═══════════════════════════════════════════════════════════════════════

var BACKUP_FOLDER_NAME = "BBA Backups";
var BACKUP_RETENTION   = 12;   // ~1 year of monthly snapshots

function getOrCreateBackupFolder() {
  var it = DriveApp.getFoldersByName(BACKUP_FOLDER_NAME);
  return it.hasNext() ? it.next() : DriveApp.createFolder(BACKUP_FOLDER_NAME);
}

/**
 * Copy the spreadsheet into the backups folder.
 * Returns the new file's name, or throws so the caller can abort.
 */
function createMonthlyBackup(tag) {
  var ss     = SpreadsheetApp.getActiveSpreadsheet();
  var folder = getOrCreateBackupFolder();
  var stamp  = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), "yyyy-MM-dd_HHmm");
  var name   = "BBA Master — " + (tag ? tag + " — " : "") + stamp;

  var copy = DriveApp.getFileById(ss.getId()).makeCopy(name, folder);

  // Prune oldest beyond retention. Iterating the folder rather than trusting
  // names, so a manually-added copy is counted too.
  var files = [];
  var it = folder.getFiles();
  while (it.hasNext()) {
    var f = it.next();
    files.push({ file: f, when: f.getDateCreated().getTime() });
  }
  files.sort(function (a, b) { return b.when - a.when; });
  var trashed = 0;
  for (var i = BACKUP_RETENTION; i < files.length; i++) {
    files[i].file.setTrashed(true);
    trashed++;
  }

  adminLog("Backup created", "—", "—",
    name + " · kept " + Math.min(files.length, BACKUP_RETENTION) + " · trashed " + trashed);
  return name;
}

/** Menu-driven manual backup. */
function runBackupNow() {
  var ui = SpreadsheetApp.getUi();
  try {
    var name = createMonthlyBackup("manual");
    ui.alert("Backup created\n\n" + name + "\n\nIn Drive folder: " + BACKUP_FOLDER_NAME);
  } catch (e) {
    adminLog("Backup FAILED", "—", "—", e.toString());
    ui.alert("Backup failed\n\n" + e.message);
  }
}


// ═══════════════════════════════════════════════════════════════════════
//  TARGETED MONTH CLEAR
//
//  Clears ONLY rows matching a given month from Payments_<centre>, after
//  verifying each is already mirrored in Invoice_Log.
//
//  Only-matching-rows matters because next month's payments can arrive
//  BEFORE the current month rolls over (August slot bookings were taken
//  from 27 July). A whole-tab clear would wipe them.
//
//  Deletes bottom-up so earlier row indices stay valid mid-loop.
//  Returns a per-centre result so callers can report accurately.
// ═══════════════════════════════════════════════════════════════════════

function clearCentreMonthRows(monthLabel, onlyCentre) {
  var target   = canonicalMonth(monthLabel);
  var summary  = [];

  if (!target) {
    adminLog("ROLLOVER ERROR", "—", "—", 'Unparseable month label: "' + monthLabel + '"');
    return summary;
  }

  // Verification is per-row BY INVOICE NUMBER, not by counting rows per
  // centre+month.
  //
  // Counting required Invoice_Log's centre name to equal the SHEETS.PAYMENTS
  // key exactly — but that column is written by two different systems (the
  // legacy Google Form writes its own label; the website writes Firestore's
  // centre name). Any drift, even a trailing space or "Ruia" vs "Ruia
  // College", would make the count come up short and silently BLOCK a
  // perfectly valid rollover. An invoice number is one unique key that both
  // systems already agree on, so this checks the actual thing that matters:
  // is THIS row's payment permanently recorded before we delete it?
  var invoiceSet = {};
  getSheet(SHEETS.INVOICES).getDataRange().getValues().slice(1).forEach(function (row) {
    var no = String(row[INV_COL.INVOICE] || "").trim();
    if (no) invoiceSet[no] = true;
  });

  Object.keys(SHEETS.PAYMENTS).forEach(function (centre) {
    if (onlyCentre && centre !== onlyCentre) return;

    var tabName = SHEETS.PAYMENTS[centre];
    var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(tabName);
    if (!sheet) {
      summary.push({ centre: centre, status: "TAB MISSING", rows: 0 });
      adminLog("ROLLOVER WARNING", centre, target, "Tab not found: " + tabName);
      return;
    }

    var data = sheet.getDataRange().getValues();
    if (data.length < 2) {
      summary.push({ centre: centre, status: "empty", rows: 0 });
      return;
    }

    var targetRows = [];
    var missing    = [];
    for (var r = 1; r < data.length; r++) {
      if (canonicalMonth(data[r][PAY_COL.MONTH]) !== target) continue;
      targetRows.push(r + 1);

      var inv = String(data[r][PAY_COL.INVOICE] || "").trim();
      if (!inv) missing.push("(blank invoice no — sheet row " + (r + 1) + ")");
      else if (!invoiceSet[inv]) missing.push(inv);
    }

    if (targetRows.length === 0) {
      // v6 returned silently here, which is precisely why a broken rollover
      // was invisible for two months. Always say so.
      summary.push({ centre: centre, status: "nothing to clear", rows: 0 });
      return;
    }

    if (missing.length > 0) {
      summary.push({ centre: centre, status: "BLOCKED", rows: targetRows.length });
      adminLog("ROLLOVER BLOCKED", centre, target,
        missing.length + " of " + targetRows.length + " rows are NOT in Invoice_Log — " +
        "nothing deleted. Missing: " + missing.slice(0, 15).join(", ") +
        (missing.length > 15 ? " …(+" + (missing.length - 15) + " more)" : ""));
      return;
    }

    for (var i = targetRows.length - 1; i >= 0; i--) sheet.deleteRow(targetRows[i]);

    summary.push({ centre: centre, status: "cleared", rows: targetRows.length });
    adminLog("ROLLOVER: Payments cleared", centre, target,
      targetRows.length + " rows — every invoice confirmed present in Invoice_Log before deleting; other months untouched");
  });

  return summary;
}


function promptClearCentreMonth() {
  var ui = SpreadsheetApp.getUi();
  var centreNames = Object.keys(SHEETS.PAYMENTS).join(" / ");

  var centreResp = ui.prompt("Clear one centre's month",
    "Centre name, exactly one of:\n" + centreNames, ui.ButtonSet.OK_CANCEL);
  if (centreResp.getSelectedButton() !== ui.Button.OK) return;
  var centre = centreResp.getResponseText().trim();

  if (!SHEETS.PAYMENTS[centre]) {
    ui.alert('Unknown centre "' + centre + '".\n\nMust be exactly one of:\n' + centreNames);
    return;
  }

  var monthResp = ui.prompt("Clear one centre's month",
    'Month, e.g. "Jul 2026" (also accepts "July 2026" or "2026-07"):',
    ui.ButtonSet.OK_CANCEL);
  if (monthResp.getSelectedButton() !== ui.Button.OK) return;

  var monthLabel = canonicalMonth(monthResp.getResponseText().trim());
  if (!monthLabel) { ui.alert("Cancelled — a month is required."); return; }

  var confirm = ui.alert("Confirm",
    'Clear all "' + monthLabel + '" rows from ' + SHEETS.PAYMENTS[centre] + '?\n\n' +
    "Rows are only removed if Invoice_Log already has them. Other months are untouched.",
    ui.ButtonSet.YES_NO);
  if (confirm !== ui.Button.YES) return;

  var summary = clearCentreMonthRows(monthLabel, centre);
  var line = summary.length
    ? summary.map(function (s) { return s.centre + ": " + s.status + " (" + s.rows + " rows)"; }).join("\n")
    : "No centres matched.";
  ui.alert("Result — " + monthLabel + "\n\n" + line + "\n\nFull detail in admin_logs.");
}


// ═══════════════════════════════════════════════════════════════════════
//  MONTHLY ROLLOVER — 1st of every month, ~2 AM (time trigger)
//
//  CATCHES UP rather than only handling last month: it rolls EVERY month
//  older than the current one that still has rows. A missed run (June is
//  still sitting in the tabs) therefore heals itself on the next trigger
//  instead of lingering forever — which is what "clockwork" requires.
//
//  Nothing permanent is touched: Invoice_Log, Player_Directory,
//  Centre_Config and all Firestore counters carry forward untouched.
//  Safe to re-run — every step no-ops when there is nothing left to do.
// ═══════════════════════════════════════════════════════════════════════

function monthlyRollover() {
  var ss           = SpreadsheetApp.getActiveSpreadsheet();
  var currentRank  = monthRank(getMonthLabel());

  // Back up BEFORE deleting anything. If the copy fails we abandon the run —
  // clearing rows with no snapshot behind them is the one outcome with no
  // way back.
  try {
    createMonthlyBackup(getMonthLabel());
  } catch (e) {
    adminLog("ROLLOVER ABORTED", "All centres", getMonthLabel(),
      "Backup failed, nothing was cleared: " + e.toString());
    throw new Error("Backup failed — rollover aborted so no data is lost. " + e.message);
  }
  var pendingRanks = {};

  // Collect every distinct month still present across the Payments tabs
  // that is strictly older than the current month.
  Object.keys(SHEETS.PAYMENTS).forEach(function (centre) {
    var sheet = ss.getSheetByName(SHEETS.PAYMENTS[centre]);
    if (!sheet) return;
    var data = sheet.getDataRange().getValues();
    for (var r = 1; r < data.length; r++) {
      var label = canonicalMonth(data[r][PAY_COL.MONTH]);
      var rank  = monthRank(label);
      if (rank > 0 && rank < currentRank) pendingRanks[label] = rank;
    }
  });

  var months = Object.keys(pendingRanks).sort(function (a, b) {
    return pendingRanks[a] - pendingRanks[b];
  });

  if (months.length === 0) {
    adminLog("ROLLOVER: nothing pending", "All centres", getMonthLabel(),
      "No months older than the current one remain in any Payments tab");
    return { months: [], results: [] };
  }

  adminLog("ROLLOVER start", "All centres", getMonthLabel(),
    "Pending months: " + months.join(", "));

  var results = [];
  months.forEach(function (monthLabel) {
    var summary = clearCentreMonthRows(monthLabel);
    results.push({ month: monthLabel, summary: summary });
    archiveFeeStatus(monthLabel);
  });

  adminLog("ROLLOVER complete", "All centres", getMonthLabel(),
    "Processed: " + months.join(", "));

  return { months: months, results: results };
}


/**
 * Menu wrapper — runs the rollover and SHOWS the result.
 *
 * monthlyRollover() itself must stay UI-free: it is the time-based trigger
 * target, and SpreadsheetApp.getUi() throws when called from a trigger
 * context, which would abort the very automation this is meant to be. So
 * the dialog lives here instead, and the menu points at this function
 * while the trigger stays pointed at monthlyRollover.
 */
function runRolloverFromMenu() {
  var ui = SpreadsheetApp.getUi();
  var out;

  try {
    out = monthlyRollover();
  } catch (e) {
    adminLog("ROLLOVER FAILED", "—", "—", e.toString());
    ui.alert("Rollover failed\n\n" + e.message + "\n\nNothing was deleted. See admin_logs.");
    return;
  }

  if (!out || out.months.length === 0) {
    ui.alert("Nothing to roll over.\n\nNo month older than " + getMonthLabel() +
             " remains in any Payments tab — everything is already clean.");
    return;
  }

  var lines = [];
  var totalCleared = 0;
  var blocked = 0;

  out.results.forEach(function (r) {
    lines.push("── " + r.month + " ──");
    r.summary.forEach(function (s) {
      if (s.status === "cleared")      totalCleared += s.rows;
      if (s.status === "BLOCKED")      blocked += 1;
      var mark = s.status === "cleared" ? "✓"
               : s.status === "BLOCKED" ? "✗" : "·";
      lines.push("  " + mark + " " + s.centre + " — " + s.status +
                 (s.rows ? " (" + s.rows + " rows)" : ""));
    });
  });

  var msg = "Rollover finished.\n\n" + lines.join("\n") +
            "\n\nTotal rows cleared: " + totalCleared;
  if (blocked > 0) {
    msg += "\n\n⚠ " + blocked + " centre/month combination(s) were BLOCKED and nothing " +
           "was deleted for them. admin_logs lists the exact invoice numbers that are " +
           "missing from Invoice_Log.";
  }
  msg += "\n\nRun 'Diagnose month values…' to confirm what's left.";

  ui.alert(msg);
}


/** Archive Fee_Status_<month> into Fee_Status_Archive, then delete the tab. */
function archiveFeeStatus(monthLabel) {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var oldTab = ss.getSheetByName("Fee_Status_" + monthLabel.replace(" ", "_"));
  if (!oldTab) return;

  var archive = ss.getSheetByName("Fee_Status_Archive");
  if (!archive) {
    archive = ss.insertSheet("Fee_Status_Archive");
    archive.appendRow(["Centre", "Student_ID", "Student_Name", "Batch",
                       "Expected_Fee", "Paid", "Invoice_No", "Month", "Paid_Through"]);
    archive.setFrozenRows(1);
    archive.getRange(1, 1, 1, 9)
           .setBackground(HEADER_BG).setFontColor(HEADER_FG).setFontWeight("bold");
  }

  var statusRows = oldTab.getDataRange().getValues().slice(1);
  var alreadyArchived = archive.getDataRange().getValues().slice(1)
    .some(function (r) { return canonicalMonth(r[7]) === canonicalMonth(monthLabel); });

  if (statusRows.length > 0 && !alreadyArchived) {
    archive.getRange(archive.getLastRow() + 1, 1, statusRows.length, statusRows[0].length)
           .setValues(statusRows);
  }
  ss.deleteSheet(oldTab);
  adminLog("ROLLOVER: Fee_Status archived", "All centres", monthLabel,
    statusRows.length + " rows → Fee_Status_Archive, tab deleted");
}


// ═══════════════════════════════════════════════════════════════════════
//  EMAIL BUILDERS
// ═══════════════════════════════════════════════════════════════════════

function buildInvoiceEmail(d) {
  return '<!DOCTYPE html><html><head><meta charset="UTF-8"></head>'
  + '<body style="margin:0;padding:0;background:#f4f4f4;font-family:Arial,sans-serif;">'
  + '<table width="100%" cellpadding="0" cellspacing="0" style="padding:32px 0;">'
  + '<tr><td align="center">'
  + '<table width="600" cellpadding="0" cellspacing="0" style="background:#fff;border-radius:8px;overflow:hidden;border:1px solid #e0e0e0;">'

  + '<tr><td style="background:#E84C1E;height:6px;font-size:0;">&nbsp;</td></tr>'
  + '<tr><td style="background:#0A0A0A;padding:24px 32px;">'
  + '<table width="100%" cellpadding="0" cellspacing="0"><tr>'
  + '<td><div style="font-size:24px;font-weight:bold;color:#fff;letter-spacing:2px;">BBA SPORTS</div>'
  + '<div style="font-size:11px;color:#E84C1E;letter-spacing:3px;margin-top:3px;">BADMINTON ACADEMY · ' + d.centre.toUpperCase() + '</div></td>'
  + '<td align="right"><div style="font-size:11px;color:#888;letter-spacing:1px;text-transform:uppercase;">Fee Invoice</div>'
  + '<div style="font-size:20px;font-weight:bold;color:#E84C1E;margin-top:2px;">' + d.invoiceNo + '</div></td>'
  + '</tr></table></td></tr>'

  + '<tr><td style="padding:28px 32px 0;">'
  + '<p style="font-size:15px;color:#333;margin:0 0 8px;">Hi <strong>' + d.name + '</strong>,</p>'
  + '<p style="font-size:14px;color:#555;line-height:1.6;margin:0;">Your coaching fee for <strong>' + d.month + '</strong> has been received. Here is your invoice.</p>'
  + '</td></tr>'

  + '<tr><td style="padding:24px 32px;">'
  + '<table width="100%" cellpadding="0" cellspacing="0" style="border:1px solid #e8e8e8;border-radius:6px;overflow:hidden;">'
  + '<tr style="background:#0A0A0A;">'
  + '<td style="padding:11px 16px;font-size:11px;font-weight:bold;color:#E84C1E;letter-spacing:2px;text-transform:uppercase;">Description</td>'
  + '<td style="padding:11px 16px;font-size:11px;font-weight:bold;color:#E84C1E;letter-spacing:2px;text-transform:uppercase;text-align:right;">Amount</td>'
  + '</tr>'
  + '<tr style="background:#fff8f5;">'
  + '<td style="padding:14px 16px;font-size:14px;color:#222;border-bottom:1px solid #f0e8e0;">'
  + '<strong>Badminton Coaching Fee</strong><br>'
  + '<span style="font-size:12px;color:#777;">' + d.month + ' · ' + d.batch
  + (d.coach ? ' · Coach: ' + d.coach : '') + '</span></td>'
  + '<td style="padding:14px 16px;font-size:14px;color:#222;text-align:right;border-bottom:1px solid #f0e8e0;">₹' + d.amount + '/-</td>'
  + '</tr>'
  + '<tr style="background:#E84C1E;">'
  + '<td style="padding:13px 16px;font-size:14px;font-weight:bold;color:#fff;letter-spacing:1px;">TOTAL PAID</td>'
  + '<td style="padding:13px 16px;font-size:16px;font-weight:bold;color:#fff;text-align:right;">₹' + d.amount + '/-</td>'
  + '</tr></table></td></tr>'

  + '<tr><td style="padding:0 32px 24px;">'
  + '<table width="100%" cellpadding="0" cellspacing="0" style="background:#f9f9f9;border-radius:6px;border:1px solid #eee;">'
  + '<tr><td style="padding:16px 20px;">'
  + '<div style="font-size:11px;font-weight:bold;color:#E84C1E;letter-spacing:2px;text-transform:uppercase;margin-bottom:12px;">Payment Details</div>'
  + '<table width="100%" cellpadding="0" cellspacing="0">'
  + row("Invoice No",   d.invoiceNo)
  + row("Student ID",   d.studentID)
  + row("Date",         d.dateStr)
  + row("Centre",       d.centre)
  + row("Batch",        d.batch)
  + row("Payment Mode", d.payMode)
  + row("Period",       d.month)
  + '<tr><td style="font-size:12px;color:#888;padding:4px 0;width:40%;">Status</td>'
  + '<td style="font-size:12px;padding:4px 0;"><span style="background:#e8f5e9;color:#2e7d32;font-weight:bold;padding:2px 10px;border-radius:12px;font-size:11px;">✓ PAID</span></td></tr>'
  + '</table></td></tr></table></td></tr>'

  + '<tr><td style="padding:0 32px 24px;">'
  + '<p style="font-size:13px;color:#777;margin:0;line-height:1.6;border-left:3px solid #E84C1E;padding-left:12px;">'
  + 'Please keep this email as your official payment record. For queries, contact your batch coach or reach us at '
  + '<a href="' + WEBSITE_URL + '" style="color:#E84C1E;text-decoration:underline;">' + WEBSITE + '</a>.</p>'
  + '</td></tr>'

  + signature(d.logo)
  + footer()
  + '</table></td></tr></table></body></html>';
}

function buildWelcomeEmail(d) {
  var batchLabels = {
    "2-Day"    : "2 Days / Week  (8 sessions/month)",
    "3-Day"    : "3 Days / Week  (12 sessions/month)",
    "5-Day"    : "5 Days / Week  (20 sessions/month)",
    "Games Day": "Games Day  (Saturdays only)",
    "Bundle"   : "Complete Bundle  (3 Days + Games Day)"
  };

  return '<!DOCTYPE html><html><head><meta charset="UTF-8"></head>'
  + '<body style="margin:0;padding:0;background:#f4f4f4;font-family:Arial,sans-serif;">'
  + '<table width="100%" cellpadding="0" cellspacing="0" style="padding:32px 0;">'
  + '<tr><td align="center">'
  + '<table width="600" cellpadding="0" cellspacing="0" style="background:#fff;border-radius:8px;overflow:hidden;border:1px solid #e0e0e0;">'

  + '<tr><td style="background:#E84C1E;height:6px;font-size:0;">&nbsp;</td></tr>'
  + '<tr><td style="background:#0A0A0A;padding:28px 32px;">'
  + '<div style="font-size:26px;font-weight:bold;color:#fff;letter-spacing:2px;">WELCOME TO BBA SPORTS</div>'
  + '<div style="font-size:11px;color:#E84C1E;letter-spacing:3px;margin-top:4px;">BADMINTON ACADEMY · ' + d.centre.toUpperCase() + '</div>'
  + '</td></tr>'

  + '<tr><td style="padding:28px 32px 0;">'
  + '<p style="font-size:15px;color:#333;margin:0 0 12px;">Hi <strong>' + d.name + '</strong>,</p>'
  + '<p style="font-size:14px;color:#555;line-height:1.7;margin:0 0 20px;">Welcome aboard! We\'re excited to have you on court. Here are your registration details:</p>'
  + '</td></tr>'

  + '<tr><td style="padding:0 32px 20px;">'
  + '<table width="100%" cellpadding="0" cellspacing="0" style="background:#f9f9f9;border-radius:6px;border:1px solid #eee;">'
  + '<tr><td style="padding:16px 20px;">'
  + '<div style="font-size:11px;font-weight:bold;color:#E84C1E;letter-spacing:2px;text-transform:uppercase;margin-bottom:12px;">Your Details</div>'
  + '<table width="100%" cellpadding="0" cellspacing="0">'
  + row("Student ID", d.studentID)
  + row("Centre",     d.centre)
  + row("Batch",      batchLabels[d.batch] || d.batch)
  + '</table></td></tr></table></td></tr>'

  + '<tr><td style="padding:0 32px 24px;">'
  + '<div style="background:#fff8f5;border-radius:6px;border:1px solid #fce0d4;padding:16px 20px;">'
  + '<div style="font-size:11px;font-weight:bold;color:#E84C1E;letter-spacing:2px;text-transform:uppercase;margin-bottom:10px;">Things to Remember</div>'
  + '<p style="font-size:13px;color:#444;margin:0 0 7px;">→ Monthly fees due by the <strong>5th of every month</strong></p>'
  + '<p style="font-size:13px;color:#444;margin:0 0 7px;">→ Non-marking court shoes are compulsory</p>'
  + '<p style="font-size:13px;color:#444;margin:0 0 7px;">→ Arrive 10 minutes before your session</p>'
  + '<p style="font-size:13px;color:#444;margin:0;">→ Visit <a href="' + WEBSITE_URL + '" style="color:#E84C1E;text-decoration:underline;font-weight:bold;">' + WEBSITE + '</a> for updates and schedules</p>'
  + '</div></td></tr>'

  + signature(d.logo, "See you on court,")
  + footer()
  + '</table></td></tr></table></body></html>';
}


function row(label, value) {
  return '<tr>'
    + '<td style="font-size:12px;color:#888;padding:4px 0;width:40%;">' + label + '</td>'
    + '<td style="font-size:12px;color:#222;padding:4px 0;">' + value + '</td>'
    + '</tr>';
}

function signature(logo, greeting) {
  greeting = greeting || "Regards,";
  return '<tr><td style="padding:0 32px 28px;border-top:1px solid #f0f0f0;">'
    + '<table cellpadding="0" cellspacing="0" style="padding-top:20px;"><tr><td>'
    + '<p style="font-size:14px;color:#333;margin:0 0 4px;">' + greeting + '</p>'
    + '<p style="font-size:15px;font-weight:bold;color:#0A0A0A;margin:0 0 2px;">' + CONTACT_NAME + '</p>'
    + '<p style="font-size:13px;color:#E84C1E;font-weight:bold;letter-spacing:1px;margin:0 0 12px;">BBA Sports Academy</p>'
    + '<img src="' + logo + '" alt="BBA Sports" width="72" style="display:block;">'
    + '</td></tr></table></td></tr>';
}

function footer() {
  return '<tr><td style="background:#0A0A0A;padding:14px 32px;">'
    + '<p style="font-size:11px;color:#666;margin:0;text-align:center;letter-spacing:1px;">'
    + '<a href="' + WEBSITE_URL + '" style="color:#999;text-decoration:underline;">' + WEBSITE + '</a>'
    + ' &nbsp;·&nbsp; @bbashuttle &nbsp;·&nbsp; Mumbai'
    + '</p></td></tr>';
}


// ═══════════════════════════════════════════════════════════════════════
//  FIREBASE SYNC — best-effort; failures never break Sheets writes.
// ═══════════════════════════════════════════════════════════════════════

function syncPaymentToFirebase(payload) {
  var apiKey = getFirebaseApiKey();
  if (!FIREBASE_SYNC_URL || !apiKey) {
    Logger.log("Firebase sync skipped — URL or API key not configured");
    return;
  }

  try {
    var response = UrlFetchApp.fetch(FIREBASE_SYNC_URL, {
      method: "post",
      contentType: "application/json",
      headers: { "x-api-key": apiKey },
      payload: JSON.stringify(payload),
      muteHttpExceptions: true
    });

    var status = response.getResponseCode();
    var body   = response.getContentText();

    if (status >= 200 && status < 300) {
      adminLog("FIREBASE_SYNC_OK", payload.studentName, payload.centreName,
        payload.externalInvoiceNo + " · status " + status);
    } else {
      adminLog("FIREBASE_SYNC_FAILED", payload.studentName, payload.centreName,
        payload.externalInvoiceNo + " · status " + status + " · " + body.slice(0, 300));
    }
  } catch (err) {
    adminLog("FIREBASE_SYNC_FAILED", payload.studentName || "Unknown", payload.centreName || "Unknown",
      (payload.externalInvoiceNo || "?") + " · exception: " + err.toString());
  }
}

/**
 * Student_ID → personal fee link, from the app. Any failure returns {} and the
 * reminders fall back to the general fees page, so a broken link service can
 * never stop reminders going out.
 */
function fetchFeeLinks() {
  var apiKey = getFirebaseApiKey();
  if (!apiKey) return {};
  try {
    var res = UrlFetchApp.fetch(FEE_LINKS_URL, {
      method: "post",
      contentType: "application/json",
      headers: { "x-api-key": apiKey },
      payload: JSON.stringify({ action: "all" }),
      muteHttpExceptions: true
    });
    if (res.getResponseCode() !== 200) {
      adminLog("Fee links unavailable", "All centres", "", "status " + res.getResponseCode());
      return {};
    }
    return JSON.parse(res.getContentText()).links || {};
  } catch (err) {
    adminLog("Fee links unavailable", "All centres", "", err.toString());
    return {};
  }
}

function retryFailedSyncs() {
  if (!FIREBASE_SYNC_URL || !getFirebaseApiKey()) {
    SpreadsheetApp.getUi().alert("Firebase sync not configured.");
    return;
  }

  var logSheet = getSheet(SHEETS.ADMIN);
  var logData  = logSheet.getDataRange().getValues();
  var invoiceData = getSheet(SHEETS.INVOICES).getDataRange().getValues();

  var invoiceMap = {};
  for (var i = 1; i < invoiceData.length; i++) invoiceMap[invoiceData[i][0]] = invoiceData[i];

  var recoveredSet = {};
  logData.forEach(function(row) {
    if (row[1] === "FIREBASE_SYNC_OK" && row[4]) {
      var match = String(row[4]).match(/BBA-[A-Z]{3}-\d{3}/);
      if (match) recoveredSet[match[0]] = true;
    }
  });

  var cutoff = new Date();
  cutoff.setDate(cutoff.getDate() - 7);

  var playerData = getSheet(SHEETS.PLAYERS).getDataRange().getValues();
  var retryCount = 0, successCount = 0, failCount = 0;

  for (var j = 1; j < logData.length; j++) {
    var lrow = logData[j];
    if (lrow[1] !== "FIREBASE_SYNC_FAILED") continue;
    if (new Date(lrow[0]) < cutoff) continue;

    var match2 = String(lrow[4] || "").match(/BBA-[A-Z]{3}-\d{3}/);
    if (!match2) continue;

    var invoiceNo = match2[0];
    if (recoveredSet[invoiceNo]) continue;

    var invoiceRow = invoiceMap[invoiceNo];
    if (!invoiceRow) {
      Logger.log("Retry skip — invoice " + invoiceNo + " not in Invoice_Log");
      continue;
    }

    var studentID = invoiceRow[INV_COL.STUDENT_ID];
    var email = "", mobile = "";
    for (var k = 1; k < playerData.length; k++) {
      if (playerData[k][0] === studentID) { email = playerData[k][3]; mobile = playerData[k][2]; break; }
    }

    retryCount++;
    syncPaymentToFirebase({
      source            : "SHEETS_FORM",
      centreName        : invoiceRow[INV_COL.CENTRE],
      studentName       : invoiceRow[INV_COL.NAME],
      mobile            : String(mobile),
      email             : email,
      batch             : invoiceRow[INV_COL.BATCH],
      amount            : Number(invoiceRow[INV_COL.AMOUNT]),
      paymentMode       : invoiceRow[INV_COL.MODE] || "UPI",
      screenshotUrl     : invoiceRow[11] || null,
      coachName         : invoiceRow[10] || null,
      preferredDays     : null,
      externalStudentId : studentID,
      externalInvoiceNo : invoiceNo
    });

    Utilities.sleep(500);
    var freshLog = logSheet.getRange(logSheet.getLastRow(), 1, 1, 5).getValues()[0];
    if (freshLog[1] === "FIREBASE_SYNC_OK" && String(freshLog[4]).indexOf(invoiceNo) !== -1) successCount++;
    else failCount++;
  }

  SpreadsheetApp.getUi().alert(
    "Retry complete.\nAttempted: " + retryCount +
    "\nSucceeded: " + successCount + "\nStill failing: " + failCount);
}


// ═══════════════════════════════════════════════════════════════════════
//  LEGACY GOOGLE FORM TOOLING
//
//  Restored: these were present in v6 and dropped when v7 was rewritten.
//  None are trigger-invoked and nothing calls them automatically, but
//  createForms() is the only way to rebuild the legacy Forms (e.g. if
//  Bandra is ever reactivated), and BATCHES is the fee list those forms
//  are built from.
//
//  NOTE: BATCHES drives the legacy Google Forms ONLY. The live site's
//  prices come from Firestore (batches.frequencyPlans) and, for Ruia,
//  SLOT_PLANS in shared/src/types/slotBooking.ts. Quarterly pricing is
//  derived from those, never from this list — editing it here does not
//  change what anyone actually pays on bbashuttle.com/fees.
// ═══════════════════════════════════════════════════════════════════════

var BATCHES = {
  "Dadar": [
    { label: "2 Days / Week  —  ₹2,500 / month",  value: "2-Day"  },
    { label: "3 Days / Week  —  ₹3,500 / month",  value: "3-Day"  },
    { label: "4 Days / Week  —  ₹4,000 / month",  value: "4-Day"  },
    { label: "5 Days / Week  —  ₹5,000 / month",  value: "5-Day"  }
  ],
  "Ruia College": [
    { label: "2 Days / Week  —  ₹3,000 / month",              value: "2-Day"     },
    { label: "3 Days / Week  —  ₹4,000 / month",              value: "3-Day"     },
    { label: "Games Day Only (Saturdays)  —  ₹1,500 / month", value: "Games Day" },
    { label: "Complete Bundle (3 Days + Games Day)  —  ₹5,500 / month", value: "Bundle" }
  ],
  "Bandra Gymkhana": [
    { label: "3 Days / Week  —  ₹2,349 / month  (Summer Camp — June only)", value: "3-Day" },
    { label: "5 Days / Week  —  ₹2,949 / month  (Summer Camp — June only)", value: "5-Day" }
  ],
  "RBI Colony": [
    { label: "2 Days / Week  —  ₹2,000 / month", value: "2-Day" },
    { label: "3 Days / Week  —  ₹3,000 / month", value: "3-Day" },
    { label: "4 Days / Week  —  ₹4,000 / month", value: "4-Day" }
  ]
};

var CENTRES = Object.keys(BATCHES);

function createForms() {
  var regUrl = createRegistrationForm();
  var feeUrl = createFeeForm();
  var msg =
    "✅ Both forms created successfully!\n\n" +
    "Registration Form:\n" + regUrl + "\n\n" +
    "Fee Payment Form:\n" + feeUrl + "\n\n" +
    "Both are linked to this spreadsheet.\n" +
    "Response sheets: Reg_Responses and Fee_Responses";
  Logger.log(msg);
  SpreadsheetApp.getUi().alert(msg);
}

function createRegistrationForm() {
  var form = FormApp.create("BBA Sports Academy — Student Registration");
  form.setDescription(
    "Register as a new student at BBA Sports Academy. " +
    "For queries contact Prathamesh: " + CONTACT_MOBILE + " | " + WEBSITE
  );
  form.setConfirmationMessage(
    "Thank you for registering with BBA Sports Academy! 🏸\n\n" +
    "Your coach will confirm your batch timing shortly.\n" +
    "For queries contact Prathamesh: " + CONTACT_MOBILE + "\n" +
    "Visit: " + WEBSITE
  );
  form.setCollectEmail(false);
  form.setTitle("BBA Sports Academy — Student Registration");

  form.addTextItem().setTitle("Student Name").setRequired(true);
  form.addTextItem().setTitle("Mobile Number").setHelpText("10-digit mobile number").setRequired(true);
  form.addTextItem().setTitle("Email Address")
    .setHelpText("Welcome email and fee invoices will be sent here").setRequired(true);
  form.addDateItem().setTitle("Date of Birth").setRequired(false);
  form.addTextItem().setTitle("Emergency Contact Name").setRequired(false);
  form.addTextItem().setTitle("Emergency Contact Mobile").setRequired(false);
  form.addMultipleChoiceItem().setTitle("How did you hear about us?")
    .setChoiceValues(["Friend / Family", "Social Media", "Coach", "Walked in", "Other"]).setRequired(false);
  form.addTextItem().setTitle("Registered by — Coach / Staff Name").setRequired(false);

  var centreItem = form.addMultipleChoiceItem();
  centreItem.setTitle("Which centre are you joining?").setRequired(true);

  var centreChoices = [];
  CENTRES.forEach(function(centre) {
    var section = form.addPageBreakItem();
    section.setTitle(centre + " — Batch Selection");
    section.setHelpText("Select the coaching plan that works best for you.");
    var batchChoices = BATCHES[centre].map(function(b) { return b.label; });
    form.addMultipleChoiceItem().setTitle("Select your batch").setChoiceValues(batchChoices).setRequired(true);
    centreChoices.push(centreItem.createChoice(centre, section));
  });
  centreItem.setChoices(centreChoices);

  form.setDestination(FormApp.DestinationType.SPREADSHEET, SpreadsheetApp.getActiveSpreadsheet().getId());
  SpreadsheetApp.flush();
  renameLatestResponseSheet("Reg_Responses");
  Logger.log("Registration form created: " + form.getEditUrl());
  return form.getPublishedUrl();
}

function createFeeForm() {
  var form = FormApp.create("BBA Sports Academy — Fee Payment");
  form.setDescription(
    "Submit your monthly fee payment confirmation. " +
    "Your invoice will be emailed to you within minutes."
  );
  form.setConfirmationMessage(
    "Thank you! Your payment has been submitted. 🏸\n\n" +
    "You will receive your invoice on your email within a few minutes.\n" +
    "For queries contact Prathamesh: " + CONTACT_MOBILE + "\n" +
    "Visit: " + WEBSITE
  );
  form.setCollectEmail(false);

  form.addTextItem().setTitle("Email Address")
    .setHelpText("Your fee invoice will be sent to this email").setRequired(true);
  form.addTextItem().setTitle("Student Name").setRequired(true);
  form.addTextItem().setTitle("Mobile Number").setHelpText("10-digit mobile number").setRequired(true);

  var centreItem = form.addMultipleChoiceItem();
  centreItem.setTitle("Which centre do you train at?").setRequired(true);

  var centreChoices = [];
  CENTRES.forEach(function(centre) {
    var section = form.addPageBreakItem();
    section.setTitle(centre + " — Payment Details");
    var batchChoices = BATCHES[centre].map(function(b) { return b.label; });
    form.addMultipleChoiceItem().setTitle("Select your batch").setChoiceValues(batchChoices).setRequired(true);
    form.addTextItem().setTitle("Amount Paid (₹)")
      .setHelpText("Enter the exact amount — e.g. 2500").setRequired(true);
    form.addMultipleChoiceItem().setTitle("Payment Mode")
      .setChoiceValues(["UPI", "Cash", "Bank Transfer"]).setRequired(true);
    form.addTextItem().setTitle("Payment Screenshot Link")
      .setHelpText(
        "Upload your payment screenshot to Google Drive, set sharing to 'Anyone with link can view', " +
        "then paste the link here. OR WhatsApp your screenshot to " + CONTACT_MOBILE + " after submitting."
      ).setRequired(false);
    form.addTextItem().setTitle("Coach Name").setRequired(false);
    centreChoices.push(centreItem.createChoice(centre, section));
  });
  centreItem.setChoices(centreChoices);

  form.setDestination(FormApp.DestinationType.SPREADSHEET, SpreadsheetApp.getActiveSpreadsheet().getId());
  SpreadsheetApp.flush();
  renameLatestResponseSheet("Fee_Responses");
  Logger.log("Fee form created: " + form.getEditUrl());
  return form.getPublishedUrl();
}

function renameLatestResponseSheet(targetName) {
  Utilities.sleep(3000);
  var ss     = SpreadsheetApp.getActiveSpreadsheet();
  var sheets = ss.getSheets();
  for (var i = sheets.length - 1; i >= 0; i--) {
    if (sheets[i].getName().indexOf("Form Responses") !== -1) {
      if (ss.getSheetByName(targetName)) ss.deleteSheet(sheets[i]);
      else sheets[i].setName(targetName);
      return;
    }
  }
}

function logResponseHeaders() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  ["Reg_Responses", "Fee_Responses"].forEach(function (name) {
    var sheet = ss.getSheetByName(name);
    if (!sheet) return;
    Logger.log("=== " + name + " headers ===");
    sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0]
      .forEach(function (h, i) { Logger.log(i + ": " + h); });
  });
}

function testFeeForm() {
  var r = new Array(28).fill("");
  r[0]  = new Date().toString();
  r[1]  = "prdeshpande2504@gmail.com";
  r[2]  = "Test Student";
  r[3]  = "9022102921";
  r[4]  = "RBI Colony";
  r[20] = "3 Days / Week  —  ₹3,000 / month";
  r[21] = "3000";
  r[22] = "UPI";
  r[23] = "";
  r[24] = "Coach Aakash";
  onFeeFormSubmit({ values: r });
}

function testRegistrationForm() {
  onRegistrationFormSubmit({
    values: [
      new Date().toString(), "New Test Student", "8888888888", "youremail@gmail.com",
      "01-Jan-2000", "Parent Name", "7777777777", "Friend", "Aakash", "RBI Colony", "2-Day"
    ]
  });
}
