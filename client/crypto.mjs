import crypto from "node:crypto";

const HKDF_AUTH = Buffer.from("ITP-TLS13-DENIABLE-AUTH-v3", "utf8");
const HKDF_CONTACT = Buffer.from("ITP-BLIND-CONTACT-v2", "utf8");
const HKDF_ENV = Buffer.from("ITP-GROUP-ENVELOPE-v2", "utf8");
const HKDF_UDP = Buffer.from("ITP-UDP-STEALTH-v2", "utf8");

const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
const X25519_SPKI_PREFIX = Buffer.from("302a300506032b656e032100", "hex");
const X25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b656e04220420", "hex");

const isNonEmptyStr = (v) => typeof v === "string" && v.length > 0;
const ENTITY_ID_RE = /^[a-zA-Z0-9_.-]{1,64}$/;
const RESERVED_KEYS = new Set(["__proto__", "constructor", "prototype", "toString", "valueOf", "hasOwnProperty"]);

export function isValidEntityId(id) {
  return typeof id === "string" && ENTITY_ID_RE.test(id) && !RESERVED_KEYS.has(id);
}

export function assertValidEntityId(id, label = "ID") {
  if (!isValidEntityId(id)) {
    throw new Error(`${label} không hợp lệ (chỉ dùng 1-64 ký tự [a-zA-Z0-9_.-], không dùng từ khóa hệ thống)`);
  }
  return id;
}

export function rawToEd25519Pub(raw32) {
  return crypto.createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, raw32]), format: "der", type: "spki" });
}
export function rawToX25519Pub(raw32) {
  return crypto.createPublicKey({ key: Buffer.concat([X25519_SPKI_PREFIX, raw32]), format: "der", type: "spki" });
}
export function rawToX25519Priv(raw32) {
  return crypto.createPrivateKey({ key: Buffer.concat([X25519_PKCS8_PREFIX, raw32]), format: "der", type: "pkcs8" });
}

// ============================================================================
// 1. LOCAL VAULT ENCRYPTION (cache.dat & .tok)
// ============================================================================

export function deriveVaultKey(password, salt = crypto.randomBytes(16)) {
  return { salt, key: crypto.scryptSync(password, salt, 32, { N: 16384, r: 8, p: 1 }) };
}

export function sealBinaryWithKey(key, salt, plainBytes) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const ct = Buffer.concat([cipher.update(plainBytes), cipher.final()]);
  return Buffer.concat([salt, iv, cipher.getAuthTag(), ct]);
}

export function sealBinary(password, plainBytes) {
  const { salt, key } = deriveVaultKey(password);
  try {
    return sealBinaryWithKey(key, salt, plainBytes);
  } finally {
    key.fill(0);
  }
}

export function openBinaryWithKey(password, blob) {
  if (blob.length < 44) throw new Error("Kho bí mật bị hỏng hoặc sai mật khẩu");
  const salt = Buffer.from(blob.subarray(0, 16));
  const { key } = deriveVaultKey(password, salt);
  try {
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, blob.subarray(16, 28));
    decipher.setAuthTag(blob.subarray(28, 44));
    return { plain: Buffer.concat([decipher.update(blob.subarray(44)), decipher.final()]), salt, key };
  } catch (err) {
    key.fill(0);
    throw err;
  }
}

export function openBinary(password, blob) {
  const { plain, key } = openBinaryWithKey(password, blob);
  key.fill(0);
  return plain;
}

// ============================================================================
// 2. ADMIN CERTIFICATES, DIRECTORY VERIFICATION & SEALED GROUP ENVELOPES
// ============================================================================

function canonicalCertBytes(claims) {
  return Buffer.concat([
    Buffer.from(claims.certId, "hex"),
    Buffer.from(claims.staticPubRawB64, "base64"),
    Buffer.from(claims.id, "utf8"),
  ]);
}

export function canonicalDirectoryBytes(dir) {
  const fields = [
    dir.version,
    dir.rootPubRawB64,
    dir.activeMembers,
    dir.revokedCertIds,
    dir.sealedEnvelopes,
    dir.notice ?? null,
  ];
  if (dir.publicShelf !== undefined && dir.publicShelf !== null) {
    fields.push(dir.publicShelf);
  }
  if (dir.trustedPlugins !== undefined && dir.trustedPlugins !== null) {
    fields.push(dir.trustedPlugins);
  }
  return Buffer.from(JSON.stringify(fields), "utf8");
}

