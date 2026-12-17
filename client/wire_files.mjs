import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { BIN_KIND_FILE_CHUNK, CoreError } from "./errors.mjs";

export const FILE_CTRL_CHANNEL = "__itp_file";

const PROTECTED_ROOT_DIRS = new Set([
  "client",
  "admin",
  "profiles",
  "ui",
  "ui_alt",
  "ui_core",
  "ui_shared",
  "backup-custom-l2",
  ".git",
  "node_modules",
]);
const MAX_OFFER_ENTRIES = 1000;
const WIN_RESERVED_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

function boundedMapSet(map, key, val, max = MAX_OFFER_ENTRIES) {
  if (map.size >= max && !map.has(key)) map.delete(map.keys().next().value);
  map.set(key, val);
}

export function sanitizeSafeFilename(rawName) {
  const base = path.basename(String(rawName || "").trim())
    .replace(/[\x00-\x1f\x7f<>:"/\\|?*]/g, "")
    .trim();
  if (!base || base === "." || base === ".." || base.startsWith(".itp-")) {
    throw new CoreError("E_FILE_POLICY", `Tên file không hợp lệ: '${rawName}'`);
  }
  if (WIN_RESERVED_RE.test(base)) {
    throw new CoreError("E_FILE_POLICY", `Tên file trùng tên thiết bị hệ thống: '${base}'`);
  }
  return base;
}

export function resolveJailedDir(projectRoot, targetDir, allowOutside = false, protectedExtras = []) {
  const rootAbs = path.resolve(projectRoot || ".");
  const targetAbs = path.resolve(rootAbs, targetDir);
  if (!allowOutside) {
    const rel = path.relative(rootAbs, targetAbs);
    if (!rel || rel === "." || rel.startsWith("..") || path.isAbsolute(rel)) {
      throw new CoreError("E_FILE_POLICY", `Đường dẫn '${targetDir}' thoát ra ngoài thư mục dự án`);
    }
    const firstSeg = rel.split(path.sep)[0];
    if (PROTECTED_ROOT_DIRS.has(firstSeg) || protectedExtras.includes(firstSeg)) {
      throw new CoreError("E_FILE_POLICY", `Không được ghi vào vùng hệ thống '${firstSeg}'`);
    }
  }
  return { rootAbs, targetAbs };
}

export function ensureJailedDir(projectRoot, targetDir, allowOutside = false, protectedExtras = []) {
  const { rootAbs, targetAbs } = resolveJailedDir(projectRoot, targetDir, allowOutside, protectedExtras);
  fs.mkdirSync(targetAbs, { recursive: true });
  if (!allowOutside) {
    const realRoot = fs.realpathSync(rootAbs);
    const realTarget = fs.realpathSync(targetAbs);
    const rel = path.relative(realRoot, realTarget);
    if (!rel || rel === "." || rel.startsWith("..") || path.isAbsolute(rel)) {
      throw new CoreError("E_FILE_POLICY", "Phát hiện symlink/junction thoát khỏi thư mục dự án");
    }
  }
  return targetAbs;
}

export function measureRegularDirBytes(dirPath) {
  if (!fs.existsSync(dirPath)) return 0;
  let total = 0;
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    const p = path.join(dirPath, entry.name);
    const st = fs.lstatSync(p);
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) total += measureRegularDirBytes(p);
    else if (st.isFile()) total += st.size;
  }
  return total;
}

function hashFileStream(absPath) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash("sha256");
    const rs = fs.createReadStream(absPath);
    rs.on("data", (c) => h.update(c));
    rs.on("end", () => resolve(h.digest("hex")));
    rs.on("error", reject);
  });
}

