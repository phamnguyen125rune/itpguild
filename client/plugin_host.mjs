import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fork } from "node:child_process";
import { CoreError, sanitizeCliText } from "./errors.mjs";
import { ensureJailedDir, measureRegularDirBytes, resolveJailedDir, sanitizeSafeFilename } from "./wire_files.mjs";
import { scanStaticHazards } from "./wire_plugins.mjs";
import { resolvePluginPrefs } from "./prefs.mjs";

const PROTECTED_CORE_SEGS = ["downloads", "storage", "personal", "ui", "ui_alt", "ui_core", "ui_shared"];
const MAX_ACTIVE_REGISTRY_BYTES = 512 * 1024;
const VALID_ID_RE = /^[a-z0-9][a-z0-9_-]{1,31}$/;
const VALID_VER_RE = /^\d+\.\d+\.\d+(?:[-+.][a-z0-9.-]+)?$/i;
const VALID_ICON_RE = /^[a-z0-9\s-]{2,64}$/;

function sha256Hex(bufOrStr) {
  return crypto.createHash("sha256").update(bufOrStr).digest("hex");
}

function isRegularFile(absPath) {
  try {
    return fs.lstatSync(absPath).isFile();
  } catch {
    return false;
  }
}

function skipWsAndComments(src, idx) {
  let i = idx;
  const n = src.length;
  while (i < n) {
    const ch = src[i];
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      i += 1;
      continue;
    }
    if (ch === "/" && src[i + 1] === "/") {
      i += 2;
      while (i < n && src[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && src[i + 1] === "*") {
      const end = src.indexOf("*/", i + 2);
      if (end === -1) throw new CoreError("E_PLUGIN_POLICY", "Block comment chưa đóng trong manifest plugin");
      i = end + 2;
      continue;
    }
    break;
  }
  return i;
}

function parseQuotedString(src, idx) {
  const quote = src[idx];
  let i = idx + 1;
  let out = "";
  while (i < src.length) {
    const ch = src[i];
    if (quote === "`" && ch === "$" && src[i + 1] === "{") {
      throw new CoreError("E_PLUGIN_POLICY", "Không cho phép biểu thức nội suy ${...} trong literal tĩnh của plugin");
    }
    if (ch === quote) {
      return { value: out, next: i + 1 };
    }
    if (ch === "\\") {
      i += 1;
      if (i >= src.length) throw new CoreError("E_PLUGIN_POLICY", "Chuỗi thoát chưa hoàn chỉnh trong plugin");
      const esc = src[i];
      if (esc === "n") out += "\n";
      else if (esc === "r") out += "\r";
      else if (esc === "t") out += "\t";
      else if (esc === "b") out += "\b";
      else if (esc === "f") out += "\f";
      else if (esc === "0") out += "\0";
      else if (esc === "\r" && src[i + 1] === "\n") {
        i += 1;
      } else if (esc === "\n") {
        // Line continuation
      } else if (esc === "x") {
        const hex = src.slice(i + 1, i + 3);
        if (!/^[0-9a-fA-F]{2}$/.test(hex)) throw new CoreError("E_PLUGIN_POLICY", "Escape \\x không hợp lệ");
        out += String.fromCharCode(parseInt(hex, 16));
        i += 2;
      } else if (esc === "u") {
        if (src[i + 1] === "{") {
          const close = src.indexOf("}", i + 2);
          const hex = close > i + 2 ? src.slice(i + 2, close) : "";
          if (!/^[0-9a-fA-F]{1,6}$/.test(hex)) throw new CoreError("E_PLUGIN_POLICY", "Escape \\u{...} không hợp lệ");
          out += String.fromCodePoint(parseInt(hex, 16));
          i = close;
        } else {
          const hex = src.slice(i + 1, i + 5);
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) throw new CoreError("E_PLUGIN_POLICY", "Escape \\u không hợp lệ");
          out += String.fromCharCode(parseInt(hex, 16));
          i += 4;
        }
      } else {
        out += esc;
      }
      i += 1;
      continue;
    }
    if ((quote === '"' || quote === "'") && (ch === "\n" || ch === "\r")) {
      throw new CoreError("E_PLUGIN_POLICY", "Chuỗi xuống dòng không hợp lệ trong manifest plugin");
    }
    out += ch;
    i += 1;
  }
  throw new CoreError("E_PLUGIN_POLICY", "Chuỗi literal chưa đóng trong plugin");
}

