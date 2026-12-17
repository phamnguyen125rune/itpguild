import crypto from "node:crypto";
import dgram from "node:dgram";
import { EventEmitter } from "node:events";
import net from "node:net";
import os from "node:os";
import tls from "node:tls";
import {
  computeDeniableAuthMac,
  computeUdpTargetTag,
  decryptGroupBinary,
  encryptForGroupBinary,
  openUdpQuery,
  openUdpReply,
  packUdpQuery,
  packUdpReply,
  parseGroupHeader,
  verifyPublicCert,
} from "./crypto.mjs";
import { BIN_KIND_DATA_CMD, BIN_KIND_FAST_CMD, BIN_KIND_FILE_CHUNK, CoreError, guardEmitter, guardSync, toCoreError } from "./errors.mjs";
import { PeerMetrics } from "./peer_metrics.mjs";
import { defaultPrefs } from "./prefs.mjs";
import { CommandWire } from "./wire_commands.mjs";
import { FileWire } from "./wire_files.mjs";
import { PluginWire } from "./wire_plugins.mjs";
import {
  applyDirectorySnapshot,
  checkKnownPeer,
  getDirectoryVersion,
  getPersonalLabel,
  getRevokedCertIds,
  unlockGroupsInRam,
} from "./vault.mjs";

const TLS_CIPHERS = "TLS_CHACHA20_POLY1305_SHA256:TLS_AES_256_GCM_SHA384";
const MAX_LINE_BYTES = 4 * 1024 * 1024;
const MAX_HANDSHAKE_BUF = 64 * 1024;

export { BIN_KIND_DATA_CMD, BIN_KIND_FAST_CMD, BIN_KIND_FILE_CHUNK };
const VALID_BIN_KINDS = new Set([BIN_KIND_FAST_CMD, BIN_KIND_DATA_CMD, BIN_KIND_FILE_CHUNK]);

function parsePortStrict(rawPort) {
  const n = Number(rawPort);
  if (!rawPort || !/^\d+$/.test(rawPort) || !Number.isInteger(n) || n < 1 || n > 65535) {
    throw new CoreError("E_SOCKET_IO", `Cổng không hợp lệ (1-65535): ${rawPort}`);
  }
  return n;
}

export function parseHostPort(addr, defaultPort = 7777) {
  const s = String(addr || "").trim();
  if (!s) throw new CoreError("E_SOCKET_IO", "Thiếu địa chỉ IP:Port");
  if (s.startsWith("[")) {
    const closeIdx = s.indexOf("]");
    if (closeIdx === -1) throw new CoreError("E_SOCKET_IO", `Địa chỉ IPv6 không hợp lệ: ${s}`);
    const host = s.slice(1, closeIdx);
    if (!host) throw new CoreError("E_SOCKET_IO", "Thiếu địa chỉ IPv6");
    const rest = s.slice(closeIdx + 1);
    if (!rest) return { host, port: defaultPort };
    if (!rest.startsWith(":")) throw new CoreError("E_SOCKET_IO", `Địa chỉ IPv6 không hợp lệ: ${s}`);
    return { host, port: parsePortStrict(rest.slice(1)) };
  }
  const colonCount = (s.match(/:/g) || []).length;
  if (colonCount === 1) {
    const idx = s.indexOf(":");
    const host = s.slice(0, idx);
    if (!host) throw new CoreError("E_SOCKET_IO", "Thiếu địa chỉ IP/Host");
    return { host, port: parsePortStrict(s.slice(idx + 1)) };
  }
  return { host: s, port: defaultPort };
}

class ReplayCache {
  constructor(ttlMs = 60000, maxEntries = 4096) {
    this.ttlMs = ttlMs;
    this.maxEntries = maxEntries;
    this.seen = new Map();
  }
  seenOrAdd(nonceBuf) {
    const key = nonceBuf.toString("hex");
    const now = Date.now();
    const exp = this.seen.get(key);
    if (exp && exp > now) return true;
    if (this.seen.size >= this.maxEntries) {
      for (const [k, t] of this.seen) if (t <= now) this.seen.delete(k);
      if (this.seen.size >= this.maxEntries) this.seen.delete(this.seen.keys().next().value);
    }
    this.seen.set(key, now + this.ttlMs);
    return false;
  }
}

function publicCertView(cert) {
  return { rootPubRawB64: cert.rootPubRawB64, claims: cert.claims, rootSigB64: cert.rootSigB64 };
}