function uniqueFilePath(dir, safeName, allowOverwrite) {
  const ext = path.extname(safeName);
  const stem = safeName.slice(0, safeName.length - ext.length);
  let candidate = path.join(dir, safeName);
  if (allowOverwrite || !fs.existsSync(candidate)) return candidate;
  for (let i = 1; i < 10000; i++) {
    candidate = path.join(dir, `${stem} (${i})${ext}`);
    if (!fs.existsSync(candidate)) return candidate;
  }
  throw new CoreError("E_FILE_POLICY", "Quá nhiều file trùng tên");
}

function assertLocalRegularFile(filePath) {
  const abs = path.resolve(filePath);
  if (!fs.existsSync(abs)) throw new CoreError("E_FILE_POLICY", `Không tìm thấy file: ${filePath}`);
  const st = fs.lstatSync(abs);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new CoreError("E_FILE_POLICY", "Chỉ được phép chia sẻ/gửi file thông thường");
  }
  return { abs, size: st.size, name: sanitizeSafeFilename(path.basename(abs)) };
}

/**
 * Sợi dây 2 (FileWire): Chia sẻ kiểu Offer -> Pull (+ Drop-box giới hạn),
 * khóa trong thư mục dữ liệu thuộc dự án, đặt chỗ hạn mức 10 GB và kiểm tra SHA-256 nguyên tử.
 */
export class FileWire {
  constructor(node, commandWire) {
    this.node = node;
    this.cmdWire = commandWire;
    this.myOffers = new Map();       // offerId -> offer record
    this.remoteOffers = new Map();   // `${from}:${offerId}` -> offer
    this.incoming = new Map();       // transferIdHex -> active receive transfer
    this.outgoingCancels = new Set();
    this.dropBoxWaiters = new Map(); // transferIdHex -> { resolve, reject }
    this.reservations = new Map();   // transferIdHex -> { size, isDropBox }
    this._attached = false;
  }

  attach() {
    if (this._attached) return this;
    this._attached = true;
    this.cmdWire.attach();

    this.cmdWire.on(FILE_CTRL_CHANNEL, (ev) => this._onControl(ev), { internal: true });
    this.node.on("data:binary", (ev) => {
      if (ev.kind === BIN_KIND_FILE_CHUNK) this._onChunk(ev);
    });
    this.node.on("peer:offline", ({ id }) => this._abortTransfersForPeer(id));
    return this;
  }

  _sendCtrl(targetOrGroup, payload, scope = "1-1") {
    return this.cmdWire.send(targetOrGroup, FILE_CTRL_CHANNEL, payload, { scope, lane: "fast", internal: true });
  }

  _projectRoot() {
    return path.resolve(this.node.prefs.files.projectRoot || ".");
  }

  _stagingRootSeg() {
    const pRel = path.relative(this._projectRoot(), path.resolve(this._projectRoot(), this.node.prefs.plugins.stagingDir));
    return pRel.split(path.sep)[0];
  }

  _saveDir(overrideDir = null, isDropBox = false) {
    const f = this.node.prefs.files;
    const stagingSeg = this._stagingRootSeg();
    const base = ensureJailedDir(this._projectRoot(), overrideDir || f.saveDir, f.allowOutsideProject, [stagingSeg]);
    if (!isDropBox) return base;
    return ensureJailedDir(this._projectRoot(), path.join(f.saveDir, f.dropBoxSubdir), f.allowOutsideProject, [stagingSeg]);
  }

  getDiskUsage() {
    const f = this.node.prefs.files;
    const saveDir = resolveJailedDir(this._projectRoot(), f.saveDir, f.allowOutsideProject).targetAbs;
    const dropDir = resolveJailedDir(this._projectRoot(), path.join(f.saveDir, f.dropBoxSubdir), f.allowOutsideProject).targetAbs;
    let reservedTotal = 0;
    let reservedDrop = 0;
    let reservedStaging = 0;
    for (const r of this.reservations.values()) {
      if (r.zone === "staging") {
        reservedStaging += r.size;
      } else {
        reservedTotal += r.size;
        if (r.zone === "dropbox") reservedDrop += r.size;
      }
    }
    return {
      saveDir,
      usedBytes: measureRegularDirBytes(saveDir),
      reservedBytes: reservedTotal,
      maxDirBytes: f.maxDirBytes,
      dropBoxUsedBytes: measureRegularDirBytes(dropDir),
      dropBoxReservedBytes: reservedDrop,
      dropBoxMaxDirBytes: f.dropBoxMaxDirBytes,
      stagingReservedBytes: reservedStaging,
    };
  }

