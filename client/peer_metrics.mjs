import fs from "node:fs";
import path from "node:path";
import { sanitizeCliText } from "./errors.mjs";

const MAX_PEERS = 64;
const MAX_IPS_PER_PEER = 5;
const WINDOW_MS = 60_000;

function extractIp(endpointOrIp) {
  const s = String(endpointOrIp || "").trim();
  if (!s) return "";
  if (s.startsWith("[")) {
    const end = s.indexOf("]");
    return end > 1 ? s.slice(1, end) : s;
  }
  const idx = s.lastIndexOf(":");
  if (idx > 0 && /^\d+$/.test(s.slice(idx + 1))) return s.slice(0, idx);
  return s;
}

/**
 * Compact, scientific peer behavior telemetry stored OUTSIDE directory.json / cache.dat
 * so it never bloats identity files or directories.
 */
export class PeerMetrics {
  constructor({ filePath = null } = {}) {
    this.filePath = filePath ? path.resolve(filePath) : null;
    this.peers = new Map(); // peerId -> stats
    this._windows = new Map(); // peerId -> { winStart, connInWin, cmdInWin }
    if (this.filePath) this.load();
  }

  _ensurePeer(peerId, certId = null) {
    const id = String(peerId || "").trim();
    if (!id) return null;
    let rec = this.peers.get(id);
    if (!rec) {
      if (this.peers.size >= MAX_PEERS) {
        // Evict oldest seen peer to guarantee bounded memory & file size
        let oldestKey = null;
        let oldestTs = Infinity;
        for (const [k, v] of this.peers.entries()) {
          if ((v.lastSeenAt || 0) < oldestTs) {
            oldestTs = v.lastSeenAt || 0;
            oldestKey = k;
          }
        }
        if (oldestKey) {
          this.peers.delete(oldestKey);
          this._windows.delete(oldestKey);
        }
      }
      rec = {
        peerId: id,
        certId: certId || null,
        connectCount: 0,
        burst1mPeak: 0,
        cmdFast: 0,
        cmdData: 0,
        cmd1mPeak: 0,
        dirSyncCount: 0,
        badFrames: 0,
        authRejects: 0,
        quotaViolations: 0,
        duplicateCertHits: 0,
        ipHistory: [], // capped to MAX_IPS_PER_PEER: [{ ip, count, lastAt }]
        firstSeenAt: Date.now(),
        lastSeenAt: Date.now(),
      };
      this.peers.set(id, rec);
    } else if (certId && !rec.certId) {
      rec.certId = certId;
    }
    return rec;
  }

  _touchWindow(peerId) {
    const now = Date.now();
    let w = this._windows.get(peerId);
    if (!w || now - w.winStart >= WINDOW_MS) {
      w = { winStart: now, connInWin: 0, cmdInWin: 0 };
      this._windows.set(peerId, w);
    }
    return w;
  }

  _recordIp(rec, endpointOrIp) {
    const ip = extractIp(endpointOrIp);
    if (!ip) return;
    const now = Date.now();
    this._ipSeq = (this._ipSeq || 0) + 1;
    const cur = rec.ipHistory.find((x) => x.ip === ip);
    if (cur) {
      cur.count += 1;
      cur.lastAt = now;
      cur.seq = this._ipSeq;
    } else {
      rec.ipHistory.push({ ip: sanitizeCliText(ip).slice(0, 64), count: 1, lastAt: now, seq: this._ipSeq });
      if (rec.ipHistory.length > MAX_IPS_PER_PEER) {
        rec.ipHistory.sort((a, b) => b.count - a.count || b.lastAt - a.lastAt || (b.seq || 0) - (a.seq || 0));
        rec.ipHistory.length = MAX_IPS_PER_PEER;
      }
    }
  }

  recordConnect(peerId, { certId = null, endpoint = null } = {}) {
    const rec = this._ensurePeer(peerId, certId);
    if (!rec) return;
    rec.connectCount += 1;
    rec.lastSeenAt = Date.now();
    const w = this._touchWindow(rec.peerId);
    w.connInWin += 1;
    if (w.connInWin > rec.burst1mPeak) rec.burst1mPeak = w.connInWin;
    if (endpoint) this._recordIp(rec, endpoint);
  }

  recordCommand(peerId, lane = "fast") {
    const rec = this._ensurePeer(peerId);
    if (!rec) return;
    if (lane === "fast") rec.cmdFast += 1;
    else rec.cmdData += 1;
    rec.lastSeenAt = Date.now();
    const w = this._touchWindow(rec.peerId);
    w.cmdInWin += 1;
    if (w.cmdInWin > rec.cmd1mPeak) rec.cmd1mPeak = w.cmdInWin;
  }

  recordDirSync(peerId) {
    const rec = this._ensurePeer(peerId);
    if (!rec) return;
    rec.dirSyncCount += 1;
    rec.lastSeenAt = Date.now();
  }