function safeEqB64(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const ba = Buffer.from(a, "base64");
  const bb = Buffer.from(b, "base64");
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

/**
 * PeerSession running inside a standard TLS 1.3 (PSK + ECDHE) socket.
 * TLS 1.3 handles key rotation, nonces, replay, and framing automatically.
 */
export class PeerSession extends EventEmitter {
  constructor({
    socket,
    isInitiator,
    vault,
    expectedPeerId = null,
    connectionPassword = "",
    requireKnownPeer = false,
    heartbeatIntervalMs = 12000,
    offlineTimeoutMs = 28000,
    handshakeTimeoutMs = 5000,
    fastMaxBytes = 16 * 1024,
    standardMaxBytes = 512 * 1024,
    maxHighWatermarkBytes = 2 * 1024 * 1024,
    onDirectoryApplied,
  }) {
    super();
    if (!vault?.cert?.networkKeyHex) throw new CoreError("E_VAULT_LOCKED", "Thiếu thẻ hoặc NetworkKey");
    this.socket = socket;
    this.isInitiator = isInitiator;
    this.vault = vault;
    this.expectedPeerId = expectedPeerId;
    this.connectionPassword = connectionPassword;
    this.requireKnownPeer = requireKnownPeer;
    this.heartbeatIntervalMs = heartbeatIntervalMs;
    this.offlineTimeoutMs = offlineTimeoutMs;
    this.fastMaxBytes = fastMaxBytes;
    this.standardMaxBytes = standardMaxBytes;
    this.maxHighWatermarkBytes = maxHighWatermarkBytes;
    this.onDirectoryApplied = onDirectoryApplied;

    this.state = isInitiator ? "WAIT_H2" : "WAIT_H1";
    this.buf = Buffer.alloc(0);
    this.fastQueue = [];
    this.bulkQueue = [];
    this.queuedBytes = 0;
    this.waitingDrain = false;
    this.myNonceB64 = crypto.randomBytes(16).toString("base64");
    this.initNonceB64 = isInitiator ? this.myNonceB64 : null;
    this.respNonceB64 = isInitiator ? null : this.myNonceB64;

    this.peerClaims = null;
    this.peerDirVersion = 0;
    this.peerWaitSnapshot = false;
    this.isKnownPeer = false;
    this.superseded = false;
    this.lastSeenAt = Date.now();
    this.hbTimer = null;

    this.hsTimer = setTimeout(() => {
      if (this.state !== "READY" && this.state !== "CLOSED") {
        this._abortLocal(new CoreError("E_HANDSHAKE_TIMEOUT").message);
      }
    }, handshakeTimeoutMs);
    this.hsTimer.unref?.();

    socket.on("data", (chunk) => this._onData(chunk));
    socket.on("drain", () => {
      this.waitingDrain = false;
      this._flush();
      this.emit("drain:bulk");
    });
    socket.on("close", () => this._cleanup("socket closed"));
    guardEmitter(socket, "E_SOCKET_IO", (err) => this._cleanup(err.message));

    if (isInitiator) {
      this._send({ t: "h1", cert: publicCertView(vault.cert), dirVersion: getDirectoryVersion(vault), nonce: this.myNonceB64 });
    }
  }

  _enqueue(frameBuf, priority = "fast", bypassLimit = false) {
    if (this.socket.destroyed || this.state === "CLOSED") return false;
    if (!bypassLimit) {
      const cap = priority === "bulk" ? this.maxHighWatermarkBytes : this.maxHighWatermarkBytes * 2;
      if (this.queuedBytes + frameBuf.length > cap || (priority === "bulk" && this.socket.writableLength > this.maxHighWatermarkBytes)) {
        return false;
      }
    }
    if (priority === "bulk") this.bulkQueue.push(frameBuf);
    else this.fastQueue.push(frameBuf);
    this.queuedBytes += frameBuf.length;
    this._flush();
    return true;
  }

  _flush() {
    if (this.waitingDrain || this.socket.destroyed) return;
    while (this.fastQueue.length > 0 || this.bulkQueue.length > 0) {
      // Fast queue always pre-empts bulk chunks to eliminate Head-of-Line blocking
      const frame = this.fastQueue.length > 0 ? this.fastQueue.shift() : this.bulkQueue.shift();
      this.queuedBytes = Math.max(0, this.queuedBytes - frame.length);
      const ok = this.socket.write(frame);
      if (!ok) {
        this.waitingDrain = true;
        break;
      }
    }
    if (!this.waitingDrain && this.bulkQueue.length === 0) {
      this.emit("drain:bulk");
    }
  }

  isBulkBusy() {
    return this.waitingDrain || this.queuedBytes > this.maxHighWatermarkBytes || this.socket.writableLength > this.maxHighWatermarkBytes;
  }

  waitBulkDrain() {
    if (!this.isBulkBusy() || this.state === "CLOSED" || this.socket.destroyed) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        this.removeListener("drain:bulk", done);
        this.removeListener("close", done);
        resolve();
      };
      this.once("drain:bulk", done);
      this.once("close", done);
    });
  }

  waitBulkFlushed() {
    if ((this.bulkQueue.length === 0 && !this.waitingDrain) || this.state === "CLOSED" || this.socket.destroyed) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      const check = () => {
        if ((this.bulkQueue.length === 0 && !this.waitingDrain) || this.state === "CLOSED" || this.socket.destroyed) {
          this.removeListener("drain:bulk", check);
          this.removeListener("close", check);
          resolve();
        }
      };
      this.on("drain:bulk", check);
      this.once("close", check);
    });
  }

  _send(obj, priority = "fast", bypassLimit = false) {
    const raw = Buffer.from(JSON.stringify(obj) + "\n", "utf8");
    return this._enqueue(raw, priority, bypassLimit);
  }

  sendBinaryFrame(kind, payloadBuf, priority = "fast") {
    if (this.state !== "READY") throw new CoreError("E_SOCKET_IO", "Phiên chưa sẵn sàng");
    if (!VALID_BIN_KINDS.has(kind)) throw new CoreError("E_FRAME_BAD", `Loại khung nhị phân không hợp lệ: ${kind}`);
    if (!Buffer.isBuffer(payloadBuf) || payloadBuf.length > MAX_LINE_BYTES) {
      throw new CoreError("E_FRAME_BAD", "Payload nhị phân vượt giới hạn khung");
    }
    const hdr = Buffer.allocUnsafe(6);
    hdr[0] = 0x00;
    hdr[1] = kind;
    hdr.writeUInt32BE(payloadBuf.length, 2);
    const frame = Buffer.concat([hdr, payloadBuf]);
    if (!this._enqueue(frame, priority, false)) {
      throw new CoreError("E_BACKPRESSURE", "Đường truyền đang bận, cần chờ xả đệm");
    }
  }

  _onData(chunk) {
    this.lastSeenAt = Date.now();
    const binChunk = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
    this.buf = this.buf.length === 0 ? binChunk : Buffer.concat([this.buf, binChunk]);
    const limit = this.state === "READY" ? MAX_LINE_BYTES : MAX_HANDSHAKE_BUF;
    if (this.buf.length > limit) {
      return this._abort(new CoreError("E_FRAME_BAD", "Vượt giới hạn bộ đệm").message);
    }

    while (this.state !== "CLOSED" && this.buf.length > 0) {
      if (this.buf[0] === 0x00) {
        if (this.state !== "READY") {
          return this._abort(new CoreError("E_FRAME_BAD", "Khung nhị phân không hợp lệ trước READY").message);
        }
        if (this.buf.length < 6) break;
        const kind = this.buf[1];
        const len = this.buf.readUInt32BE(2);
        if (len > MAX_LINE_BYTES) {
          return this._abort(new CoreError("E_FRAME_BAD", "Khung nhị phân vượt giới hạn kích thước").message);
        }
        if (this.buf.length < 6 + len) break;
        const framePayload = Buffer.from(this.buf.subarray(6, 6 + len));
        this.buf = this.buf.subarray(6 + len);
        const handledBin = guardSync("E_FRAME_BAD", () => this._handleBinary(kind, framePayload));
        if (!handledBin.ok) return this._abort(handledBin.error.message);
        continue;
      }

      const idx = this.buf.indexOf(0x0a);
      if (idx === -1) break;
      const line = this.buf.subarray(0, idx).toString("utf8").trim();
      this.buf = this.buf.subarray(idx + 1);
      if (!line) continue;
      const parsed = guardSync("E_FRAME_BAD", () => JSON.parse(line));
      if (!parsed.ok) return this._abort(parsed.error.message);
      const handled = guardSync("E_FRAME_BAD", () => this._handle(parsed.value));
      if (!handled.ok) return this._abort(handled.error.message);
    }
  }

  _handleBinary(kind, payload) {
    if (this.state !== "READY" || !VALID_BIN_KINDS.has(kind)) {
      return this._abort(new CoreError("E_FRAME_BAD", `Khung nhị phân không hợp lệ (${kind})`).message);
    }
    if (kind === BIN_KIND_FAST_CMD && payload.length > this.fastMaxBytes + 600) {
      return this._abort(new CoreError("E_CMD_LIMIT", "Lệnh nhanh vượt quá trần fastMaxBytes").message);
    }
    if (kind === BIN_KIND_DATA_CMD && payload.length > this.standardMaxBytes + 600) {
      return this._abort(new CoreError("E_CMD_LIMIT", "Dữ liệu lệnh vượt quá trần standardMaxBytes").message);
    }
    this.emit("data:binary", { from: this.peerClaims.id, isKnownPeer: this.isKnownPeer, kind, payload });
  }

  _checkPeerAndTrust(cert) {
    const check = verifyPublicCert(cert, this.vault.cert.rootPubRawB64, getRevokedCertIds(this.vault));
    if (!check.ok) return { ok: false, reason: check.reason };
    if (check.claims.id === this.vault.cert.claims.id) {
      return { ok: false, reason: "Không thể tự kết nối với chính mình" };
    }
    if (this.expectedPeerId && check.claims.id !== this.expectedPeerId) {
      return { ok: false, reason: `Sai danh tính peer: mong đợi '${this.expectedPeerId}' nhưng nhận '${check.claims.id}'` };
    }
    if (getPersonalLabel(this.vault, check.claims.id) === "hidden") {
      return { ok: false, reason: `Thành viên '${check.claims.id}' đang bị ẩn` };
    }
    this.isKnownPeer = checkKnownPeer(this.vault, check.claims).isKnownPeer;
    if (this.requireKnownPeer && !this.isKnownPeer) {
      return { ok: false, reason: `'${check.claims.id}' chưa có trong danh bạ cá nhân` };
    }
    return { ok: true, claims: check.claims };
  }

  _computeAuthMac(peerStaticPubRawB64, label) {
    return guardSync("E_CRYPTO_KEY", () => {
      if (typeof this.socket.exportKeyingMaterial !== "function") {
        throw new CoreError("E_CRYPTO_KEY", "Socket thiếu exportKeyingMaterial (Channel Binding)");
      }
      const tlsChannelBinding = this.socket.exportKeyingMaterial(32, "EXPORTER-itp-auth-v3");
      return computeDeniableAuthMac({
        myStaticPrivRawB64: this.vault.cert.staticPrivRawB64,
        peerStaticPubRawB64,
        initNonceB64: this.initNonceB64,
        respNonceB64: this.respNonceB64,
        connectionPassword: this.connectionPassword,
        tlsChannelBinding,
        label,
      });
    });
  }

  _handle(msg) {
    if (!msg || typeof msg !== "object" || Array.isArray(msg)) {
      return this._abort(new CoreError("E_FRAME_BAD", "Gói JSON không phải object").message);
    }
    if (msg.t === "abort") return this._abortLocal(msg.r || "Từ chối kết nối");

    if (this.state === "WAIT_H1" && msg.t === "h1") {
      if (typeof msg.nonce !== "string" || Buffer.from(msg.nonce, "base64").length !== 16) {
        return this._abort(new CoreError("E_FRAME_BAD", "Nonce bắt tay không đủ 16 bytes").message);
      }
      const guarded = guardSync("E_FRAME_BAD", () => this._checkPeerAndTrust(msg.cert));
      if (!guarded.ok) return this._abort(guarded.error.message);
      if (!guarded.value.ok) return this._abort(guarded.value.reason);

      this.peerClaims = guarded.value.claims;
      this.initNonceB64 = String(msg.nonce || "");
      const claimedVer = Number(msg.dirVersion) || 0;
      const localVer = getDirectoryVersion(this.vault);
      this.peerWaitSnapshot = claimedVer > localVer;
      this.peerDirVersion = Math.min(claimedVer, localVer);

      const mac = this._computeAuthMac(this.peerClaims.staticPubRawB64, "R");
      if (!mac.ok) return this._abort(mac.error.message);
      this.state = "WAIT_H3";
      this._send({
        t: "h2",
        cert: publicCertView(this.vault.cert),
        dirVersion: localVer,
        nonce: this.respNonceB64,
        mac: mac.value,
      });
      return;
    }

    if (this.state === "WAIT_H2" && msg.t === "h2") {
      if (typeof msg.nonce !== "string" || Buffer.from(msg.nonce, "base64").length !== 16) {
        return this._abort(new CoreError("E_FRAME_BAD", "Nonce bắt tay không đủ 16 bytes").message);
      }
      const guarded = guardSync("E_FRAME_BAD", () => this._checkPeerAndTrust(msg.cert));
      if (!guarded.ok) return this._abort(guarded.error.message);
      if (!guarded.value.ok) return this._abort(guarded.value.reason);

      this.peerClaims = guarded.value.claims;
      this.respNonceB64 = String(msg.nonce || "");
      const claimedVer = Number(msg.dirVersion) || 0;
      const localVer = getDirectoryVersion(this.vault);
      this.peerWaitSnapshot = claimedVer > localVer;
      this.peerDirVersion = Math.min(claimedVer, localVer);

      const expectedR = this._computeAuthMac(this.peerClaims.staticPubRawB64, "R");
      if (!expectedR.ok || !safeEqB64(msg.mac, expectedR.value)) {
        return this._abort(new CoreError("E_AUTH_PSK").message);
      }
      const myMac = this._computeAuthMac(this.peerClaims.staticPubRawB64, "I");
      if (!myMac.ok) return this._abort(myMac.error.message);
      this._send({ t: "h3", mac: myMac.value });
      this._enterReady();
      return;
    }

    if (this.state === "WAIT_H3" && msg.t === "h3") {
      const expectedI = this._computeAuthMac(this.peerClaims.staticPubRawB64, "I");
      if (!expectedI.ok || !safeEqB64(msg.mac, expectedI.value)) {
        return this._abort(new CoreError("E_AUTH_PSK").message);
      }
      this._enterReady();
      return;
    }

    if (this.state !== "READY") {
      return this._abort(new CoreError("E_FRAME_BAD", `Gói '${String(msg.t)}' không hợp lệ ở trạng thái ${this.state}`).message);
    }

    if (msg.t === "ping") return this._send({ t: "pong" });
    if (msg.t === "pong") return this.emit("pong", this.lastSeenAt);

    if (msg.t === "dir") {
      const appGuard = guardSync("E_FRAME_BAD", () => applyDirectorySnapshot(this.vault, msg.d));
      if (!appGuard.ok) return this._abort(appGuard.error.message);
      const applied = appGuard.value;
      if (applied.updated) {
        this.peerDirVersion = msg.d.version;
        this.onDirectoryApplied?.(applied);
        if (getRevokedCertIds(this.vault).includes(this.peerClaims.certId)) {
          return this._abort("Đối phương vừa bị cấm trong phiên bản danh bạ mới");
        }
      } else {
        const reasonLower = (applied.reason || "").toLowerCase();
        if (reasonLower.includes("giả mạo") || reasonLower.includes("khác root") || reasonLower.includes("sai định dạng")) {
          return this._abort(applied.reason);
        }
      }
      return;
    }

    if (msg.t === "1to1") {
      if (typeof msg.ch !== "string" || !msg.ch || Buffer.byteLength(msg.ch, "utf8") > 255) {
        return this._abort(new CoreError("E_FRAME_BAD", "Kênh 1-1 không hợp lệ hoặc vượt quá 255 bytes").message);
      }
      this.emit("data:1to1", { from: this.peerClaims.id, isKnownPeer: this.isKnownPeer, channel: msg.ch, payload: msg.p });
      return;
    }
    if (msg.t === "grp") {
      if (typeof msg.pkt !== "string" || !msg.pkt) {
        return this._abort(new CoreError("E_FRAME_BAD", "Gói nhóm thiếu payload").message);
      }
      this.emit("data:group", { from: this.peerClaims.id, pktB64: msg.pkt });
      return;
    }
    return this._abort(new CoreError("E_FRAME_BAD", `Loại gói không hợp lệ ở trạng thái READY: ${String(msg.t)}`).message);
  }

  _enterReady() {
    if (this.hsTimer) clearTimeout(this.hsTimer);
    this.state = "READY";
    const myVer = getDirectoryVersion(this.vault);
    if (myVer > this.peerDirVersion && this.vault.directory) {
      this.peerDirVersion = myVer;
      this.sendDirectory(this.vault.directory);
    }

    this.hbTimer = setInterval(() => {
      if (this.state !== "READY") return;
      if (Date.now() - this.lastSeenAt > this.offlineTimeoutMs) {
        return this._abort("Quá thời gian chờ phản hồi (Offline)");
      }
      this._send({ t: "ping" });
    }, this.heartbeatIntervalMs);
    this.hbTimer.unref?.();

    this.emit("ready", { claims: this.peerClaims, isKnownPeer: this.isKnownPeer });
  }

  sendDirectory(d) {
    if (this.state === "READY") this._send({ t: "dir", d });
  }

  sendData1to1(channel, payload) {
    if (this.state !== "READY") throw new CoreError("E_SOCKET_IO", "Phiên chưa sẵn sàng");
    if (Buffer.byteLength(channel, "utf8") > 255) throw new CoreError("E_FRAME_BAD", "Tên channel vượt quá 255 bytes");
    this._send({ t: "1to1", ch: channel, p: payload });
  }

  sendGroupB64(pktB64) {
    if (this.state === "READY") this._send({ t: "grp", pkt: pktB64 });
  }

  _abort(reason) {
    this._send({ t: "abort", r: reason }, "fast", true);
    this._abortLocal(reason);
  }

  _abortLocal(reason) {
    this.emit("rejected", reason);
    this.socket.destroy();
    this._cleanup(reason);
  }

  _cleanup(reason) {
    if (this.state === "CLOSED") return;
    this.state = "CLOSED";
    if (this.hsTimer) clearTimeout(this.hsTimer);
    if (this.hbTimer) clearInterval(this.hbTimer);
    this.buf = Buffer.alloc(0);
    this.fastQueue = [];
    this.bulkQueue = [];
    this.queuedBytes = 0;
    this.emit("close", reason);
  }
}

