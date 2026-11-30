/**
 * Alchemane CRM (Apps Script) → OneInbox assignee + stage sync
 * ----------------------------------------------------------------
 * WHERE: Paste into the Alchemane CRM Web app project
 *   https://script.google.com/…/1KLzc96Gt-oWDUjOGBIPWXWD4aULbaIq-…/edit
 *   as a new file e.g. OneInboxSync.gs (alongside IVR.gs / dashboard).
 *
 * IVR.gs already syncs *agents* to Supabase. This file syncs *leads*
 * (phone + assignee + stage) into OneInbox chats on the Alchemane number.
 *
 * SETUP
 * 1. Project Settings → Script properties:
 *      ONEINBOX_SYNC_URL   = https://oneinbox.hairscalptradingco.com/api/ahl-crm/sync
 *      ONEINBOX_TOKEN      = <same as WEBHOOK_INTERNAL_TOKEN on the VPS>
 * 2. Edit COLUMN MAP below to match your LEADS sheet headers.
 * 3. Run installOneInboxLeadSyncTrigger() once (as the sheet owner).
 * 4. Optional: run syncAllAlchemaneLeadsToOneInbox() for a backfill.
 *
 * OneInbox maps assignee name → team_members (Aditi / Ninsi emails).
 */

var ONEINBOX_BRAND = "alchemane";

/** Adjust these to your CRM leads sheet tab + header names (case-insensitive). */
var LEADS_SHEET_NAME = "Leads"; // or leave blank to use active / first sheet
var COL = {
  phone: ["phone", "full phone", "mobile", "mobile no", "whatsapp"],
  name: ["name", "client name", "customer name"],
  assignee: ["assign", "assignee", "assigned to", "owner", "agent"],
  stage: ["stage", "status", "lead status", "leadstatus"],
  leadId: ["lead id", "leadid", "id", "unique id"],
};

function _oneInboxProps_() {
  var p = PropertiesService.getScriptProperties();
  return {
    url: (p.getProperty("ONEINBOX_SYNC_URL") || "").trim(),
    token: (p.getProperty("ONEINBOX_TOKEN") || "").trim(),
  };
}

function _headerMap_(sheet) {
  var headers = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
  var map = {};
  for (var c = 0; c < headers.length; c++) {
    var h = String(headers[c] || "")
      .trim()
      .toLowerCase();
    if (h) map[h] = c + 1; // 1-based
  }
  return map;
}

function _col_(map, aliases) {
  for (var i = 0; i < aliases.length; i++) {
    if (map[aliases[i]]) return map[aliases[i]];
  }
  return 0;
}

function _digits_(v) {
  return String(v || "").replace(/\D/g, "");
}

/**
 * POST one lead to OneInbox. Safe to call from onEdit or bulk sync.
 */
function syncLeadToOneInbox(phone, assigneeName, stage, clientName, leadId) {
  var cfg = _oneInboxProps_();
  if (!cfg.url || !cfg.token) {
    Logger.log("Missing ONEINBOX_SYNC_URL or ONEINBOX_TOKEN script properties");
    return { ok: false, error: "missing_props" };
  }
  var mobile = _digits_(phone);
  if (mobile.length < 10) return { ok: false, error: "bad_phone" };

  var payload = {
    brand: ONEINBOX_BRAND,
    mobileNo: mobile,
    assignedTo: String(assigneeName || "").trim(),
    leadStatus: String(stage || "").trim(),
    clientName: String(clientName || "").trim(),
    leadUniqueId: String(leadId || "").trim(),
  };

  var res = UrlFetchApp.fetch(cfg.url, {
    method: "post",
    contentType: "application/json",
    headers: { Authorization: "Bearer " + cfg.token },
    payload: JSON.stringify(payload),
    muteHttpExceptions: true,
  });
  var code = res.getResponseCode();
  var body = res.getContentText();
  Logger.log("OneInbox sync %s → %s %s", mobile, code, body);
  return { ok: code >= 200 && code < 300, code: code, body: body };
}

function _leadsSheet_() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  if (LEADS_SHEET_NAME) {
    var named = ss.getSheetByName(LEADS_SHEET_NAME);
    if (named) return named;
  }
  return ss.getActiveSheet();
}

/**
 * Live: when Assign or Stage changes on the leads sheet → push to OneInbox.
 */
function onEditOneInboxLeadSync(e) {
  if (!e || !e.range) return;
  var sheet = e.range.getSheet();
  if (LEADS_SHEET_NAME && sheet.getName() !== LEADS_SHEET_NAME) return;
  if (e.range.getRow() < 2) return;

  var map = _headerMap_(sheet);
  var phoneCol = _col_(map, COL.phone);
  var assignCol = _col_(map, COL.assignee);
  var stageCol = _col_(map, COL.stage);
  var nameCol = _col_(map, COL.name);
  var idCol = _col_(map, COL.leadId);
  if (!phoneCol) {
    Logger.log("OneInbox sync: phone column not found in headers");
    return;
  }

  var editedCol = e.range.getColumn();
  if (editedCol !== assignCol && editedCol !== stageCol && editedCol !== phoneCol) {
    return;
  }

  var row = e.range.getRow();
  var phone = sheet.getRange(row, phoneCol).getValue();
  var assignee = assignCol ? sheet.getRange(row, assignCol).getValue() : "";
  var stage = stageCol ? sheet.getRange(row, stageCol).getValue() : "";
  var name = nameCol ? sheet.getRange(row, nameCol).getValue() : "";
  var leadId = idCol ? sheet.getRange(row, idCol).getValue() : "";

  syncLeadToOneInbox(phone, assignee, stage, name, leadId);
}

/** Install installable onEdit (simple onEdit cannot call UrlFetch reliably). */
function installOneInboxLeadSyncTrigger() {
  var ss = SpreadsheetApp.getActive();
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === "onEditOneInboxLeadSync") {
      ScriptApp.deleteTrigger(t);
    }
  });
  ScriptApp.newTrigger("onEditOneInboxLeadSync")
    .forSpreadsheet(ss)
    .onEdit()
    .create();
  Logger.log("Installed onEditOneInboxLeadSync trigger");
}

/** One-shot backfill of all rows with a phone. */
function syncAllAlchemaneLeadsToOneInbox() {
  var sheet = _leadsSheet_();
  var map = _headerMap_(sheet);
  var phoneCol = _col_(map, COL.phone);
  var assignCol = _col_(map, COL.assignee);
  var stageCol = _col_(map, COL.stage);
  var nameCol = _col_(map, COL.name);
  var idCol = _col_(map, COL.leadId);
  if (!phoneCol) throw new Error("Phone column not found");

  var last = sheet.getLastRow();
  if (last < 2) return;
  var width = sheet.getLastColumn();
  var values = sheet.getRange(2, 1, last - 1, width).getValues();
  var ok = 0;
  var fail = 0;
  for (var i = 0; i < values.length; i++) {
    var row = values[i];
    var phone = row[phoneCol - 1];
    if (_digits_(phone).length < 10) continue;
    var r = syncLeadToOneInbox(
      phone,
      assignCol ? row[assignCol - 1] : "",
      stageCol ? row[stageCol - 1] : "",
      nameCol ? row[nameCol - 1] : "",
      idCol ? row[idCol - 1] : "",
    );
    if (r.ok) ok++;
    else fail++;
    Utilities.sleep(80);
  }
  Logger.log("Backfill done ok=%s fail=%s", ok, fail);
}
