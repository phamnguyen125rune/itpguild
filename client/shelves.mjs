import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { assertValidEntityId } from "./crypto.mjs";
import { CoreError, guardSync, sanitizeCliText } from "./errors.mjs";

const MIB = 1024 * 1024;
const GIB = 1024 * 1024 * 1024;
const PUBLIC_HARD_CAP = 50 * MIB;
const WIN_RESERVED_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

const STARTER_FILES = [
  {
    name: "01-Bat-Dau-Nhanh.txt",
    content: [
      "CHAO MUNG TOI KHO LUU TRU ITP!",
      "=================================",
      "",
      "Cau truc 3 kho chia se cua ban (trong thu muc storage/):",
      "1. public-admin/ : Kho Chung Cong Dong (gioi han <= 50 MB, chua tai lieu Admin).",
      "2. groups/<nhom>/: Kho Nhom ngang hang (thanh vien chung nhom tu dong tin cay cheo).",
      "3. peers/<ban>/  : Kho 1-1 rieng cho tung nguoi ban chi dinh (mac dinh can Tin cay).",
      "",
      "Meo su dung:",
      "- Keo tha file truc tiep tu Windows Explorer vao khung kho de dua len nhanh.",
      "- Bam '+ Thu muc moi' de sap xep file gon gang theo du an.",
      "- Chuyen qua 'Kho cua ban be' de xem & keo file ve downloads/ qua TLS 1.3.",
      "",
    ].join("\r\n"),
  },
  {
    name: "02-Meo-Ket-Noi-LAN.txt",
    content: [
      "MEO KET NOI & CHIA SE NHANH TRONG LAN",
      "=====================================",
      "- Cung Wi-Fi: he thong tu quet moi 8 giay va tu ket noi voi ban dang mo may.",
      "- Thu 2 ban tren cung 1 may / Wi-Fi chan broadcast: dung '+ Noi' nhap IP:Port.",
      "- Kho Nhom khong can /trust thu cong; Kho 1-1 giup tach rieng tai lieu mat 1-1.",
      "",
    ].join("\r\n"),
  },
];

