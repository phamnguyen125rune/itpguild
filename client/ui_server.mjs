import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { computeSafetyCode, verifyAdminCommand } from "./crypto.mjs";
import { CoreError, guardSync, sanitizeCliText } from "./errors.mjs";
import { MessageJournal } from "./journal.mjs";
import { getLocalIPs, TrustNode } from "./net.mjs";
import { launchAppWindow, openDefaultBrowser, openWindowsFilePicker, revealInExplorer } from "./os_helpers.mjs";
import { PersonalSpace } from "./personal_space.mjs";
import { PluginHost } from "./plugin_host.mjs";
import { savePrefs } from "./prefs.mjs";
import { executeSelfDestruct } from "./self_destruct.mjs";
import { ShareShelves } from "./shelves.mjs";
import { applyDirectorySnapshot, clearVaultKeyCache, DEFAULT_EASY_PIN, enrollFromBootstrapBundle, formatDefaultUnknownName, getDirectoryVersion, getPersonalLabel, loadSecretVault, saveSecretVault, setPersonalLabel, trustPeer, upsertPeerCard } from "./vault.mjs";

export { launchAppWindow, openDefaultBrowser };

export const CHAT_CTRL_CHANNEL = "__itp_chat";
export const BOARD_CTRL_CHANNEL = "__itp_board";
export const SHELF_CTRL_CHANNEL = "__itp_shelf";
export const PLUGIN_CTRL_CHANNEL = "__itp_plugin";
export const ADMIN_CTRL_CHANNEL = "__itp_admin";

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".woff2": "font/woff2",
  ".json": "application/json; charset=utf-8",
};

const CSP_HEADER =
  "default-src 'self'; connect-src 'self'; font-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; frame-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'";

const PLUGIN_FRAME_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; img-src data:; script-src 'unsafe-inline'; connect-src 'none'; object-src 'none'; base-uri 'none'; frame-ancestors 'self'";

const MAX_PLUGIN_FEED = 200;

const MAX_BODY_BYTES = 256 * 1024;
const MAX_ROOM_MESSAGES = 300;
const ALLOWED_TTLS = new Set([0, 30000, 300000]);

function safeTokenEq(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const ba = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (c) => {
      total += c.length;
      if (total > MAX_BODY_BYTES) {
        req.destroy();
        reject(new CoreError("E_FRAME_BAD", "Request body quá lớn"));
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      try {
        const raw = Buffer.concat(chunks).toString("utf8").trim();
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(new CoreError("E_FRAME_BAD", "JSON không hợp lệ"));
      }
    });
    req.on("error", reject);
  });
}

export class UiBridgeServer {
  constructor({
    prefs,
    prefsPath = null,
    vaultPath,
    initialVault = null,
    initialPin = DEFAULT_EASY_PIN,
    initialConnPass = "",
    requireKnownPeer = false,
    uiDir = null,
    keepAlive = false,
    nodePortOverride = null,
    personalDir = null,
    journalDir = null,
    journalEnabled = false,
    journalPageSize = 50,
    shelvesDir = null,
    allowPublicWrite = false,
    lanRadarIntervalMs = 8000,
    openTabFn = openDefaultBrowser,
    openAppFn = launchAppWindow,
    onShutdown = null,
  }) {
    this.prefs = prefs;
    this.prefsPath = prefsPath ? path.resolve(prefsPath) : null;
    this.vaultPath = path.resolve(vaultPath);
    this.vault = initialVault;
    this.pin = initialPin;
    this.connPass = initialConnPass;
    this.requireKnownPeer = requireKnownPeer;
    this.rootUiDefaultDir = path.resolve(import.meta.dirname, "..", "ui");
    this.rootUiAltDir = path.resolve(import.meta.dirname, "..", "ui_alt");
    this.coreUiDir = path.resolve(import.meta.dirname, "..", "ui_core");
    this.servicesUiDir = path.resolve(import.meta.dirname, "..", "ui_shared", "services");
    this.vendorUiDir = path.resolve(this.rootUiDefaultDir, "vendor");
    this.customUiOverride = Boolean(uiDir);
    this.uiProfile = prefs?.uiProfile === "alt" && fs.existsSync(this.rootUiAltDir) ? "alt" : "default";
    this.uiDir = this.customUiOverride
      ? path.resolve(uiDir)
      : (this.uiProfile === "alt" ? this.rootUiAltDir : this.rootUiDefaultDir);
    this.keepAlive = keepAlive;
    this.nodePortOverride = nodePortOverride;
    const resolvedPersonalDir = personalDir
      ? path.resolve(personalDir)
      : path.join(path.dirname(this.vaultPath), "personal");
    this.personal = new PersonalSpace({ baseDir: resolvedPersonalDir });
    this.journal = new MessageJournal({
      baseDir: journalDir ? path.resolve(journalDir) : path.join(resolvedPersonalDir, "journal"),
      enabled: journalEnabled,
      pageSize: journalPageSize,
    });
    const shelfRoot = shelvesDir
      ? path.resolve(shelvesDir)
      : path.resolve(prefs?.files?.projectRoot || path.dirname(this.vaultPath), prefs?.shelves?.storageDir || "storage");
    this.shelves = new ShareShelves({
      baseDir: shelfRoot,
      config: prefs?.shelves || {},
      allowPublicWrite,
    });
    this.pluginHost = new PluginHost({
      prefs,
      projectRoot: prefs?.files?.projectRoot || path.dirname(this.vaultPath),
      getTrustedPlugins: () => this.vault?.directory?.trustedPlugins || [],
    });

    this.pendingBoardReqs = new Map();
    this.pendingShelfReqs = new Map();
    this.pendingPluginReqs = new Map();
    this.pendingPluginOffers = new Map();
    this.adminNonceCache = new Set();
    this.pluginFeed = [];
    this.subscribedPluginChannels = new Map(); // channel -> pluginId
    this.lanSeen = new Map(); // id -> { host, port, seenAt }
    this.autoConnectCooldown = new Map(); // id -> timestamp
    this.lanRadarBusy = false;
    this.lanRadarIntervalMs = Number.isInteger(lanRadarIntervalMs) && lanRadarIntervalMs >= 0 ? lanRadarIntervalMs : 8000;
    this.openTabFn = openTabFn;
    this.openAppFn = openAppFn;
    this.onShutdown = onShutdown;

    this.token = crypto.randomBytes(32).toString("hex");
    this.pluginFrameSecret = crypto.randomBytes(24).toString("hex");
    this.server = null;
    this.port = 0;
    this.node = null;
    this.actualNodePort = 0;
    this.locked = !initialVault?.cert;
    this.screenLocked = false;
    this.ttlMs = 0;

    this.rooms = new Map(); // roomKey -> Array<message>
    this.sseClients = new Set();
    this.sawClient = false;
    this.closeGraceTimer = null;
    this.switchingUntil = 0;
    this.lastProgressSent = new Map();
    this.browserProfileDir = null;
    this.closed = false;

    this.ttlTimer = setInterval(() => this._sweepExpiredMessages(), 2000);
    this.ttlTimer.unref?.();
    this.lanRadarTimer = this.lanRadarIntervalMs > 0
      ? setInterval(() => { this._scanLanStep().catch(() => {}); }, this.lanRadarIntervalMs)
      : null;
    this.lanRadarTimer?.unref?.();
  }

  async _scanLanStep({ forceConnect = false } = {}) {
    if (this.closed || this.locked || this.screenLocked || !this.node || !this.vault?.cert || this.lanRadarBusy) {
      return { discovered: 0, connected: 0 };
    }
    this.lanRadarBusy = true;
    let connected = 0;
    let discovered = 0;
    try {
      const now = Date.now();
      const prevKeys = new Set(this.lanSeen.keys());
      const found = await this.node.scanLanPeers();
      discovered = found.length;

      for (const [id, info] of this.lanSeen.entries()) {
        if (now - info.seenAt > 25000) this.lanSeen.delete(id);
      }

      for (const p of found) {
        this.lanSeen.set(p.id, { host: p.host, port: p.port, seenAt: now });
        if (getPersonalLabel(this.vault, p.id) === "hidden") continue;
        if (this.node.peers.has(p.id)) continue;
        if (this.requireKnownPeer && !this.vault.blindContacts?.[p.id]) continue;
        const cooldown = this.autoConnectCooldown.get(p.id) || 0;
        if (!forceConnect && cooldown > now) continue;
        try {
          await this.node.connectTo(p.id, `${p.host}:${p.port}`, "lan-direct");
          this.autoConnectCooldown.delete(p.id);
          connected += 1;
        } catch {
          this.autoConnectCooldown.set(p.id, Date.now() + 60000);
        }
      }

      const changed = connected > 0 || prevKeys.size !== this.lanSeen.size || found.some((x) => !prevKeys.has(x.id));
      if (changed) this._broadcastState();
      return { discovered, connected };
    } finally {
      this.lanRadarBusy = false;
    }
  }

  async start({ listenPort = 0 } = {}) {
    if (!fs.existsSync(this.uiDir)) {
      throw new CoreError("E_CONFIG_CORRUPT", `Không tìm thấy thư mục giao diện: ${this.uiDir}`);
    }
    if (this.vault?.cert && !this.locked) {
      await this._bootNode();
    }

    this.server = http.createServer((req, res) => this._handleHttp(req, res));
    await new Promise((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(listenPort, "127.0.0.1", () => {
        this.port = this.server.address().port;
        resolve();
      });
    });

    return {
      url: `http://127.0.0.1:${this.port}/?mode=tab#token=${this.token}`,
      appUrl: `http://127.0.0.1:${this.port}/?mode=app#token=${this.token}`,
      port: this.port,
      token: this.token,
      locked: this.locked,
      nodePort: this.actualNodePort,
    };
  }