/**
 * Pure recursive-descent parser for static JS literals (no vm, no eval, no Function).
 * Rejects function calls, identifier values, dynamic template interpolations, and code expressions.
 */
function parseStaticLiteral(src, idx, depth = 0) {
  if (depth > 16) throw new CoreError("E_PLUGIN_POLICY", "Manifest lồng quá sâu");
  let i = skipWsAndComments(src, idx);
  if (i >= src.length) throw new CoreError("E_PLUGIN_POLICY", "Thiếu giá trị trong manifest plugin");
  const ch = src[i];

  if (ch === '"' || ch === "'" || ch === "`") {
    return parseQuotedString(src, i);
  }
  if (ch === "{") {
    const obj = Object.create(null);
    i = skipWsAndComments(src, i + 1);
    while (i < src.length && src[i] !== "}") {
      let key;
      if (src[i] === '"' || src[i] === "'") {
        const k = parseQuotedString(src, i);
        key = k.value;
        i = k.next;
      } else {
        const m = /^[A-Za-z_$][A-Za-z0-9_$]*/.exec(src.slice(i));
        if (!m) throw new CoreError("E_PLUGIN_POLICY", "Tên khóa không hợp lệ trong manifest plugin");
        key = m[0];
        i += key.length;
      }
      if (key === "__proto__" || key === "constructor" || key === "prototype") {
        throw new CoreError("E_PLUGIN_POLICY", `Khóa bị cấm '${key}' trong manifest`);
      }
      i = skipWsAndComments(src, i);
      if (src[i] !== ":") throw new CoreError("E_PLUGIN_POLICY", `Thiếu ':' sau khóa '${key}' trong manifest`);
      const val = parseStaticLiteral(src, i + 1, depth + 1);
      obj[key] = val.value;
      i = skipWsAndComments(src, val.next);
      if (src[i] === ",") {
        i = skipWsAndComments(src, i + 1);
        if (src[i] === "}") break;
      } else if (src[i] !== "}") {
        throw new CoreError("E_PLUGIN_POLICY", "Thiếu ',' hoặc '}' trong manifest plugin");
      }
    }
    if (src[i] !== "}") throw new CoreError("E_PLUGIN_POLICY", "Object manifest chưa đóng '}'");
    return { value: obj, next: i + 1 };
  }
  if (ch === "[") {
    const arr = [];
    i = skipWsAndComments(src, i + 1);
    while (i < src.length && src[i] !== "]") {
      const item = parseStaticLiteral(src, i, depth + 1);
      arr.push(item.value);
      i = skipWsAndComments(src, item.next);
      if (src[i] === ",") {
        i = skipWsAndComments(src, i + 1);
        if (src[i] === "]") break;
      } else if (src[i] !== "]") {
        throw new CoreError("E_PLUGIN_POLICY", "Thiếu ',' hoặc ']' trong mảng manifest");
      }
    }
    if (src[i] !== "]") throw new CoreError("E_PLUGIN_POLICY", "Mảng manifest chưa đóng ']'");
    return { value: arr, next: i + 1 };
  }
  if (src.startsWith("true", i) && !/[A-Za-z0-9_$]/.test(src[i + 4] || "")) {
    return { value: true, next: i + 4 };
  }
  if (src.startsWith("false", i) && !/[A-Za-z0-9_$]/.test(src[i + 5] || "")) {
    return { value: false, next: i + 5 };
  }
  if (src.startsWith("null", i) && !/[A-Za-z0-9_$]/.test(src[i + 4] || "")) {
    return { value: null, next: i + 4 };
  }
  const numM = /^-?(?:0|[1-9]\d*)(?:\.\d+)?/.exec(src.slice(i));
  if (numM) {
    const raw = numM[0];
    const num = Number(raw);
    if (!Number.isFinite(num)) throw new CoreError("E_PLUGIN_POLICY", "Số không hợp lệ trong manifest");
    return { value: num, next: i + raw.length };
  }
  throw new CoreError("E_PLUGIN_POLICY", "Phát hiện cú pháp động không được phép trong manifest tĩnh");
}

