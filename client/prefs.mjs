import fs from "node:fs";
import path from "node:path";
import { guardSync } from "./errors.mjs";

const GIB = 1024 * 1024 * 1024;
const MIB = 1024 * 1024;
const KIB = 1024;

/**
 * Config 1 (Fast & Public): net.prefs.json
 * Auto-regenerates defaults if missing or corrupted.
 */
export function defaultPrefs() {
  return {
    listenPort: 7777,
    discoveryPort: 7778,
    vaultFile: "./cache.dat",
    connectionPriority: ["lan-direct", "lan-auto"],
    heartbeatIntervalMs: 12000,
    offlineTimeoutMs: 28000,
    handshakeTimeoutMs: 5000,
    autoFallbackPort: true,
    uiProfile: "default",                 // "default" (ui/) | "alt" (ui_alt/)
    allowRemoteSelfDestruct: true,        // Cho phép lệnh tự hủy có chữ ký Ed25519 của Admin
    commands: {
      fastMaxBytes: 16 * KIB,             // High-speed lane MUST stay small (<= 16 KiB)
      standardMaxBytes: 512 * KIB,        // General app JSON/binary commands (<= 512 KiB)
      maxHighWatermarkBytes: 2 * MIB,     // Socket backpressure limit to prevent RAM bloat
    },
    files: {
      projectRoot: null,                  // Defaults to process.cwd() at runtime
      saveDir: "downloads",               // Relative inside projectRoot
      maxFileBytes: 10 * GIB,             // 1 GiB allowed normally; > 10 GiB rejected
      maxDirBytes: 10 * GIB,              // Folder cap across existing files + active .part reservations
      chunkSizeBytes: 64 * KIB,           // 64 KiB binary chunks over TLS 1.3
      windowChunks: 8,                    // In-flight chunk credit window
      allowOutsideProject: false,         // Hard jail inside projectRoot
      dropBoxEnabled: false,              // Bounded inbox for incoming pushed files (file-only)
      dropBoxSubdir: "inbox",
      dropBoxMaxFileBytes: 50 * MIB,
      dropBoxMaxDirBytes: 500 * MIB,
      allowOverwrite: false,
      transferIdleTimeoutMs: 30000,       // Idle chunk timeout to reclaim zombie quota reservations
    },
    plugins: {
      stagingDir: "plugins_staging",      // Isolated staging dir (zero auto-exec)
      maxPluginBytes: 2 * MIB,
      maxStagingDirBytes: 50 * MIB,
      allowOutsideProject: false,
      allowSoftConfigOverride: true,      // Plugin may tighten/tune soft limits inside hard caps
    },
    shelves: {
      storageDir: "storage",              // Tách riêng hoàn toàn khỏi downloads/, personal/ & vault bí mật
      publicMaxBytes: 50 * MIB,           // Trần cứng <= 50 MB cho Kho Chung Cộng Đồng (Admin)
      groupMaxBytes: 2 * GIB,             // Giới hạn tiếp nhận Kho Nhóm
      peerMaxBytes: 2 * GIB,              // Giới hạn tiếp nhận Kho 1-1
      peerRequireTrust: true,             // Kho 1-1 đòi peer đã đánh dấu Tin cậy (isKnownPeer)
    },
  };
}

const posInt = (v, fb, min = 1, max = Number.MAX_SAFE_INTEGER) =>
  Number.isInteger(v) && v >= min && v <= max ? v : fb;
const nonEmptyStr = (v, fb) => (typeof v === "string" && v.trim() ? v.trim() : fb);
const boolVal = (v, fb) => (typeof v === "boolean" ? v : fb);