  _sendShelfReq(peerId, payload) {
    if (!peerId || !this.node?.peers?.has(peerId)) {
      return Promise.reject(new Error(`Thành viên '${peerId}' hiện chưa online để truy cập kho`));
    }
    const reqId = crypto.randomUUID();
    const key = `${peerId}:${reqId}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingShelfReqs.delete(key);
        reject(new Error("Quá thời gian phản hồi từ kho đối phương"));
      }, 4000);
      timer.unref?.();
      this.pendingShelfReqs.set(key, { resolve, reject, timer });
      try {
        this.node.cmd.send(peerId, SHELF_CTRL_CHANNEL, { ...payload, reqId }, { scope: "1-1", lane: "fast", internal: true });
      } catch (e) {
        clearTimeout(timer);
        this.pendingShelfReqs.delete(key);
        reject(e);
      }
    });
  }

  _projectRoot() {
    return path.resolve(this.prefs?.files?.projectRoot || path.dirname(this.vaultPath));
  }

  _findBootstrapPath() {
    const candidates = [
      path.join(path.dirname(this.vaultPath), "bootstrap.bundle.json"),
      path.join(this._projectRoot(), "bootstrap.bundle.json"),
      path.resolve(import.meta.dirname, "..", "bootstrap.bundle.json"),
    ];
    for (const p of candidates) {
      if (fs.existsSync(p) && fs.lstatSync(p).isFile()) return p;
    }
    return null;
  }

  _myCardPayload() {
    const space = guardSync("E_CONFIG_CORRUPT", () => this.personal.getSpace()).value;
    const myId = this.vault?.cert?.claims?.id || "";
    const displayName = this.vault?.displayName || space?.profile?.displayName || formatDefaultUnknownName(myId);
    return {
      op: "card",
      displayName,
      statusText: space?.profile?.statusText || "",
      bio: space?.profile?.bio || "",
      updatedAt: Date.now(),
    };
  }

  _pushMyCardToPeer(peerId) {
    if (!this.node || !peerId || !this.node.peers.has(peerId)) return;
    try {
      this.node.cmd.send(peerId, BOARD_CTRL_CHANNEL, this._myCardPayload(), { scope: "1-1", lane: "fast", internal: true });
    } catch {}
  }

  async _bootNode() {
    if (this.node) return;
    const node = new TrustNode({
      prefs: this.prefs,
      vault: this.vault,
      connectionPassword: this.connPass,
      requireKnownPeer: this.requireKnownPeer,
      metricsPath: path.join(path.dirname(this.vaultPath), "peer_metrics.json"),
      onVaultSave: (v) => saveSecretVault(this.vaultPath, v, this.pin),
    });

    node.cmd.on(
      CHAT_CTRL_CHANNEL,
      ({ scope, from, groupId, payload }) => {
        if (!payload || typeof payload.text !== "string") return;
        const roomKey = scope === "group" ? `grp:${groupId}` : `dm:${from}`;
        this._pushMessage(roomKey, {
          id: typeof payload.id === "string" && payload.id ? payload.id.slice(0, 48) : crypto.randomUUID(),
          roomKey,
          kind: "text",
          scope,
          from,
          groupId: groupId || null,
          text: sanitizeCliText(payload.text).slice(0, 64 * 1024),
          ts: Date.now(),
        });
      },
      { internal: true }
    );

    node.cmd.on(
      BOARD_CTRL_CHANNEL,
      ({ scope, from, payload }) => {
        if (scope !== "1-1" || !payload || typeof payload !== "object") return;
        if (payload.op === "card") {
          const updated = upsertPeerCard(this.vault, from, payload);
          if (updated) {
            guardSync("E_VAULT_LOCKED", () => saveSecretVault(this.vaultPath, this.vault, this.pin));
            this._broadcastState();
          }
          return;
        }
        if (payload.op === "get" && typeof payload.reqId === "string" && payload.reqId) {
          const snap = this.personal.exportPublicSnapshot();
          guardSync("E_CMD_LIMIT", () =>
            node.cmd.send(from, BOARD_CTRL_CHANNEL, { op: "res", reqId: payload.reqId.slice(0, 64), data: snap }, { scope: "1-1", lane: "auto", internal: true })
          );
          return;
        }
        if (payload.op === "res" && typeof payload.reqId === "string") {
          const waiter = this.pendingBoardReqs.get(`${from}:${payload.reqId}`);
          if (waiter) {
            this.pendingBoardReqs.delete(`${from}:${payload.reqId}`);
            clearTimeout(waiter.timer);
            const d = payload.data && typeof payload.data === "object" ? payload.data : {};
            waiter.resolve({
              id: from,
              bio: sanitizeCliText(d.bio || "").slice(0, 1000),
              statusText: sanitizeCliText(d.statusText || "").slice(0, 160),
              boardMd: String(d.boardMd || "").slice(0, 120 * 1024),
              updatedAt: typeof d.updatedAt === "string" ? sanitizeCliText(d.updatedAt) : null,
            });
          }
        }
      },
      { internal: true }
    );

    node.cmd.on(
      SHELF_CTRL_CHANNEL,
      async ({ scope, from, isKnownPeer, payload }) => {
        if (scope !== "1-1" || !payload || typeof payload !== "object") return;
        const reqId = typeof payload.reqId === "string" ? payload.reqId.slice(0, 64) : "";
        if (!reqId) return;

        if (payload.op === "res" || payload.op === "err") {
          const waiter = this.pendingShelfReqs.get(`${from}:${reqId}`);
          if (waiter) {
            this.pendingShelfReqs.delete(`${from}:${reqId}`);
            clearTimeout(waiter.timer);
            if (payload.op === "err") waiter.reject(new Error(sanitizeCliText(payload.error || "Lỗi đọc kho")));
            else waiter.resolve(payload.data);
          }
          return;
        }

        const replyErr = (msg) => guardSync("E_CMD_LIMIT", () =>
          node.cmd.send(from, SHELF_CTRL_CHANNEL, { op: "err", reqId, error: msg }, { scope: "1-1", lane: "fast", internal: true })
        );
        const replyOk = (data) => guardSync("E_CMD_LIMIT", () =>
          node.cmd.send(from, SHELF_CTRL_CHANNEL, { op: "res", reqId, data }, { scope: "1-1", lane: "auto", internal: true })
        );

        try {
          const knownNow = Boolean(isKnownPeer || node.peers.get(from)?.isKnownPeer);
          if (payload.op === "overview") {
            const shelves = this.shelves.listAuthorizedShelvesForPeer({
              fromPeerId: from,
              isKnownPeer: knownNow,
              groups: node.groups,
            });
            replyOk({ shelves });
            return;
          }

          const shelfType = String(payload.shelfType || "");
          const shelfId = String(payload.shelfId || "");
          const auth = this.shelves.authorizeRemotePeer({
            fromPeerId: from,
            isKnownPeer: knownNow,
            groups: node.groups,
            shelfType,
            shelfId,
          });
          if (!auth.ok) return replyErr(auth.reason);

          if (payload.op === "list") {
            const data = this.shelves.listEntries(shelfType, shelfId, String(payload.subpath || ""));
            replyOk(data);
            return;
          }
          if (payload.op === "pull") {
            const meta = this.shelves.resolveReadableFile(shelfType, shelfId, String(payload.relPath || ""));
            const offered = await node.files.offerFile(from, meta.absPath, {
              scope: "1-1",
              note: `Kho ${shelfType}:${shelfId}`,
            });
            replyOk({ offer: offered });
          }
        } catch (e) {
          replyErr(e.message);
        }
      },
      { internal: true }
    );

    node.cmd.on(
      PLUGIN_CTRL_CHANNEL,
      async ({ scope, from, payload }) => {
        if (scope !== "1-1" && scope !== "group") return;
        if (!payload || typeof payload !== "object") return;
        if ((payload.op === "catalog_res" || payload.op === "pull_res") && typeof payload.reqId === "string") {
          const waiter = this.pendingPluginReqs.get(`${from}:${payload.reqId}`);
          if (!waiter) return;
          clearTimeout(waiter.timer);
          this.pendingPluginReqs.delete(`${from}:${payload.reqId}`);
          if (payload.ok) waiter.resolve(payload);
          else waiter.reject(new Error(sanitizeCliText(payload.error || "Lỗi phản hồi plugin peer")));
          return;
        }
        if (payload.op === "catalog_req" && typeof payload.reqId === "string" && scope === "1-1") {
          const active = this.pluginHost.listActive()
            .filter((p) => p.enabled && p.integrityOk)
            .map((p) => ({
              id: p.id,
              name: p.name,
              version: p.version,
              mode: p.mode,
              icon: p.icon,
              description: p.description,
              sha256: p.sha256,
              fileName: p.fileName,
              adminTrusted: Boolean(p.adminTrusted),
            }));
          guardSync("E_CMD_LIMIT", () =>
            node.cmd.send(from, PLUGIN_CTRL_CHANNEL, { op: "catalog_res", reqId: payload.reqId, ok: true, plugins: active }, { scope: "1-1", lane: "fast", internal: true })
          );
          return;
        }
        if (payload.op === "pull_req" && typeof payload.reqId === "string" && scope === "1-1") {
          const reqId = payload.reqId;
          try {
            const { entry, absPath } = this.pluginHost.getApprovedActivePath(String(payload.pluginId || ""));
            const offered = await node.plugins.offerPlugin(from, absPath, {
              scope: "1-1",
              note: `Gửi plugin ${entry.name} theo yêu cầu`,
            });
            guardSync("E_CMD_LIMIT", () =>
              node.cmd.send(
                from,
                PLUGIN_CTRL_CHANNEL,
                { op: "pull_res", reqId, ok: true, offerId: offered.offerId, fileName: offered.name, sha256: offered.sha256, mode: entry.mode },
                { scope: "1-1", lane: "fast", internal: true }
              )
            );
          } catch (e) {
            guardSync("E_CMD_LIMIT", () =>
              node.cmd.send(
                from,
                PLUGIN_CTRL_CHANNEL,
                { op: "pull_res", reqId, ok: false, error: sanitizeCliText(e.message) },
                { scope: "1-1", lane: "fast", internal: true }
              )
            );
          }
          return;
        }
        if (payload.op === "plugin_card" && payload.plugin && payload.card) {
          const pScope = payload.scope === "group" ? "group" : "1-1";
          const gId = pScope === "group" ? String(payload.groupId || "") : null;
          if (pScope === "group" && (!gId || !Object.hasOwn(node.groups || {}, gId))) return;
          const roomKey = pScope === "group" ? `grp:${gId}` : `dm:${from}`;
          const plg = {
            id: String(payload.plugin.id || "").trim(),
            name: sanitizeCliText(String(payload.plugin.name || payload.plugin.id || "Plugin")).slice(0, 64),
            version: sanitizeCliText(String(payload.plugin.version || "1.0.0")).slice(0, 24),
            icon: /^[a-z0-9\s-]{2,64}$/.test(String(payload.plugin.icon || "")) ? String(payload.plugin.icon) : "fa-solid fa-puzzle-piece",
            mode: payload.plugin.mode === "worker" ? "worker" : "ui",
            sha256: typeof payload.plugin.sha256 === "string" ? payload.plugin.sha256 : "",
          };
          if (!/^[a-z0-9][a-z0-9_-]{1,31}$/.test(plg.id)) return;
          const card = this._sanitizePluginCard(payload.card, plg);
          if (!card) return;
          this._upsertPluginCard(roomKey, { plugin: plg, from, scope: pScope, groupId: gId, card, mine: false });
          this._broadcastState();
        }
      },
      { internal: true }
    );

    node.on("peer:online", (ev) => {
      const peerId = ev?.claims?.id || ev?.id;
      if (peerId) this._pushMyCardToPeer(peerId);
      this._broadcastState();
    });
    node.on("peer:offline", ({ id }) => {
      if (id) this.journal.closeRoom(`dm:${id}`).catch(() => {});
      this._broadcastState();
    });
    node.on("directory:updated", () => this._broadcastState());
    node.on("peer:rejected", ({ endpoint, reason }) => {
      this._emitSse("warn", { message: `Từ chối ${endpoint}: ${reason}` });
    });
    node.on("node:warn", (err) => this._emitSse("warn", { message: err.message }));

    node.on("file:offer", (offer) => {
      if (offer.kind === "plugin") {
        const key = `${offer.from}:${offer.offerId}`;
        const item = {
          key,
          offerId: offer.offerId,
          from: offer.from,
          scope: offer.scope,
          groupId: offer.groupId || null,
          name: offer.name,
          size: offer.size,
          sha256: offer.sha256,
          note: sanitizeCliText(offer.note || ""),
          status: "offered",
          ts: Date.now(),
        };
        this.pendingPluginOffers.set(key, item);
        this._emitSse("plugin:offer", item);
        this._broadcastState();
        return;
      }
      const roomKey = offer.scope === "group" ? `grp:${offer.groupId}` : `dm:${offer.from}`;
      this._pushMessage(roomKey, {
        id: `offer_${offer.offerId}`,
        roomKey,
        kind: "file",
        direction: "in",
        scope: offer.scope,
        from: offer.from,
        groupId: offer.groupId || null,
        offer: {
          offerId: offer.offerId,
          name: offer.name,
          size: offer.size,
          sha256: offer.sha256,
          fileKind: offer.kind,
          note: sanitizeCliText(offer.note || ""),
          status: "offered",
          bytesReceived: 0,
        },
        ts: Date.now(),
      });
      this._broadcastState();
    });
    node.on("plugin:staged", (meta) => {
      this._emitSse("plugin:staged", meta);
      this._broadcastState();
    });

    node.on("file:progress", (p) => {
      const now = Date.now();
      const prev = this.lastProgressSent.get(p.transferId) || 0;
      if (p.bytesReceived < p.size && now - prev < 120) return;
      this.lastProgressSent.set(p.transferId, now);
      this._emitSse("file:progress", p);
    });

    node.on("file:complete", (r) => {
      this._markFileMsg(r.from, r.name, { status: "done", savedPath: r.path, finalName: r.name });
      this._broadcastState();
    });
    node.on("file:dropbox", (r) => {
      const roomKey = `dm:${r.from}`;
      this._pushMessage(roomKey, {
        id: `drop_${r.transferId}`,
        roomKey,
        kind: "file",
        direction: "in",
        scope: "1-1",
        from: r.from,
        groupId: null,
        offer: {
          offerId: r.transferId,
          name: r.name,
          size: r.size,
          sha256: r.sha256,
          fileKind: "file",
          note: "Nhận qua Drop-box",
          status: "done",
          savedPath: r.path,
          bytesReceived: r.size,
        },
        ts: Date.now(),
      });
      this._broadcastState();
    });
    node.on("file:quota_exceeded", (u) => {
      if (u?.from) node.metrics?.recordQuotaViolation(u.from);
      this._emitSse("warn", { message: `Thư mục tải về đầy (${u.usedBytes}/${u.maxDirBytes} bytes). Hãy bấm Dọn.` });
    });
    node.on("file:error", ({ name, error }) => {
      this._emitSse("warn", { message: `Lỗi file '${name}': ${error.message}` });
      this._broadcastState();
    });

    node.cmd.on(
      ADMIN_CTRL_CHANNEL,
      async ({ scope, from, payload }) => {
        if (scope !== "1-1" || !payload || typeof payload !== "object") return;
        const signedCmd = payload.signedCmd;
        const check = verifyAdminCommand(signedCmd, this.vault.cert.rootPubRawB64);
        if (!check.ok) return;
        const cmd = check.cmd;
        if (this.adminNonceCache.has(cmd.nonce)) return;
        if (this.adminNonceCache.size >= 512) this.adminNonceCache.delete(this.adminNonceCache.keys().next().value);
        this.adminNonceCache.add(cmd.nonce);

        const myId = this.vault.cert.claims.id;
        const mySlotId = this.vault.slotId || null;
        if (cmd.target !== "ALL" && cmd.target !== myId && (!mySlotId || cmd.target !== mySlotId)) return;

        if (cmd.op === "audit_req") {
          guardSync("E_CMD_LIMIT", () =>
            node.cmd.send(
              from,
              ADMIN_CTRL_CHANNEL,
              {
                op: "audit_res",
                reqId: cmd.data?.reqId || null,
                myId,
                slotId: mySlotId,
                displayName: this.vault.displayName || null,
                certId: this.vault.cert.claims.certId,
                dirVersion: getDirectoryVersion(this.vault),
                summaries: node.metrics?.getAllSummaries() || [],
              },
              { scope: "1-1", lane: "auto", internal: true }
            )
          );
          return;
        }
        if (cmd.op === "force_sync" && cmd.data?.directory) {
          node.broadcastDirectory(cmd.data.directory);
          this._broadcastState();
          return;
        }
        if (cmd.op === "announce") {
          if (cmd.data?.directory) node.broadcastDirectory(cmd.data.directory);
          const text = sanitizeCliText(String(cmd.data?.message || cmd.data?.title || "Thông báo Admin")).slice(0, 300);
          this._emitSse("warn", { message: `[ADMIN] ${text}` });
          this._broadcastState();
          return;
        }
        if (cmd.op === "self_destruct") {
          if (this.prefs?.allowRemoteSelfDestruct === false) {
            this._emitSse("warn", { message: `Từ chối lệnh tự hủy từ Admin (allowRemoteSelfDestruct=false)` });
            return;
          }
          const lvl = Number(cmd.level) || 2;
          const keepSaved = cmd.data?.keepSavedNotebook !== false;
          this._emitSse("warn", { message: `[ADMIN] Kích hoạt tự hủy Cấp ${lvl}!` });
          await executeSelfDestruct({
            level: lvl,
            keepSavedNotebook: keepSaved,
            projectRoot: this._projectRoot(),
            vaultPath: this.vaultPath,
            prefsPath: this.prefsPath,
            personalDir: this.personal.baseDir,
            metricsPath: node.metrics?.filePath,
            uiServer: this,
            node,
            journal: this.journal,
            pluginHost: this.pluginHost,
            exitProcess: lvl === 3 && Boolean(cmd.data?.exitProcess !== false),
          }).catch(() => {});
        }
      },
      { internal: true }
    );

    this.actualNodePort = await node.startHost(this.nodePortOverride || this.prefs.listenPort);
    this.node = node;
    this._syncPluginSubscriptions();
    node.syncDirectoryOnce().then((res) => {
      if (res.synced) this._broadcastState();
    }).catch(() => {});
  }

  _sanitizePluginCard(rawCard, pluginMeta) {
    if (!rawCard || typeof rawCard !== "object" || Array.isArray(rawCard)) return null;
    const cardId = String(rawCard.cardId || "").trim();
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(cardId)) return null;
    const status = rawCard.status === "summary" ? "summary" : rawCard.status === "closed" ? "closed" : "open";
    const title = sanitizeCliText(String(rawCard.title || pluginMeta?.name || "Tiện ích")).slice(0, 80);
    const body = sanitizeCliText(String(rawCard.body || "")).slice(0, 400);
    const resultText = sanitizeCliText(String(rawCard.resultText || "")).slice(0, 400);
    const validTones = new Set(["win", "lose", "draw", "warn", "info"]);
    const tone = validTones.has(rawCard.tone) ? rawCard.tone : null;
    const isDraw = Boolean(rawCard.isDraw);
    const cleanIdList = (arr) =>
      Array.isArray(arr)
        ? arr.slice(0, 32).map((x) => sanitizeCliText(String(x || "")).trim().slice(0, 48)).filter(Boolean)
        : [];
    const winnerIds = cleanIdList(rawCard.winnerIds);
    const loserIds = cleanIdList(rawCard.loserIds);
    const entries = Array.isArray(rawCard.entries)
      ? rawCard.entries
          .slice(0, 32)
          .filter((e) => e && typeof e === "object" && e.id)
          .map((e) => ({
            id: sanitizeCliText(String(e.id)).trim().slice(0, 48),
            moveLabel: e.moveLabel ? sanitizeCliText(String(e.moveLabel)).slice(0, 40) : "",
          }))
      : [];
    const actions = [];
    if (status === "open" && Array.isArray(rawCard.actions)) {
      for (const act of rawCard.actions.slice(0, 6)) {
        if (!act || typeof act !== "object") continue;
        const aid = String(act.id || "").trim();
        const label = sanitizeCliText(String(act.label || "")).slice(0, 40);
        if (!aid || !label) continue;
        const iconRaw = String(act.icon || "").trim();
        const icon = /^[a-z0-9\s-]{2,64}$/.test(iconRaw) ? iconRaw : "";
        actions.push({
          id: aid.slice(0, 40),
          label,
          icon,
          mode: act.mode === "direct" ? "direct" : "invoke",
          ...(act.payload !== undefined ? { payload: act.payload } : {}),
        });
      }
    }
    return {
      cardId,
      title,
      status,
      body,
      resultText,
      tone,
      isDraw,
      ...(winnerIds.length ? { winnerIds } : {}),
      ...(loserIds.length ? { loserIds } : {}),
      ...(entries.length ? { entries } : {}),
      actions,
    };
  }

  _upsertPluginCard(roomKey, { plugin, from, scope, groupId = null, card, mine = false }) {
    if (!this.rooms.has(roomKey)) this.rooms.set(roomKey, []);
    const list = this.rooms.get(roomKey);
    const msgId = `plgcard_${plugin.id}_${card.cardId}`;
    const trustedList = this.vault?.directory?.trustedPlugins || [];
    const trustedRec = trustedList.find((t) => t.id === plugin.id);
    const adminTrusted = Boolean(trustedRec && plugin.sha256 && trustedRec.sha256 === plugin.sha256);
    const pluginInfo = {
      id: plugin.id,
      name: plugin.name || plugin.id,
      version: plugin.version || "1.0.0",
      icon: plugin.icon || "fa-solid fa-puzzle-piece",
      mode: plugin.mode === "worker" ? "worker" : "ui",
      sha256: plugin.sha256 || "",
      adminTrusted,
      trustTier: adminTrusted ? "admin_verified" : "community",
    };

    const existing = list.find((m) => m.id === msgId && m.kind === "plugin_card");
    if (existing) {
      // Once a card is finalized (summary/closed), remote updates cannot revert or alter it
      if (!mine && (existing.card?.status === "summary" || existing.card?.status === "closed")) {
        return existing;
      }
      existing.plugin = pluginInfo;
      existing.card = card;
      existing.systemLocked = true;
      if (!existing.senderHint && from) existing.senderHint = from;
      if (card.status === "summary") existing.updatedAt = Date.now();
      this._emitSse("chat:update", existing);
      return existing;
    }

    return this._pushMessage(roomKey, {
      id: msgId,
      roomKey,
      kind: "plugin_card",
      systemLocked: true,
      scope,
      from,
      senderHint: from,
      groupId: scope === "group" ? groupId : null,
      mine,
      plugin: pluginInfo,
      card,
      ts: Date.now(),
    });
  }

  async _sendPluginReq(peerId, payload, timeoutMs = 2500) {
    if (!this.node || !this.node.peers.has(peerId)) {
      throw new CoreError("E_SOCKET_IO", `Thành viên '${peerId}' hiện không online`);
    }
    const reqId = crypto.randomUUID();
    const key = `${peerId}:${reqId}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingPluginReqs.delete(key);
        reject(new Error(`Quá thời gian chờ phản hồi plugin từ '${peerId}'`));
      }, timeoutMs);
      timer.unref?.();
      this.pendingPluginReqs.set(key, { resolve, reject, timer });
      this.node.cmd.send(peerId, PLUGIN_CTRL_CHANNEL, { ...payload, reqId }, { scope: "1-1", lane: "fast", internal: true });
    });
  }

  _pushPluginFeed(item) {
    this.pluginFeed.push(item);
    if (this.pluginFeed.length > MAX_PLUGIN_FEED) this.pluginFeed.shift();
    this._emitSse("plugin:message", item);
    return item;
  }

  _syncPluginSubscriptions() {
    if (!this.node) return;
    for (const plugin of this.pluginHost.listActive()) {
      if (!plugin.enabled || !plugin.integrityOk) continue;
      for (const ch of plugin.channels || []) {
        if (this.subscribedPluginChannels.has(ch) || ch.startsWith("__itp_")) continue;
        this.subscribedPluginChannels.set(ch, plugin.id);
        this.node.cmd.on(ch, ({ scope, from, groupId, channel, payload }) => {
          const ok = guardSync("E_PLUGIN_POLICY", () => this.pluginHost.assertChannelAllowed(plugin.id, channel));
          if (!ok.ok) return;
          const roomKey = scope === "group" ? `grp:${groupId}` : `dm:${from}`;
          const pkt = {
            id: crypto.randomUUID(),
            pluginId: plugin.id,
            roomKey,
            scope,
            from,
            groupId: groupId || null,
            channel,
            payload,
            mine: false,
            ts: Date.now(),
          };
          if (plugin.mode === "worker") {
            this.pluginHost.dispatchToWorker(plugin.id, pkt);
          }
          this._pushPluginFeed(pkt);
        });
      }
    }
  }

  _markFileMsg(fromPeer, name, patch) {
    for (const arr of this.rooms.values()) {
      for (const m of arr) {
        if (m.kind === "file" && m.from === fromPeer && m.offer?.name === name && m.offer.status !== "done") {
          Object.assign(m.offer, patch);
          this._emitSse("chat:update", m);
        }
      }
    }
  }

  _pushMessage(roomKey, msg) {
    if (!this.rooms.has(roomKey)) this.rooms.set(roomKey, []);
    const list = this.rooms.get(roomKey);
    const expiresAt = this.ttlMs > 0 && msg.kind === "text" ? Date.now() + this.ttlMs : null;
    const item = { ...msg, expiresAt };
    if (msg.kind === "text" && this.journal.enabled) {
      const jRec = guardSync("E_SOCKET_IO", () =>
        this.journal.enqueue(roomKey, { uid: item.id, ts: item.ts, from: item.from, text: item.text })
      );
      if (jRec.ok && jRec.value) {
        item.rawHash = jRec.value.rawHash;
        item.editHash = jRec.value.editHash;
      }
    }
    list.push(item);
    if (list.length > MAX_ROOM_MESSAGES) list.shift();
    this._emitSse("chat:message", item);
    return item;
  }

  _sweepExpiredMessages() {
    const now = Date.now();
    const removed = [];
    for (const [roomKey, list] of this.rooms.entries()) {
      const kept = list.filter((m) => {
        if (m.expiresAt && m.expiresAt <= now) {
          removed.push({ roomKey, id: m.id });
          return false;
        }
        return true;
      });
      this.rooms.set(roomKey, kept);
    }
    if (removed.length > 0) this._emitSse("chat:expired", removed);
  }

  getPublicState() {
    if (this.locked || this.screenLocked || !this.node || !this.vault?.cert) {
      return {
        locked: this.locked,
        screenLocked: this.screenLocked,
        needsEnroll: Boolean(!this.vault?.cert && !fs.existsSync(this.vaultPath) && this._findBootstrapPath()),
        hasVaultFile: fs.existsSync(this.vaultPath),
        uiProfile: this.uiProfile,
        hasAltUi: fs.existsSync(this.rootUiAltDir),
        customUiOverride: this.customUiOverride,
        ttlMs: this.ttlMs,
        me: null,
        peers: [],
        groups: [],
        hidden: [],
        rooms: {},
        disk: null,
        notice: null,
        journalEnabled: this.journal.enabled,
        personal: null,
        plugins: [],
        stagedPluginCount: 0,
        pendingPluginOffers: [],
        pluginFrameKey: null,
        pluginFeed: [],
      };
    }

    const myId = this.vault.cert.claims.id;
    const myPub = this.vault.cert.claims.staticPubRawB64;
    const rootPub = this.vault.cert.rootPubRawB64;

    const byId = new Map();
    for (const m of this.vault.directory?.activeMembers ?? []) {
      const id = Array.isArray(m) ? m[0] : m.id;
      const pub = Array.isArray(m) ? m[2] : m.staticPubRawB64;
      if (id === myId) continue;
      byId.set(id, { id, staticPubRawB64: pub, online: false, isKnownPeer: false, endpoint: null });
    }
    for (const [id, rec] of this.node.peers.entries()) {
      byId.set(id, {
        id,
        staticPubRawB64: rec.claims.staticPubRawB64,
        online: true,
        isKnownPeer: rec.isKnownPeer,
        endpoint: rec.endpoint,
      });
    }

    const peers = [];
    const hidden = [];
    for (const p of byId.values()) {
      const label = getPersonalLabel(this.vault, p.id);
      const seen = this.lanSeen.get(p.id);
      const card = this.vault.peerCards?.[p.id] || null;
      const item = {
        id: p.id,
        displayName: card?.displayName || formatDefaultUnknownName(p.id),
        statusText: card?.statusText || "",
        bio: card?.bio || "",
        online: p.online,
        lanSeen: Boolean(seen),
        lanEndpoint: seen ? `${seen.host}:${seen.port}` : null,
        isKnownPeer: p.isKnownPeer,
        label,
        endpoint: p.endpoint,
        safetyCode: p.staticPubRawB64 ? computeSafetyCode(rootPub, myPub, p.staticPubRawB64) : null,
        metrics: this.node.metrics?.getPeerSummary(p.id) || null,
      };
      if (label === "hidden") hidden.push(item);
      else peers.push(item);
    }

    const rank = (x) => (x.label === "best_friend" ? 0 : 1) * 2 + (x.online ? 0 : 1);
    peers.sort((a, b) => rank(a) - rank(b) || a.id.localeCompare(b.id));

    const groups = Object.values(this.node.groups).map((g) => ({
      id: g.groupId,
      name: g.name,
      memberIds: g.memberIds,
    }));

    const roomsObj = {};
    for (const [k, v] of this.rooms.entries()) roomsObj[k] = v;

    return {
      locked: false,
      screenLocked: false,
      uiProfile: this.uiProfile,
      hasAltUi: fs.existsSync(this.rootUiAltDir),
      customUiOverride: this.customUiOverride,
      ttlMs: this.ttlMs,
      me: {
        id: myId,
        displayName: this.vault.displayName || formatDefaultUnknownName(myId),
        port: this.actualNodePort,
        addrs: getLocalIPs().map((x) => `${x.ip}:${this.actualNodePort}`),
        dirVersion: getDirectoryVersion(this.vault),
      },
      needsEnroll: false,
      allowRemoteSelfDestruct: this.prefs?.allowRemoteSelfDestruct !== false,
      peers,
      groups,
      hidden,
      rooms: roomsObj,
      disk: this.node.files.getDiskUsage(),
      notice: this.vault.directory?.notice
        ? {
            version: Number(this.vault.directory.notice.version) || getDirectoryVersion(this.vault),
            title: sanitizeCliText(this.vault.directory.notice.title || "Thông báo Admin"),
            body: sanitizeCliText(this.vault.directory.notice.body),
            updatedAt: this.vault.directory.notice.updatedAt || null,
          }
        : null,
      journalEnabled: this.journal.enabled,
      personal: guardSync("E_CONFIG_CORRUPT", () => this.personal.getSpace()).value || null,
      plugins: this.pluginHost.listActive(),
      stagedPluginCount: this.pluginHost.listStaged().length,
      trustedPlugins: this.vault.directory?.trustedPlugins || [],
      pendingPluginOffers: [...this.pendingPluginOffers.values()],
      pluginFrameKey: this.pluginFrameSecret,
      pluginFeed: this.pluginFeed,
    };
  }

  _emitSse(event, data) {
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of this.sseClients) {
      try { res.write(payload); } catch {}
    }
  }

  _broadcastState() {
    this._emitSse("state", this.getPublicState());
  }

  _isAuthorized(req, allowQueryToken = false) {
    const host = String(req.headers.host || "");
    if (!/^(127\.0\.0\.1|localhost):\d+$/.test(host)) return false;
    const hdr = String(req.headers["x-itp-token"] || "");
    if (safeTokenEq(hdr, this.token)) return true;
    if (allowQueryToken) {
      const u = new URL(req.url, `http://${host}`);
      return safeTokenEq(u.searchParams.get("token") || "", this.token);
    }
    return false;
  }

  async _handleHttp(req, res) {
    const host = String(req.headers.host || "");
    if (!/^(127\.0\.0\.1|localhost):\d+$/.test(host)) {
      res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Forbidden host");
      return;
    }

    const u = new URL(req.url, `http://${host}`);
    if (req.method === "GET" && u.pathname === "/plugin-frame.html") {
      if (!safeTokenEq(u.searchParams.get("frameKey") || "", this.pluginFrameSecret)) {
        res.writeHead(401, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("Unauthorized frame");
        return;
      }
      if (this.locked || this.screenLocked) {
        res.writeHead(423, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("Locked");
        return;
      }
      const pluginId = String(u.searchParams.get("id") || "").trim();
      try {
        const { uiHtml } = this.pluginHost.getApprovedUiHtml(pluginId);
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Content-Security-Policy": PLUGIN_FRAME_CSP,
          "X-Content-Type-Options": "nosniff",
          "Cache-Control": "no-store",
        });
        res.end(uiHtml);
      } catch (e) {
        res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
        res.end(sanitizeCliText(e.message));
      }
      return;
    }
    if (u.pathname === "/" && !this.customUiOverride) {
      const fe = u.searchParams.get("fe");
      if (fe === "alt" && fs.existsSync(this.rootUiAltDir)) {
        this.uiProfile = "alt";
        this.uiDir = this.rootUiAltDir;
      } else if (fe === "default" && fs.existsSync(this.rootUiDefaultDir)) {
        this.uiProfile = "default";
        this.uiDir = this.rootUiDefaultDir;
      }
    }
    if (u.pathname.startsWith("/core/")) {
      return this._serveFromDir(this.coreUiDir, u.pathname.slice("/core/".length), res);
    }
    if (u.pathname.startsWith("/services/")) {
      return this._serveFromDir(this.servicesUiDir, u.pathname.slice("/services/".length), res);
    }
    if (u.pathname.startsWith("/api/")) {
      return this._handleApi(req, res, u.pathname);
    }
    return this._serveStatic(u.pathname, res);
  }

  _serveFromDir(baseDir, relPathRaw, res) {
    const cleanRel = String(relPathRaw || "").replace(/^\/+/, "");
    if (!cleanRel) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Not found");
      return false;
    }
    const abs = path.resolve(baseDir, cleanRel);
    const rel = path.relative(baseDir, abs);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel) || !fs.existsSync(abs) || !fs.lstatSync(abs).isFile()) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Not found");
      return false;
    }
    const ext = path.extname(abs).toLowerCase();
    res.writeHead(200, {
      "Content-Type": MIME_TYPES[ext] || "application/octet-stream",
      "Content-Security-Policy": CSP_HEADER,
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "no-store",
    });
    fs.createReadStream(abs).pipe(res);
    return true;
  }

  _serveStatic(reqPath, res) {
    const cleanRel = reqPath === "/" ? "index.html" : reqPath.replace(/^\/+/, "");
    const abs = path.resolve(this.uiDir, cleanRel);
    const rel = path.relative(this.uiDir, abs);
    if (rel && !rel.startsWith("..") && !path.isAbsolute(rel) && fs.existsSync(abs) && fs.lstatSync(abs).isFile()) {
      return this._serveFromDir(this.uiDir, cleanRel, res);
    }
    if (cleanRel.startsWith("vendor/")) {
      return this._serveFromDir(this.vendorUiDir, cleanRel.slice("vendor/".length), res);
    }
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Not found");
  }

  async _handleApi(req, res, pathname) {
    const sendJson = (code, obj) => {
      res.writeHead(code, {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      });
      res.end(JSON.stringify(obj));
    };

    if (req.method === "GET" && pathname === "/api/events") {
      if (!this._isAuthorized(req, true)) return sendJson(401, { error: "Sai hoặc thiếu token phiên" });
      if (this.closeGraceTimer) { clearTimeout(this.closeGraceTimer); this.closeGraceTimer = null; }
      this.sawClient = true;
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-store",
        Connection: "keep-alive",
      });
      this.sseClients.add(res);
      res.write(`event: state\ndata: ${JSON.stringify(this.getPublicState())}\n\n`);
      req.on("close", () => {
        this.sseClients.delete(res);
        if (!this.keepAlive && this.sawClient && this.sseClients.size === 0 && !this.closed) {
          const graceMs = Math.max(2500, this.switchingUntil - Date.now());
          this.closeGraceTimer = setTimeout(() => {
            if (this.sseClients.size === 0 && !this.closed) {
              this.close().then(() => this.onShutdown?.());
            }
          }, graceMs);
          this.closeGraceTimer.unref?.();
        }
      });
      return;
    }

    if (pathname.startsWith("/api/personal/assets/")) {
      if (!this._isAuthorized(req, true)) return sendJson(401, { error: "Sai hoặc thiếu token phiên" });
      if (this.locked || this.screenLocked) return sendJson(423, { error: "Phiên đang khóa" });
      const asset = guardSync("E_FILE_POLICY", () => {
        const rawName = decodeURIComponent(pathname.slice("/api/personal/assets/".length));
        return this.personal.resolveAssetFile(rawName);
      });
      if (!asset.ok || !asset.value) return sendJson(404, { error: "Không thấy asset hợp lệ" });
      res.writeHead(200, {
        "Content-Type": asset.value.mime,
        "Content-Length": asset.value.size,
        "Content-Security-Policy": CSP_HEADER,
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "no-store",
      });
      fs.createReadStream(asset.value.absPath).pipe(res);
      return;
    }

    if (req.method === "POST" && pathname === "/api/shelves/upload") {
      if (!this._isAuthorized(req, false)) return sendJson(401, { error: "Sai hoặc thiếu token phiên" });
      if (this.locked || this.screenLocked) return sendJson(423, { error: "Phiên đang khóa" });
      const u = new URL(req.url, `http://${req.headers.host}`);
      const shelfType = String(u.searchParams.get("shelfType") || "");
      const shelfId = String(u.searchParams.get("shelfId") || "");
      const subpath = String(u.searchParams.get("subpath") || "");
      const name = String(u.searchParams.get("name") || "");
      const expectedSize = Number(req.headers["content-length"] || 0);
      try {
        const saved = await this.shelves.receiveUploadStream(shelfType, shelfId, subpath, name, req, { expectedSize });
        return sendJson(200, { ok: true, file: saved });
      } catch (e) {
        return sendJson(400, { error: e.message, code: e.code || "E_FILE_POLICY" });
      }
    }

    if (!this._isAuthorized(req, false)) return sendJson(401, { error: "Sai hoặc thiếu token phiên" });

    try {
      if (req.method === "GET" && pathname === "/api/state") {
        return sendJson(200, this.getPublicState());
      }
      if (req.method === "GET" && pathname === "/api/ui/profile") {
        return sendJson(200, {
          ok: true,
          profile: this.uiProfile,
          hasAltUi: fs.existsSync(this.rootUiAltDir),
          customUiOverride: this.customUiOverride,
          uiDir: this.uiDir,
        });
      }
      if (req.method === "GET" && pathname === "/api/personal/me") {
        if (this.locked || this.screenLocked) return sendJson(423, { error: "Phiên đang khóa" });
        return sendJson(200, { ok: true, space: this.personal.getSpace() });
      }
      if (req.method === "GET" && pathname === "/api/personal/peer") {
        if (this.locked || this.screenLocked || !this.node) return sendJson(423, { error: "Phiên đang khóa" });
        const u = new URL(req.url, `http://${req.headers.host}`);
        const peerId = String(u.searchParams.get("id") || "");
        if (!peerId || !this.node.peers.has(peerId)) {
          return sendJson(404, { error: "Thành viên chưa online để xem bảng cá nhân" });
        }
        const reqId = crypto.randomUUID();
        const key = `${peerId}:${reqId}`;
        const data = await new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            this.pendingBoardReqs.delete(key);
            reject(new Error("Quá thời gian đọc bảng cá nhân của đối phương"));
          }, 2500);
          timer.unref?.();
          this.pendingBoardReqs.set(key, { resolve, reject, timer });
          this.node.cmd.send(peerId, BOARD_CTRL_CHANNEL, { op: "get", reqId }, { scope: "1-1", lane: "fast", internal: true });
        });
        return sendJson(200, { ok: true, peer: data });
      }
      if (req.method === "GET" && pathname === "/api/journal/status") {
        if (this.locked || this.screenLocked) return sendJson(423, { error: "Phiên đang khóa" });
        return sendJson(200, { ok: true, enabled: this.journal.enabled, pageSize: this.journal.pageSize, rooms: this.journal.listRooms() });
      }
      if (req.method === "GET" && pathname === "/api/journal/pages") {
        if (this.locked || this.screenLocked) return sendJson(423, { error: "Phiên đang khóa" });
        const u = new URL(req.url, `http://${req.headers.host}`);
        const roomKey = String(u.searchParams.get("roomKey") || "");
        return sendJson(200, { ok: true, roomKey, pages: this.journal.listPages(roomKey) });
      }
      if (req.method === "GET" && pathname === "/api/journal/page") {
        if (this.locked || this.screenLocked) return sendJson(423, { error: "Phiên đang khóa" });
        const u = new URL(req.url, `http://${req.headers.host}`);
        const roomKey = String(u.searchParams.get("roomKey") || "");
        const page = String(u.searchParams.get("page") || "");
        return sendJson(200, { ok: true, roomKey, page, messages: this.journal.readPage(roomKey, page) });
      }
      if (req.method === "GET" && pathname === "/api/downloads/list") {
        if (this.locked || this.screenLocked || !this.node) return sendJson(423, { error: "Phiên đang khóa" });
        const disk = this.node.files.getDiskUsage();
        const files = [];
        if (fs.existsSync(disk.saveDir)) {
          for (const ent of fs.readdirSync(disk.saveDir, { withFileTypes: true })) {
            if (!ent.isFile() || ent.isSymbolicLink() || ent.name.startsWith(".") || ent.name.endsWith(".part")) continue;
            const abs = path.join(disk.saveDir, ent.name);
            const st = guardSync("E_SOCKET_IO", () => fs.lstatSync(abs));
            if (!st.ok || st.value.isSymbolicLink()) continue;
            files.push({
              name: ent.name,
              size: st.value.size,
              updatedAt: st.value.mtime.toISOString(),
              path: abs,
            });
          }
          files.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
        }
        return sendJson(200, { ok: true, disk, files });
      }
      if (req.method === "GET" && pathname === "/api/metrics") {
        if (this.locked || this.screenLocked || !this.node) return sendJson(423, { error: "Phiên đang khóa" });
        return sendJson(200, { ok: true, peers: this.node.metrics?.getAllSummaries() || [] });
      }
      if (req.method === "GET" && pathname === "/api/plugins/list") {
        if (this.locked || this.screenLocked) return sendJson(423, { error: "Phiên đang khóa" });
        const examplesDir = path.resolve(import.meta.dirname, "..", "examples");
        let examples = [];
        if (fs.existsSync(examplesDir)) {
          examples = fs.readdirSync(examplesDir)
            .filter((n) => (n.endsWith(".mjs") || n.endsWith(".js")) && !n.startsWith("."))
            .map((name) => ({ name, path: path.join(examplesDir, name) }));
        }
        return sendJson(200, {
          ok: true,
          active: this.pluginHost.listActive(),
          staged: this.pluginHost.listStaged(),
          trustedPlugins: this.vault.directory?.trustedPlugins || [],
          pendingOffers: [...this.pendingPluginOffers.values()],
          examples,
          stagingDir: this.pluginHost.getStagingDir(),
          activeDir: this.pluginHost.getActiveDir(),
        });
      }
      if (req.method === "GET" && pathname === "/api/plugins/guide") {
        const candidates = [
          path.resolve(import.meta.dirname, "..", "examples", "HUONG-DAN-TAO-PLUGIN.md"),
          path.resolve(import.meta.dirname, "..", "HUONG-DAN-TAO-PLUGIN.md"),
          path.join(this._projectRoot(), "examples", "HUONG-DAN-TAO-PLUGIN.md"),
          path.join(this._projectRoot(), "HUONG-DAN-TAO-PLUGIN.md"),
        ];
        const foundPath = candidates.find((p) => fs.existsSync(p) && fs.lstatSync(p).isFile()) || null;
        const markdown = foundPath ? fs.readFileSync(foundPath, "utf8") : "";
        const promptMatch = /```text\r?\n([\s\S]*?)```/.exec(markdown);
        return sendJson(200, {
          ok: true,
          fileName: "HUONG-DAN-TAO-PLUGIN.md",
          foundPath,
          markdown,
          aiPrompt: promptMatch ? promptMatch[1].trim() : "",
        });
      }
      if (req.method === "GET" && pathname === "/api/plugins/network-catalog") {
        if (this.locked || this.screenLocked || !this.node) return sendJson(423, { error: "Phiên đang khóa" });
        const trustedList = this.vault.directory?.trustedPlugins || [];
        const activeLocal = this.pluginHost.listActive();
        const stagedLocal = this.pluginHost.listStaged();
        const localById = new Map(activeLocal.map((p) => [p.id, p]));
        const peerIds = [...this.node.peers.keys()];

        const peerResults = await Promise.allSettled(
          peerIds.map(async (peerId) => {
            const res = await this._sendPluginReq(peerId, { op: "catalog_req" }, 1200);
            return { peerId, plugins: Array.isArray(res.plugins) ? res.plugins : [] };
          })
        );

        const providersMap = new Map(); // `${id}:${sha256}` -> Set(peerId)
        const peerPlugins = [];
        for (const r of peerResults) {
          if (r.status !== "fulfilled") continue;
          const { peerId, plugins } = r.value;
          for (const p of plugins) {
            if (!p || !p.id || !p.sha256) continue;
            const k = `${p.id}:${p.sha256}`;
            if (!providersMap.has(k)) providersMap.set(k, new Set());
            providersMap.get(k).add(peerId);
            peerPlugins.push({ ...p, provider: peerId });
          }
        }

        const adminTrusted = trustedList.map((t) => {
          const loc = localById.get(t.id);
          const staged = stagedLocal.find((s) => s.manifest?.id === t.id && s.sha256 === t.sha256);
          return {
            ...t,
            adminTrusted: true,
            trustTier: "admin_verified",
            providers: [...(providersMap.get(`${t.id}:${t.sha256}`) || [])],
            localInstalled: Boolean(loc && loc.sha256 === t.sha256 && loc.integrityOk),
            localEnabled: Boolean(loc?.enabled),
            localStagedFile: staged?.fileName || null,
          };
        });

        const communityMap = new Map();
        const trustedKeys = new Set(trustedList.map((t) => `${t.id}:${t.sha256}`));
        for (const p of peerPlugins) {
          const k = `${p.id}:${p.sha256}`;
          if (trustedKeys.has(k)) continue;
          const loc = localById.get(p.id);
          if (!communityMap.has(k)) {
            communityMap.set(k, {
              id: p.id,
              name: p.name,
              version: p.version,
              mode: p.mode,
              icon: p.icon,
              description: p.description,
              fileName: p.fileName,
              sha256: p.sha256,
              adminTrusted: false,
              trustTier: "community",
              providers: [],
              localInstalled: Boolean(loc && loc.sha256 === p.sha256 && loc.integrityOk),
              localEnabled: Boolean(loc?.enabled),
              localStagedFile: stagedLocal.find((s) => s.manifest?.id === p.id && s.sha256 === p.sha256)?.fileName || null,
            });
          }
          communityMap.get(k).providers.push(p.provider);
        }

        const community = [...communityMap.values()].sort((a, b) => a.name.localeCompare(b.name));
        return sendJson(200, {
          ok: true,
          adminTrusted,
          community,
          allDiscoverable: [...adminTrusted, ...community],
        });
      }
      if (req.method === "GET" && pathname === "/api/plugins/inspect") {
        if (this.locked || this.screenLocked) return sendJson(423, { error: "Phiên đang khóa" });
        const u = new URL(req.url, `http://${req.headers.host}`);
        const fileName = String(u.searchParams.get("fileName") || "").trim();
        const inspected = this.pluginHost.inspectStaged(fileName);
        return sendJson(200, { ok: true, ...inspected });
      }
      if (req.method === "GET" && pathname === "/api/shelves/overview") {
        if (this.locked || this.screenLocked || !this.node) return sendJson(423, { error: "Phiên đang khóa" });
        const st = this.getPublicState();
        const ov = this.shelves.listOverview({ groups: this.node.groups, peers: st.peers });
        return sendJson(200, {
          ok: true,
          overview: ov,
          publicManifest: this.vault.directory?.publicShelf || null,
          onlinePeers: st.peers.filter((p) => p.online),
          allPeers: st.peers,
        });
      }
      if (req.method === "GET" && pathname === "/api/shelves/entries") {
        if (this.locked || this.screenLocked) return sendJson(423, { error: "Phiên đang khóa" });
        const u = new URL(req.url, `http://${req.headers.host}`);
        const data = this.shelves.listEntries(
          String(u.searchParams.get("shelfType") || ""),
          String(u.searchParams.get("shelfId") || ""),
          String(u.searchParams.get("subpath") || "")
        );
        return sendJson(200, { ok: true, ...data });
      }
      if (req.method === "GET" && pathname === "/api/shelves/remote-overview") {
        if (this.locked || this.screenLocked || !this.node) return sendJson(423, { error: "Phiên đang khóa" });
        const u = new URL(req.url, `http://${req.headers.host}`);
        const peerId = String(u.searchParams.get("peerId") || "");
        const data = await this._sendShelfReq(peerId, { op: "overview" });
        return sendJson(200, { ok: true, peerId, ...data });
      }
      if (req.method === "GET" && pathname === "/api/shelves/remote-entries") {
        if (this.locked || this.screenLocked || !this.node) return sendJson(423, { error: "Phiên đang khóa" });
        const u = new URL(req.url, `http://${req.headers.host}`);
        const peerId = String(u.searchParams.get("peerId") || "");
        const data = await this._sendShelfReq(peerId, {
          op: "list",
          shelfType: String(u.searchParams.get("shelfType") || ""),
          shelfId: String(u.searchParams.get("shelfId") || ""),
          subpath: String(u.searchParams.get("subpath") || ""),
        });
        return sendJson(200, { ok: true, peerId, ...data });
      }
      if (req.method !== "POST") return sendJson(405, { error: "Method not allowed" });

      const body = await readJsonBody(req);

      if (pathname === "/api/enroll") {
        const inviteCode = typeof body.inviteCode === "string" ? body.inviteCode : "";
        const displayName = typeof body.displayName === "string" ? body.displayName.trim() : "";
        const pin = typeof body.pin === "string" ? body.pin : DEFAULT_EASY_PIN;
        const bootPath = this._findBootstrapPath();
        if (!bootPath) return sendJson(404, { error: "Không thấy gói bootstrap.bundle.json để kích hoạt mã mời", code: "E_FILE_NOT_FOUND" });
        const bundle = JSON.parse(fs.readFileSync(bootPath, "utf8"));
        let vault;
        try {
          vault = enrollFromBootstrapBundle(this.vaultPath, bundle, { inviteCode, displayName, vaultPin: pin });
        } catch (err) {
          if (err?.code === "E_VAULT_LOCKED") {
            const hasNonDigits = !/^\d+$/.test(inviteCode);
            const decoyMsg = hasNonDigits
              ? "Lỗi định dạng: Vui lòng chỉ nhập mã số (0-9)!"
              : "Mã số chưa đúng, vui lòng kiểm tra lại!";
            return sendJson(400, { error: decoyMsg, code: "E_VAULT_LOCKED" });
          }
          throw err;
        }
        this.vault = vault;
        this.pin = pin;
        if (displayName) {
          this.personal.updateSpace({ displayName });
        }
        this.locked = false;
        this.screenLocked = false;
        await this._bootNode();
        this._broadcastState();
        return sendJson(200, { ok: true, state: this.getPublicState() });
      }

      if (pathname === "/api/self-destruct") {
        const lvl = Number(body.level || 2);
        const keepSaved = body.keepSavedNotebook !== false;
        const res = await executeSelfDestruct({
          level: lvl,
          keepSavedNotebook: keepSaved,
          projectRoot: this._projectRoot(),
          vaultPath: this.vaultPath,
          prefsPath: this.prefsPath,
          personalDir: this.personal.baseDir,
          metricsPath: this.node?.metrics?.filePath,
          uiServer: this,
          node: this.node,
          journal: this.journal,
          pluginHost: this.pluginHost,
          exitProcess: Boolean(body.exitProcess) && lvl === 3,
        });
        return sendJson(200, { ok: true, ...res });
      }

      if (pathname === "/api/unlock") {
        const pin = typeof body.pin === "string" ? body.pin : DEFAULT_EASY_PIN;
        const vault = loadSecretVault(this.vaultPath, pin);
        if (!vault.cert) return sendJson(400, { error: "Kho chưa có thẻ. Hãy import-token trước.", code: "E_VAULT_LOCKED" });
        if (this.node && this.vault) {
          Object.assign(this.vault, vault);
        } else {
          this.vault = vault;
        }
        this.pin = pin;
        if (typeof body.connPass === "string") this.connPass = body.connPass;
        this.locked = false;
        this.screenLocked = false;
        await this._bootNode();
        this._broadcastState();
        return sendJson(200, { ok: true, state: this.getPublicState() });
      }

      if (pathname === "/api/lock") {
        this.screenLocked = true;
        clearVaultKeyCache();
        this.pluginFrameSecret = crypto.randomBytes(24).toString("hex");
        this._broadcastState();
        return sendJson(200, { ok: true });
      }

      if (pathname === "/api/ui/switch-fe") {
        if (this.customUiOverride) {
          return sendJson(400, { error: "Phiên đang dùng --ui-dir tùy chỉnh, không thể chuyển FE tự động", code: "E_UI_ERR" });
        }
        const profile = body.profile === "alt" ? "alt" : body.profile === "default" ? "default" : null;
        if (!profile) return sendJson(400, { error: "Profile hợp lệ: default | alt", code: "E_UI_ERR" });
        const targetDir = profile === "alt" ? this.rootUiAltDir : this.rootUiDefaultDir;
        if (!fs.existsSync(targetDir)) {
          return sendJson(404, { error: `Chưa tìm thấy giao diện '${profile}'`, code: "E_FILE_NOT_FOUND" });
        }
        this.switchingUntil = Date.now() + 8000;
        this.uiProfile = profile;
        this.uiDir = targetDir;
        this.prefs.uiProfile = profile;
        if (this.prefsPath) {
          this.prefs = savePrefs(this.prefsPath, this.prefs);
        }
        this._broadcastState();
        return sendJson(200, { ok: true, profile, uiDir: this.uiDir });
      }

      if (pathname === "/api/ui/switch") {
        const mode = body.mode === "tab" ? "tab" : body.mode === "app" ? "app" : null;
        if (!mode) return sendJson(400, { error: "Mode hợp lệ: tab | app" });
        this.switchingUntil = Date.now() + 8000;
        const targetUrl = `http://127.0.0.1:${this.port}/?mode=${mode}#token=${this.token}`;
        if (mode === "tab") {
          const r = this.openTabFn?.(targetUrl) || { launched: false };
          return sendJson(200, { ok: true, mode, launched: Boolean(r.launched), url: targetUrl });
        }
        const prevProfile = this.browserProfileDir;
        const r = this.openAppFn?.(targetUrl) || { launched: false };
        if (r.browserProfileDir) this.browserProfileDir = r.browserProfileDir;
        if (prevProfile && prevProfile !== this.browserProfileDir) {
          guardSync("E_SOCKET_IO", () => fs.rmSync(prevProfile, { recursive: true, force: true }));
        }
        return sendJson(200, { ok: true, mode, launched: Boolean(r.launched), url: targetUrl });
      }

      if (this.locked || this.screenLocked || !this.node) {
        return sendJson(423, { error: "Phiên đang khóa" });
      }

      if (pathname === "/api/chat") {
        const { scope = "1-1", target, text } = body;
        if (typeof target !== "string" || !target || typeof text !== "string" || !text.trim()) {
          return sendJson(400, { error: "Thiếu người/nhóm nhận hoặc nội dung" });
        }
        const msgId = crypto.randomUUID();
        this.node.cmd.send(target, CHAT_CTRL_CHANNEL, { id: msgId, text }, { scope, lane: "auto", internal: true });
        const roomKey = scope === "group" ? `grp:${target}` : `dm:${target}`;
        const stored = this._pushMessage(roomKey, {
          id: msgId,
          roomKey,
          kind: "text",
          scope,
          from: this.vault.cert.claims.id,
          groupId: scope === "group" ? target : null,
          text: sanitizeCliText(text),
          mine: true,
          ts: Date.now(),
        });
        return sendJson(200, { ok: true, message: stored });
      }

      if (pathname === "/api/chat/edit") {
        const { roomKey, id, text, ts } = body;
        const rk = String(roomKey || "");
        const list = this.rooms.get(rk);
        const anyMatch = list?.find((m) => m.id === id);
        if (anyMatch?.systemLocked) {
          return sendJson(403, { error: "Tin nhắn có nhãn hệ thống không cho phép sửa trên giao diện" });
        }
        const target = anyMatch && anyMatch.kind === "text" ? anyMatch : null;
        if (!target || typeof text !== "string") return sendJson(404, { error: "Không thấy tin nhắn" });
        target.text = sanitizeCliText(text).slice(0, 64 * 1024);
        if (ts !== undefined && ts !== null && Number.isFinite(Number(ts))) {
          target.ts = Math.trunc(Number(ts));
        }
        target.editedLocally = true;
        if (this.journal.enabled || target.rawHash) {
          const updated = await this.journal.editMessage(rk, id, target.text, target.ts).catch(() => null);
          if (updated) {
            target.rawHash = updated.rawHash;
            target.editHash = updated.editHash;
          }
        }
        this._emitSse("chat:update", target);
        return sendJson(200, { ok: true, message: target });
      }

      if (pathname === "/api/personal/me") {
        const space = this.personal.updateSpace(body || {});
        if (typeof body?.displayName === "string" && this.vault?.cert) {
          const clean = sanitizeCliText(body.displayName).trim().slice(0, 48);
          this.vault.displayName = clean || formatDefaultUnknownName(this.vault.cert.claims.id);
          saveSecretVault(this.vaultPath, this.vault, this.pin);
        }
        if (this.node) {
          for (const peerId of this.node.peers.keys()) {
            this._pushMyCardToPeer(peerId);
          }
        }
        this._broadcastState();
        return sendJson(200, { ok: true, space, displayName: this.vault?.displayName || null });
      }

      if (pathname === "/api/personal/clear") {
        const scope = ["board", "profile", "assets", "all"].includes(body?.scope) ? body.scope : "all";
        const space = this.personal.clearSpace(scope);
        this._broadcastState();
        return sendJson(200, { ok: true, space });
      }

      if (pathname === "/api/journal/toggle") {
        const resToggle = await this.journal.setEnabled(Boolean(body?.enabled));
        this._broadcastState();
        return sendJson(200, { ok: true, enabled: resToggle.enabled });
      }

      if (pathname === "/api/journal/edit") {
        const { roomKey, uid, text, ts } = body || {};
        const rec = await this.journal.editMessage(String(roomKey || ""), String(uid || ""), text, ts);
        if (!rec) return sendJson(404, { error: "Không tìm thấy dòng tin trong nhật ký" });
        return sendJson(200, { ok: true, record: rec });
      }

      if (pathname === "/api/journal/delete-page") {
        const { roomKey, page } = body || {};
        const r = await this.journal.deletePage(String(roomKey || ""), String(page || ""));
        return sendJson(200, { ok: true, ...r });
      }

      if (pathname === "/api/journal/clear") {
        if (body?.roomKey) {
          await this.journal.clearRoom(String(body.roomKey));
        } else {
          await this.journal.clearAll();
        }
        return sendJson(200, { ok: true });
      }

      if (pathname === "/api/journal/dedup") {
        const resDedup = body?.roomKey
          ? await this.journal.dedupRoomPages(String(body.roomKey))
          : await this.journal.dedupAll();
        return sendJson(200, { ok: true, ...resDedup });
      }

      if (pathname === "/api/journal/delete-record") {
        const { roomKey, uid } = body || {};
        const r = await this.journal.deleteRecord(String(roomKey || ""), String(uid || ""));
        return sendJson(200, { ok: true, ...r });
      }

      if (pathname === "/api/chat/delete") {
        const rk = String(body?.roomKey || "");
        const id = String(body?.id || "");
        const list = this.rooms.get(rk);
        if (!list) return sendJson(404, { error: "Không thấy phòng" });
        const idx = list.findIndex((m) => m.id === id);
        if (idx === -1) return sendJson(404, { error: "Không thấy tin nhắn" });
        list.splice(idx, 1);
        this._emitSse("chat:deleted", { roomKey: rk, id });
        return sendJson(200, { ok: true, roomKey: rk, id });
      }

      if (pathname === "/api/chat/clear-room") {
        const rk = String(body?.roomKey || "");
        if (!rk) return sendJson(400, { error: "Thiếu roomKey" });
        this.rooms.delete(rk);
        this.pluginFeed = this.pluginFeed.filter((m) => m.roomKey !== rk);
        this._emitSse("chat:cleared", { roomKey: rk });
        return sendJson(200, { ok: true, roomKey: rk });
      }

      if (pathname === "/api/chat/clear") {
        this.rooms.clear();
        this.pluginFeed = [];
        let disk = this.node.files.getDiskUsage();
        if (body.clearFiles) {
          this.node.clearDownloads();
          disk = this.node.files.getDiskUsage();
        }
        this._emitSse("chat:cleared", { disk });
        this._broadcastState();
        return sendJson(200, { ok: true, disk });
      }

      if (pathname === "/api/chat/ttl") {
        const ttl = Number(body.ttlMs);
        if (!ALLOWED_TTLS.has(ttl)) return sendJson(400, { error: "TTL hợp lệ: 0 | 30000 | 300000" });
        this.ttlMs = ttl;
        this._broadcastState();
        return sendJson(200, { ok: true, ttlMs: ttl });
      }

      if (pathname === "/api/connect") {
        const targetId = String(body.id || "").trim();
        const addr = body.addr ? String(body.addr).trim() : null;
        try {
          await this.node.connectTo(targetId, addr);
        } catch (err) {
          const msg = String(err?.message || "");
          if (!addr && (msg.includes("Không tìm thấy") || msg.includes("Chưa có IP:Port"))) {
            return sendJson(404, {
              error: `Hiện chưa thấy '${targetId}' bật máy trong cùng mạng LAN. Khi đối phương online hệ thống sẽ tự dò (hoặc nhập thẳng IP:Port).`,
              code: "E_PEER_OFFLINE_LAN",
            });
          }
          throw err;
        }
        this._broadcastState();
        return sendJson(200, { ok: true });
      }

      if (pathname === "/api/sync") {
        const resSync = await this.node.syncDirectoryOnce();
        const radar = await this._scanLanStep({ forceConnect: true }).catch(() => ({ discovered: 0, connected: 0 }));
        this._broadcastState();
        return sendJson(200, { ...resSync, ...radar });
      }

      if (pathname === "/api/trust") {
        const id = String(body.id || "");
        const rec = this.node.peers.get(id);
        if (!rec) return sendJson(400, { error: `Cần kết nối với '${id}' trước` });
        trustPeer(this.vault, rec.claims, rec.endpoint);
        rec.isKnownPeer = true;
        if (rec.session) rec.session.isKnownPeer = true;
        saveSecretVault(this.vaultPath, this.vault, this.pin);
        this._broadcastState();
        return sendJson(200, { ok: true });
      }

      if (pathname === "/api/label") {
        const id = String(body.id || "");
        const label = String(body.label || "");
        setPersonalLabel(this.vault, id, label);
        saveSecretVault(this.vaultPath, this.vault, this.pin);
        if (label === "hidden") {
          const rec = this.node.peers.get(id);
          if (rec) rec.session._abort(`Đã ẩn '${id}'`);
        }
        this._broadcastState();
        return sendJson(200, { ok: true });
      }

      if (pathname === "/api/file/pick") {
        const picked = await openWindowsFilePicker();
        return sendJson(200, { ok: true, path: picked });
      }

      if (pathname === "/api/file/offer") {
        const { scope = "1-1", target, filePath, note = "" } = body;
        const cleanPath = String(filePath || "").trim().replace(/^"(.*)"$/, "$1");
        const offered = await this.node.offerFile(String(target || ""), cleanPath, { scope, note });
        const roomKey = scope === "group" ? `grp:${target}` : `dm:${target}`;
        this._pushMessage(roomKey, {
          id: `offer_${offered.offerId}`,
          roomKey,
          kind: "file",
          direction: "out",
          scope,
          from: this.vault.cert.claims.id,
          groupId: scope === "group" ? target : null,
          offer: {
            offerId: offered.offerId,
            name: offered.name,
            size: offered.size,
            sha256: offered.sha256,
            fileKind: offered.kind,
            note: sanitizeCliText(note),
            status: "offered",
            bytesReceived: offered.size,
          },
          mine: true,
          ts: Date.now(),
        });
        return sendJson(200, { ok: true, offer: offered });
      }

      if (pathname === "/api/file/pull") {
        const { from, offerId, saveAs = null, roomKey } = body;
        const pulled = await this.node.pullFile(String(from || ""), String(offerId || ""), {
          saveAs: saveAs ? String(saveAs) : null,
        });
        const list = this.rooms.get(String(roomKey || ""));
        const item = list?.find((m) => m.id === `offer_${offerId}`);
        if (item?.offer) {
          item.offer.status = "done";
          item.offer.savedPath = pulled.path;
          item.offer.name = pulled.name;
          item.offer.bytesReceived = pulled.size;
          this._emitSse("chat:update", item);
        }
        this._broadcastState();
        return sendJson(200, { ok: true, file: pulled });
      }

      if (pathname === "/api/file/reveal") {
        const targetPath = path.resolve(String(body.path || ""));
        const saveDir = this.node.files.getDiskUsage().saveDir;
        const rel = path.relative(saveDir, targetPath);
        if (!rel || rel.startsWith("..") || path.isAbsolute(rel) || !fs.existsSync(targetPath)) {
          return sendJson(403, { error: "Đường dẫn không thuộc thư mục downloads" });
        }
        revealInExplorer(targetPath);
        return sendJson(200, { ok: true });
      }

      if (pathname === "/api/downloads/clear") {
        const resClr = this.node.clearDownloads();
        this._broadcastState();
        return sendJson(200, { ok: true, ...resClr, disk: this.node.files.getDiskUsage() });
      }

      if (pathname === "/api/downloads/delete") {
        const cleanName = String(body?.name || "").trim();
        const saveDir = this.node.files.getDiskUsage().saveDir;
        if (!cleanName || cleanName !== path.basename(cleanName) || cleanName.includes("..") || cleanName.endsWith(".part")) {
          return sendJson(400, { error: "Tên file không hợp lệ" });
        }
        const abs = path.resolve(saveDir, cleanName);
        const rel = path.relative(saveDir, abs);
        if (!rel || rel.startsWith("..") || path.isAbsolute(rel) || !fs.existsSync(abs)) {
          return sendJson(404, { error: "Không thấy file trong downloads/" });
        }
        const st = fs.lstatSync(abs);
        if (st.isSymbolicLink() || !st.isFile()) {
          return sendJson(403, { error: "Từ chối xóa đối tượng không phải file" });
        }
        fs.rmSync(abs, { force: true });
        this._broadcastState();
        return sendJson(200, { ok: true, deleted: cleanName, disk: this.node.files.getDiskUsage() });
      }

      if (pathname === "/api/shelves/mkdir") {
        const { shelfType, shelfId, subpath = "", name } = body || {};
        return sendJson(200, { ok: true, ...this.shelves.createFolder(shelfType, shelfId, subpath, name) });
      }

      if (pathname === "/api/shelves/rename") {
        const { shelfType, shelfId, relPath, newName } = body || {};
        return sendJson(200, { ok: true, ...this.shelves.renameEntry(shelfType, shelfId, relPath, newName) });
      }

      if (pathname === "/api/shelves/delete") {
        const { shelfType, shelfId, relPath } = body || {};
        return sendJson(200, { ok: true, ...this.shelves.deleteEntry(shelfType, shelfId, relPath) });
      }

      if (pathname === "/api/shelves/import-file") {
        const { shelfType, shelfId, subpath = "", filePath } = body || {};
        const file = await this.shelves.importLocalFile(shelfType, shelfId, subpath, filePath);
        return sendJson(200, { ok: true, file });
      }

      if (pathname === "/api/shelves/rule") {
        const { shelfType, shelfId, enabled, requireTrust, limitBytes } = body || {};
        const rule = this.shelves.setShelfRule(shelfType, shelfId, { enabled, requireTrust, limitBytes });
        return sendJson(200, { ok: true, rule });
      }

      if (pathname === "/api/shelves/config") {
        const nextCfg = this.shelves.updateConfig(body || {});
        this.prefs.shelves = { ...(this.prefs.shelves || {}), ...nextCfg };
        if (this.prefsPath) {
          this.prefs = savePrefs(this.prefsPath, this.prefs);
          this.shelves.updateConfig(this.prefs.shelves);
        }
        return sendJson(200, { ok: true, config: this.shelves.config });
      }

      if (pathname === "/api/shelves/reveal") {
        const { shelfType, shelfId, relPath = "" } = body || {};
        const resolved = this.shelves.resolveReadableFile(shelfType, shelfId, relPath);
        revealInExplorer(resolved.absPath);
        return sendJson(200, { ok: true });
      }

      if (pathname === "/api/shelves/remote-pull") {
        const { peerId, shelfType, shelfId, relPath, saveAs = null } = body || {};
        const resPull = await this._sendShelfReq(String(peerId || ""), {
          op: "pull",
          shelfType: String(shelfType || ""),
          shelfId: String(shelfId || ""),
          relPath: String(relPath || ""),
        });
        const offerId = resPull?.offer?.offerId;
        if (!offerId) throw new Error("Không nhận được offerId từ kho đối phương");
        const pulled = await this.node.pullFile(String(peerId || ""), offerId, {
          saveAs: saveAs ? String(saveAs) : null,
        });
        this._broadcastState();
        return sendJson(200, { ok: true, file: pulled });
      }

      if (pathname === "/api/plugins/import-local") {
        const { srcPath = null, fileName = null, code = null, overwrite = false } = body || {};
        let inspected;
        if (code !== null && code !== undefined) {
          inspected = this.pluginHost.saveCodeToStaging(String(fileName || ""), String(code), { overwrite: Boolean(overwrite) });
        } else {
          let targetPath = String(srcPath || "").trim();
          // Allow shorthand example filename inside ../examples safely
          if (targetPath.startsWith("examples/")) {
            const safeBase = path.basename(targetPath);
            targetPath = path.resolve(import.meta.dirname, "..", "examples", safeBase);
          }
          inspected = this.pluginHost.importLocalToStaging(targetPath, { fileName, overwrite: Boolean(overwrite) });
        }
        this._broadcastState();
        return sendJson(200, { ok: true, staged: inspected });
      }

      if (pathname === "/api/plugins/delete-staged") {
        const { fileName } = body || {};
        const out = this.pluginHost.deleteFromStaging(String(fileName || ""));
        this._broadcastState();
        return sendJson(200, { ok: true, ...out });
      }

      if (pathname === "/api/plugins/pull") {
        const { fromPeerId, offerId } = body || {};
        const from = String(fromPeerId || "").trim();
        const oid = String(offerId || "").trim();
        const pulled = await this.node.plugins.pullPluginToStaging(from, oid);
        const k = `${from}:${oid}`;
        this.pendingPluginOffers.delete(k);
        const inspected = this.pluginHost.inspectStaged(pulled.name);
        this._broadcastState();
        return sendJson(200, { ok: true, pulled, staged: inspected });
      }

      if (pathname === "/api/plugins/offer") {
        const { pluginId = null, fileName = null, target, scope = "1-1", note = "" } = body || {};
        const tgt = String(target || "").trim();
        if (!tgt) return sendJson(400, { error: "Thiếu người hoặc nhóm nhận" });
        let sharePath;
        if (pluginId) {
          sharePath = this.pluginHost.getApprovedActivePath(String(pluginId)).absPath;
        } else {
          sharePath = path.join(this.pluginHost.getStagingDir(), path.basename(String(fileName || "")));
        }
        const offer = await this.node.plugins.offerPlugin(tgt, sharePath, {
          scope: scope === "group" ? "group" : "1-1",
          note: String(note || ""),
        });
        return sendJson(200, { ok: true, offer });
      }

      if (pathname === "/api/plugins/approve") {
        const { fileName, sha256 = null, allowHazards = false } = body || {};
        const plugin = this.pluginHost.approveFromStaging(String(fileName || ""), sha256 ? String(sha256) : null, {
          allowHazards: Boolean(allowHazards),
        });
        this._syncPluginSubscriptions();
        this._broadcastState();
        return sendJson(200, { ok: true, plugin });
      }

      if (pathname === "/api/plugins/toggle") {
        const { id, enabled } = body || {};
        const plugin = this.pluginHost.togglePlugin(String(id || ""), Boolean(enabled));
        this._syncPluginSubscriptions();
        this._broadcastState();
        return sendJson(200, { ok: true, plugin });
      }

      if (pathname === "/api/plugins/start") {
        const { id } = body || {};
        const pid = String(id || "").trim();
        const res = this.pluginHost.startWorker(pid, {
          onSend: (senderPluginId, msg) => {
            if (!this.node) return;
            const tgt = String(msg.target || "").trim();
            if (!tgt) return;
            const scope = msg.scope === "group" ? "group" : "1-1";
            this.node.cmd.send(tgt, msg.channel, msg.payload, { scope, lane: "fast" });
          },
          onLog: (senderPluginId, level, text) => {
            this._emitSse("warn", { message: `[Plugin ${senderPluginId}] (${level}) ${text}` });
          },
          onExit: () => this._broadcastState(),
        });
        this._syncPluginSubscriptions();
        this._broadcastState();
        return sendJson(200, { ok: true, ...res });
      }

      if (pathname === "/api/plugins/stop") {
        const { id } = body || {};
        const stopped = this.pluginHost.stopWorker(String(id || ""));
        this._broadcastState();
        return sendJson(200, { ok: true, stopped });
      }

      if (pathname === "/api/plugins/remove") {
        const { id } = body || {};
        const removed = this.pluginHost.removePlugin(String(id || ""));
        this._broadcastState();
        return sendJson(200, { ok: true, ...removed });
      }

      if (pathname === "/api/plugins/quick-install") {
        const { fromPeerId, pluginId, quickRun = true, expectedSha256 = null } = body || {};
        const from = String(fromPeerId || "").trim();
        const pid = String(pluginId || "").trim();
        if (!from || !pid) return sendJson(400, { error: "Thiếu fromPeerId hoặc pluginId" });

        // If already installed & matches expectedSha256 (when specified), return ready immediately
        const existing = this.pluginHost.listActive().find((p) => p.id === pid && p.integrityOk);
        if (existing && (!expectedSha256 || existing.sha256 === expectedSha256)) {
          if (!existing.enabled) this.pluginHost.togglePlugin(pid, true);
          this._syncPluginSubscriptions();
          this._broadcastState();
          return sendJson(200, { ok: true, status: "installed", plugin: this.pluginHost.listActive().find((p) => p.id === pid) });
        }

        const pullInfo = await this._sendPluginReq(from, { op: "pull_req", pluginId: pid }, 3000);
        const pulled = await this.node.plugins.pullPluginToStaging(from, pullInfo.offerId);
        this.pendingPluginOffers.delete(`${from}:${pullInfo.offerId}`);
        const staged = this.pluginHost.inspectStaged(pulled.name);

        if (quickRun && staged.safeForUi && (!expectedSha256 || staged.sha256 === String(expectedSha256).trim().toLowerCase())) {
          const plugin = this.pluginHost.quickApproveSafeUi(staged.fileName, { expectedSha256 });
          this._syncPluginSubscriptions();
          this._broadcastState();
          return sendJson(200, { ok: true, status: "installed", plugin, staged });
        }

        this._broadcastState();
        return sendJson(200, {
          ok: true,
          status: "needs_review",
          staged,
          reason: !staged.safeForUi
            ? (staged.parseError || "Plugin cần xem xét mã nguồn trong Tab Plugin trước khi duyệt (Worker hoặc có cảnh báo rủi ro)")
            : "SHA-256 không khớp bản kỳ vọng — vui lòng kiểm tra mã nguồn",
        });
      }

      if (pathname === "/api/plugins/card-update") {
        const { pluginId, scope = "1-1", target, card } = body || {};
        const pid = String(pluginId || "").trim();
        const tgt = String(target || "").trim();
        if (!pid || !tgt || !card) return sendJson(400, { error: "Thiếu pluginId, target hoặc card" });
        const { entry } = this.pluginHost.getApprovedActivePath(pid);
        const pScope = scope === "group" ? "group" : "1-1";
        const roomKey = pScope === "group" ? `grp:${tgt}` : `dm:${tgt}`;
        const cleanCard = this._sanitizePluginCard(card, entry);
        if (!cleanCard) return sendJson(400, { error: "Định dạng card không hợp lệ" });
        const updated = this._upsertPluginCard(roomKey, {
          plugin: entry,
          from: this.vault.cert.claims.id,
          scope: pScope,
          groupId: pScope === "group" ? tgt : null,
          card: cleanCard,
          mine: true,
        });
        return sendJson(200, { ok: true, message: updated });
      }

      if (pathname === "/api/plugins/send") {
        const { pluginId, scope = "1-1", target, channel, payload, card = null } = body || {};
        const pid = String(pluginId || "").trim();
        const ch = String(channel || "").trim();
        const tgt = String(target || "").trim();
        if (!tgt) return sendJson(400, { error: "Thiếu người hoặc nhóm nhận" });
        const entry = this.pluginHost.assertChannelAllowed(pid, ch);
        const pScope = scope === "group" ? "group" : "1-1";
        const sent = this.node.cmd.send(tgt, ch, payload, { scope: pScope, lane: "fast" });
        const roomKey = pScope === "group" ? `grp:${tgt}` : `dm:${tgt}`;
        const myId = this.vault.cert.claims.id;
        const item = this._pushPluginFeed({
          id: crypto.randomUUID(),
          pluginId: pid,
          roomKey,
          scope: pScope,
          from: myId,
          target: tgt,
          groupId: pScope === "group" ? tgt : null,
          channel: ch,
          payload,
          mine: true,
          ts: Date.now(),
        });

        let cleanCard = null;
        if (card) {
          cleanCard = this._sanitizePluginCard(card, entry);
          if (cleanCard) {
            this._upsertPluginCard(roomKey, {
              plugin: entry,
              from: myId,
              scope: pScope,
              groupId: pScope === "group" ? tgt : null,
              card: cleanCard,
              mine: true,
            });
            guardSync("E_CMD_LIMIT", () =>
              this.node.cmd.send(
                tgt,
                PLUGIN_CTRL_CHANNEL,
                {
                  op: "plugin_card",
                  scope: pScope,
                  groupId: pScope === "group" ? tgt : null,
                  plugin: {
                    id: entry.id,
                    name: entry.name,
                    version: entry.version,
                    icon: entry.icon,
                    mode: entry.mode,
                    sha256: entry.sha256,
                  },
                  card: cleanCard,
                },
                { scope: pScope, lane: "fast", internal: true }
              )
            );
          }
        }
        return sendJson(200, { ok: true, sent, item, card: cleanCard });
      }

      return sendJson(404, { error: "Endpoint không tồn tại" });
    } catch (e) {
      return sendJson(400, { error: e.message, code: e.code || "E_UI_ERR" });
    }
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    if (this.ttlTimer) clearInterval(this.ttlTimer);
    if (this.lanRadarTimer) clearInterval(this.lanRadarTimer);
    if (this.closeGraceTimer) clearTimeout(this.closeGraceTimer);
    this.rooms.clear();
    this.pendingPluginOffers.clear();
    this.pluginFeed = [];
    this.subscribedPluginChannels.clear();
    this.pluginHost.stopAll();
    for (const res of this.sseClients) {
      try { res.end(); } catch {}
    }
    this.sseClients.clear();
    for (const w of this.pendingBoardReqs.values()) {
      clearTimeout(w.timer);
      w.reject(new Error("Đã đóng cầu UI"));
    }
    this.pendingBoardReqs.clear();
    for (const w of this.pendingShelfReqs.values()) {
      clearTimeout(w.timer);
      w.reject(new Error("Đã đóng cầu UI"));
    }
    this.pendingShelfReqs.clear();
    for (const w of this.pendingPluginReqs.values()) {
      clearTimeout(w.timer);
      w.reject(new Error("Đã đóng cầu UI"));
    }
    this.pendingPluginReqs.clear();
    await this.journal.close().catch(() => {});
    this.node?.closeAll();
    clearVaultKeyCache();
    this.server?.closeAllConnections?.();
    await new Promise((resolve) => (this.server ? this.server.close(resolve) : resolve()));
    if (this.browserProfileDir) {
      guardSync("E_SOCKET_IO", () => fs.rmSync(this.browserProfileDir, { recursive: true, force: true, maxRetries: 3 }));
    }
  }
}