function validateManifest(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new CoreError("E_PLUGIN_POLICY", "Thiếu 'export const manifest = { ... }'");
  }
  const id = String(raw.id || "").trim();
  if (!VALID_ID_RE.test(id)) {
    throw new CoreError("E_PLUGIN_POLICY", "manifest.id phải dài 2-32 ký tự [a-z0-9_-], bắt đầu bằng chữ/số");
  }
  const name = sanitizeCliText(String(raw.name || "").trim()).slice(0, 64);
  if (!name) throw new CoreError("E_PLUGIN_POLICY", "manifest.name không được rỗng");
  const version = String(raw.version || "1.0.0").trim();
  if (!VALID_VER_RE.test(version)) {
    throw new CoreError("E_PLUGIN_POLICY", "manifest.version không đúng định dạng semver");
  }
  const mode = String(raw.mode || "").trim();
  if (mode !== "ui" && mode !== "worker") {
    throw new CoreError("E_PLUGIN_POLICY", `manifest.mode phải là 'ui' hoặc 'worker' (nhận '${mode}')`);
  }
  const presentation = raw.presentation === "panel" ? "panel" : "popup";
  const iconRaw = String(raw.icon || "fa-solid fa-puzzle-piece").trim();
  const icon = VALID_ICON_RE.test(iconRaw) ? iconRaw : "fa-solid fa-puzzle-piece";
  const description = sanitizeCliText(String(raw.description || "").trim()).slice(0, 280);

  const channels = [];
  if (raw.channels !== undefined) {
    if (!Array.isArray(raw.channels) || raw.channels.length > 8) {
      throw new CoreError("E_PLUGIN_POLICY", "manifest.channels tối đa 8 kênh");
    }
    const prefix = `plg:${id}:`;
    for (const ch of raw.channels) {
      const s = String(ch || "").trim();
      if (!s || s.startsWith("__itp_") || !s.startsWith(prefix) || s.length > 64) {
        throw new CoreError("E_PLUGIN_POLICY", `Kênh '${s}' bắt buộc có tiền tố '${prefix}' và không dùng '__itp_*'`);
      }
      if (!channels.includes(s)) channels.push(s);
    }
  }

  let softPrefs = null;
  if (raw.softPrefs !== undefined && raw.softPrefs !== null) {
    if (typeof raw.softPrefs !== "object" || Array.isArray(raw.softPrefs)) {
      throw new CoreError("E_PLUGIN_POLICY", "manifest.softPrefs phải là object");
    }
    softPrefs = JSON.parse(JSON.stringify(raw.softPrefs));
  }

  return { id, name, version, mode, presentation, icon, description, channels, softPrefs };
}

/**
 * Pure static parser (zero vm/eval): extracts manifest and optional uiHtml without executing any JS.
 * For mode === "ui", verifies there are NO extra top-level statements/imports outside manifest & uiHtml.
 */
export function parsePluginStatic(code) {
  const src = String(code || "");
  let idx = 0;
  let manifestRaw = null;
  let uiHtml = null;

  const consumeSemi = (pos) => {
    let p = skipWsAndComments(src, pos);
    while (src[p] === ";") p = skipWsAndComments(src, p + 1);
    return p;
  };

  // Optional leading @itp-manifest block comment support
  const docMatch = /\/\*\s*@itp-manifest\s*(\{[\s\S]*?\})\s*\*\//.exec(src);
  if (docMatch) {
    const parsed = parseStaticLiteral(docMatch[1], 0);
    if (skipWsAndComments(docMatch[1], parsed.next) !== docMatch[1].length) {
      throw new CoreError("E_PLUGIN_POLICY", "Dư ký tự sau @itp-manifest");
    }
    manifestRaw = parsed.value;
  }

  // Scan top-level exports deterministically for static mode ("ui") and also locate manifest/uiHtml in worker mode
  const exportRe = /export\s+const\s+(manifest|uiHtml)\s*=/g;
  const spans = [];
  let m;
  while ((m = exportRe.exec(src))) {
    const key = m[1];
    const parsed = parseStaticLiteral(src, m.index + m[0].length);
    const afterSemi = consumeSemi(parsed.next);
    spans.push({ start: m.index, end: afterSemi });
    if (key === "manifest") {
      if (manifestRaw !== null) throw new CoreError("E_PLUGIN_POLICY", "Khai báo trùng lặp export const manifest");
      manifestRaw = parsed.value;
    } else if (key === "uiHtml") {
      if (typeof parsed.value !== "string") {
        throw new CoreError("E_PLUGIN_POLICY", "export const uiHtml phải là chuỗi tĩnh không chứa ${...}");
      }
      uiHtml = parsed.value;
    }
    exportRe.lastIndex = afterSemi;
  }

  const manifest = validateManifest(manifestRaw);

  if (manifest.mode === "ui") {
    if (typeof uiHtml !== "string" || !uiHtml.trim()) {
      throw new CoreError("E_PLUGIN_POLICY", "Plugin loại UI (Type A) thiếu 'export const uiHtml'");
    }
    // Verify NO arbitrary top-level JS statements, imports, or function calls exist outside manifest & uiHtml
    let pos = 0;
    for (const sp of spans) {
      const gap = skipWsAndComments(src.slice(0, sp.start), pos);
      if (gap !== sp.start) {
        throw new CoreError("E_PLUGIN_POLICY", "Plugin Type A (UI) chỉ được phép chứa tĩnh 'manifest' và 'uiHtml', không được chạy JS phía Node");
      }
      pos = sp.end;
    }
    const tail = skipWsAndComments(src, pos);
    if (tail !== src.length) {
      throw new CoreError("E_PLUGIN_POLICY", "Plugin Type A (UI) chứa mã JS ngoài phạm vi 'manifest'/'uiHtml'");
    }
  } else {
    idx; // worker mode may run arbitrary Node ESM code inside isolated --permission process
  }

  return { manifest, uiHtml };
}

