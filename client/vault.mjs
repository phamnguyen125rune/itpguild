import fs from "node:fs";
import path from "node:path";
import {
  assertValidEntityId,
  computePeerTag,
  deriveVaultKey,
  openBinary,
  openBinaryWithKey,
  openContactSlot,
  sealBinaryWithKey,
  sealContactSlot,
  unpackMyGroupEnvelopes,
  verifyDirectorySnapshot,
} from "./crypto.mjs";
import { CoreError, guardSync } from "./errors.mjs";

export const DEFAULT_EASY_PIN = "";
export const MAX_VAULT_BYTES = 128 * 1024;

// Cache scrypt-derived key in RAM per opened vault so repeated saves avoid re-running slow scrypt
const vaultKeyCache = new Map(); // absPath -> { pin, salt, key }

function setCachedKey(abs, pin, salt, key) {
  const prev = vaultKeyCache.get(abs);
  if (prev && prev.key !== key) prev.key.fill(0);
  vaultKeyCache.set(abs, { pin, salt, key });
}

export function clearVaultKeyCache() {
  for (const entry of vaultKeyCache.values()) entry.key.fill(0);
  vaultKeyCache.clear();
}

export function formatDefaultUnknownName(memberId) {
  const m = /^slot-(\d+)$/i.exec(String(memberId || "").trim());
  return m ? `unknown${Number(m[1])}` : String(memberId || "");
}

export function defaultVault() {
  return {
    cert: null,           // { rootPubRawB64, networkKeyHex, claims, rootSigB64, staticPrivRawB64 }
    directory: null,
    personalLabels: {},
    blindContacts: {},
    peerCards: {},        // peerId -> { displayName, statusText, bio, updatedAt } (encrypted in cache.dat)
    quickDial: {},
  };
}

export function loadSecretVault(vaultPath, pin = DEFAULT_EASY_PIN) {
  const abs = path.resolve(vaultPath);
  if (!fs.existsSync(abs)) {
    const empty = defaultVault();
    saveSecretVault(abs, empty, pin);
    return empty;
  }
  const res = guardSync("E_VAULT_LOCKED", () => {
    const { plain, salt, key } = openBinaryWithKey(pin, fs.readFileSync(abs));
    setCachedKey(abs, pin, salt, key);
    return JSON.parse(plain.toString("utf8"));
  });
  if (!res.ok) throw res.error;
  return { ...defaultVault(), ...res.value };
}