function normalizePrefs(raw) {
  const def = defaultPrefs();
  const cRaw = raw?.commands && typeof raw.commands === "object" ? raw.commands : {};
  const fRaw = raw?.files && typeof raw.files === "object" ? raw.files : {};
  const pRaw = raw?.plugins && typeof raw.plugins === "object" ? raw.plugins : {};
  const sRaw = raw?.shelves && typeof raw.shelves === "object" ? raw.shelves : {};

  const standardMax = posInt(cRaw.standardMaxBytes, def.commands.standardMaxBytes, 1024, 4 * MIB);
  const fastMax = Math.min(posInt(cRaw.fastMaxBytes, def.commands.fastMaxBytes, 256, 64 * KIB), standardMax);
  const maxDirBytes = posInt(fRaw.maxDirBytes, def.files.maxDirBytes, 1024, 100 * GIB);
  const maxFileBytes = Math.min(posInt(fRaw.maxFileBytes, def.files.maxFileBytes, 1024, 10 * GIB), maxDirBytes);
  const dropBoxMaxDir = Math.min(posInt(fRaw.dropBoxMaxDirBytes, def.files.dropBoxMaxDirBytes, 1024, maxDirBytes), maxDirBytes);
  const dropBoxMaxFile = Math.min(posInt(fRaw.dropBoxMaxFileBytes, def.files.dropBoxMaxFileBytes, 1024, dropBoxMaxDir), dropBoxMaxDir);

  return {
    listenPort: posInt(raw?.listenPort, def.listenPort, 1, 65535),
    discoveryPort: posInt(raw?.discoveryPort, def.discoveryPort, 1, 65535),
    vaultFile: nonEmptyStr(raw?.vaultFile, def.vaultFile),
    connectionPriority: Array.isArray(raw?.connectionPriority) && raw.connectionPriority.length > 0 && raw.connectionPriority.every((x) => typeof x === "string" && x)
      ? [...raw.connectionPriority]
      : def.connectionPriority,
    heartbeatIntervalMs: posInt(raw?.heartbeatIntervalMs, def.heartbeatIntervalMs, 1000),
    offlineTimeoutMs: posInt(raw?.offlineTimeoutMs, def.offlineTimeoutMs, 2000),
    handshakeTimeoutMs: posInt(raw?.handshakeTimeoutMs, def.handshakeTimeoutMs, 1000),
    autoFallbackPort: boolVal(raw?.autoFallbackPort, def.autoFallbackPort),
    uiProfile: raw?.uiProfile === "alt" ? "alt" : "default",
    allowRemoteSelfDestruct: boolVal(raw?.allowRemoteSelfDestruct, def.allowRemoteSelfDestruct),
    commands: {
      fastMaxBytes: fastMax,
      standardMaxBytes: standardMax,
      maxHighWatermarkBytes: posInt(cRaw.maxHighWatermarkBytes, def.commands.maxHighWatermarkBytes, 64 * KIB, 32 * MIB),
    },
    files: {
      projectRoot: typeof fRaw.projectRoot === "string" && fRaw.projectRoot.trim() ? fRaw.projectRoot.trim() : null,
      saveDir: nonEmptyStr(fRaw.saveDir, def.files.saveDir),
      maxFileBytes,
      maxDirBytes,
      chunkSizeBytes: posInt(fRaw.chunkSizeBytes, def.files.chunkSizeBytes, 4 * KIB, 512 * KIB),
      windowChunks: posInt(fRaw.windowChunks, def.files.windowChunks, 1, 64),
      allowOutsideProject: boolVal(fRaw.allowOutsideProject, def.files.allowOutsideProject),
      dropBoxEnabled: boolVal(fRaw.dropBoxEnabled, def.files.dropBoxEnabled),
      dropBoxSubdir: nonEmptyStr(fRaw.dropBoxSubdir, def.files.dropBoxSubdir),
      dropBoxMaxFileBytes: dropBoxMaxFile,
      dropBoxMaxDirBytes: dropBoxMaxDir,
      allowOverwrite: boolVal(fRaw.allowOverwrite, def.files.allowOverwrite),
      transferIdleTimeoutMs: posInt(fRaw.transferIdleTimeoutMs, def.files.transferIdleTimeoutMs, 1000, 600000),
    },
    plugins: {
      stagingDir: nonEmptyStr(pRaw.stagingDir, def.plugins.stagingDir),
      maxPluginBytes: posInt(pRaw.maxPluginBytes, def.plugins.maxPluginBytes, 4 * KIB, 16 * MIB),
      maxStagingDirBytes: posInt(pRaw.maxStagingDirBytes, def.plugins.maxStagingDirBytes, 64 * KIB, 1024 * MIB),
      allowOutsideProject: boolVal(pRaw.allowOutsideProject, def.plugins.allowOutsideProject),
      allowSoftConfigOverride: boolVal(pRaw.allowSoftConfigOverride, def.plugins.allowSoftConfigOverride),
    },
    shelves: {
      storageDir: nonEmptyStr(sRaw.storageDir, def.shelves.storageDir),
      publicMaxBytes: posInt(sRaw.publicMaxBytes, def.shelves.publicMaxBytes, 64 * KIB, 50 * MIB),
      groupMaxBytes: posInt(sRaw.groupMaxBytes, def.shelves.groupMaxBytes, 1 * MIB, 10 * GIB),
      peerMaxBytes: posInt(sRaw.peerMaxBytes, def.shelves.peerMaxBytes, 1 * MIB, 10 * GIB),
      peerRequireTrust: boolVal(sRaw.peerRequireTrust, def.shelves.peerRequireTrust),
    },
  };
}