export class PluginHost {
  constructor({ prefs, projectRoot = null, getTrustedPlugins = null } = {}) {
    this.prefs = prefs;
    this.projectRoot = path.resolve(projectRoot || prefs?.files?.projectRoot || process.cwd());
    this.stagingRel = prefs?.plugins?.stagingDir || "plugins_staging";
    this.activeRel = "plugins_active";
    this.dataRel = "plugins_data";
    this.allowOutside = Boolean(prefs?.plugins?.allowOutsideProject);
    this.maxPluginBytes = prefs?.plugins?.maxPluginBytes || 2 * 1024 * 1024;
    this.maxStagingBytes = prefs?.plugins?.maxStagingDirBytes || 50 * 1024 * 1024;
    this.getTrustedPlugins = typeof getTrustedPlugins === "function" ? getTrustedPlugins : () => [];
    this.workers = new Map(); // id -> { child, sha256, startedAt }
  }

  getTrustedMap() {
    const map = new Map();
    const list = this.getTrustedPlugins() || [];
    for (const item of list) {
      if (item && typeof item.id === "string" && typeof item.sha256 === "string") {
        map.set(item.id, item);
      }
    }
    return map;
  }

  _trustInfo(pluginId, sha256, trustedMap = this.getTrustedMap()) {
    const t = pluginId ? trustedMap.get(pluginId) : null;
    const adminTrusted = Boolean(t && sha256 && t.sha256 === sha256);
    return {
      adminTrusted,
      trustTier: adminTrusted ? "admin_verified" : "community",
      adminRecord: t || null,
    };
  }

  _resolveDir(rel) {
    return resolveJailedDir(this.projectRoot, rel, this.allowOutside, PROTECTED_CORE_SEGS).targetAbs;
  }

  _ensureDir(rel) {
    return ensureJailedDir(this.projectRoot, rel, this.allowOutside, PROTECTED_CORE_SEGS);
  }

  getStagingDir() {
    return this._ensureDir(this.stagingRel);
  }

  getActiveDir() {
    return this._ensureDir(this.activeRel);
  }

  getDataDir(pluginId) {
    const id = String(pluginId || "").trim();
    if (!VALID_ID_RE.test(id)) throw new CoreError("E_PLUGIN_POLICY", "ID plugin không hợp lệ");
    return this._ensureDir(path.join(this.dataRel, id));
  }

  _registryPath() {
    return path.join(this.getActiveDir(), "registry.json");
  }

  _readRegistry() {
    const regPath = this._registryPath();
    if (!isRegularFile(regPath)) return { version: 1, plugins: {} };
    const st = fs.lstatSync(regPath);
    if (st.size > MAX_ACTIVE_REGISTRY_BYTES) {
      throw new CoreError("E_PLUGIN_POLICY", "registry.json vượt giới hạn kích thước");
    }
    const raw = JSON.parse(fs.readFileSync(regPath, "utf8"));
    const plugins = raw?.plugins && typeof raw.plugins === "object" && !Array.isArray(raw.plugins) ? raw.plugins : {};
    return { version: 1, plugins };
  }

  _writeRegistry(reg) {
    const regPath = this._registryPath();
    const tmpPath = path.join(path.dirname(regPath), `.itp-reg.${crypto.randomBytes(4).toString("hex")}.tmp`);
    fs.writeFileSync(tmpPath, JSON.stringify({ version: 1, plugins: reg.plugins }, null, 2), "utf8");
    fs.renameSync(tmpPath, regPath);
  }