export function getLocalIPs() {
  const out = [];
  for (const [iface, list] of Object.entries(os.networkInterfaces())) {
    for (const a of list ?? []) {
      if (a.family === "IPv4" && !a.internal) out.push({ iface, ip: a.address });
    }
  }
  return out;
}

export function getBroadcastTargets() {
  const targets = new Set(["255.255.255.255", "127.0.0.1"]);
  const toInt = (ip) => ip.split(".").reduce((a, o) => ((a << 8) | Number(o)) >>> 0, 0);
  const toIp = (n) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join(".");
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list ?? []) {
      if (a.family === "IPv4" && !a.internal && !a.address.startsWith("169.254.") && a.netmask) {
        targets.add(toIp((toInt(a.address) | (~toInt(a.netmask) >>> 0)) >>> 0));
      }
    }
  }
  return [...targets];
}

function tcpDial(host, port, ms = 2500) {
  return new Promise((resolve, reject) => {
    const s = net.createConnection({ host, port });
    const t = setTimeout(() => { s.destroy(); reject(new CoreError("E_SOCKET_IO", `Timeout TCP ${host}:${port}`)); }, ms);
    s.once("connect", () => { clearTimeout(t); resolve(s); });
    s.once("error", (e) => { clearTimeout(t); reject(new CoreError("E_SOCKET_IO", e.message, e)); });
  });
}

