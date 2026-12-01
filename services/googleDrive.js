const { google } = require("googleapis");
const secretBox = require("../lib/secretBox");
const {
  GOOGLE_DRIVE_SCHEMA_VERSION,
  GOOGLE_DRIVE_COLUMNS,
  GOOGLE_DRIVE_LOG_COLUMNS,
} = require("../lib/googleDriveColumns");

const SCOPE = "https://www.googleapis.com/auth/drive.file";

function googleConfig() {
  const base = String(process.env.APP_URL || "").replace(/\/+$/, "");
  return {
    clientId: process.env.GOOGLE_CLIENT_ID || "",
    clientSecret: process.env.GOOGLE_CLIENT_SECRET || "",
    redirectUri:
      process.env.GOOGLE_REDIRECT_URI || (base ? base + "/api/integrations/google/callback" : ""),
  };
}

function isConfigured() {
  const cfg = googleConfig();
  return !!(cfg.clientId && cfg.clientSecret && cfg.redirectUri);
}

function oauthClient(tokens) {
  const cfg = googleConfig();
  const client = new google.auth.OAuth2(cfg.clientId, cfg.clientSecret, cfg.redirectUri);
  if (tokens) client.setCredentials(tokens);
  return client;
}

// offline access + consent: refresh token protibar consent thekei asbe
function authUrl(state) {
  return oauthClient().generateAuthUrl({
    access_type: "offline",
    prompt: "consent",
    scope: [SCOPE],
    state,
  });
}

async function tokensFromCode(code) {
  const { tokens } = await oauthClient().getToken(code);
  return tokens;
}

function encryptTokens(tokens) {
  return secretBox.encrypt({
    refresh_token: tokens.refresh_token || "",
    access_token: tokens.access_token || "",
    scope: tokens.scope || SCOPE,
    token_type: tokens.token_type || "Bearer",
    expiry_date: tokens.expiry_date || null,
  });
}

function decryptTokens(integration) {
  if (!integration || !integration.tokensEnc) return null;
  const tokens = secretBox.decrypt(integration.tokensEnc);
  return tokens && tokens.refresh_token ? tokens : null;
}

function clientFor(integration) {
  const tokens = decryptTokens(integration);
  if (!tokens) return null;
  return oauthClient(tokens);
}

// drive.file diyeo email pawa jay — drive.about er user field theke, alada scope lagbe na
async function emailOf(client) {
  const drive = google.drive({ version: "v3", auth: client });
  const res = await drive.about.get({ fields: "user(emailAddress,displayName)" });
  return (res.data && res.data.user && res.data.user.emailAddress) || "";
}

async function revokeToken(integration) {
  const client = clientFor(integration);
  if (!client) return;
  const tokens = decryptTokens(integration);
  const target = tokens.refresh_token || tokens.access_token;
  if (target) await client.revokeToken(target);
}

function sheetSetupRequests() {
  return [
    {
      updateSheetProperties: {
        properties: {
          sheetId: 0,
          title: "Orders",
          gridProperties: { frozenRowCount: 1 },
        },
        fields: "title,gridProperties.frozenRowCount",
      },
    },
    { addSheet: { properties: { title: "Log" } } },
  ];
}

// Order ID column (A) protected — malik chara keu edit korte parbe na
function protectOrderIdRequest(ordersGid) {
  return {
    addProtectedRange: {
      protectedRange: {
        range: { sheetId: ordersGid, startRowIndex: 1, startColumnIndex: 0, endColumnIndex: 1 },
        description: "Order ID — app-managed, do not edit",
        warningOnly: false,
      },
    },
  };
}

