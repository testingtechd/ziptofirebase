const express = require("express");
const multer = require("multer");
const AdmZip = require("adm-zip");
const rateLimit = require("express-rate-limit");
const { GoogleAuth } = require("google-auth-library");
const crypto = require("crypto");
const zlib = require("zlib");
const fs = require("fs");
const os = require("os");
const path = require("path");

const PORT = process.env.PORT || 3000;
const MAX_ZIP_MB = 50;
const MAX_UNZIPPED_MB = 200;
const HOSTING = "https://firebasehosting.googleapis.com/v1beta1";

const app = express();
app.set("trust proxy", 1);
app.use(express.static(path.join(__dirname, "public")));

const upload = multer({
  dest: os.tmpdir(),
  limits: { fileSize: MAX_ZIP_MB * 1024 * 1024, fieldSize: 64 * 1024 },
});

const userError = (m) => Object.assign(new Error(m), { status: 400 });

/* ---------- Google API helper ---------- */
async function gapi(token, url, { method = "GET", body, raw, contentType } = {}) {
  const res = await fetch(url, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body && !raw ? { "Content-Type": "application/json" } : {}),
      ...(contentType ? { "Content-Type": contentType } : {}),
    },
    body: raw ? raw : body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data = {};
  try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text }; }
  if (!res.ok) {
    const err = new Error((data.error && data.error.message) || `Google API error ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return data;
}

/* ---------- Service account key -> access token (in memory only) ---------- */
async function tokenFromKey(keyText) {
  let key;
  try { key = JSON.parse(keyText); } catch { throw userError("The key file isn't valid JSON."); }
  if (key.type !== "service_account" || !key.client_email || !key.private_key) {
    throw userError("That isn't a service account key. Download one from Firebase console > Project settings > Service accounts.");
  }
  const auth = new GoogleAuth({ credentials: key, scopes: ["https://www.googleapis.com/auth/firebase"] });
  try {
    const client = await auth.getClient();
    const { token } = await client.getAccessToken();
    return { token, keyProject: key.project_id };
  } catch {
    throw userError("Google rejected this key. It may be deleted or disabled. Generate a new one.");
  }
}

/* ---------- Zip handling ---------- */
function extractZip(zipPath, destDir) {
  const zip = new AdmZip(zipPath);
  const entries = zip.getEntries().filter((e) => !e.entryName.startsWith("__MACOSX") && !e.entryName.endsWith(".DS_Store"));
  let total = 0;
  for (const e of entries) {
    total += e.header.size;
    if (total > MAX_UNZIPPED_MB * 1024 * 1024) throw userError(`Unzipped size exceeds ${MAX_UNZIPPED_MB} MB.`);
    const target = path.resolve(destDir, e.entryName);
    if (!target.startsWith(path.resolve(destDir) + path.sep)) throw userError("Zip contains an unsafe path.");
    if (e.isDirectory) { fs.mkdirSync(target, { recursive: true }); continue; }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, e.getData());
  }
}

function findSiteRoot(dir) {
  if (fs.existsSync(path.join(dir, "index.html"))) return dir;
  const dirs = fs.readdirSync(dir).filter((n) => fs.statSync(path.join(dir, n)).isDirectory());
  return dirs.length === 1 ? findSiteRoot(path.join(dir, dirs[0])) : null;
}

function listFiles(root, rel = "") {
  const out = [];
  for (const name of fs.readdirSync(path.join(root, rel))) {
    if (name.startsWith(".") || name === "node_modules") continue;
    const relPath = path.posix.join(rel, name);
    if (fs.statSync(path.join(root, relPath)).isDirectory()) out.push(...listFiles(root, relPath));
    else out.push(relPath);
  }
  return out;
}

/* ---------- Firebase Hosting deploy via REST ---------- */
async function ensureSite(token, projectId, siteId) {
  try {
    await gapi(token, `${HOSTING}/projects/${projectId}/sites?siteId=${siteId}`, { method: "POST", body: {} });
  } catch (e) {
    if (e.status !== 409) throw e;
    try {
      await gapi(token, `${HOSTING}/projects/${projectId}/sites/${siteId}`); // already in THIS project -> fine
    } catch {
      throw userError("That link name is already taken. Try a different one.");
    }
  }
}

async function deploySite(token, projectId, siteId, root) {
  await ensureSite(token, projectId, siteId);
  const version = await gapi(token, `${HOSTING}/sites/${siteId}/versions`, { method: "POST", body: { config: {} } });

  const files = {};
  const byHash = {};
  for (const rel of listFiles(root)) {
    const gz = zlib.gzipSync(fs.readFileSync(path.join(root, rel)), { level: 9 });
    const hash = crypto.createHash("sha256").update(gz).digest("hex");
    files["/" + rel] = hash;
    byHash[hash] = gz;
  }

  const pop = await gapi(token, `${HOSTING}/${version.name}:populateFiles`, { method: "POST", body: { files } });
  const needed = pop.uploadRequiredHashes || [];
  for (let i = 0; i < needed.length; i += 8) {
    await Promise.all(
      needed.slice(i, i + 8).map((h) =>
        gapi(token, `${pop.uploadUrl}/${h}`, { method: "POST", raw: byHash[h], contentType: "application/octet-stream" })
      )
    );
  }

  await gapi(token, `${HOSTING}/${version.name}?update_mask=status`, { method: "PATCH", body: { status: "FINALIZED" } });
  await gapi(token, `${HOSTING}/sites/${siteId}/releases?versionName=${version.name}`, { method: "POST", body: {} });
  return `https://${siteId}.web.app`;
}

/* ---------- Deploy endpoint ---------- */
app.post("/api/deploy", rateLimit({ windowMs: 60 * 60 * 1000, max: 20 }), upload.single("zip"), async (req, res) => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "deploy-"));
  const zipPath = req.file && req.file.path;
  try {
    const linkName = (req.body.linkName || "").trim().toLowerCase();
    let projectId = (req.body.projectId || "").trim();
    if (!req.file) throw userError("Upload a .zip file.");
    if (!req.body.key) throw userError("Add your service account key file.");
    if (!/^[a-z][a-z0-9-]{4,29}$/.test(linkName)) throw userError("Link name must be 5–30 characters: lowercase letters, numbers, hyphens.");

    const { token, keyProject } = await tokenFromKey(req.body.key);
    projectId = projectId || keyProject;
    if (!/^[a-z][a-z0-9-]{4,29}$/.test(projectId || "")) throw userError("Project ID must be 5–30 characters: lowercase letters, numbers, hyphens.");

    extractZip(zipPath, work);
    const root = findSiteRoot(work);
    if (!root) throw userError("No index.html found at the top level of your zip.");

    res.json({ url: await deploySite(token, projectId, linkName, root) });
  } catch (e) {
    let msg = e.message || "Publish failed.";
    if (e.status === 403) msg = "This key doesn't have permission to publish to that project. Use the Firebase Admin SDK service account (or give the account the Firebase Hosting Admin role) and make sure the Firebase Hosting API is enabled. Details: " + e.message;
    else if (e.status === 404) msg = "Project not found. Check the project ID.";
    else if (e.status === 401) msg = "Google rejected the key. Generate a new one.";
    const status = e.status >= 400 && e.status < 600 ? e.status : 500;
    res.status(status).json({ error: msg });
  } finally {
    if (zipPath) fs.rm(zipPath, { force: true }, () => {});
    fs.rm(work, { recursive: true, force: true }, () => {});
  }
});

app.listen(PORT, () => console.log(`Running on http://localhost:${PORT}`));
