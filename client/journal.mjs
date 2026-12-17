import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { CoreError, guardSync, sanitizeCliText } from "./errors.mjs";
import { sanitizeMultilineText } from "./personal_space.mjs";

const DEFAULT_PAGE_SIZE = 50;
const MAX_TEXT_CHARS = 64 * 1024;
const PAGE_FILE_RE = /^page-(\d{4,})\.jsonl$/;
const SAFE_ROOM_RE = /^(dm|grp):([a-zA-Z0-9_-]{1,48})$/;

export function computeJournalHash(uid, ts, from, text) {
  return crypto
    .createHash("sha256")
    .update(JSON.stringify([String(uid), Number(ts), String(from), String(text)]))
    .digest("hex");
}

export function computePageDigest(records) {
  const items = [];
  for (const r of records) {
    if (!r?.uid) continue;
    items.push(`${r.uid}:${r.rawHash || ""}`);
  }
  items.sort();
  return crypto.createHash("sha256").update(JSON.stringify(items)).digest("hex");
}

function roomKeyToDirName(roomKey) {
  const m = SAFE_ROOM_RE.exec(String(roomKey || ""));
  if (!m) {
    throw new CoreError("E_FILE_POLICY", `Mã phòng nhật ký không hợp lệ: ${sanitizeCliText(roomKey)}`);
  }
  return `${m[1]}__${m[2]}`;
}

function dirNameToRoomKey(dirName) {
  const m = /^(dm|grp)__([a-zA-Z0-9_-]{1,48})$/.exec(String(dirName || ""));
  return m ? `${m[1]}:${m[2]}` : null;
}

function assertSafePageName(pageName) {
  const s = String(pageName || "");
  if (!PAGE_FILE_RE.test(s) || s !== path.basename(s)) {
    throw new CoreError("E_FILE_POLICY", `Tên trang nhật ký không hợp lệ: ${sanitizeCliText(s)}`);
  }
  return s;
}

function formatPageName(num) {
  return `page-${String(num).padStart(4, "0")}.jsonl`;
}

function parsePageNum(pageName) {
  const m = PAGE_FILE_RE.exec(pageName);
  return m ? Number(m[1]) : 0;
}

/**
 * Nhật ký tin nhắn phân trang độc lập (`personal/journal/<room>/page-XXXX.jsonl`):
 * - Mặc định TẮT (`enabled: false`), giữ nguyên chế độ RAM-only.
 * - Không tạo trang rỗng (chỉ tạo file khi có tin đầu tiên).
 * - Tự khép trang khi đủ 50 tin (mặc định) hoặc khi peer offline / tắt nhật ký.
 * - Ghi NDJSON nối đuôi bất đồng bộ gom micro-batch, không chặn luồng gửi/nhận.
 * - Dual Hash (`rawHash` bất biến + `editHash` cập nhật khi sửa), chống trùng theo `uid`,
 *   sắp xếp 2 tầng (trang cố định + `(ts, seq, uid)`).
 */
export class MessageJournal {
  constructor({ baseDir = "./personal/journal", enabled = false, pageSize = DEFAULT_PAGE_SIZE } = {}) {
    this.baseDir = path.resolve(baseDir);
    this.enabled = Boolean(enabled);
    this.pageSize = Number.isInteger(pageSize) && pageSize >= 1 && pageSize <= 500 ? pageSize : DEFAULT_PAGE_SIZE;
    this.active = new Map(); // roomKey -> active page state
    this.nextPageNum = new Map(); // roomKey -> synchronous highest page number
    this.recentUids = new Map(); // roomKey -> Set<uid> (bounded dedup across recent pages)
    this.warmedRooms = new Set();
    this.writeChains = new Map(); // roomKey -> Promise
    this.scheduledRooms = new Set();
  }