function udpScanStealth(networkKeyHex, queryTypeOrId, discoveryPort, { ms = 350, earlyStopId = null } = {}) {
  return new Promise((resolve) => {
    const byId = new Map();
    const udp = dgram.createSocket("udp4");
    let settled = false, timer = null;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      try { udp.close(); } catch {}
      resolve([...byId.values()]);
    };
    guardEmitter(udp, "E_SOCKET_IO", finish);
    const packet = packUdpQuery(networkKeyHex, queryTypeOrId);
    const queryNonce = packet.subarray(0, 16);
    timer = setTimeout(finish, ms);
    udp.on("message", (msg, rinfo) => {
      const info = openUdpReply(networkKeyHex, queryNonce, msg);
      if (!info) return;
      if (!byId.has(info.id)) byId.set(info.id, { ...info, host: rinfo.address });
      if (earlyStopId && info.id === earlyStopId) finish();
    });
    udp.bind(0, () => {
      try { udp.setBroadcast(true); } catch {}
      for (const addr of getBroadcastTargets()) udp.send(packet, discoveryPort, addr);
    });
  });
}

function listenWithFallback(server, startPort, allowFallback) {
  if (!Number.isInteger(startPort) || startPort < 1 || startPort > 65535) {
    return Promise.reject(new CoreError("E_PORT_BUSY", `Cổng nghe không hợp lệ: ${startPort}`));
  }
  const maxTry = allowFallback ? 10 : 1;
  return new Promise((resolve, reject) => {
    let attempt = 0;
    const onListening = () => {
      server.removeAllListeners("error");
      resolve(server.address().port);
    };
    server.once("listening", onListening);
    const tryPort = (port) => {
      server.once("error", (err) => {
        if (err.code === "EADDRINUSE" && attempt + 1 < maxTry) {
          attempt += 1;
          tryPort(port + 1);
        } else {
          server.removeListener("listening", onListening);
          reject(new CoreError("E_PORT_BUSY", `Port ${port}: ${err.message}`, err));
        }
      });
      server.listen(port, "0.0.0.0");
    };
    tryPort(startPort);
  });
}