  listStaged() {
    const stagingDir = this.getStagingDir();
    const reg = this._readRegistry();
    const trustedMap = this.getTrustedMap();
    const out = [];
    for (const ent of fs.readdirSync(stagingDir, { withFileTypes: true })) {
      if (!ent.isFile()) continue;
      if (!ent.name.endsWith(".mjs") && !ent.name.endsWith(".js")) continue;
      const absPath = path.join(stagingDir, ent.name);
      if (!isRegularFile(absPath)) continue;
      const buf = fs.readFileSync(absPath);
      const code = buf.toString("utf8");
      const sha256 = sha256Hex(buf);
      const hazards = scanStaticHazards(code);
      let manifest = null;
      let parseError = null;
      try {
        manifest = parsePluginStatic(code).manifest;
      } catch (e) {
        parseError = sanitizeCliText(e.message);
      }
      const existing = manifest ? reg.plugins[manifest.id] : null;
      const metaPath = path.join(stagingDir, `${ent.name}.meta.json`);
      let meta = null;
      if (isRegularFile(metaPath)) {
        try { meta = JSON.parse(fs.readFileSync(metaPath, "utf8")); } catch {}
      }
      const trust = this._trustInfo(manifest?.id, sha256, trustedMap);
      out.push({
        fileName: ent.name,
        sizeBytes: buf.length,
        sha256,
        hazards,
        manifest,
        parseError,
        meta,
        ...trust,
        alreadyApproved: Boolean(existing && existing.sha256 === sha256),
        hashMismatch: Boolean(existing && existing.sha256 !== sha256),
      });
    }
    out.sort((a, b) => a.fileName.localeCompare(b.fileName));
    return out;
  }

  inspectStaged(fileName) {
    const safeName = sanitizeSafeFilename(fileName);
    if (!safeName.endsWith(".mjs") && !safeName.endsWith(".js")) {
      throw new CoreError("E_PLUGIN_POLICY", "Plugin chỉ hỗ trợ đuôi .mjs hoặc .js");
    }
    const stagingDir = this.getStagingDir();
    const absPath = path.join(stagingDir, safeName);
    if (!isRegularFile(absPath)) {
      throw new CoreError("E_FILE_NOT_FOUND", `Không thấy plugin '${safeName}' trong plugins_staging`);
    }
    const buf = fs.readFileSync(absPath);
    if (buf.length > this.maxPluginBytes) {
      throw new CoreError("E_PLUGIN_POLICY", `Plugin '${safeName}' vượt quá ${this.maxPluginBytes} bytes`);
    }
    const code = buf.toString("utf8");
    const sha256 = sha256Hex(buf);
    const hazards = scanStaticHazards(code);
    let manifest = null;
    let parseError = null;
    try {
      manifest = parsePluginStatic(code).manifest;
    } catch (e) {
      parseError = sanitizeCliText(e.message);
    }
    const safeForUi = Boolean(manifest && manifest.mode === "ui" && hazards.length === 0 && !parseError);
    const trust = this._trustInfo(manifest?.id, sha256);
    return {
      fileName: safeName,
      sizeBytes: buf.length,
      sha256,
      hazards,
      manifest,
      parseError,
      safeForUi,
      ...trust,
      code,
    };
  }

  importLocalToStaging(srcPath, { fileName = null, overwrite = false } = {}) {
    const resolved = path.resolve(String(srcPath || ""));
    if (!isRegularFile(resolved)) {
      throw new CoreError("E_FILE_NOT_FOUND", `Không thấy file plugin nguồn: '${srcPath}'`);
    }
    const baseName = sanitizeSafeFilename(fileName || path.basename(resolved));
    return this.saveCodeToStaging(baseName, fs.readFileSync(resolved), { overwrite });
  }