  clearDownloads({ onlyDropBox = false } = {}) {
    const dir = this._saveDir(null, onlyDropBox);
    let removed = 0;
    for (const entry of fs.readdirSync(dir)) {
      if (entry.startsWith(".itp-") && entry.endsWith(".part")) {
        const activeId = entry.slice(5, -5);
        if (this.incoming.has(activeId)) continue; // Keep active transfers, sweep orphan crash leftovers
      }
      fs.rmSync(path.join(dir, entry), { recursive: true, force: true });
      removed += 1;
    }
    return { dir, removed };
  }

  _reserveQuota(transferIdHex, size, isDropBox) {
    const f = this.node.prefs.files;
    if (!Number.isInteger(size) || size < 0) throw new CoreError("E_FILE_POLICY", "Kích thước file không hợp lệ");
    if (size > f.maxFileBytes) {
      throw new CoreError("E_FILE_QUOTA", `File vượt ngưỡng maxFileBytes (${size} > ${f.maxFileBytes})`);
    }
    if (isDropBox) {
      if (!f.dropBoxEnabled) throw new CoreError("E_FILE_POLICY", "Không cho phép đẩy file trực tiếp (Drop-box đang tắt)");
      if (size > f.dropBoxMaxFileBytes) {
        throw new CoreError("E_FILE_QUOTA", `File đẩy vào vượt ngưỡng Drop-box (${size} > ${f.dropBoxMaxFileBytes})`);
      }
    }
    const usage = this.getDiskUsage();
    if (usage.usedBytes + usage.reservedBytes + size > f.maxDirBytes) {
      const err = new CoreError("E_FILE_QUOTA", `Thư mục tải về vượt quá trần ${f.maxDirBytes} bytes; cần dọn bớt trước khi tải thêm`);
      this.node.emit("file:quota_exceeded", usage);
      throw err;
    }
    if (isDropBox && usage.dropBoxUsedBytes + usage.dropBoxReservedBytes + size > f.dropBoxMaxDirBytes) {
      throw new CoreError("E_FILE_QUOTA", `Drop-box vượt quá trần ${f.dropBoxMaxDirBytes} bytes`);
    }
    this.reservations.set(transferIdHex, { size, zone: isDropBox ? "dropbox" : "downloads" });
  }

