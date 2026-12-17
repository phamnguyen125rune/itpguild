import fs from "node:fs";
import path from "node:path";
import { CoreError, guardSync, sanitizeCliText } from "./errors.mjs";

const MAX_BOARD_BYTES = 256 * 1024;
const MAX_NET_BOARD_CHARS = 120 * 1024;
const MAX_ASSET_BYTES = 32 * 1024 * 1024;
const WIN_RESERVED_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

const ASSET_MIME = new Map([
  [".png", { mime: "image/png", kind: "image" }],
  [".jpg", { mime: "image/jpeg", kind: "image" }],
  [".jpeg", { mime: "image/jpeg", kind: "image" }],
  [".webp", { mime: "image/webp", kind: "image" }],
  [".gif", { mime: "image/gif", kind: "image" }],
  [".mp3", { mime: "audio/mpeg", kind: "audio" }],
  [".ogg", { mime: "audio/ogg", kind: "audio" }],
  [".wav", { mime: "audio/wav", kind: "audio" }],
  [".m4a", { mime: "audio/mp4", kind: "audio" }],
]);

export const DEFAULT_BOARD_MD = "# Bảng cá nhân\n\nViết ghi chú công khai (dạng Word) của bạn tại đây...\n";

export function sanitizeMultilineText(input, maxLen = MAX_BOARD_BYTES) {
  return String(input ?? "")
    .replace(/\r\n?/g, "\n")
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\x80-\x9f]/g, "")
    .slice(0, maxLen);
}

function defaultProfileObj() {
  return {
    bio: "",
    statusText: "",
    background: "",
    music: "",
    updatedAt: null,
  };
}

function normalizeAssetName(name) {
  if (typeof name !== "string") return "";
  const clean = name.trim();
  if (!clean) return "";
  if (clean !== path.basename(clean) || clean.includes("..") || clean.includes("/") || clean.includes("\\")) {
    throw new CoreError("E_FILE_POLICY", `Tên asset không hợp lệ: ${clean}`);
  }
  if (WIN_RESERVED_RE.test(clean)) {
    throw new CoreError("E_FILE_POLICY", `Tên asset trùng từ khóa hệ thống: ${clean}`);
  }
  const ext = path.extname(clean).toLowerCase();
  if (!ASSET_MIME.has(ext)) {
    throw new CoreError("E_FILE_POLICY", `Chỉ cho phép ảnh/nhạc trong personal/assets/ (${ext || "no ext"})`);
  }
  return clean;
}

/**
 * Kho cá nhân plaintext tự phục sinh (`personal/`):
 * Chạy độc lập hoàn toàn với TrustNode / MessageJournal / cache.dat.
 * Xóa từng file hoặc xóa cả thư mục sẽ tự phục hồi khung mặc định ở lần truy cập kế tiếp.
 */
export class PersonalSpace {
  constructor({ baseDir = "./personal" } = {}) {
    this.baseDir = path.resolve(baseDir);
    this.profilePath = path.join(this.baseDir, "profile.json");
    this.boardPath = path.join(this.baseDir, "board.md");
    this.assetsDir = path.join(this.baseDir, "assets");
  }

  ensureReady() {
    if (!fs.existsSync(this.baseDir)) {
      fs.mkdirSync(this.baseDir, { recursive: true });
    }
    if (!fs.existsSync(this.assetsDir)) {
      fs.mkdirSync(this.assetsDir, { recursive: true });
    }
    if (!fs.existsSync(this.profilePath)) {
      fs.writeFileSync(this.profilePath, JSON.stringify(defaultProfileObj(), null, 2), "utf8");
    } else {
      const parsed = guardSync("E_CONFIG_CORRUPT", () => JSON.parse(fs.readFileSync(this.profilePath, "utf8")));
      if (!parsed.ok || !parsed.value || typeof parsed.value !== "object" || Array.isArray(parsed.value)) {
        fs.writeFileSync(this.profilePath, JSON.stringify(defaultProfileObj(), null, 2), "utf8");
      }
    }
    if (!fs.existsSync(this.boardPath)) {
      fs.writeFileSync(this.boardPath, DEFAULT_BOARD_MD, "utf8");
    }
  }

  listAssets() {
    this.ensureReady();
    const out = [];
    const entries = guardSync("E_SOCKET_IO", () => fs.readdirSync(this.assetsDir, { withFileTypes: true }));
    if (!entries.ok) return out;
    for (const ent of entries.value) {
      if (!ent.isFile() || ent.isSymbolicLink() || ent.name.startsWith(".")) continue;
      const ext = path.extname(ent.name).toLowerCase();
      const meta = ASSET_MIME.get(ext);
      if (!meta || WIN_RESERVED_RE.test(ent.name)) continue;
      const abs = path.join(this.assetsDir, ent.name);
      const st = guardSync("E_SOCKET_IO", () => fs.lstatSync(abs));
      if (!st.ok || st.value.isSymbolicLink() || st.value.size > MAX_ASSET_BYTES) continue;
      out.push({ name: ent.name, kind: meta.kind, mime: meta.mime, size: st.value.size });
    }
    out.sort((a, b) => a.name.localeCompare(b.name));
    return out;
  }