export function verifyPublicCert(pubCert, trustedRootPubRawB64, revokedCertIds = []) {
  if (!pubCert || pubCert.rootPubRawB64 !== trustedRootPubRawB64) {
    return { ok: false, reason: "Khác Root Authority" };
  }
  const c = pubCert.claims;
  if (!c || !isNonEmptyStr(c.certId) || !isNonEmptyStr(c.staticPubRawB64) || !isValidEntityId(c.id) || !isNonEmptyStr(pubCert.rootSigB64)) {
    return { ok: false, reason: "Dữ liệu thẻ sai định dạng" };
  }
  if (Buffer.from(c.staticPubRawB64, "base64").length !== 32) {
    return { ok: false, reason: "Khóa công khai trong thẻ sai kích thước" };
  }
  const rootPub = rawToEd25519Pub(Buffer.from(trustedRootPubRawB64, "base64"));
  const ok = crypto.verify(null, canonicalCertBytes(c), rootPub, Buffer.from(pubCert.rootSigB64, "base64"));
  if (!ok) return { ok: false, reason: "Chữ ký thẻ không hợp lệ" };
  if (revokedCertIds.includes(c.certId)) return { ok: false, reason: `Thẻ '${c.id}' đã bị cấm` };
  return { ok: true, claims: c };
}

export function verifyDirectorySnapshot(dir, trustedRootPubRawB64, currentVersion = 0) {
  if (!dir || dir.rootPubRawB64 !== trustedRootPubRawB64) {
    return { ok: false, reason: "Danh bạ khác Root Authority" };
  }
  if (!Number.isInteger(dir.version) || dir.version <= currentVersion) {
    return { ok: false, reason: "Phiên bản không mới hơn bản hiện tại (chống quay ngược)" };
  }
  if (!isNonEmptyStr(dir.signature) || !Array.isArray(dir.activeMembers) || !Array.isArray(dir.revokedCertIds) || !Array.isArray(dir.sealedEnvelopes)) {
    return { ok: false, reason: "Dữ liệu danh bạ sai định dạng" };
  }
  if (dir.notice !== undefined && dir.notice !== null) {
    if (typeof dir.notice !== "object" || Array.isArray(dir.notice) || typeof dir.notice.body !== "string" || dir.notice.body.length > 2000) {
      return { ok: false, reason: "Dữ liệu danh bạ sai định dạng" };
    }
  }
  if (dir.publicShelf !== undefined && dir.publicShelf !== null) {
    const ps = dir.publicShelf;
    if (
      typeof ps !== "object" ||
      Array.isArray(ps) ||
      !Array.isArray(ps.files) ||
      !Number.isInteger(ps.totalBytes) ||
      ps.totalBytes < 0 ||
      ps.totalBytes > 50 * 1024 * 1024 ||
      ps.files.length > 500
    ) {
      return { ok: false, reason: "Manifest Kho Chung Admin không hợp lệ" };
    }
    let sum = 0;
    for (const f of ps.files) {
      if (!f || typeof f.relPath !== "string" || !f.relPath || !Number.isInteger(f.size) || f.size < 0 || typeof f.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(f.sha256)) {
        return { ok: false, reason: "Mục tệp trong Kho Chung Admin sai định dạng" };
      }
      sum += f.size;
    }
    if (sum > 50 * 1024 * 1024) {
      return { ok: false, reason: "Kho Chung Admin vượt trần cứng 50 MB" };
    }
  }
  const rootPub = rawToEd25519Pub(Buffer.from(trustedRootPubRawB64, "base64"));
  const ok = crypto.verify(null, canonicalDirectoryBytes(dir), rootPub, Buffer.from(dir.signature, "base64"));
  if (!ok) return { ok: false, reason: "Chữ ký Admin trên danh bạ bị giả mạo" };
  return { ok: true };
}