  _beginIncoming({ transferIdHex, peerId, name, size, sha256, kind = "file", isDropBox = false, destDirOverride = null }) {
    const f = this.node.prefs.files;
    const safeName = sanitizeSafeFilename(name);
    if (!Number.isInteger(size) || size < 0) {
      throw new CoreError("E_FILE_POLICY", "Kích thước file không hợp lệ");
    }
    if (typeof sha256 !== "string" || !/^[0-9a-f]{64}$/i.test(sha256)) {
      throw new CoreError("E_FILE_POLICY", "Thiếu hoặc sai định dạng mã băm SHA-256");
    }
    const maxAllowed = destDirOverride && kind === "plugin" ? this.node.prefs.plugins.maxPluginBytes : f.maxFileBytes;
    if (size > maxAllowed) throw new CoreError("E_FILE_QUOTA", `Kích thước vượt ngưỡng (${size} > ${maxAllowed})`);

    const saveFirstSeg = path.relative(this._projectRoot(), path.resolve(this._projectRoot(), f.saveDir)).split(path.sep)[0];
    const dir = destDirOverride
      ? ensureJailedDir(
          this._projectRoot(),
          destDirOverride,
          kind === "plugin" ? this.node.prefs.plugins.allowOutsideProject : f.allowOutsideProject,
          kind === "plugin" ? [saveFirstSeg] : [this._stagingRootSeg()]
        )
      : this._saveDir(null, isDropBox);

    if (destDirOverride && kind === "plugin") {
      const stagingUsed = measureRegularDirBytes(dir);
      const usage = this.getDiskUsage();
      const maxStaging = this.node.prefs.plugins.maxStagingDirBytes;
      if (stagingUsed + usage.stagingReservedBytes + size > maxStaging) {
        throw new CoreError("E_FILE_QUOTA", `Thư mục plugins_staging vượt trần ${maxStaging} bytes`);
      }
      this.reservations.set(transferIdHex, { size, zone: "staging" });
    } else {
      this._reserveQuota(transferIdHex, size, isDropBox);
    }

    const partPath = path.join(dir, `.itp-${transferIdHex}.part`);
    let fd = null;
    try {
      fd = fs.openSync(partPath, "wx", 0o600);
    } catch (e) {
      this.reservations.delete(transferIdHex);
      throw new CoreError("E_FILE_POLICY", `Không tạo được file tạm: ${e.message}`);
    }

    let resolveDone, rejectDone;
    const donePromise = new Promise((resolve, reject) => {
      resolveDone = resolve;
      rejectDone = reject;
    });

    const idleMs = f.transferIdleTimeoutMs || 30000;
    const armTimer = () => {
      const t = setTimeout(() => this._abortIncoming(transferIdHex, "Quá thời gian chờ mảnh file (Idle timeout)"), idleMs);
      t.unref?.();
      return t;
    };

    this.incoming.set(transferIdHex, {
      transferIdHex,
      peerId,
      name: safeName,
      size,
      sha256: sha256.toLowerCase(),
      kind,
      isDropBox,
      dir,
      partPath,
      fd,
      hash: crypto.createHash("sha256"),
      bytesReceived: 0,
      expectedSeq: 0,
      idleTimer: armTimer(),
      resetIdleTimer() {
        clearTimeout(this.idleTimer);
        this.idleTimer = armTimer();
      },
      donePromise,
      resolveDone,
      rejectDone,
    });
    return this.incoming.get(transferIdHex);
  }

  _abortIncoming(transferIdHex, reason) {
    const tr = this.incoming.get(transferIdHex);
    if (!tr) return;
    clearTimeout(tr.idleTimer);
    this.incoming.delete(transferIdHex);
    this.reservations.delete(transferIdHex);
    try { fs.closeSync(tr.fd); } catch {}
    try { fs.rmSync(tr.partPath, { force: true }); } catch {}
    const err = reason instanceof CoreError ? reason : new CoreError("E_FILE_INTEGRITY", String(reason));
    tr.rejectDone(err);
    this.node.emit("file:error", { transferId: transferIdHex, from: tr.peerId, name: tr.name, error: err });
  }

  _abortTransfersForPeer(peerId) {
    for (const [id, tr] of this.incoming.entries()) {
      if (tr.peerId === peerId) this._abortIncoming(id, `Peer '${peerId}' ngắt kết nối giữa chừng`);
    }
    for (const [id, w] of this.dropBoxWaiters.entries()) {
      if (w.peerId === peerId) {
        this.dropBoxWaiters.delete(id);
        w.reject(new CoreError("E_SOCKET_IO", `Peer '${peerId}' offline`));
      }
    }
  }