export class TrustNode extends EventEmitter {
  constructor({ prefs, vault, connectionPassword = "", requireKnownPeer = false, onVaultSave, metrics = null, metricsPath = null }) {
    super();
    const def = defaultPrefs();
    this.prefs = {
      ...def,
      ...prefs,
      commands: { ...def.commands, ...prefs?.commands },
      files: { ...def.files, ...prefs?.files },
      plugins: { ...def.plugins, ...prefs?.plugins },
    };
    this.vault = vault;
    this.connectionPassword = connectionPassword;
    this.requireKnownPeer = requireKnownPeer;
    this.onVaultSave = onVaultSave;
    this.metrics = metrics || new PeerMetrics({ filePath: metricsPath });

    this.peers = new Map();
    this.allSessions = new Set();
    this.pendingConnects = new Map();
    this.replayCache = new ReplayCache();
    this.groups = unlockGroupsInRam(vault);
    this.channels = new Map();
    this.transports = new Map();
    this.tcpServer = null;
    this.udpSocket = null;
    this._registerBuiltinTransports();

    // 3 Core Wires: Commands (high-speed/multi-payload), Pull Files (10GB jail), Staged Plugins
    this.cmd = new CommandWire(this).attach();
    this.files = new FileWire(this, this.cmd).attach();
    this.plugins = new PluginWire(this, this.files);
  }