export function unpackMyGroupEnvelopes(myStaticPrivRawB64, dir) {
  const groups = Object.create(null);
  if (!myStaticPrivRawB64 || !Array.isArray(dir?.sealedEnvelopes)) return groups;

  const myPriv = rawToX25519Priv(Buffer.from(myStaticPrivRawB64, "base64"));
  const aad = Buffer.from(String(dir.version), "utf8");

  for (const envB64 of dir.sealedEnvelopes) {
    try {
      const env = Buffer.from(envB64, "base64");
      const shared = crypto.diffieHellman({ privateKey: myPriv, publicKey: rawToX25519Pub(env.subarray(0, 32)) });
      const envKey = Buffer.from(crypto.hkdfSync("sha256", shared, Buffer.alloc(0), HKDF_ENV, 32));
      try {
        const decipher = crypto.createDecipheriv("aes-256-gcm", envKey, env.subarray(32, 44));
        decipher.setAAD(aad);
        decipher.setAuthTag(env.subarray(44, 60));
        const g = JSON.parse(Buffer.concat([decipher.update(env.subarray(60)), decipher.final()]).toString("utf8"));
        if (g && isValidEntityId(g.groupId) && typeof g.groupKeyB64 === "string" && Array.isArray(g.memberIds)) {
          groups[g.groupId] = g;
        }
      } finally {
        envKey.fill(0);
        shared.fill(0);
      }
    } catch {
      // Not our envelope
    }
  }
  return groups;
}

// ============================================================================
// 3. BLIND CONTACTS & DENIABLE PEER AUTH (INSIDE TLS 1.3)
// ============================================================================

export function computePeerTag(myStaticPrivRawB64, peerStaticPubRawB64) {
  return crypto
    .createHmac("sha256", Buffer.from(myStaticPrivRawB64, "base64"))
    .update(Buffer.from(peerStaticPubRawB64, "base64"))
    .digest("hex")
    .slice(0, 32);
}

export function computeSafetyCode(rootPubRawB64, pubA, pubB) {
  const pair = [String(pubA || ""), String(pubB || "")].sort();
  const h = crypto
    .createHash("sha256")
    .update(String(rootPubRawB64 || ""))
    .update("|")
    .update(pair[0])
    .update("|")
    .update(pair[1])
    .digest("hex")
    .slice(0, 8)
    .toUpperCase();
  return `${h.slice(0, 4)}-${h.slice(4, 8)}`;
}

function deriveContactKey(myStaticPrivRawB64, peerStaticPubRawB64) {
  const priv = rawToX25519Priv(Buffer.from(myStaticPrivRawB64, "base64"));
  const pub = rawToX25519Pub(Buffer.from(peerStaticPubRawB64, "base64"));
  const shared = crypto.diffieHellman({ privateKey: priv, publicKey: pub });
  return Buffer.from(crypto.hkdfSync("sha256", shared, Buffer.alloc(0), HKDF_CONTACT, 32));
}

export function sealContactSlot(myStaticPrivRawB64, peerStaticPubRawB64, entry) {
  const key = deriveContactKey(myStaticPrivRawB64, peerStaticPubRawB64);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const ct = Buffer.concat([cipher.update(Buffer.from(JSON.stringify(entry), "utf8")), cipher.final()]);
  key.fill(0);
  return Buffer.concat([iv, cipher.getAuthTag(), ct]).toString("base64");
}

export function openContactSlot(myStaticPrivRawB64, peerStaticPubRawB64, sealedB64) {
  const key = deriveContactKey(myStaticPrivRawB64, peerStaticPubRawB64);
  try {
    const buf = Buffer.from(sealedB64, "base64");
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, buf.subarray(0, 12));
    decipher.setAuthTag(buf.subarray(12, 28));
    return JSON.parse(Buffer.concat([decipher.update(buf.subarray(28)), decipher.final()]).toString("utf8"));
  } finally {
    key.fill(0);
  }
}

/**
 * Deniable mutual proof inside TLS 1.3: proves possession of staticPriv + connectionPassword
 * using symmetric X25519 ECDH + HMAC (zero asymmetric signatures -> Plausible Deniability).
 */