  _roomDir(roomKey) {
    const folder = roomKeyToDirName(roomKey);
    const abs = path.resolve(this.baseDir, folder);
    const rel = path.relative(this.baseDir, abs);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
      throw new CoreError("E_FILE_POLICY", "Đường dẫn phòng nhật ký thoát vùng an toàn");
    }
    return abs;
  }

  _warmRecentUids(roomKey) {
    if (this.warmedRooms.has(roomKey)) return;
    this.warmedRooms.add(roomKey);
    const pages = this.listPages(roomKey);
    for (const p of pages.slice(-5)) {
      const map = this._readRawPageMap(roomKey, p.page);
      for (const uid of map.keys()) {
        this._rememberUid(roomKey, uid);
      }
    }
  }

  _rememberUid(roomKey, uid) {
    let set = this.recentUids.get(roomKey);
    if (!set) {
      set = new Set();
      this.recentUids.set(roomKey, set);
    }
    if (set.has(uid)) return false;
    set.add(uid);
    if (set.size > 500) {
      const oldest = set.values().next().value;
      set.delete(oldest);
    }
    return true;
  }

  _highestPageNum(roomDir) {
    if (!fs.existsSync(roomDir)) return 0;
    const entries = guardSync("E_SOCKET_IO", () => fs.readdirSync(roomDir, { withFileTypes: true }));
    if (!entries.ok) return 0;
    let max = 0;
    for (const ent of entries.value) {
      if (!ent.isFile() || ent.isSymbolicLink()) continue;
      const n = parsePageNum(ent.name);
      if (n > max) max = n;
    }
    return max;
  }

  _openNewPageState(roomKey) {
    const dirPath = this._roomDir(roomKey);
    const highest = Math.max(this.nextPageNum.get(roomKey) || 0, this._highestPageNum(dirPath));
    const nextNum = highest + 1;
    this.nextPageNum.set(roomKey, nextNum);
    const pageName = formatPageName(nextNum);
    const state = {
      roomKey,
      dirPath,
      pageNum: nextNum,
      pageName,
      filePath: path.join(dirPath, pageName),
      nextSeq: 0,
      itemsByUid: new Map(),
      pendingLines: [],
      needsRewrite: false,
      closed: false,
    };
    this.active.set(roomKey, state);
    return state;
  }

  _queueRoomTask(roomKey, taskFn) {
    const prev = this.writeChains.get(roomKey) || Promise.resolve();
    const next = prev.then(taskFn, taskFn).catch(() => {});
    this.writeChains.set(roomKey, next);
    return next;
  }

  _scheduleFlush(roomKey) {
    if (this.scheduledRooms.has(roomKey)) return;
    this.scheduledRooms.add(roomKey);
    queueMicrotask(() => {
      this.scheduledRooms.delete(roomKey);
      this._dispatchFlush(roomKey);
    });
  }

  _dispatchFlush(roomKey) {
    const st = this.active.get(roomKey);
    if (!st) return;
    if (st.needsRewrite) {
      st.needsRewrite = false;
      st.pendingLines.length = 0;
      const snapshot = [...st.itemsByUid.values()].map((r) => JSON.stringify(r)).join("\n") + "\n";
      const { dirPath, filePath } = st;
      this._queueRoomTask(roomKey, async () => {
        await fs.promises.mkdir(dirPath, { recursive: true });
        await fs.promises.writeFile(filePath, snapshot, "utf8");
      });
      return;
    }
    if (st.pendingLines.length === 0) return;
    const chunk = st.pendingLines.splice(0, st.pendingLines.length).join("");
    const { dirPath, filePath } = st;
    this._queueRoomTask(roomKey, async () => {
      await fs.promises.mkdir(dirPath, { recursive: true });
      await fs.promises.appendFile(filePath, chunk, "utf8");
    });
  }

  async setEnabled(flag) {
    const next = Boolean(flag);
    if (!next && this.enabled) {
      await this.closeAllActivePages();
    }
    this.enabled = next;
    return { enabled: this.enabled };
  }

  /**
   * Ghi đồng bộ vào hàng đợi RAM (<0.1ms), xả NDJSON bất đồng bộ xuống đĩa.
   * Không bao giờ tạo file nếu chưa có tin nhắn thật.
   */
  enqueue(roomKey, { uid, ts = Date.now(), from = "", text = "" } = {}) {
    if (!this.enabled) return null;
    const cleanText = sanitizeMultilineText(text, MAX_TEXT_CHARS);
    const cleanUid = typeof uid === "string" && uid.trim() ? sanitizeCliText(uid).slice(0, 64) : crypto.randomUUID();
    const cleanFrom = sanitizeCliText(from).slice(0, 64);
    const cleanTs = Number.isFinite(Number(ts)) ? Math.trunc(Number(ts)) : Date.now();

    this._warmRecentUids(roomKey);
    if (!this._rememberUid(roomKey, cleanUid)) {
      return null; // Dedup duplicate uid across active & recent saved pages
    }

    let st = this.active.get(roomKey);
    if (!st || st.closed || st.itemsByUid.size >= this.pageSize) {
      if (st) this._dispatchFlush(roomKey);
      st = this._openNewPageState(roomKey);
    }

    const rec = {
      uid: cleanUid,
      seq: st.nextSeq++,
      ts: cleanTs,
      from: cleanFrom,
      text: cleanText,
      rawHash: computeJournalHash(cleanUid, cleanTs, cleanFrom, cleanText),
      editHash: null,
    };

    st.itemsByUid.set(cleanUid, rec);
    st.pendingLines.push(`${JSON.stringify(rec)}\n`);
    if (st.itemsByUid.size >= this.pageSize) {
      st.closed = true;
    }
    this._scheduleFlush(roomKey);
    return rec;
  }

  /**
   * Dual Hash khi sửa nội dung hoặc timestamp lần 1..n:
   * Giữ nguyên `rawHash` gốc, cập nhật `editHash` mới nhất.
   */
  async editMessage(roomKey, uid, newText, newTs = null) {
    const cleanUid = sanitizeCliText(uid || "");
    if (!cleanUid) return null;

    const st = this.active.get(roomKey);
    if (st && st.itemsByUid.has(cleanUid)) {
      const rec = st.itemsByUid.get(cleanUid);
      if (typeof newText === "string") rec.text = sanitizeMultilineText(newText, MAX_TEXT_CHARS);
      if (newTs !== null && newTs !== undefined && Number.isFinite(Number(newTs))) {
        rec.ts = Math.trunc(Number(newTs));
      }
      rec.editHash = computeJournalHash(rec.uid, rec.ts, rec.from, rec.text);
      st.needsRewrite = true;
      this._scheduleFlush(roomKey);
      await this.flush(roomKey);
      return rec;
    }

    await this.flush(roomKey);
    const pages = this.listPages(roomKey);
    for (let i = pages.length - 1; i >= 0; i--) {
      const pageName = pages[i].page;
      const parsed = this._readRawPageMap(roomKey, pageName);
      if (!parsed.has(cleanUid)) continue;
      const rec = parsed.get(cleanUid);
      if (typeof newText === "string") rec.text = sanitizeMultilineText(newText, MAX_TEXT_CHARS);
      if (newTs !== null && newTs !== undefined && Number.isFinite(Number(newTs))) {
        rec.ts = Math.trunc(Number(newTs));
      }
      rec.editHash = computeJournalHash(rec.uid, rec.ts, rec.from, rec.text);
      const filePath = path.join(this._roomDir(roomKey), pageName);
      const out = [...parsed.values()].map((r) => JSON.stringify(r)).join("\n") + "\n";
      await this._queueRoomTask(roomKey, () => fs.promises.writeFile(filePath, out, "utf8"));
      return rec;
    }
    return null;
  }

  async deleteRecord(roomKey, uid) {
    const cleanUid = sanitizeCliText(uid || "");
    if (!cleanUid) return { deleted: false };

    const st = this.active.get(roomKey);
    if (st && st.itemsByUid.has(cleanUid)) {
      st.itemsByUid.delete(cleanUid);
      st.needsRewrite = true;
      if (st.itemsByUid.size === 0) {
        await this.deletePage(roomKey, st.pageName);
      } else {
        this._scheduleFlush(roomKey);
        await this.flush(roomKey);
      }
      return { deleted: true, roomKey, uid: cleanUid };
    }

    await this.flush(roomKey);
    const pages = this.listPages(roomKey);
    for (let i = pages.length - 1; i >= 0; i--) {
      const pageName = pages[i].page;
      const parsed = this._readRawPageMap(roomKey, pageName);
      if (!parsed.has(cleanUid)) continue;
      parsed.delete(cleanUid);
      if (parsed.size === 0) {
        await this.deletePage(roomKey, pageName);
      } else {
        const filePath = path.join(this._roomDir(roomKey), pageName);
        const out = [...parsed.values()].map((r) => JSON.stringify(r)).join("\n") + "\n";
        await this._queueRoomTask(roomKey, () => fs.promises.writeFile(filePath, out, "utf8"));
      }
      return { deleted: true, roomKey, uid: cleanUid };
    }
    return { deleted: false };
  }

  async closeRoom(roomKey) {
    const st = this.active.get(roomKey);
    if (!st) return false;
    st.closed = true;
    this._dispatchFlush(roomKey);
    await this.flush(roomKey);
    this.active.delete(roomKey);
    if (this.listPages(roomKey).length > 1) {
      await this.dedupRoomPages(roomKey).catch(() => {});
    }
    return true;
  }

  async closeAllActivePages() {
    const keys = [...this.active.keys()];
    for (const rk of keys) {
      await this.closeRoom(rk);
    }
  }

  async flush(roomKey = null) {
    if (roomKey) {
      this._dispatchFlush(roomKey);
      await (this.writeChains.get(roomKey) || Promise.resolve());
      return;
    }
    for (const rk of this.active.keys()) this._dispatchFlush(rk);
    await Promise.all([...this.writeChains.values()]);
  }

  async close() {
    await this.closeAllActivePages();
    await this.flush();
  }

  listRooms() {
    if (!fs.existsSync(this.baseDir)) return [];
    const entries = guardSync("E_SOCKET_IO", () => fs.readdirSync(this.baseDir, { withFileTypes: true }));
    if (!entries.ok) return [];
    const out = [];
    for (const ent of entries.value) {
      if (!ent.isDirectory() || ent.isSymbolicLink()) continue;
      const roomKey = dirNameToRoomKey(ent.name);
      if (!roomKey) continue;
      const pages = this.listPages(roomKey);
      if (pages.length > 0) {
        out.push({ roomKey, pages });
      }
    }
    out.sort((a, b) => a.roomKey.localeCompare(b.roomKey));
    return out;
  }

  listPages(roomKey) {
    const dirPath = this._roomDir(roomKey);
    if (!fs.existsSync(dirPath)) return [];
    const entries = guardSync("E_SOCKET_IO", () => fs.readdirSync(dirPath, { withFileTypes: true }));
    if (!entries.ok) return [];
    const activeState = this.active.get(roomKey);
    const out = [];
    for (const ent of entries.value) {
      if (!ent.isFile() || ent.isSymbolicLink() || !PAGE_FILE_RE.test(ent.name)) continue;
      const abs = path.join(dirPath, ent.name);
      const st = guardSync("E_SOCKET_IO", () => fs.lstatSync(abs));
      if (!st.ok || st.value.isSymbolicLink()) continue;
      out.push({
        page: ent.name,
        pageNum: parsePageNum(ent.name),
        bytes: st.value.size,
        updatedAt: st.value.mtime.toISOString(),
        active: Boolean(activeState && !activeState.closed && activeState.pageName === ent.name),
      });
    }
    // Tier 1 sort: fixed page number ascending
    out.sort((a, b) => a.pageNum - b.pageNum);
    return out;
  }

  _readRawPageMap(roomKey, pageName, statsOut = null) {
    const safePage = assertSafePageName(pageName);
    const filePath = path.join(this._roomDir(roomKey), safePage);
    if (!fs.existsSync(filePath)) return new Map();
    const raw = fs.readFileSync(filePath, "utf8");
    const byUid = new Map();
    let parsedLines = 0;
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const parsed = guardSync("E_CONFIG_CORRUPT", () => JSON.parse(trimmed));
      if (!parsed.ok || !parsed.value || typeof parsed.value !== "object") continue; // Skip partial crash line safely
      parsedLines += 1;
      const r = parsed.value;
      const uid = typeof r.uid === "string" && r.uid.trim() ? sanitizeCliText(r.uid).slice(0, 64) : null;
      if (!uid || byUid.has(uid)) continue; // Dedup by uid (first-seen wins)
      byUid.set(uid, {
        uid,
        seq: Number.isInteger(r.seq) && r.seq >= 0 ? r.seq : byUid.size,
        ts: Number.isFinite(Number(r.ts)) ? Math.trunc(Number(r.ts)) : 0,
        from: sanitizeCliText(r.from || "").slice(0, 64),
        text: sanitizeMultilineText(r.text || "", MAX_TEXT_CHARS),
        rawHash: typeof r.rawHash === "string" ? r.rawHash : null,
        editHash: typeof r.editHash === "string" ? r.editHash : null,
      });
    }
    if (statsOut) statsOut.parsedLines = parsedLines;
    return byUid;
  }

  /**
   * Chống trùng cấp trang lưu:
   * - Xóa trang bị trùng hoàn toàn (cùng pageDigest) hoặc 100% tập con của trang trước đó.
   * - Loại bỏ dòng trùng lặp giữa các trang / trong cùng một trang, giữ nguyên trang gốc sớm nhất.
   */
  async dedupRoomPages(roomKey) {
    await this.flush(roomKey);
    const pages = this.listPages(roomKey);
    const seenUids = new Set();
    const seenDigests = new Set();
    let removedPages = 0;
    let trimmedPages = 0;

    for (const p of pages) {
      const stats = { parsedLines: 0 };
      const byUid = this._readRawPageMap(roomKey, p.page, stats);
      const digest = computePageDigest(byUid.values());
      const uniqueRecords = [];
      for (const rec of byUid.values()) {
        if (seenUids.has(rec.uid)) continue;
        uniqueRecords.push(rec);
      }

      if (uniqueRecords.length === 0 || (byUid.size > 0 && seenDigests.has(digest))) {
        await this.deletePage(roomKey, p.page);
        removedPages += 1;
        continue;
      }

      if (byUid.size > 0) seenDigests.add(digest);
      for (const rec of uniqueRecords) seenUids.add(rec.uid);

      if (uniqueRecords.length < stats.parsedLines) {
        const filePath = path.join(this._roomDir(roomKey), p.page);
        const out = uniqueRecords.map((r) => JSON.stringify(r)).join("\n") + "\n";
        await this._queueRoomTask(roomKey, () => fs.promises.writeFile(filePath, out, "utf8"));
        trimmedPages += 1;
      }
    }

    const remaining = this.listPages(roomKey);
    if (remaining.length === 0) this.nextPageNum.delete(roomKey);
    else this.nextPageNum.set(roomKey, remaining[remaining.length - 1].pageNum);

    return {
      roomKey,
      scannedPages: pages.length,
      removedPages,
      trimmedPages,
      remainingPages: remaining.length,
    };
  }

  async dedupAll() {
    const rooms = this.listRooms();
    let removedPages = 0;
    let trimmedPages = 0;
    for (const r of rooms) {
      const res = await this.dedupRoomPages(r.roomKey);
      removedPages += res.removedPages;
      trimmedPages += res.trimmedPages;
    }
    return { roomsChecked: rooms.length, removedPages, trimmedPages };
  }

  /**
   * Đọc một trang nhật ký: khử trùng lặp `uid`, phân tích Dual Hash ôn hòa (không báo lỗi đỏ),
   * và sắp xếp tầng 2 ổn định theo `(ts, seq, uid)`.
   */
  readPage(roomKey, pageName) {
    const safePage = assertSafePageName(pageName);
    const byUid = this._readRawPageMap(roomKey, safePage);
    const list = [];
    for (const r of byUid.values()) {
      const currentHash = computeJournalHash(r.uid, r.ts, r.from, r.text);
      let hashStatus = "intact";
      if (r.editHash) {
        hashStatus = currentHash === r.editHash ? "edited" : "disk_modified";
      } else if (r.rawHash && currentHash !== r.rawHash) {
        hashStatus = "disk_modified";
      }
      list.push({ ...r, hashStatus });
    }
    // Tier 2 sort inside single page: (ts, seq, uid)
    list.sort((a, b) => a.ts - b.ts || a.seq - b.seq || a.uid.localeCompare(b.uid));
    return list;
  }

  /**
   * Xóa 1 chạm không cần xác nhận.
   */
  async deletePage(roomKey, pageName) {
    const safePage = assertSafePageName(pageName);
    const st = this.active.get(roomKey);
    if (st && st.pageName === safePage) {
      this.active.delete(roomKey);
    }
    await (this.writeChains.get(roomKey) || Promise.resolve());
    const dirPath = this._roomDir(roomKey);
    const filePath = path.join(dirPath, safePage);
    const existed = fs.existsSync(filePath);
    guardSync("E_SOCKET_IO", () => fs.rmSync(filePath, { force: true }));
    if (fs.existsSync(dirPath)) {
      const rem = guardSync("E_SOCKET_IO", () => fs.readdirSync(dirPath));
      if (rem.ok && rem.value.length === 0) {
        guardSync("E_SOCKET_IO", () => fs.rmdirSync(dirPath));
        this.nextPageNum.delete(roomKey);
      }
    } else {
      this.nextPageNum.delete(roomKey);
    }
    return { deleted: existed, page: safePage };
  }

  async clearRoom(roomKey) {
    this.active.delete(roomKey);
    this.nextPageNum.delete(roomKey);
    this.recentUids.delete(roomKey);
    this.warmedRooms.delete(roomKey);
    await (this.writeChains.get(roomKey) || Promise.resolve());
    const dirPath = this._roomDir(roomKey);
    guardSync("E_SOCKET_IO", () => fs.rmSync(dirPath, { recursive: true, force: true }));
    return { cleared: true, roomKey };
  }

  async clearAll() {
    for (const rk of [...this.active.keys()]) this.active.delete(rk);
    this.nextPageNum.clear();
    this.recentUids.clear();
    this.warmedRooms.clear();
    await Promise.all([...this.writeChains.values()]);
    guardSync("E_SOCKET_IO", () => fs.rmSync(this.baseDir, { recursive: true, force: true }));
    return { cleared: true };
  }
}