  registerTransport(name, adapter) { this.transports.set(name, adapter); }
  registerChannel(channelName, handler) { this.channels.set(channelName, handler); }

  sendCommand(targetOrGroup, channel, payload, opts) { return this.cmd.send(targetOrGroup, channel, payload, opts); }
  onCommand(channel, handler) { return this.cmd.on(channel, handler); }

  offerFile(targetOrGroup, filePath, opts) { return this.files.offerFile(targetOrGroup, filePath, opts); }
  pullFile(fromPeerId, offerId, opts) { return this.files.pullFile(fromPeerId, offerId, opts); }
  pushToDropBox(targetPeerId, filePath) { return this.files.pushToDropBox(targetPeerId, filePath); }
  clearDownloads(opts) { return this.files.clearDownloads(opts); }

  offerPlugin(targetOrGroup, pluginPath, opts) { return this.plugins.offerPlugin(targetOrGroup, pluginPath, opts); }
  pullPlugin(fromPeerId, offerId) { return this.plugins.pullPluginToStaging(fromPeerId, offerId); }
  inspectPlugin(fileName) { return this.plugins.inspectStagedPlugin(fileName); }

  send1to1(peerId, channel, payload) {
    const rec = this.peers.get(peerId);
    if (!rec) throw new CoreError("E_SOCKET_IO", `'${peerId}' hiện đang Offline`);
    rec.session.sendData1to1(channel, payload);
  }

  sendGroup(groupId, channel, payload) {
    const group = this.groups && Object.hasOwn(this.groups, groupId) ? this.groups[groupId] : null;
    if (!group) throw new CoreError("E_AUTH_PSK", `Bạn không có quyền / khóa của nhóm '${groupId}'`);
    const pktB64 = encryptForGroupBinary(group.groupKeyB64, groupId, this.vault.cert.claims.id, channel, payload);
    let sentCount = 0;
    for (const memberId of group.memberIds) {
      if (memberId === this.vault.cert.claims.id) continue;
      const rec = this.peers.get(memberId);
      if (rec) { rec.session.sendGroupB64(pktB64); sentCount++; }
    }
    return sentCount;
  }

  _invokeChannel(channel, eventObj) {
    const handler = this.channels.get(channel);
    if (handler) guardSync("E_CHANNEL_CRASH", () => handler(eventObj), (err) => this.emit("node:warn", err));
  }

  _registerBuiltinTransports() {
    this.registerTransport("lan-direct", {
      connect: async ({ targetId, explicitAddr }) => {
        const quick = this.vault.quickDial && Object.hasOwn(this.vault.quickDial, targetId) ? this.vault.quickDial[targetId] : null;
        const addr = explicitAddr || quick;
        if (!addr) throw new Error("Chưa có IP:Port");
        const { host, port } = parseHostPort(addr, 7777);
        return { socket: await tcpDial(host, port), endpoint: addr, method: "lan-direct" };
      },
    });
    this.registerTransport("lan-auto", {
      connect: async ({ targetId }) => {
        if (getLocalIPs().length === 0) throw new Error("Không có mạng LAN/Wi-Fi");
        const list = await udpScanStealth(this.vault.cert.networkKeyHex, `ID:${targetId}`, this.prefs.discoveryPort, { ms: 800, earlyStopId: targetId });
        const hit = list.find((x) => x.id === targetId);
        if (!hit) throw new Error(`Không tìm thấy '${targetId}' trong LAN`);
        return { socket: await tcpDial(hit.host, hit.port), endpoint: `${hit.host}:${hit.port}`, method: "lan-auto" };
      },
    });
  }