  saveCodeToStaging(fileName, bufOrCode, { overwrite = false } = {}) {
    const baseName = sanitizeSafeFilename(fileName);
    if (!baseName.endsWith(".mjs") && !baseName.endsWith(".js")) {
      throw new CoreError("E_PLUGIN_POLICY", "Plugin phải có đuôi .mjs hoặc .js");
    }
    const buf = Buffer.isBuffer(bufOrCode) ? bufOrCode : Buffer.from(String(bufOrCode || ""), "utf8");
    if (buf.length === 0 || buf.length > this.maxPluginBytes) {
      throw new CoreError("E_PLUGIN_POLICY", `Kích thước plugin phải nằm trong 1..${this.maxPluginBytes} bytes`);
    }
    const stagingDir = this.getStagingDir();
    const destPath = path.join(stagingDir, baseName);
    if (fs.existsSync(destPath) && !overwrite) {
      throw new CoreError("E_FILE_POLICY", `Đã có '${baseName}' trong plugins_staging (bật ghi đè nếu muốn thay)`);
    }
    const prevSize = isRegularFile(destPath) ? fs.lstatSync(destPath).size : 0;
    const used = measureRegularDirBytes(stagingDir) - prevSize;
    if (used + buf.length > this.maxStagingBytes) {
      throw new CoreError("E_FILE_QUOTA", `Thư mục plugins_staging đầy (${used}/${this.maxStagingBytes} bytes)`);
    }
    const tmpPath = path.join(stagingDir, `.itp-imp.${crypto.randomBytes(4).toString("hex")}.tmp`);
    fs.writeFileSync(tmpPath, buf);
    fs.renameSync(tmpPath, destPath);
    return this.inspectStaged(baseName);
  }

  deleteFromStaging(fileName) {
    const safeName = sanitizeSafeFilename(fileName);
    const stagingDir = this.getStagingDir();
    const absPath = path.join(stagingDir, safeName);
    if (!isRegularFile(absPath)) return { removed: false };
    fs.unlinkSync(absPath);
    const metaPath = path.join(stagingDir, `${safeName}.meta.json`);
    if (isRegularFile(metaPath)) fs.unlinkSync(metaPath);
    return { removed: true, fileName: safeName };
  }

  quickApproveSafeUi(fileName, { expectedSha256 = null } = {}) {
    const inspected = this.inspectStaged(fileName);
    if (inspected.parseError || !inspected.manifest) {
      throw new CoreError("E_PLUGIN_POLICY", inspected.parseError || "Manifest không hợp lệ");
    }
    if (inspected.manifest.mode !== "ui") {
      throw new CoreError("E_PLUGIN_POLICY", "Plugin dạng Worker không hỗ trợ cài nhanh — hãy đọc mã nguồn trong Tab Plugin rồi duyệt tay");
    }
    if (inspected.hazards.length > 0) {
      throw new CoreError("E_PLUGIN_POLICY", `Phát hiện từ khóa rủi ro (${inspected.hazards.map((h) => h.id).join(", ")}) — chặn cài nhanh`);
    }
    if (expectedSha256 && inspected.sha256 !== String(expectedSha256).trim().toLowerCase()) {
      throw new CoreError("E_PLUGIN_HASH", "Mã SHA-256 lệch bản cam kết");
    }
    return this.approveFromStaging(inspected.fileName, inspected.sha256, { allowHazards: false });
  }

  approveFromStaging(fileName, expectedSha256, { allowHazards = false } = {}) {
    const inspected = this.inspectStaged(fileName);
    if (inspected.parseError || !inspected.manifest) {
      throw new CoreError("E_PLUGIN_POLICY", inspected.parseError || "Manifest plugin không hợp lệ");
    }
    if (!expectedSha256 || inspected.sha256 !== String(expectedSha256).trim().toLowerCase()) {
      throw new CoreError("E_PLUGIN_HASH", "Mã SHA-256 không khớp bản đã kiểm tra (file vừa bị sửa hoặc lệch bản)");
    }
    const { manifest, hazards, code, sha256 } = inspected;
    if (manifest.mode === "ui" && hazards.length > 0) {
      const labels = hazards.map((h) => h.id).join(", ");
      throw new CoreError("E_PLUGIN_POLICY", `Từ chối cài UI Plugin '${manifest.id}' vì chứa mã rủi ro: ${labels}`);
    }
    if (manifest.mode === "worker" && hazards.length > 0 && !allowHazards) {
      const labels = hazards.map((h) => h.id).join(", ");
      throw new CoreError("E_PLUGIN_POLICY", `Worker Plugin '${manifest.id}' chứa từ khóa cần xác nhận rõ (${labels})`);
    }

    // Re-stop existing worker if replacing version
    this.stopWorker(manifest.id);

    const effectivePrefs = resolvePluginPrefs(this.prefs, manifest.softPrefs);
    const activeDir = this.getActiveDir();
    const activeName = `${manifest.id}.plugin.mjs`;
    const activePath = path.join(activeDir, activeName);
    const tmpPath = path.join(activeDir, `.itp-act.${crypto.randomBytes(4).toString("hex")}.tmp`);
    fs.writeFileSync(tmpPath, code, "utf8");
    fs.renameSync(tmpPath, activePath);
    this.getDataDir(manifest.id);

    const reg = this._readRegistry();
    reg.plugins[manifest.id] = {
      id: manifest.id,
      name: manifest.name,
      version: manifest.version,
      mode: manifest.mode,
      presentation: manifest.presentation,
      icon: manifest.icon,
      description: manifest.description,
      channels: manifest.channels,
      softPrefs: manifest.softPrefs,
      effectivePrefs,
      sha256,
      fileName: activeName,
      sourceFileName: inspected.fileName,
      hazardsAccepted: hazards.map((h) => h.id),
      enabled: true,
      approvedAt: Date.now(),
    };
    this._writeRegistry(reg);
    return { ...reg.plugins[manifest.id], ...this._trustInfo(manifest.id, sha256) };
  }