export function computeDeniableAuthMac({
  myStaticPrivRawB64,
  peerStaticPubRawB64,
  initNonceB64,
  respNonceB64,
  connectionPassword = "",
  tlsChannelBinding = Buffer.alloc(0),
  label,
}) {
  const myPriv = rawToX25519Priv(Buffer.from(myStaticPrivRawB64, "base64"));
  const peerPub = rawToX25519Pub(Buffer.from(peerStaticPubRawB64, "base64"));
  const shared = crypto.diffieHellman({ privateKey: myPriv, publicKey: peerPub });
  const psk = crypto.createHash("sha256").update(connectionPassword, "utf8").digest();
  const salt = Buffer.concat([Buffer.from(initNonceB64, "base64"), Buffer.from(respNonceB64, "base64")]);
  const macKey = Buffer.from(crypto.hkdfSync("sha256", Buffer.concat([shared, psk, tlsChannelBinding]), salt, HKDF_AUTH, 32));
  try {
    return crypto.createHmac("sha256", macKey).update(label).digest("base64");
  } finally {
    shared.fill(0);
    macKey.fill(0);
  }
}

// ============================================================================
// 4. MASKED UDP DISCOVERY & GROUP AES-256-GCM PAYLOADS
// ============================================================================

export function computeUdpTargetTag(networkKeyHex, queryTypeOrId) {
  return crypto.createHmac("sha256", Buffer.from(networkKeyHex, "hex")).update(queryTypeOrId).digest().subarray(0, 16);
}

export function packUdpQuery(networkKeyHex, queryTypeOrId) {
  const nonce = crypto.randomBytes(16);
  const targetTag = computeUdpTargetTag(networkKeyHex, queryTypeOrId);
  const mac = crypto.createHmac("sha256", Buffer.from(networkKeyHex, "hex")).update(nonce).update(targetTag).digest().subarray(0, 16);
  return Buffer.concat([nonce, targetTag, mac]);
}

export function openUdpQuery(networkKeyHex, buf) {
  if (buf.length !== 48) return null;
  const nonce = buf.subarray(0, 16);
  const targetTag = buf.subarray(16, 32);
  const expected = crypto.createHmac("sha256", Buffer.from(networkKeyHex, "hex")).update(nonce).update(targetTag).digest().subarray(0, 16);
  if (!crypto.timingSafeEqual(buf.subarray(32, 48), expected)) return null;
  return { nonce, targetTag };
}

export function packUdpReply(networkKeyHex, queryNonce, { id, port, version }) {
  const key = Buffer.from(crypto.hkdfSync("sha256", Buffer.from(networkKeyHex, "hex"), queryNonce, HKDF_UDP, 32));
  const iv = crypto.randomBytes(12);
  const idBuf = Buffer.from(id, "utf8");
  const plain = Buffer.allocUnsafe(6 + idBuf.length);
  plain.writeUInt16BE(port, 0);
  plain.writeUInt32BE(version, 2);
  idBuf.copy(plain, 6);

  const cipher = crypto.createCipheriv("chacha20-poly1305", key, iv, { authTagLength: 16 });
  const ct = Buffer.concat([cipher.update(plain), cipher.final()]);
  key.fill(0);
  return Buffer.concat([iv, cipher.getAuthTag(), ct]);
}

export function openUdpReply(networkKeyHex, queryNonce, buf) {
  if (buf.length < 34) return null;
  const key = Buffer.from(crypto.hkdfSync("sha256", Buffer.from(networkKeyHex, "hex"), queryNonce, HKDF_UDP, 32));
  try {
    const decipher = crypto.createDecipheriv("chacha20-poly1305", key, buf.subarray(0, 12), { authTagLength: 16 });
    decipher.setAuthTag(buf.subarray(12, 28));
    const plain = Buffer.concat([decipher.update(buf.subarray(28)), decipher.final()]);
    return { port: plain.readUInt16BE(0), version: plain.readUInt32BE(2), id: plain.subarray(6).toString("utf8") };
  } catch {
    return null;
  } finally {
    key.fill(0);
  }
}

export function sealGroupRaw(groupKeyB64, groupId, senderId, channel, rawBytes) {
  const key = Buffer.from(groupKeyB64, "base64");
  const iv = crypto.randomBytes(12);
  const aad = Buffer.from(`${groupId}|${senderId}|${channel}`, "utf8");
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(aad);
  const ct = Buffer.concat([cipher.update(rawBytes), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), ct]);
}

export function openGroupRaw(groupKeyB64, groupId, senderId, channel, sealedBuf) {
  if (!Buffer.isBuffer(sealedBuf) || sealedBuf.length < 28) throw new Error("Gói nhóm nhị phân quá ngắn");
  const key = Buffer.from(groupKeyB64, "base64");
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, sealedBuf.subarray(0, 12));
  decipher.setAAD(Buffer.from(`${groupId}|${senderId}|${channel}`, "utf8"));
  decipher.setAuthTag(sealedBuf.subarray(12, 28));
  return Buffer.concat([decipher.update(sealedBuf.subarray(28)), decipher.final()]);
}