function assertSafeSingleSegment(name, allowDots = false) {
  const s = String(name ?? "").trim();
  if (!s || s === "." || s === ".." || s.includes("/") || s.includes("\\") || s.includes("\0")) {
    throw new CoreError("E_FILE_POLICY", `Tên tệp/thư mục không hợp lệ: ${sanitizeCliText(name)}`);
  }
  if (!allowDots && s.startsWith(".")) {
    throw new CoreError("E_FILE_POLICY", `Không được dùng tên ẩn bắt đầu bằng '.': ${sanitizeCliText(s)}`);
  }
  if (s.endsWith(".part")) {
    throw new CoreError("E_FILE_POLICY", `Tên tệp không được kết thúc bằng '.part': ${sanitizeCliText(s)}`);
  }
  if (WIN_RESERVED_RE.test(s) || /[<>:"|?*]/.test(s)) {
    throw new CoreError("E_FILE_POLICY", `Tên chứa ký tự hoặc từ khóa cấm trên Windows: ${sanitizeCliText(s)}`);
  }
  return s;
}

function splitCleanRelPath(relPath) {
  const raw = String(relPath ?? "").replace(/\\/g, "/").trim();
  if (!raw || raw === "/") return [];
  const parts = raw.split("/").filter((x) => x.length > 0);
  if (parts.length > 16) {
    throw new CoreError("E_FILE_POLICY", "Đường dẫn thư mục lồng quá sâu (> 16 cấp)");
  }
  return parts.map((seg) => assertSafeSingleSegment(seg));
}

function assertNoSymlinkAlongPath(rootDir, segments) {
  let cur = rootDir;
  if (fs.existsSync(cur) && fs.lstatSync(cur).isSymbolicLink()) {
    throw new CoreError("E_FILE_POLICY", "Phát hiện symlink không an toàn ở thư mục gốc kho");
  }
  for (const seg of segments) {
    cur = path.join(cur, seg);
    if (!fs.existsSync(cur)) break;
    if (fs.lstatSync(cur).isSymbolicLink()) {
      throw new CoreError("E_FILE_POLICY", `Từ chối đi qua symlink: ${seg}`);
    }
  }
}

function measureDirBytes(dirPath) {
  if (!fs.existsSync(dirPath)) return 0;
  let total = 0;
  const entries = guardSync("E_SOCKET_IO", () => fs.readdirSync(dirPath, { withFileTypes: true }));
  if (!entries.ok) return 0;
  for (const ent of entries.value) {
    if (ent.isSymbolicLink() || ent.name.startsWith(".") || ent.name.endsWith(".part")) continue;
    const abs = path.join(dirPath, ent.name);
    const st = guardSync("E_SOCKET_IO", () => fs.lstatSync(abs));
    if (!st.ok || st.value.isSymbolicLink()) continue;
    if (st.value.isDirectory()) total += measureDirBytes(abs);
    else if (st.value.isFile()) total += st.value.size;
  }
  return total;
}

/**
 * Hệ thống 3 Kho Lưu Trữ Chia Sẻ (`storage/`):
 * - `storage/public-admin/` : Kho Chung Cộng Đồng (<= 50 MB, tự sinh file hướng dẫn mặc định ban đầu)
 * - `storage/groups/<gid>/` : Kho Nhóm ngang hàng (tự tin cậy chéo giữa thành viên chung nhóm)
 * - `storage/peers/<pid>/`  : Thư mục con cho từng Kho 1-1 (chỉ mở cho đúng đối phương được chỉ định)
 */
export class ShareShelves {
  constructor({ baseDir = "./storage", config = {}, allowPublicWrite = false } = {}) {
    this.baseDir = path.resolve(baseDir);
    this.publicRoot = path.join(this.baseDir, "public-admin");
    this.groupsRoot = path.join(this.baseDir, "groups");
    this.peersRoot = path.join(this.baseDir, "peers");
    this.rulesPath = path.join(this.baseDir, ".shelves-rules.json");
    this.allowPublicWrite = Boolean(allowPublicWrite);
    this.reservations = new Map(); // shelfKey -> active reserved bytes
    this.config = this._normalizeConfig(config);
  }

  _normalizeConfig(cfg = {}) {
    const pos = (v, fb, min, max) => (Number.isInteger(v) && v >= min && v <= max ? v : fb);
    return {
      publicMaxBytes: pos(cfg.publicMaxBytes, PUBLIC_HARD_CAP, 64 * 1024, PUBLIC_HARD_CAP),
      groupMaxBytes: pos(cfg.groupMaxBytes, 2 * GIB, 1 * MIB, 10 * GIB),
      peerMaxBytes: pos(cfg.peerMaxBytes, 2 * GIB, 1 * MIB, 10 * GIB),
      peerRequireTrust: typeof cfg.peerRequireTrust === "boolean" ? cfg.peerRequireTrust : true,
    };
  }

  updateConfig(patch = {}) {
    this.config = this._normalizeConfig({ ...this.config, ...patch });
    return { ...this.config };
  }

  _loadRules() {
    if (!fs.existsSync(this.rulesPath)) return { groupRules: {}, peerRules: {} };
    const res = guardSync("E_CONFIG_CORRUPT", () => JSON.parse(fs.readFileSync(this.rulesPath, "utf8")));
    if (!res.ok || !res.value || typeof res.value !== "object") return { groupRules: {}, peerRules: {} };
    return {
      groupRules: res.value.groupRules && typeof res.value.groupRules === "object" ? res.value.groupRules : {},
      peerRules: res.value.peerRules && typeof res.value.peerRules === "object" ? res.value.peerRules : {},
    };
  }

  _saveRules(rules) {
    fs.mkdirSync(this.baseDir, { recursive: true });
    fs.writeFileSync(this.rulesPath, JSON.stringify(rules, null, 2), "utf8");
  }

  ensureReady({ groupIds = [], peerIds = [] } = {}) {
    const publicExisted = fs.existsSync(this.publicRoot);
    fs.mkdirSync(this.baseDir, { recursive: true });
    fs.mkdirSync(this.publicRoot, { recursive: true });
    fs.mkdirSync(this.groupsRoot, { recursive: true });
    fs.mkdirSync(this.peersRoot, { recursive: true });

    if (!publicExisted) {
      for (const f of STARTER_FILES) {
        const dest = path.join(this.publicRoot, f.name);
        if (!fs.existsSync(dest)) fs.writeFileSync(dest, f.content, "utf8");
      }
    }

    for (const gid of groupIds) {
      if (guardSync("E_FILE_POLICY", () => assertValidEntityId(gid, "groupId")).ok) {
        fs.mkdirSync(path.join(this.groupsRoot, gid), { recursive: true });
      }
    }
    for (const pid of peerIds) {
      if (guardSync("E_FILE_POLICY", () => assertValidEntityId(pid, "peerId")).ok) {
        fs.mkdirSync(path.join(this.peersRoot, pid), { recursive: true });
      }
    }
  }

  _shelfKey(shelfType, shelfId) {
    if (shelfType === "public") return "public:admin";
    if (shelfType === "group") return `group:${assertValidEntityId(shelfId, "groupId")}`;
    if (shelfType === "peer") return `peer:${assertValidEntityId(shelfId, "peerId")}`;
    throw new CoreError("E_FILE_POLICY", `Loại kho không hợp lệ: ${sanitizeCliText(shelfType)}`);
  }

  _shelfRoot(shelfType, shelfId) {
    if (shelfType === "public") return this.publicRoot;
    if (shelfType === "group") return path.join(this.groupsRoot, assertValidEntityId(shelfId, "groupId"));
    if (shelfType === "peer") return path.join(this.peersRoot, assertValidEntityId(shelfId, "peerId"));
    throw new CoreError("E_FILE_POLICY", `Loại kho không hợp lệ: ${sanitizeCliText(shelfType)}`);
  }

  _resolveTarget(shelfType, shelfId, relPath = "") {
    const root = this._shelfRoot(shelfType, shelfId);
    const segments = splitCleanRelPath(relPath);
    assertNoSymlinkAlongPath(root, segments);
    const abs = path.resolve(root, ...segments);
    const rel = path.relative(root, abs);
    if (rel.startsWith("..") || path.isAbsolute(rel)) {
      throw new CoreError("E_FILE_POLICY", "Đường dẫn thoát khỏi phạm vi kho");
    }
    return { root, segments, abs, cleanRel: segments.join("/") };
  }

  getShelfLimit(shelfType, shelfId) {
    if (shelfType === "public") return Math.min(this.config.publicMaxBytes, PUBLIC_HARD_CAP);
    const rules = this._loadRules();
    if (shelfType === "group") {
      const custom = rules.groupRules[shelfId]?.limitBytes;
      return Number.isInteger(custom) && custom >= 1 * MIB
        ? Math.min(custom, this.config.groupMaxBytes)
        : this.config.groupMaxBytes;
    }
    if (shelfType === "peer") {
      const custom = rules.peerRules[shelfId]?.limitBytes;
      return Number.isInteger(custom) && custom >= 1 * MIB
        ? Math.min(custom, this.config.peerMaxBytes)
        : this.config.peerMaxBytes;
    }
    throw new CoreError("E_FILE_POLICY", `Loại kho không hợp lệ: ${shelfType}`);
  }

  getShelfUsage(shelfType, shelfId) {
    const root = this._shelfRoot(shelfType, shelfId);
    const key = this._shelfKey(shelfType, shelfId);
    const usedBytes = measureDirBytes(root);
    const reservedBytes = this.reservations.get(key) || 0;
    const limitBytes = this.getShelfLimit(shelfType, shelfId);
    return { usedBytes, reservedBytes, limitBytes };
  }

  setShelfRule(shelfType, shelfId, { enabled, requireTrust, limitBytes } = {}) {
    const rules = this._loadRules();
    if (shelfType === "peer") {
      const pid = assertValidEntityId(shelfId, "peerId");
      fs.mkdirSync(path.join(this.peersRoot, pid), { recursive: true });
      const cur = rules.peerRules[pid] || {};
      rules.peerRules[pid] = {
        enabled: typeof enabled === "boolean" ? enabled : (cur.enabled ?? true),
        requireTrust: typeof requireTrust === "boolean" ? requireTrust : (cur.requireTrust ?? this.config.peerRequireTrust),
        limitBytes: Number.isInteger(limitBytes) && limitBytes >= 1 * MIB
          ? Math.min(limitBytes, this.config.peerMaxBytes)
          : cur.limitBytes,
      };
      this._saveRules(rules);
      return rules.peerRules[pid];
    }
    if (shelfType === "group") {
      const gid = assertValidEntityId(shelfId, "groupId");
      fs.mkdirSync(path.join(this.groupsRoot, gid), { recursive: true });
      const cur = rules.groupRules[gid] || {};
      rules.groupRules[gid] = {
        limitBytes: Number.isInteger(limitBytes) && limitBytes >= 1 * MIB
          ? Math.min(limitBytes, this.config.groupMaxBytes)
          : cur.limitBytes,
      };
      this._saveRules(rules);
      return rules.groupRules[gid];
    }
    throw new CoreError("E_FILE_POLICY", "Kho Chung Cộng Đồng luôn khóa theo trần <= 50 MB của Admin");
  }

  listOverview({ groups = {}, peers = [] } = {}) {
    const groupIds = Object.keys(groups);
    this.ensureReady({ groupIds });
    const rules = this._loadRules();

    const groupList = groupIds
      .sort((a, b) => a.localeCompare(b))
      .map((gid) => {
        const g = groups[gid];
        const usage = this.getShelfUsage("group", gid);
        return {
          shelfType: "group",
          shelfId: gid,
          title: sanitizeCliText(g.name || gid),
          memberIds: g.memberIds || [],
          ...usage,
        };
      });

    const peerIdsSet = new Set();
    if (fs.existsSync(this.peersRoot)) {
      for (const ent of fs.readdirSync(this.peersRoot, { withFileTypes: true })) {
        if (ent.isDirectory() && !ent.isSymbolicLink() && guardSync("E_FILE_POLICY", () => assertValidEntityId(ent.name, "peerId")).ok) {
          peerIdsSet.add(ent.name);
        }
      }
    }
    for (const pid of Object.keys(rules.peerRules)) peerIdsSet.add(pid);

    const peerMap = new Map(peers.map((p) => [p.id, p]));
    const peerList = [...peerIdsSet]
      .sort((a, b) => a.localeCompare(b))
      .map((pid) => {
        const r = rules.peerRules[pid] || {};
        const meta = peerMap.get(pid);
        const usage = this.getShelfUsage("peer", pid);
        return {
          shelfType: "peer",
          shelfId: pid,
          title: pid,
          enabled: r.enabled !== false,
          requireTrust: typeof r.requireTrust === "boolean" ? r.requireTrust : this.config.peerRequireTrust,
          isKnownPeer: Boolean(meta?.isKnownPeer),
          online: Boolean(meta?.online),
          ...usage,
        };
      });

    return {
      baseDir: this.baseDir,
      config: { ...this.config },
      publicAdmin: {
        shelfType: "public",
        shelfId: "public",
        title: "Kho Chung Cộng Đồng (Admin)",
        readonly: !this.allowPublicWrite,
        ...this.getShelfUsage("public", "public"),
      },
      groups: groupList,
      peers: peerList,
    };
  }

  listEntries(shelfType, shelfId, subpath = "") {
    this.ensureReady();
    const { root, abs, cleanRel } = this._resolveTarget(shelfType, shelfId, subpath);
    if (!fs.existsSync(root)) {
      fs.mkdirSync(root, { recursive: true });
    }
    if (!fs.existsSync(abs) || !fs.lstatSync(abs).isDirectory()) {
      throw new CoreError("E_FILE_POLICY", "Thư mục trong kho không tồn tại");
    }

    const items = [];
    for (const ent of fs.readdirSync(abs, { withFileTypes: true })) {
      if (ent.isSymbolicLink() || ent.name.startsWith(".") || ent.name.endsWith(".part")) continue;
      const full = path.join(abs, ent.name);
      const st = guardSync("E_SOCKET_IO", () => fs.lstatSync(full));
      if (!st.ok || st.value.isSymbolicLink()) continue;
      const kind = st.value.isDirectory() ? "dir" : st.value.isFile() ? "file" : null;
      if (!kind) continue;
      items.push({
        name: ent.name,
        kind,
        size: kind === "file" ? st.value.size : 0,
        mtime: st.value.mtime.toISOString(),
        relPath: cleanRel ? `${cleanRel}/${ent.name}` : ent.name,
      });
    }
    items.sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === "dir" ? -1 : 1));

    return {
      shelfType,
      shelfId,
      subpath: cleanRel,
      usage: this.getShelfUsage(shelfType, shelfId),
      items,
    };
  }

  _assertWritableShelf(shelfType) {
    if (shelfType === "public" && !this.allowPublicWrite) {
      throw new CoreError("E_FILE_POLICY", "Kho Chung Cộng Đồng chỉ dành cho Admin xuất bản (<= 50 MB). Hãy dùng Kho Nhóm hoặc Kho 1-1 để chia sẻ file của bạn.");
    }
  }

  createFolder(shelfType, shelfId, subpath, folderName) {
    this._assertWritableShelf(shelfType);
    this.ensureReady();
    const cleanName = assertSafeSingleSegment(folderName);
    const parent = this._resolveTarget(shelfType, shelfId, subpath);
    fs.mkdirSync(parent.root, { recursive: true });
    const dest = path.join(parent.abs, cleanName);
    if (fs.existsSync(dest)) {
      throw new CoreError("E_FILE_POLICY", `Thư mục hoặc tệp '${cleanName}' đã tồn tại`);
    }
    fs.mkdirSync(dest, { recursive: true });
    return { created: parent.cleanRel ? `${parent.cleanRel}/${cleanName}` : cleanName };
  }

  renameEntry(shelfType, shelfId, relPath, newName) {
    this._assertWritableShelf(shelfType);
    const cleanNew = assertSafeSingleSegment(newName);
    const target = this._resolveTarget(shelfType, shelfId, relPath);
    if (!target.cleanRel) throw new CoreError("E_FILE_POLICY", "Không được đổi tên gốc kho");
    if (!fs.existsSync(target.abs)) throw new CoreError("E_FILE_POLICY", "Không tìm thấy mục cần đổi tên");
    const dest = path.join(path.dirname(target.abs), cleanNew);
    if (fs.existsSync(dest)) throw new CoreError("E_FILE_POLICY", `'${cleanNew}' đã tồn tại`);
    fs.renameSync(target.abs, dest);
    return { renamedTo: cleanNew };
  }

  deleteEntry(shelfType, shelfId, relPath) {
    this._assertWritableShelf(shelfType);
    const target = this._resolveTarget(shelfType, shelfId, relPath);
    if (!target.cleanRel) throw new CoreError("E_FILE_POLICY", "Không được xóa thư mục gốc kho");
    if (!fs.existsSync(target.abs)) return { deleted: false };
    fs.rmSync(target.abs, { recursive: true, force: true });
    return { deleted: true, relPath: target.cleanRel };
  }

  resolveReadableFile(shelfType, shelfId, relPath) {
    const target = this._resolveTarget(shelfType, shelfId, relPath);
    if (!target.cleanRel || !fs.existsSync(target.abs)) {
      throw new CoreError("E_FILE_POLICY", "Không tìm thấy tệp trong kho");
    }
    const st = fs.lstatSync(target.abs);
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new CoreError("E_FILE_POLICY", "Chỉ cho phép tải tệp thường hợp lệ");
    }
    return { absPath: target.abs, name: path.basename(target.abs), size: st.size, relPath: target.cleanRel };
  }

  async receiveUploadStream(shelfType, shelfId, subpath, fileName, readableStream, { expectedSize = 0, overwrite = false } = {}) {
    this._assertWritableShelf(shelfType);
    this.ensureReady();
    const cleanFile = assertSafeSingleSegment(fileName);
    const parent = this._resolveTarget(shelfType, shelfId, subpath);
    fs.mkdirSync(parent.abs, { recursive: true });

    const destPath = path.join(parent.abs, cleanFile);
    if (!overwrite && fs.existsSync(destPath)) {
      throw new CoreError("E_FILE_POLICY", `Tệp '${cleanFile}' đã có trong thư mục này`);
    }

    const key = this._shelfKey(shelfType, shelfId);
    const usage = this.getShelfUsage(shelfType, shelfId);
    const reserve = Number.isInteger(expectedSize) && expectedSize > 0 ? expectedSize : 0;
    if (usage.usedBytes + usage.reservedBytes + reserve > usage.limitBytes) {
      throw new CoreError("E_FILE_QUOTA", `Kho đã vượt giới hạn (${usage.limitBytes} bytes). Hãy dọn bớt hoặc tăng hạn mức trong config.`);
    }

    this.reservations.set(key, usage.reservedBytes + reserve);
    const partPath = path.join(parent.abs, `.tmp.${crypto.randomUUID()}.part`);
    let written = 0;

    try {
      await new Promise((resolve, reject) => {
        const ws = fs.createWriteStream(partPath);
        let aborted = false;
        const fail = (err) => {
          if (aborted) return;
          aborted = true;
          readableStream.unpipe?.(ws);
          ws.destroy();
          reject(err);
        };
        readableStream.on("data", (chunk) => {
          written += chunk.length;
          const curUsed = measureDirBytes(parent.root);
          const otherReserved = Math.max(0, (this.reservations.get(key) || 0) - reserve);
          if (curUsed + otherReserved + written > usage.limitBytes) {
            fail(new CoreError("E_FILE_QUOTA", "Dung lượng tệp vượt quá hạn mức tiếp nhận của kho"));
          }
        });
        readableStream.on("error", (e) => fail(new CoreError("E_SOCKET_IO", e.message, e)));
        ws.on("error", (e) => fail(new CoreError("E_SOCKET_IO", e.message, e)));
        ws.on("finish", () => { if (!aborted) resolve(); });
        readableStream.pipe(ws);
      });

      if (!overwrite && fs.existsSync(destPath)) {
        throw new CoreError("E_FILE_POLICY", `Tệp '${cleanFile}' đã tồn tại`);
      }
      fs.renameSync(partPath, destPath);
      return {
        name: cleanFile,
        relPath: parent.cleanRel ? `${parent.cleanRel}/${cleanFile}` : cleanFile,
        size: written,
        usage: this.getShelfUsage(shelfType, shelfId),
      };
    } catch (err) {
      guardSync("E_SOCKET_IO", () => fs.rmSync(partPath, { force: true }));
      throw err;
    } finally {
      const rem = (this.reservations.get(key) || 0) - reserve;
      if (rem > 0) this.reservations.set(key, rem);
      else this.reservations.delete(key);
    }
  }

  async importLocalFile(shelfType, shelfId, subpath, srcPath, opts = {}) {
    const absSrc = path.resolve(String(srcPath || ""));
    if (!fs.existsSync(absSrc)) throw new CoreError("E_FILE_POLICY", "Không tìm thấy tệp nguồn");
    const st = fs.lstatSync(absSrc);
    if (st.isSymbolicLink() || !st.isFile()) throw new CoreError("E_FILE_POLICY", "Chỉ hỗ trợ thêm tệp thường");
    return this.receiveUploadStream(
      shelfType,
      shelfId,
      subpath,
      path.basename(absSrc),
      fs.createReadStream(absSrc),
      { expectedSize: st.size, overwrite: Boolean(opts.overwrite) }
    );
  }

  /**
   * Kiểm tra quyền của peer khi xin duyệt/kéo file từ kho của máy mình.
   */
  authorizeRemotePeer({ fromPeerId, isKnownPeer, groups = {}, shelfType, shelfId }) {
    if (shelfType === "public") {
      return { ok: true };
    }
    if (shelfType === "group") {
      const gid = assertValidEntityId(shelfId, "groupId");
      if (!groups[gid] || !groups[gid].memberIds?.includes(fromPeerId)) {
        return { ok: false, reason: `Bạn không thuộc nhóm '${gid}'` };
      }
      return { ok: true };
    }
    if (shelfType === "peer") {
      const pid = assertValidEntityId(shelfId, "peerId");
      if (pid !== fromPeerId) {
        return { ok: false, reason: "Kho 1-1 này không dành cho bạn" };
      }
      const rules = this._loadRules();
      const rule = rules.peerRules[pid] || {};
      if (rule.enabled === false) {
        return { ok: false, reason: `Chủ kho đang tạm tắt chia sẻ 1-1 cho '${pid}'` };
      }
      const needTrust = typeof rule.requireTrust === "boolean" ? rule.requireTrust : this.config.peerRequireTrust;
      if (needTrust && !isKnownPeer) {
        return { ok: false, reason: `Kho 1-1 yêu cầu đã đánh dấu Tin cậy lẫn nhau trước` };
      }
      return { ok: true };
    }
    return { ok: false, reason: "Loại kho không hợp lệ" };
  }

  listAuthorizedShelvesForPeer({ fromPeerId, isKnownPeer, groups = {} }) {
    this.ensureReady({ groupIds: Object.keys(groups) });
    const out = [];
    const pub = this.getShelfUsage("public", "public");
    out.push({ shelfType: "public", shelfId: "public", title: "Kho Chung Cộng Đồng", ...pub });

    for (const [gid, g] of Object.entries(groups)) {
      if (!g.memberIds?.includes(fromPeerId)) continue;
      out.push({ shelfType: "group", shelfId: gid, title: sanitizeCliText(g.name || gid), ...this.getShelfUsage("group", gid) });
    }

    const peerDir = path.join(this.peersRoot, fromPeerId);
    if (fs.existsSync(peerDir) && this.authorizeRemotePeer({ fromPeerId, isKnownPeer, groups, shelfType: "peer", shelfId: fromPeerId }).ok) {
      out.push({
        shelfType: "peer",
        shelfId: fromPeerId,
        title: `Kho riêng cho ${fromPeerId}`,
        ...this.getShelfUsage("peer", fromPeerId),
      });
    }
    return out;
  }
}