  async startHost(portOverride) {
    const desiredPort = portOverride || this.prefs.listenPort;
    const myId = this.vault.cert.claims.id;
    const netKey = this.vault.cert.networkKeyHex;
    const pskBuf = Buffer.from(netKey, "hex");
    const myTag = computeUdpTargetTag(netKey, `ID:${myId}`);
    const dirTag = computeUdpTargetTag(netKey, "DIR");

    this.tcpServer = tls.createServer(
      {
        minVersion: "TLSv1.3",
        ciphers: TLS_CIPHERS,
        handshakeTimeout: this.prefs.handshakeTimeoutMs ?? 5000,
        pskCallback: () => pskBuf,
      },
      (tlsSocket) => this._attachSocket(tlsSocket, false, `${tlsSocket.remoteAddress}:${tlsSocket.remotePort}`)
    );
    this.tcpServer.maxConnections = 64;
    this.tcpServer.on("tlsClientError", (err, sock) => {
      sock?.destroy();
      this.emit("node:warn", toCoreError("E_AUTH_PSK", err));
    });

    const actualPort = await listenWithFallback(this.tcpServer, desiredPort, this.prefs.autoFallbackPort !== false);
    guardEmitter(this.tcpServer, "E_SOCKET_IO", (err) => this.emit("node:warn", err));
    if (actualPort !== desiredPort) {
      this.emit("node:warn", new CoreError("E_PORT_BUSY", `Đổi sang cổng dự phòng ${actualPort}`));
    }

    this.udpSocket = dgram.createSocket({ type: "udp4", reuseAddr: true });
    guardEmitter(this.udpSocket, "E_SOCKET_IO", (err) => this.emit("node:warn", err));
    this.udpSocket.on("message", (msg, rinfo) => {
      const q = openUdpQuery(netKey, msg);
      if (!q || this.replayCache.seenOrAdd(q.nonce)) return;
      if (crypto.timingSafeEqual(q.targetTag, myTag) || crypto.timingSafeEqual(q.targetTag, dirTag)) {
        const reply = packUdpReply(netKey, q.nonce, { id: myId, port: actualPort, version: getDirectoryVersion(this.vault) });
        this.udpSocket.send(reply, rinfo.port, rinfo.address);
      }
    });

    await new Promise((resolve) => {
      const onUdpErr = (err) => {
        this.emit("node:warn", toCoreError("E_SOCKET_IO", err));
        resolve();
      };
      this.udpSocket.once("error", onUdpErr);
      this.udpSocket.bind(this.prefs.discoveryPort, () => {
        this.udpSocket.removeListener("error", onUdpErr);
        try { this.udpSocket.setBroadcast(true); } catch {}
        resolve();
      });
    });
    return actualPort;
  }

  async scanLanPeers() {
    const peers = await udpScanStealth(this.vault.cert.networkKeyHex, "DIR", this.prefs.discoveryPort);
    const myId = this.vault.cert.claims.id;
    return peers.filter((p) => p.id && p.id !== myId);
  }

  async syncDirectoryOnce() {
    const myVer = getDirectoryVersion(this.vault);
    const peers = await udpScanStealth(this.vault.cert.networkKeyHex, "DIR", this.prefs.discoveryPort);
    const candidates = peers.filter((p) => p.id !== this.vault.cert.claims.id && p.version > myVer).sort((a, b) => b.version - a.version);
    for (const c of candidates) {
      try {
        await this.connectTo(c.id, `${c.host}:${c.port}`, "lan-direct");
        if (getDirectoryVersion(this.vault) > myVer) return { synced: true, version: getDirectoryVersion(this.vault), from: c.id };
      } catch {}
    }
    return { synced: false, version: myVer };
  }

  broadcastDirectory(dirSnapshot) {
    const res = applyDirectorySnapshot(this.vault, dirSnapshot);
    if (res.updated) this._onDirUpdated(res);
  }

  async connectTo(targetId, explicitAddr = null, forcedMethod = null) {
    if (targetId === this.vault.cert.claims.id) throw new CoreError("E_AUTH_PSK", "Không thể tự kết nối với chính mình");
    if (this.peers.has(targetId)) return this.peers.get(targetId);
    if (this.pendingConnects.has(targetId)) return this.pendingConnects.get(targetId);
    const p = this._dialAndAttach(targetId, explicitAddr, forcedMethod).finally(() => this.pendingConnects.delete(targetId));
    this.pendingConnects.set(targetId, p);
    return p;
  }

  async _dialAndAttach(targetId, explicitAddr, forcedMethod) {
    if (explicitAddr) parseHostPort(explicitAddr, 7777);
    const methods = forcedMethod
      ? [forcedMethod]
      : explicitAddr
        ? ["lan-direct", ...this.prefs.connectionPriority.filter((m) => m !== "lan-direct")]
        : this.prefs.connectionPriority;
    const errs = [];
    let conn = null;
    for (const name of methods) {
      const adapter = this.transports.get(name);
      if (!adapter) { errs.push(`${name}: chưa đăng ký transport`); continue; }
      try { conn = await adapter.connect({ targetId, explicitAddr }); break; }
      catch (e) { errs.push(`${name}: ${e.message}`); }
    }
    if (!conn) throw new CoreError("E_SOCKET_IO", errs.join("; "));

    const pskBuf = Buffer.from(this.vault.cert.networkKeyHex, "hex");
    return new Promise((resolve, reject) => {
      let settled = false;
      let waitTimer = null;
      let onDir = null;
      const cleanupWait = () => {
        if (waitTimer) { clearTimeout(waitTimer); waitTimer = null; }
        if (onDir) { this.removeListener("directory:updated", onDir); onDir = null; }
      };
      const doneOk = (rec) => {
        if (settled) return;
        cleanupWait();
        settled = true;
        if (!rec) return reject(new CoreError("E_SOCKET_IO", "Phiên đã đóng trước khi hoàn tất đồng bộ"));
        resolve(rec);
      };
      const doneErr = (err) => {
        if (!settled) { settled = true; cleanupWait(); reject(err); }
      };

      const tlsSock = tls.connect({
        socket: conn.socket,
        minVersion: "TLSv1.3",
        ciphers: TLS_CIPHERS,
        checkServerIdentity: () => undefined,
        pskCallback: () => ({ psk: pskBuf, identity: "itp" }),
      });
      guardEmitter(conn.socket, "E_SOCKET_IO", (err) => doneErr(err));

      const s = this._attachSocket(tlsSock, true, conn.endpoint, targetId);
      s.once("ready", () => {
        if (s.superseded) return;
        if (s.peerWaitSnapshot) {
          onDir = () => doneOk(this.peers.get(targetId));
          waitTimer = setTimeout(() => doneOk(this.peers.get(targetId)), 500);
          this.on("directory:updated", onDir);
        } else doneOk(this.peers.get(targetId));
      });
      s.once("close", (reason) => {
        if (s.superseded && this.peers.has(targetId)) doneOk(this.peers.get(targetId));
        else doneErr(new CoreError("E_SOCKET_IO", reason || "Đứt kết nối TLS khi bắt tay"));
      });
      s.once("rejected", (r) => doneErr(new CoreError("E_AUTH_PSK", r)));
    });
  }