  recordBadFrame(peerId) {
    const rec = this._ensurePeer(peerId);
    if (!rec) return;
    rec.badFrames += 1;
    rec.lastSeenAt = Date.now();
  }

  recordAuthReject(peerId, endpoint = null) {
    const rec = this._ensurePeer(peerId || "unknown");
    if (!rec) return;
    rec.authRejects += 1;
    rec.lastSeenAt = Date.now();
    if (endpoint) this._recordIp(rec, endpoint);
  }

  recordQuotaViolation(peerId) {
    const rec = this._ensurePeer(peerId);
    if (!rec) return;
    rec.quotaViolations += 1;
    rec.lastSeenAt = Date.now();
  }

  recordDuplicateCert(peerId, endpoint = null) {
    const rec = this._ensurePeer(peerId);
    if (!rec) return;
    rec.duplicateCertHits += 1;
    rec.lastSeenAt = Date.now();
    if (endpoint) this._recordIp(rec, endpoint);
  }

  evaluateFlags(rec) {
    const flags = [];
    if (rec.burst1mPeak >= 6) flags.push("BURST_CONNECT");
    if (rec.cmd1mPeak >= 120) flags.push("CMD_FLOOD");
    if ((rec.ipHistory?.length || 0) >= 3) flags.push("MULTI_IP_DRIFT");
    if (rec.badFrames >= 3 || rec.authRejects >= 2) flags.push("BAD_FRAMES");
    if (rec.quotaViolations >= 2) flags.push("QUOTA_SPAM");
    if (rec.duplicateCertHits >= 1) flags.push("DUPLICATE_CERT");
    return flags;
  }

  getPeerSummary(peerId) {
    const rec = this.peers.get(peerId);
    if (!rec) return null;
    const sortedIps = [...rec.ipHistory].sort((a, b) => b.count - a.count || b.lastAt - a.lastAt || (b.seq || 0) - (a.seq || 0));
    const flags = this.evaluateFlags(rec);
    return {
      peerId: rec.peerId,
      certId: rec.certId,
      connectCount: rec.connectCount,
      burst1mPeak: rec.burst1mPeak,
      cmdFast: rec.cmdFast,
      cmdData: rec.cmdData,
      cmdTotal: rec.cmdFast + rec.cmdData,
      cmd1mPeak: rec.cmd1mPeak,
      dirSyncCount: rec.dirSyncCount,
      badFrames: rec.badFrames,
      authRejects: rec.authRejects,
      quotaViolations: rec.quotaViolations,
      duplicateCertHits: rec.duplicateCertHits,
      ipCount: sortedIps.length,
      topIp: sortedIps[0]?.ip || null,
      topIps: sortedIps,
      flags,
      healthy: flags.length === 0,
      firstSeenAt: rec.firstSeenAt,
      lastSeenAt: rec.lastSeenAt,
    };
  }

  getAllSummaries() {
    const out = [];
    for (const id of this.peers.keys()) {
      const s = this.getPeerSummary(id);
      if (s) out.push(s);
    }
    out.sort((a, b) => b.flags.length - a.flags.length || b.lastSeenAt - a.lastSeenAt);
    return out;
  }

  load() {
    if (!this.filePath || !fs.existsSync(this.filePath)) return;
    try {
      const raw = JSON.parse(fs.readFileSync(this.filePath, "utf8"));
      if (raw && Array.isArray(raw.peers)) {
        for (const p of raw.peers.slice(0, MAX_PEERS)) {
          if (!p || typeof p.peerId !== "string") continue;
          this.peers.set(p.peerId, {
            peerId: p.peerId,
            certId: p.certId || null,
            connectCount: Number(p.connectCount) || 0,
            burst1mPeak: Number(p.burst1mPeak) || 0,
            cmdFast: Number(p.cmdFast) || 0,
            cmdData: Number(p.cmdData) || 0,
            cmd1mPeak: Number(p.cmd1mPeak) || 0,
            dirSyncCount: Number(p.dirSyncCount) || 0,
            badFrames: Number(p.badFrames) || 0,
            authRejects: Number(p.authRejects) || 0,
            quotaViolations: Number(p.quotaViolations) || 0,
            duplicateCertHits: Number(p.duplicateCertHits) || 0,
            ipHistory: Array.isArray(p.ipHistory) ? p.ipHistory.slice(0, MAX_IPS_PER_PEER) : [],
            firstSeenAt: Number(p.firstSeenAt) || Date.now(),
            lastSeenAt: Number(p.lastSeenAt) || Date.now(),
          });
        }
      }
    } catch {
      // Corrupt metrics file safely resets without affecting vault or network
    }
  }

  save() {
    if (!this.filePath) return;
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      const tmp = `${this.filePath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ version: 1, peers: [...this.peers.values()] }), "utf8");
      fs.renameSync(tmp, this.filePath);
    } catch {}
  }

  clear() {
    this.peers.clear();
    this._windows.clear();
    if (this.filePath && fs.existsSync(this.filePath)) {
      try { fs.unlinkSync(this.filePath); } catch {}
    }
  }
}