  resolveAssetFile(name) {
    this.ensureReady();
    const safeName = normalizeAssetName(name);
    if (!safeName) return null;
    const abs = path.resolve(this.assetsDir, safeName);
    const rel = path.relative(this.assetsDir, abs);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel) || !fs.existsSync(abs)) return null;
    const st = fs.lstatSync(abs);
    if (!st.isFile() || st.isSymbolicLink() || st.size > MAX_ASSET_BYTES) return null;
    const meta = ASSET_MIME.get(path.extname(safeName).toLowerCase());
    if (!meta) return null;
    return { absPath: abs, name: safeName, mime: meta.mime, kind: meta.kind, size: st.size };
  }

  getSpace() {
    this.ensureReady();
    const rawProfile = guardSync("E_CONFIG_CORRUPT", () => JSON.parse(fs.readFileSync(this.profilePath, "utf8")));
    const p = rawProfile.ok && rawProfile.value && typeof rawProfile.value === "object" ? rawProfile.value : defaultProfileObj();
    const rawBoard = guardSync("E_CONFIG_CORRUPT", () => fs.readFileSync(this.boardPath, "utf8"));
    const boardMd = rawBoard.ok ? sanitizeMultilineText(rawBoard.value, MAX_BOARD_BYTES) : DEFAULT_BOARD_MD;

    const cleanAssetChoice = (val) => {
      const s = sanitizeCliText(val || "").trim();
      if (!s) return "";
      const check = guardSync("E_FILE_POLICY", () => this.resolveAssetFile(s));
      return check.ok && check.value ? check.value.name : "";
    };

    return {
      baseDir: this.baseDir,
      profile: {
        bio: sanitizeMultilineText(p.bio || "", 1000),
        statusText: sanitizeCliText(p.statusText || "").slice(0, 160),
        background: cleanAssetChoice(p.background),
        music: cleanAssetChoice(p.music),
        updatedAt: typeof p.updatedAt === "string" ? sanitizeCliText(p.updatedAt) : null,
      },
      boardMd,
      assets: this.listAssets(),
    };
  }

  updateSpace(patch = {}) {
    const cur = this.getSpace();
    const nextProfile = { ...cur.profile };
    if (patch.displayName !== undefined) nextProfile.displayName = sanitizeCliText(patch.displayName).slice(0, 48);
    if (patch.bio !== undefined) nextProfile.bio = sanitizeMultilineText(patch.bio, 1000);
    if (patch.statusText !== undefined) nextProfile.statusText = sanitizeCliText(patch.statusText).slice(0, 160);
    if (patch.background !== undefined) nextProfile.background = normalizeAssetName(patch.background);
    if (patch.music !== undefined) nextProfile.music = normalizeAssetName(patch.music);
    nextProfile.updatedAt = new Date().toISOString();

    fs.writeFileSync(this.profilePath, JSON.stringify(nextProfile, null, 2), "utf8");
    if (typeof patch.boardMd === "string") {
      fs.writeFileSync(this.boardPath, sanitizeMultilineText(patch.boardMd, MAX_BOARD_BYTES), "utf8");
    }
    return this.getSpace();
  }

  /**
   * Làm rỗng 1 chạm (0 xác nhận) và tự phục sinh ngay khung mặc định.
   * Chỉ xóa phần dữ liệu cá nhân (profile/board/assets), không đụng tới journal/ hay vault bí mật.
   */
  clearSpace(scope = "all") {
    if (scope === "board" || scope === "all") {
      guardSync("E_SOCKET_IO", () => fs.rmSync(this.boardPath, { force: true }));
    }
    if (scope === "profile" || scope === "all") {
      guardSync("E_SOCKET_IO", () => fs.rmSync(this.profilePath, { force: true }));
    }
    if (scope === "assets" || scope === "all") {
      guardSync("E_SOCKET_IO", () => fs.rmSync(this.assetsDir, { recursive: true, force: true }));
    }
    this.ensureReady();
    return this.getSpace();
  }

  exportPublicSnapshot() {
    const space = this.getSpace();
    return {
      bio: space.profile.bio,
      statusText: space.profile.statusText,
      boardMd: space.boardMd.slice(0, MAX_NET_BOARD_CHARS),
      updatedAt: space.profile.updatedAt,
    };
  }
}