  _onDirUpdated(applied) {
    this.groups = applied.unlockedGroups;
    guardSync("E_VAULT_LIMIT", () => this.onVaultSave?.(this.vault), (err) => this.emit("node:warn", err));
    const revoked = new Set(getRevokedCertIds(this.vault));
    for (const [, rec] of this.peers.entries()) {
      if (revoked.has(rec.claims.certId)) rec.session._abort("Bị cấm theo Version mới");
      else if (rec.session.state === "READY" && rec.session.peerDirVersion < applied.version) {
        rec.session.peerDirVersion = applied.version;
        rec.session.sendDirectory(this.vault.directory);
      }
    }
    this.emit("directory:updated", { version: applied.version, groupIds: Object.keys(this.groups) });
  }

  _attachSocket(socket, isInitiator, endpoint, expectedPeerId = null) {
    const session = new PeerSession({
      socket,
      isInitiator,
      vault: this.vault,
      expectedPeerId,
      connectionPassword: this.connectionPassword,
      requireKnownPeer: this.requireKnownPeer,
      heartbeatIntervalMs: this.prefs.heartbeatIntervalMs,
      offlineTimeoutMs: this.prefs.offlineTimeoutMs,
      handshakeTimeoutMs: this.prefs.handshakeTimeoutMs ?? 5000,
      fastMaxBytes: this.prefs.commands.fastMaxBytes,
      standardMaxBytes: this.prefs.commands.standardMaxBytes,
      maxHighWatermarkBytes: this.prefs.commands.maxHighWatermarkBytes,
      onDirectoryApplied: (applied) => this._onDirUpdated(applied),
    });

    this.allSessions.add(session);
    guardEmitter(session, "E_SOCKET_IO", (err) => this.emit("node:warn", err));
    session.on("warn", (err) => {
      if (session.peerClaims?.id) this.metrics?.recordBadFrame(session.peerClaims.id);
      this.emit("node:warn", err);
    });

    session.on("ready", ({ claims, isKnownPeer }) => {
      const existing = this.peers.get(claims.id);
      if (existing) {
        const isSimultaneous = this.pendingConnects.has(claims.id) || Date.now() - existing.connectedAt < 1500;
        const keepNew = isSimultaneous ? (this.vault.cert.claims.id < claims.id ? isInitiator : !isInitiator) : true;
        if (!isSimultaneous && existing.endpoint !== endpoint) {
          this.metrics?.recordDuplicateCert(claims.id, endpoint);
        }
        if (!keepNew) { session.superseded = true; session.socket.destroy(); return; }
        existing.session.superseded = true;
        existing.session.socket.destroy();
      }
      this.metrics?.recordConnect(claims.id, { certId: claims.certId, endpoint });
      const rec = { session, claims, isKnownPeer, endpoint, connectedAt: Date.now() };
      this.peers.set(claims.id, rec);
      this.emit("peer:online", rec);
    });

    session.on("data:1to1", (ev) => this._invokeChannel(ev.channel, { scope: "1-1", ...ev }));
    session.on("data:binary", (ev) => {
      if (ev.from && (ev.kind === BIN_KIND_FAST_CMD || ev.kind === BIN_KIND_DATA_CMD)) {
        this.metrics?.recordCommand(ev.from, ev.kind === BIN_KIND_FAST_CMD ? "fast" : "data");
      }
      this.emit("data:binary", ev);
    });
    session.on("data:group", ({ from, pktB64 }) => {
      const parsed = guardSync("E_FRAME_BAD", () => parseGroupHeader(pktB64));
      if (!parsed.ok) return;
      const p = parsed.value;
      const group = this.groups && Object.hasOwn(this.groups, p.groupId) ? this.groups[p.groupId] : null;
      if (!group || !group.memberIds.includes(from) || p.senderId !== from) return;
      const dec = guardSync("E_FRAME_BAD", () => decryptGroupBinary(group.groupKeyB64, p));
      if (dec.ok) this._invokeChannel(p.channel, { scope: "group", groupId: p.groupId, from, channel: p.channel, payload: dec.value });
    });

    session.on("rejected", (reason) => {
      this.metrics?.recordAuthReject(session.peerClaims?.id || "unknown", endpoint);
      this.emit("peer:rejected", { endpoint, reason });
    });
    session.on("close", (reason) => {
      this.allSessions.delete(session);
      if (session.superseded) return;
      for (const [id, rec] of this.peers.entries()) {
        if (rec.session === session) { this.peers.delete(id); this.emit("peer:offline", { id, reason }); }
      }
    });
    return session;
  }

  closeAll() {
    this.metrics?.save();
    for (const s of this.allSessions) { s.socket.destroy(); s._cleanup("shutdown"); }
    this.allSessions.clear();
    this.peers.clear();
    this.tcpServer?.closeAllConnections?.();
    this.tcpServer?.close();
    try { this.udpSocket?.close(); } catch {}
  }
}