async function createStoreSpreadsheet(client, storeName) {
  const sheets = google.sheets({ version: "v4", auth: client });
  const created = await sheets.spreadsheets.create({
    resource: { properties: { title: `Orders – ${storeName}` } },
    fields: "spreadsheetId,spreadsheetUrl,sheets(properties(sheetId,title))",
  });
  const sheetId = created.data.spreadsheetId;
  const sheetUrl = created.data.spreadsheetUrl;

  await sheets.spreadsheets.batchUpdate({
    spreadsheetId: sheetId,
    resource: { requests: sheetSetupRequests() },
  });

  const meta = await sheets.spreadsheets.get({
    spreadsheetId: sheetId,
    fields: "sheets(properties(sheetId,title))",
  });
  const byTitle = {};
  meta.data.sheets.forEach((s) => {
    byTitle[s.properties.title] = s.properties.sheetId;
  });
  const ordersGid = byTitle["Orders"];
  const logGid = byTitle["Log"];

  await sheets.spreadsheets.values.update({
    spreadsheetId: sheetId,
    range: "Orders!A1",
    valueInputOption: "RAW",
    resource: { values: [GOOGLE_DRIVE_COLUMNS.map((c) => c.header)] },
  });
  await sheets.spreadsheets.values.update({
    spreadsheetId: sheetId,
    range: "Log!A1",
    valueInputOption: "RAW",
    resource: { values: [GOOGLE_DRIVE_LOG_COLUMNS.map((c) => c.header)] },
  });
  await sheets.spreadsheets.batchUpdate({
    spreadsheetId: sheetId,
    resource: { requests: [protectOrderIdRequest(ordersGid)] },
  });

  return { sheetId, sheetUrl, ordersGid, logGid };
}

async function sheetAccessible(client, sheetId) {
  try {
    const sheets = google.sheets({ version: "v4", auth: client });
    await sheets.spreadsheets.get({ spreadsheetId: sheetId, fields: "spreadsheetId" });
    return true;
  } catch {
    return false;
  }
}

// Refresh token bhanga/revoked hole integration needs_reconnect hoye jay —
// events queue ei thake, kichhu hariye jay na. Network/5xx error rethrow hoy
// jate queue retry korte pare (temporary issue te reconnect lagbe na).
// client baire thekeo dewa jay (test/worker reuse er jonno).
const AUTH_ERROR_RE = /invalid_grant|invalid_token|token revoked|token expired|unauthorized_client|refresh token/i;

async function ensureUsableClient(integration, client) {
  const usable = client || clientFor(integration);
  if (!usable) {
    if (integration) {
      integration.status = "needs_reconnect";
      await integration.save();
    }
    return null;
  }
  try {
    const creds = usable.credentials || {};
    if (!creds.access_token || (creds.expiry_date && creds.expiry_date < Date.now() + 60000)) {
      await usable.refreshAccessToken();
    }
    return usable;
  } catch (err) {
    if (AUTH_ERROR_RE.test(String((err && err.message) || ""))) {
      if (integration) {
        integration.status = "needs_reconnect";
        await integration.save();
      }
      return null;
    }
    throw err;
  }
}

// API te jeta jay — token ba encrypted blob kokhono na
function publicPayload(integration) {
  if (!integration) return { connected: false };
  return {
    connected: true,
    email: integration.email || "",
    sheetUrl: integration.sheetUrl || "",
    status: integration.status || "active",
    attentionMessage: integration.attentionMessage || "",
    lastSyncAt: integration.lastSyncAt || null,
    failCount: integration.failCount || 0,
    schemaVersion: integration.schemaVersion || GOOGLE_DRIVE_SCHEMA_VERSION,
    syncEvents: integration.syncEvents || {},
    phoneMasking: !!integration.phoneMasking,
  };
}

module.exports = {
  SCOPE,
  googleConfig,
  isConfigured,
  oauthClient,
  authUrl,
  tokensFromCode,
  encryptTokens,
  decryptTokens,
  clientFor,
  emailOf,
  revokeToken,
  sheetSetupRequests,
  protectOrderIdRequest,
  createStoreSpreadsheet,
  sheetAccessible,
  ensureUsableClient,
  publicPayload,
};