  /**
   * Step 1 of Offer -> Pull: advertise a regular file without forcing transfer.
   */
  async offerFile(targetOrGroup, filePath, { scope = "1-1", kind = "file", note = "" } = {}) {
    const { abs, size, name } = assertLocalRegularFile(filePath);
    const maxBytes = kind === "plugin" ? this.node.prefs.plugins.maxPluginBytes : this.node.prefs.files.maxFileBytes;
    if (size > maxBytes) throw new CoreError("E_FILE_QUOTA", `File vượt ngưỡng (${size} > ${maxBytes})`);

    const sha256 = await hashFileStream(abs);
    const offerId = crypto.randomBytes(12).toString("hex");
    const allowedPeers = new Set();
    if (scope === "1-1") allowedPeers.add(targetOrGroup);
    else if (scope === "group") {
      const g = this.node.groups && Object.hasOwn(this.node.groups, targetOrGroup) ? this.node.groups[targetOrGroup] : null;
      if (!g) throw new CoreError("E_AUTH_PSK", `Không có quyền với nhóm '${targetOrGroup}'`);
      for (const m of g.memberIds) if (m !== this.node.vault.cert.claims.id) allowedPeers.add(m);
    }

    boundedMapSet(this.myOffers, offerId, { offerId, absPath: abs, name, size, sha256, kind, scope, targetOrGroup, allowedPeers });
    this._sendCtrl(
      targetOrGroup,
      { op: "offer", offerId, name, size, sha256, kind, note: String(note || "").slice(0, 200) },
      scope
    );
    return { offerId, name, size, sha256, kind, scope };
  }

  listRemoteOffers() {
    return [...this.remoteOffers.values()];
  }

  /**
   * Step 2 of Offer -> Pull: receiver explicitly pulls an offered file atomically.
   */
  async pullFile(fromPeerId, offerId, { destDirOverride = null, saveAs = null } = {}) {
    const key = `${fromPeerId}:${offerId}`;
    const offer = this.remoteOffers.get(key);
    if (!offer) throw new CoreError("E_FILE_POLICY", `Không thấy offer '${offerId}' từ '${fromPeerId}'`);

    const transferIdHex = crypto.randomBytes(16).toString("hex");
    const tr = this._beginIncoming({
      transferIdHex,
      peerId: fromPeerId,
      name: saveAs ? sanitizeSafeFilename(saveAs) : offer.name,
      size: offer.size,
      sha256: offer.sha256,
      kind: offer.kind,
      isDropBox: false,
      destDirOverride,
    });

    try {
      this._sendCtrl(
        fromPeerId,
        { op: "pull_start", offerId, transferId: transferIdHex, chunkSize: this.node.prefs.files.chunkSizeBytes }
      );
    } catch (e) {
      this._abortIncoming(transferIdHex, e.message);
    }
    return tr.donePromise;
  }

