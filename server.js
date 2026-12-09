// API server (deploy on Render). The website itself lives in /frontend and is hosted on Firebase.
const express = require("express");
const multer = require("multer");
const AdmZip = require("adm-zip");
const rateLimit = require("express-rate-limit");
const crypto = require("crypto");
const zlib = require("zlib");
const fs = require("fs");
const os = require("os");
const path = require("path");

const PORT = process.env.PORT || 3000;
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || "").split(",").map((s) => s.trim()).filter(Boolean);
const MAX_ZIP_MB = 50;
const MAX_UNZIPPED_MB = 200;
const HOSTING = "https://firebasehosting.googleapis.com/v1beta1";
const FIREBASE_MGMT = "https://firebase.google.com/v1beta1".replace("firebase.google.com", "firebase.googleapis.com");

const app = express();
app.set("trust proxy", 1);

/* ---------- CORS (the website is on a different origin) ---------- */
app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin && (ALLOWED_ORIGINS.length === 0 || ALLOWED_ORIGINS.includes(origin))) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
    res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  }
  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
});

app.get("/", (_req, res) => res.type("text").send("Zip to Firebase API is running."));
app.get("/health", (_req, res) => res.json({ ok: true }));

const upload = multer({ dest: os.tmpdir(), limits: { fileSize: MAX_ZIP_MB * 1024 * 1024 } });
const userError = (m) => Object.assign(new Error(m), { status: 400 });

/* ---------- The user's Google access token comes in a Bearer header ---------- */
function requireToken(req, res, next) {
  const m = /^Bearer (.+)$/.exec(req.headers.authorization || "");
  if (!m) return res.status(401).json({ error: "Please sign in with Google." });
  req.token = m[1];
  next();
}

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

/* ---------- Project suggestions ---------- */
app.get("/api/projects", requireToken, async (req, res) => {
  try {
    const projects = [];
    let pageToken = "";
    do {
      const data = await gapi(req.token, `${FIREBASE_MGMT}/projects?pageSize=100${pageToken ? `&pageToken=${pageToken}` : ""}`);
      (data.results || []).forEach((p) => projects.push({ id: p.projectId, name: p.displayName }));
      pageToken = data.nextPageToken || "";
    } while (pageToken && projects.length < 500);
    res.json({ projects });
  } catch {
    res.json({ projects: [] });
  }
});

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
      await gapi(token, `${HOSTING}/projects/${projectId}/sites/${siteId}`);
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
const deployLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 20,
  message: { error: "Too many publishes. Try again later." },
});

app.post("/api/deploy", deployLimiter, requireToken, upload.single("zip"), async (req, res) => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "deploy-"));
  const zipPath = req.file && req.file.path;
  try {
    const projectId = (req.body.projectId || "").trim();
    const linkName = (req.body.linkName || "").trim().toLowerCase();
    if (!req.file) throw userError("Upload a .zip file.");
    if (!/^[a-z][a-z0-9-]{4,29}$/.test(projectId)) throw userError("Project ID must be 5–30 characters: lowercase letters, numbers, hyphens.");
    if (!/^[a-z][a-z0-9-]{4,29}$/.test(linkName)) throw userError("Link name must be 5–30 characters: lowercase letters, numbers, hyphens.");

    extractZip(zipPath, work);
    const root = findSiteRoot(work);
    if (!root) throw userError("No index.html found at the top level of your zip.");

    res.json({ url: await deploySite(req.token, projectId, linkName, root) });
  } catch (e) {
    let msg = e.message || "Publish failed.";
    if (e.status === 401) msg = "Your Google session expired. Sign in again.";
    else if (e.status === 403) msg = "Your Google account can't publish to this project. It needs the Owner, Editor or Firebase Hosting Admin role, and the Firebase Hosting API must be enabled. Details: " + e.message;
    else if (e.status === 404) msg = "Project not found. Check the project ID.";
    res.status(e.status >= 400 && e.status < 600 ? e.status : 500).json({ error: msg });
  } finally {
    if (zipPath) fs.rm(zipPath, { force: true }, () => {});
    fs.rm(work, { recursive: true, force: true }, () => {});
  }
});

app.use((err, _req, res, _next) => {
  if (err && err.code === "LIMIT_FILE_SIZE") return res.status(413).json({ error: `Zip is larger than ${MAX_ZIP_MB} MB.` });
  res.status(500).json({ error: "Upload failed." });
});

app.listen(PORT, () => console.log(`API running on port ${PORT}`));