  listActive() {
    const reg = this._readRegistry();
    const activeDir = this.getActiveDir();
    const trustedMap = this.getTrustedMap();
    const out = [];
    for (const entry of Object.values(reg.plugins)) {
      const absPath = path.join(activeDir, sanitizeSafeFilename(entry.fileName));
      let integrityOk = false;
      if (isRegularFile(absPath)) {
        integrityOk = sha256Hex(fs.readFileSync(absPath)) === entry.sha256;
      }
      const trust = this._trustInfo(entry.id, entry.sha256, trustedMap);
      out.push({
        id: entry.id,
        name: entry.name,
        version: entry.version,
        mode: entry.mode,
        presentation: entry.presentation,
        icon: entry.icon,
        description: entry.description,
        channels: entry.channels || [],
        softPrefs: entry.softPrefs || null,
        effectivePrefs: entry.effectivePrefs || this.prefs,
        sha256: entry.sha256,
        fileName: entry.fileName,
        sourceFileName: entry.sourceFileName || entry.fileName,
        hazardsAccepted: entry.hazardsAccepted || [],
        enabled: Boolean(entry.enabled),
        integrityOk,
        ...trust,
        workerRunning: this.workers.has(entry.id),
        approvedAt: entry.approvedAt || 0,
      });
    }
    out.sort((a, b) => a.name.localeCompare(b.name));
    return out;
  }

  _requireVerifiedEntry(pluginId) {
    const id = String(pluginId || "").trim();
    if (!VALID_ID_RE.test(id)) throw new CoreError("E_PLUGIN_POLICY", "ID plugin không hợp lệ");
    const reg = this._readRegistry();
    const entry = reg.plugins[id];
    if (!entry) throw new CoreError("E_PLUGIN_POLICY", `Plugin '${id}' chưa được duyệt cài`);
    if (!entry.enabled) throw new CoreError("E_PLUGIN_POLICY", `Plugin '${id}' đang bị tắt`);
    const absPath = path.join(this.getActiveDir(), sanitizeSafeFilename(entry.fileName));
    if (!isRegularFile(absPath)) {
      throw new CoreError("E_FILE_NOT_FOUND", `Thiếu file đã duyệt của plugin '${id}'`);
    }
    const code = fs.readFileSync(absPath, "utf8");
    if (sha256Hex(Buffer.from(code, "utf8")) !== entry.sha256) {
      throw new CoreError("E_PLUGIN_HASH", `Plugin '${id}' vừa bị thay đổi sau khi duyệt (sai SHA-256)`);
    }
    return { entry, absPath, code };
  }

  getApprovedUiHtml(pluginId) {
    const { entry, code } = this._requireVerifiedEntry(pluginId);
    if (entry.mode !== "ui") {
      throw new CoreError("E_PLUGIN_POLICY", `Plugin '${entry.id}' là dạng worker nền, không có khung UI`);
    }
    const { manifest, uiHtml } = parsePluginStatic(code);
    if (manifest.id !== entry.id) throw new CoreError("E_PLUGIN_HASH", "Manifest ID bị lệch");
    return { entry, uiHtml };
  }

  getApprovedActivePath(pluginId) {
    const { entry, absPath } = this._requireVerifiedEntry(pluginId);
    return { entry, absPath };
  }