/**
 * Atomic soft-override resolver for plugins: clamps every numeric limit to <= base Hard Policy,
 * forbids escalating security booleans (allowOutsideProject, dropBoxEnabled) or moving protected paths.
 */
export function resolvePluginPrefs(basePrefs, softOverrides = null) {
  const base = normalizePrefs(basePrefs);
  if (!base.plugins.allowSoftConfigOverride || !softOverrides || typeof softOverrides !== "object") {
    return base;
  }
  const sCmd = softOverrides.commands && typeof softOverrides.commands === "object" ? softOverrides.commands : {};
  const sFile = softOverrides.files && typeof softOverrides.files === "object" ? softOverrides.files : {};
  const sShelf = softOverrides.shelves && typeof softOverrides.shelves === "object" ? softOverrides.shelves : {};

  const clampMax = (softVal, baseVal, min = 1) =>
    Number.isInteger(softVal) && softVal >= min ? Math.min(softVal, baseVal) : baseVal;

  return normalizePrefs({
    ...base,
    connectionPriority: Array.isArray(softOverrides.connectionPriority) && softOverrides.connectionPriority.length > 0 && softOverrides.connectionPriority.every((x) => typeof x === "string" && x)
      ? softOverrides.connectionPriority
      : base.connectionPriority,
    commands: {
      fastMaxBytes: clampMax(sCmd.fastMaxBytes, base.commands.fastMaxBytes, 256),
      standardMaxBytes: clampMax(sCmd.standardMaxBytes, base.commands.standardMaxBytes, 1024),
      maxHighWatermarkBytes: clampMax(sCmd.maxHighWatermarkBytes, base.commands.maxHighWatermarkBytes, 64 * KIB),
    },
    files: {
      ...base.files,
      maxFileBytes: clampMax(sFile.maxFileBytes, base.files.maxFileBytes, 1024),
      maxDirBytes: clampMax(sFile.maxDirBytes, base.files.maxDirBytes, 1024),
      chunkSizeBytes: clampMax(sFile.chunkSizeBytes, base.files.chunkSizeBytes, 4 * KIB),
      windowChunks: clampMax(sFile.windowChunks, base.files.windowChunks, 1),
      dropBoxEnabled: base.files.dropBoxEnabled && (sFile.dropBoxEnabled !== false),
      dropBoxMaxFileBytes: clampMax(sFile.dropBoxMaxFileBytes, base.files.dropBoxMaxFileBytes, 1024),
      dropBoxMaxDirBytes: clampMax(sFile.dropBoxMaxDirBytes, base.files.dropBoxMaxDirBytes, 1024),
    },
    shelves: {
      ...base.shelves,
      publicMaxBytes: clampMax(sShelf.publicMaxBytes, base.shelves.publicMaxBytes, 64 * KIB),
      groupMaxBytes: clampMax(sShelf.groupMaxBytes, base.shelves.groupMaxBytes, 1 * MIB),
      peerMaxBytes: clampMax(sShelf.peerMaxBytes, base.shelves.peerMaxBytes, 1 * MIB),
      peerRequireTrust: base.shelves.peerRequireTrust || (sShelf.peerRequireTrust !== false),
    },
  });
}

export function loadPrefs(prefsPath = "./net.prefs.json", onWarn = null) {
  const abs = path.resolve(prefsPath);
  if (!fs.existsSync(abs)) {
    const cfg = defaultPrefs();
    savePrefs(abs, cfg);
    return cfg;
  }

  const res = guardSync("E_CONFIG_CORRUPT", () => JSON.parse(fs.readFileSync(abs, "utf8")));
  if (!res.ok) {
    // Backup corrupted config and restore defaults cleanly
    const bak = `${abs}.corrupt.bak`;
    guardSync("E_CONFIG_CORRUPT", () => fs.copyFileSync(abs, bak));
    const fallback = defaultPrefs();
    savePrefs(abs, fallback);
    onWarn?.(res.error);
    return fallback;
  }
  return normalizePrefs(res.value);
}

export function savePrefs(prefsPath, prefs) {
  const abs = path.resolve(prefsPath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  const clean = normalizePrefs(prefs);
  fs.writeFileSync(abs, JSON.stringify(clean, null, 2), "utf8");
  return clean;
}