export function saveSecretVault(vaultPath, vaultData, pin = DEFAULT_EASY_PIN) {
  const abs = path.resolve(vaultPath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  let cached = vaultKeyCache.get(abs);
  if (!cached || cached.pin !== pin) {
    const { salt, key } = deriveVaultKey(pin);
    setCachedKey(abs, pin, salt, key);
    cached = vaultKeyCache.get(abs);
  }
  const blob = sealBinaryWithKey(cached.key, cached.salt, Buffer.from(JSON.stringify(vaultData), "utf8"));
  if (blob.length > MAX_VAULT_BYTES) {
    throw new CoreError("E_VAULT_LIMIT", `${blob.length} > ${MAX_VAULT_BYTES} bytes`);
  }
  const tmp = `${abs}.tmp`;
  fs.writeFileSync(tmp, blob, { mode: 0o600 });
  fs.renameSync(tmp, abs);
  try { fs.chmodSync(abs, 0o600); } catch {}
}

export function importEnrollmentToken(vaultPath, tokenBytes, { vaultPin = DEFAULT_EASY_PIN, transferPin = "" } = {}) {
  const res = guardSync("E_VAULT_LOCKED", () => JSON.parse(openBinary(transferPin, tokenBytes).toString("utf8")));
  if (!res.ok) throw res.error;
  const vault = loadSecretVault(vaultPath, vaultPin);
  const nextCert = res.value;
  if (
    vault.directory?.rootPubRawB64 !== nextCert.rootPubRawB64 ||
    vault.cert?.claims?.certId !== nextCert.claims?.certId
  ) {
    vault.directory = null;
  }
  if (vault.cert?.staticPrivRawB64 && vault.cert.staticPrivRawB64 !== nextCert.staticPrivRawB64) {
    vault.blindContacts = {};
    vault.quickDial = {};
  }
  vault.cert = nextCert;
  saveSecretVault(vaultPath, vault, vaultPin);
  return vault;
}

/**
 * Decrypts one slot from bootstrap.bundle.json using inviteCode (with zero pre-validation),
 * initializes cache.dat encrypted with user's chosen vaultPin, and applies the bundled directory.
 */
export function enrollFromBootstrapBundle(vaultPath, bundleObj, { inviteCode, displayName = "", vaultPin = DEFAULT_EASY_PIN } = {}) {
  const rawCode = String(inviteCode ?? "");
  if (!bundleObj || bundleObj.format !== "itp-bootstrap-v1" || !Array.isArray(bundleObj.slots)) {
    throw new CoreError("E_CONFIG_CORRUPT", "Gói khởi tạo bootstrap.bundle.json không hợp lệ");
  }
  let matched = null;
  for (const slot of bundleObj.slots) {
    if (!slot || typeof slot.blobB64 !== "string") continue;
    try {
      const plain = openBinary(rawCode, Buffer.from(slot.blobB64, "base64"));
      const parsed = JSON.parse(plain.toString("utf8"));
      if (parsed?.claims?.certId && parsed?.networkKeyHex && parsed?.staticPrivRawB64) {
        matched = parsed;
        break;
      }
    } catch {
      // Wrong invite code for this slot — keep trying others
    }
  }
  if (!matched) {
    throw new CoreError("E_VAULT_LOCKED", "Mã mời không mở được slot nào");
  }

  const cleanName = String(displayName || "").replace(/[\x00-\x1f\x7f]/g, "").trim().slice(0, 48);
  const effectiveName = cleanName || formatDefaultUnknownName(matched.claims.id);
  const vault = defaultVault();
  vault.cert = {
    rootPubRawB64: matched.rootPubRawB64,
    networkKeyHex: matched.networkKeyHex,
    claims: matched.claims,
    rootSigB64: matched.rootSigB64,
    staticPrivRawB64: matched.staticPrivRawB64,
  };
  vault.slotId = matched.slotId;
  vault.displayName = effectiveName;
  if (bundleObj.directory) {
    applyDirectorySnapshot(vault, bundleObj.directory);
  }
  saveSecretVault(vaultPath, vault, vaultPin);
  return vault;
}

export function upsertPeerCard(vault, peerId, card = {}) {
  if (!vault || !peerId) return null;
  vault.peerCards ??= {};
  const cleanName = String(card.displayName || "").replace(/[\x00-\x1f\x7f]/g, "").trim().slice(0, 48);
  const entry = {
    displayName: cleanName || formatDefaultUnknownName(peerId),
    statusText: String(card.statusText || "").replace(/[\x00-\x1f\x7f]/g, "").trim().slice(0, 160),
    bio: String(card.bio || "").replace(/[\x00-\x1f\x7f]/g, "").trim().slice(0, 500),
    updatedAt: Number(card.updatedAt) || Date.now(),
  };
  vault.peerCards[peerId] = entry;
  return entry;
}

export function getDirectoryVersion(vault) {
  return vault?.directory?.version ?? 0;
}

export function getRevokedCertIds(vault) {
  return vault?.directory?.revokedCertIds ?? [];
}

export function applyDirectorySnapshot(vault, dirSnapshot) {
  if (!vault?.cert?.rootPubRawB64) return { updated: false, reason: "Chưa có thẻ cá nhân" };
  const check = verifyDirectorySnapshot(dirSnapshot, vault.cert.rootPubRawB64, getDirectoryVersion(vault));
  if (!check.ok) return { updated: false, reason: check.reason };

  vault.directory = dirSnapshot;

  // activeMembers is compact tuple [id, certId, staticPubRawB64]
  const activeIds = new Set((dirSnapshot.activeMembers ?? []).map((m) => m[0]));
  for (const id of Object.keys(vault.quickDial)) {
    if (!activeIds.has(id)) delete vault.quickDial[id];
  }

  const unlockedGroups = unpackMyGroupEnvelopes(vault.cert.staticPrivRawB64, dirSnapshot);
  return { updated: true, version: dirSnapshot.version, unlockedGroups };
}

export function unlockGroupsInRam(vault) {
  if (!vault?.cert?.staticPrivRawB64 || !vault?.directory) return {};
  return unpackMyGroupEnvelopes(vault.cert.staticPrivRawB64, vault.directory);
}

export function setPersonalLabel(vault, memberId, label) {
  assertValidEntityId(memberId, "memberId");
  if (!["best_friend", "normal", "hidden"].includes(label)) {
    throw new Error("Nhãn hợp lệ: best_friend | normal | hidden");
  }
  vault.personalLabels[memberId] = label;
}

export function getPersonalLabel(vault, memberId) {
  return vault?.personalLabels && Object.hasOwn(vault.personalLabels, memberId)
    ? vault.personalLabels[memberId]
    : "normal";
}

export function checkKnownPeer(vault, peerClaims) {
  if (!vault?.cert?.staticPrivRawB64 || !peerClaims?.staticPubRawB64) {
    return { isKnownPeer: false, peerTag: null, entry: null };
  }
  const peerTag = computePeerTag(vault.cert.staticPrivRawB64, peerClaims.staticPubRawB64);
  const sealed = vault.blindContacts && Object.hasOwn(vault.blindContacts, peerTag) ? vault.blindContacts[peerTag] : null;
  if (!sealed) return { isKnownPeer: false, peerTag, entry: null };
  try {
    const entry = openContactSlot(vault.cert.staticPrivRawB64, peerClaims.staticPubRawB64, sealed);
    const ok = entry.id === peerClaims.id && entry.staticPubRawB64 === peerClaims.staticPubRawB64;
    return { isKnownPeer: ok, peerTag, entry: ok ? entry : null };
  } catch {
    return { isKnownPeer: false, peerTag, entry: null };
  }
}

export function trustPeer(vault, peerClaims, lastAddr = null) {
  const peerTag = computePeerTag(vault.cert.staticPrivRawB64, peerClaims.staticPubRawB64);
  const entry = {
    id: peerClaims.id,
    staticPubRawB64: peerClaims.staticPubRawB64,
    certId: peerClaims.certId,
    lastAddr,
  };
  vault.blindContacts[peerTag] = sealContactSlot(vault.cert.staticPrivRawB64, peerClaims.staticPubRawB64, entry);
  if (lastAddr) vault.quickDial[peerClaims.id] = lastAddr;
  return peerTag;
}

export function untrustPeer(vault, peerClaims) {
  const peerTag = computePeerTag(vault.cert.staticPrivRawB64, peerClaims.staticPubRawB64);
  delete vault.blindContacts[peerTag];
  delete vault.quickDial[peerClaims.id];
}