  /**
   * Push file directly into a peer's bounded Drop-box (only succeeds if peer enables dropBoxEnabled).
   */
  async pushToDropBox(targetPeerId, filePath) {
    const { abs, size, name } = assertLocalRegularFile(filePath);
    const sha256 = await hashFileStream(abs);
    const transferIdHex = crypto.randomBytes(16).toString("hex");

    const readyPromise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.dropBoxWaiters.delete(transferIdHex);
        reject(new CoreError("E_HANDSHAKE_TIMEOUT", "Quá thời gian chờ phản hồi Drop-box"));
      }, 5000);
      this.dropBoxWaiters.set(transferIdHex, {
        peerId: targetPeerId,
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
    });

    this._sendCtrl(
      targetPeerId,
      { op: "dropbox_init", transferId: transferIdHex, name, size, sha256 }
    );

    const { chunkSize } = await readyPromise;
    await this._streamFileChunks(targetPeerId, transferIdHex, abs, chunkSize);
    return { transferId: transferIdHex, name, size, sha256 };
  }

  async _streamFileChunks(peerId, transferIdHex, absPath, requestedChunkSize) {
    const rec = this.node.peers.get(peerId);
    if (!rec) throw new CoreError("E_SOCKET_IO", `'${peerId}' Offline`);
    const session = rec.session;
    const maxChunk = this.node.prefs.files.chunkSizeBytes;
    const chunkSize = Number.isInteger(requestedChunkSize) && requestedChunkSize >= 1024
      ? Math.min(requestedChunkSize, maxChunk)
      : maxChunk;
    const idRaw = Buffer.from(transferIdHex, "hex");
    const fd = await fs.promises.open(absPath, "r");
    let seq = 0;
    try {
      const readBuf = Buffer.allocUnsafe(chunkSize);
      while (true) {
        if (this.outgoingCancels.delete(transferIdHex) || session.state !== "READY") {
          throw new CoreError("E_SOCKET_IO", "Phiên truyền file đã bị hủy");
        }
        while (session.isBulkBusy() && session.state === "READY") {
          await session.waitBulkDrain();
        }
        const { bytesRead } = await fd.read(readBuf, 0, chunkSize, null);
        if (bytesRead === 0) break;

        const hdr = Buffer.allocUnsafe(20);
        idRaw.copy(hdr, 0);
        hdr.writeUInt32BE(seq, 16);
        const framePayload = Buffer.concat([hdr, readBuf.subarray(0, bytesRead)]);
        while (true) {
          try {
            session.sendBinaryFrame(BIN_KIND_FILE_CHUNK, framePayload, "bulk");
            break;
          } catch (e) {
            if (e.code === "E_BACKPRESSURE" && session.state === "READY") {
              await session.waitBulkDrain();
              continue;
            }
            throw e;
          }
        }
        seq += 1;
      }
      await session.waitBulkFlushed();
      this._sendCtrl(peerId, { op: "pull_eof", transferId: transferIdHex, totalChunks: seq });
    } finally {
      await fd.close();
    }
  }

  _onControl({ scope, from, groupId, payload }) {
    if (!payload || typeof payload !== "object") return;

    if (payload.op === "offer") {
      let safeName;
      try {
        safeName = sanitizeSafeFilename(payload.name);
      } catch {
        return;
      }
      const size = Number(payload.size);
      if (
        !Number.isInteger(size) ||
        size < 0 ||
        typeof payload.offerId !== "string" ||
        !/^[0-9a-f]{1,64}$/i.test(payload.offerId) ||
        typeof payload.sha256 !== "string" ||
        !/^[0-9a-f]{64}$/i.test(payload.sha256)
      ) {
        return;
      }
      const offer = {
        offerId: payload.offerId,
        from,
        scope,
        groupId,
        name: safeName,
        size,
        sha256: payload.sha256.toLowerCase(),
        kind: payload.kind === "plugin" ? "plugin" : "file",
        note: String(payload.note || ""),
      };
      boundedMapSet(this.remoteOffers, `${from}:${offer.offerId}`, offer);
      this.node.emit("file:offer", offer);
      return;
    }

    if (payload.op === "pull_start") {
      const offer = this.myOffers.get(payload.offerId);
      const idHex = String(payload.transferId || "");
      if (!offer || !/^[0-9a-f]{32}$/i.test(idHex)) return;
      if (!offer.allowedPeers.has(from)) return;
      if (offer.scope === "group") {
        const g = this.node.groups && Object.hasOwn(this.node.groups, offer.targetOrGroup) ? this.node.groups[offer.targetOrGroup] : null;
        if (!g || !g.memberIds.includes(from)) return;
      }
      this._streamFileChunks(from, idHex, offer.absPath, Number(payload.chunkSize)).catch(() => {
        try {
          this._sendCtrl(from, { op: "pull_abort", transferId: idHex, reason: "Lỗi đọc/gửi file nguồn" });
        } catch {}
      });
      return;
    }

    if (payload.op === "dropbox_init") {
      const idHex = String(payload.transferId || "");
      if (!/^[0-9a-f]{32}$/i.test(idHex)) return;
      try {
        const tr = this._beginIncoming({
          transferIdHex: idHex,
          peerId: from,
          name: payload.name,
          size: Number(payload.size),
          sha256: payload.sha256,
          kind: "file",
          isDropBox: true,
        });
        tr.donePromise.catch(() => {}); // Prevent UnhandledPromiseRejection on async drop-box abort/timeout
        this._sendCtrl(from, { op: "dropbox_ready", transferId: idHex, chunkSize: this.node.prefs.files.chunkSizeBytes });
      } catch (e) {
        this._sendCtrl(from, { op: "dropbox_reject", transferId: idHex, reason: e.message });
      }
      return;
    }

    if (payload.op === "dropbox_ready") {
      const w = this.dropBoxWaiters.get(payload.transferId);
      if (w && w.peerId === from) {
        this.dropBoxWaiters.delete(payload.transferId);
        w.resolve({ chunkSize: Number(payload.chunkSize) || this.node.prefs.files.chunkSizeBytes });
      }
      return;
    }

    if (payload.op === "dropbox_reject") {
      const w = this.dropBoxWaiters.get(payload.transferId);
      if (w && w.peerId === from) {
        this.dropBoxWaiters.delete(payload.transferId);
        w.reject(new CoreError("E_FILE_POLICY", payload.reason || "Drop-box từ chối nhận"));
      }
      return;
    }

    if (payload.op === "pull_abort") {
      this._abortIncoming(String(payload.transferId || ""), payload.reason || "Đầu gửi hủy truyền");
      return;
    }

    if (payload.op === "pull_eof") {
      const tr = this.incoming.get(payload.transferId);
      if (!tr || tr.peerId !== from) return;
      if (tr.expectedSeq !== Number(payload.totalChunks) || tr.bytesReceived !== tr.size) {
        return this._abortIncoming(tr.transferIdHex, `Thiếu dữ liệu (${tr.bytesReceived}/${tr.size} bytes)`);
      }
      const actualSha = tr.hash.digest("hex");
      if (actualSha !== tr.sha256) {
        return this._abortIncoming(tr.transferIdHex, "Sai mã băm SHA-256 (file bị sửa hoặc hỏng)");
      }
      let finalPath;
      try {
        fs.closeSync(tr.fd);
        finalPath = uniqueFilePath(tr.dir, tr.name, this.node.prefs.files.allowOverwrite);
        fs.renameSync(tr.partPath, finalPath);
      } catch (e) {
        return this._abortIncoming(tr.transferIdHex, e.message);
      }
      clearTimeout(tr.idleTimer);
      this.incoming.delete(tr.transferIdHex);
      this.reservations.delete(tr.transferIdHex);
      const result = {
        transferId: tr.transferIdHex,
        from,
        name: path.basename(finalPath),
        path: finalPath,
        size: tr.size,
        sha256: actualSha,
        kind: tr.kind,
        isDropBox: tr.isDropBox,
      };
      tr.resolveDone(result);
      this.node.emit(tr.isDropBox ? "file:dropbox" : "file:complete", result);
    }
  }

  _onChunk({ from, payload }) {
    if (payload.length < 20) return;
    const idHex = payload.subarray(0, 16).toString("hex");
    const seq = payload.readUInt32BE(16);
    const data = payload.subarray(20);
    const tr = this.incoming.get(idHex);
    if (!tr || tr.peerId !== from) return;

    if (seq !== tr.expectedSeq) {
      return this._abortIncoming(idHex, `Sai thứ tự mảnh file (chờ ${tr.expectedSeq}, nhận ${seq})`);
    }
    if (tr.bytesReceived + data.length > tr.size) {
      return this._abortIncoming(idHex, "Dữ liệu gửi vượt quá kích thước khai báo");
    }
    try {
      tr.resetIdleTimer();
      fs.writeSync(tr.fd, data);
      tr.hash.update(data);
      tr.bytesReceived += data.length;
      tr.expectedSeq += 1;
      this.node.emit("file:progress", {
        transferId: idHex,
        from,
        name: tr.name,
        bytesReceived: tr.bytesReceived,
        size: tr.size,
      });
    } catch (e) {
      this._abortIncoming(idHex, e.message);
    }
  }
}