  assertChannelAllowed(pluginId, channel) {
    const { entry } = this._requireVerifiedEntry(pluginId);
    const ch = String(channel || "").trim();
    if (!ch || ch.startsWith("__itp_") || !ch.startsWith(`plg:${entry.id}:`)) {
      throw new CoreError("E_PLUGIN_POLICY", `Plugin '${entry.id}' không được gửi trên kênh '${ch}'`);
    }
    if (!Array.isArray(entry.channels) || !entry.channels.includes(ch)) {
      throw new CoreError("E_PLUGIN_POLICY", `Kênh '${ch}' chưa khai báo trong manifest của '${entry.id}'`);
    }
    return entry;
  }

  togglePlugin(pluginId, enabled) {
    const id = String(pluginId || "").trim();
    const reg = this._readRegistry();
    if (!reg.plugins[id]) throw new CoreError("E_PLUGIN_POLICY", `Không thấy plugin '${id}'`);
    reg.plugins[id].enabled = Boolean(enabled);
    if (!reg.plugins[id].enabled) this.stopWorker(id);
    this._writeRegistry(reg);
    return reg.plugins[id];
  }

  removePlugin(pluginId) {
    const id = String(pluginId || "").trim();
    if (!VALID_ID_RE.test(id)) throw new CoreError("E_PLUGIN_POLICY", "ID plugin không hợp lệ");
    this.stopWorker(id);
    const reg = this._readRegistry();
    const entry = reg.plugins[id];
    if (!entry) return { removed: false };
    const absPath = path.join(this.getActiveDir(), sanitizeSafeFilename(entry.fileName));
    if (isRegularFile(absPath)) fs.unlinkSync(absPath);
    delete reg.plugins[id];
    this._writeRegistry(reg);
    return { removed: true, id };
  }

  startWorker(pluginId, { onSend, onLog, onExit } = {}) {
    const { entry, absPath } = this._requireVerifiedEntry(pluginId);
    if (entry.mode !== "worker") {
      throw new CoreError("E_PLUGIN_POLICY", `Plugin '${entry.id}' là UI tĩnh (Type A), không chạy tiến trình nền`);
    }
    if (this.workers.has(entry.id)) return { id: entry.id, alreadyRunning: true };

    const dataDir = this.getDataDir(entry.id);
    const execArgv = [
      "--permission",
      `--allow-fs-read=${absPath}`,
      `--allow-fs-read=${dataDir}`,
      `--allow-fs-write=${dataDir}`,
    ];
    const child = fork(absPath, [], {
      cwd: dataDir,
      execArgv,
      env: {
        ITP_PLUGIN_ID: entry.id,
        ITP_PLUGIN_DATA_DIR: dataDir,
        ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
        ...(process.env.PATH ? { PATH: process.env.PATH } : {}),
      },
      stdio: ["ignore", "pipe", "pipe", "ipc"],
      windowsHide: true,
    });

    child.stdout?.on("data", (d) => onLog?.(entry.id, "stdout", sanitizeCliText(String(d)).slice(0, 500)));
    child.stderr?.on("data", (d) => onLog?.(entry.id, "stderr", sanitizeCliText(String(d)).slice(0, 500)));
    child.on("message", (msg) => {
      if (!msg || typeof msg !== "object") return;
      if (msg.type === "send") {
        try {
          this.assertChannelAllowed(entry.id, msg.channel);
          onSend?.(entry.id, msg);
        } catch (e) {
          onLog?.(entry.id, "warn", sanitizeCliText(e.message));
        }
      }
    });
    child.on("exit", (code, signal) => {
      this.workers.delete(entry.id);
      onExit?.(entry.id, { code, signal });
    });
    child.on("error", (err) => {
      this.workers.delete(entry.id);
      onLog?.(entry.id, "error", sanitizeCliText(err.message));
    });

    this.workers.set(entry.id, { child, sha256: entry.sha256, startedAt: Date.now() });
    return { id: entry.id, started: true, dataDir };
  }

  dispatchToWorker(pluginId, packet) {
    const w = this.workers.get(pluginId);
    if (!w || !w.child.connected) return false;
    try {
      w.child.send({ type: "rx", packet });
      return true;
    } catch {
      return false;
    }
  }

  stopWorker(pluginId) {
    const w = this.workers.get(pluginId);
    if (!w) return false;
    this.workers.delete(pluginId);
    try {
      w.child.kill("SIGTERM");
    } catch {}
    return true;
  }

  stopAll() {
    for (const id of [...this.workers.keys()]) {
      this.stopWorker(id);
    }
  }
}