export function encryptForGroupBinary(groupKeyB64, groupId, senderId, channel, payload) {
  const gBuf = Buffer.from(groupId, "utf8");
  const sBuf = Buffer.from(senderId, "utf8");
  const cBuf = Buffer.from(channel, "utf8");
  if (gBuf.length > 255 || sBuf.length > 255 || cBuf.length > 255) {
    throw new Error("groupId, senderId, channel vượt quá 255 bytes");
  }
  const sealed = sealGroupRaw(groupKeyB64, groupId, senderId, channel, Buffer.from(JSON.stringify(payload), "utf8"));
  return Buffer.concat([Buffer.from([gBuf.length, sBuf.length, cBuf.length]), gBuf, sBuf, cBuf, sealed]).toString("base64");
}

export function parseGroupHeader(pktB64) {
  if (typeof pktB64 !== "string") throw new Error("Gói nhóm sai kiểu");
  const buf = Buffer.from(pktB64, "base64");
  if (buf.length < 31) throw new Error("Gói nhóm quá ngắn");
  const gLen = buf[0], sLen = buf[1], cLen = buf[2];
  if (3 + gLen + sLen + cLen + 28 > buf.length) throw new Error("Độ dài header gói nhóm không hợp lệ");
  let off = 3;
  const groupId = buf.subarray(off, off + gLen).toString("utf8"); off += gLen;
  const senderId = buf.subarray(off, off + sLen).toString("utf8"); off += sLen;
  const channel = buf.subarray(off, off + cLen).toString("utf8"); off += cLen;
  return { groupId, senderId, channel, sealed: buf.subarray(off) };
}

export function decryptGroupBinary(groupKeyB64, parsed) {
  const plain = openGroupRaw(groupKeyB64, parsed.groupId, parsed.senderId, parsed.channel, parsed.sealed);
  return JSON.parse(plain.toString("utf8"));
}

// ============================================================================
// 5. ADMIN SIGNED REMOTE COMMANDS (Ed25519 + Nonce + Expiry)
// ============================================================================

export function canonicalAdminCmdBytes(cmd) {
  return Buffer.from(
    JSON.stringify([
      String(cmd.op || ""),
      cmd.target ?? "ALL",
      cmd.level ?? null,
      String(cmd.nonce || ""),
      Number(cmd.issuedAt || 0),
      Number(cmd.expiresAt || 0),
      cmd.data ?? null,
    ]),
    "utf8"
  );
}

export function verifyAdminCommand(signedCmd, trustedRootPubRawB64, nowMs = Date.now()) {
  if (!signedCmd || typeof signedCmd !== "object" || Array.isArray(signedCmd)) {
    return { ok: false, reason: "Lệnh Admin không đúng định dạng" };
  }
  if (!isNonEmptyStr(signedCmd.op) || !isNonEmptyStr(signedCmd.nonce) || signedCmd.nonce.length < 16 || !isNonEmptyStr(signedCmd.signature)) {
    return { ok: false, reason: "Thiếu trường bắt buộc trong lệnh Admin" };
  }
  if (!Number.isFinite(signedCmd.expiresAt) || nowMs > signedCmd.expiresAt) {
    return { ok: false, reason: "Lệnh Admin đã hết hạn hiệu lực" };
  }
  if (signedCmd.rootPubRawB64 && signedCmd.rootPubRawB64 !== trustedRootPubRawB64) {
    return { ok: false, reason: "Sai Root Authority trên lệnh Admin" };
  }
  try {
    const rootPub = rawToEd25519Pub(Buffer.from(trustedRootPubRawB64, "base64"));
    const ok = crypto.verify(null, canonicalAdminCmdBytes(signedCmd), rootPub, Buffer.from(signedCmd.signature, "base64"));
    if (!ok) return { ok: false, reason: "Chữ ký Ed25519 trên lệnh Admin không hợp lệ" };
    return { ok: true, cmd: signedCmd };
  } catch (e) {
    return { ok: false, reason: e?.message || "Lỗi xác minh chữ ký Admin" };
  }
}
