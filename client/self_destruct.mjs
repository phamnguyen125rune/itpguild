import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { CoreError } from "./errors.mjs";
import { clearVaultKeyCache } from "./vault.mjs";

function zeroAndDeleteFile(absPath) {
  try {
    if (!absPath) return false;
    const base = path.basename(absPath).toLowerCase();
    if (base === "sys.bin" || base === "sys.bin.bak" || base.endsWith(".bin") || base.endsWith(".bin.bak")) {
      return false; // Immutable protection for Admin vaults
    }
    if (!fs.existsSync(absPath)) return false;
    const st = fs.lstatSync(absPath);
    if (st.isSymbolicLink() || !st.isFile()) return false;
    const size = Math.min(st.size, 2 * 1024 * 1024);
    if (size > 0) {
      const fd = fs.openSync(absPath, "r+");
      try {
        fs.writeSync(fd, Buffer.alloc(size, 0), 0, size, 0);
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
    }
    fs.unlinkSync(absPath);
    return true;
  } catch {
    try {
      fs.rmSync(absPath, { force: true });
      return true;
    } catch {
      return false;
    }
  }
}

function removeDirSafe(absDir) {
  try {
    if (!absDir || !fs.existsSync(absDir)) return false;
    fs.rmSync(absDir, { recursive: true, force: true, maxRetries: 3 });
    return true;
  } catch {
    return false;
  }
}

function wipePersonalPreservingSavedNotebook(personalDir, keepSavedNotebook) {
  if (!personalDir || !fs.existsSync(personalDir)) return;
  for (const ent of fs.readdirSync(personalDir, { withFileTypes: true })) {
    if (keepSavedNotebook && ent.name === "notebook_saved") continue;
    const abs = path.join(personalDir, ent.name);
    if (ent.isDirectory()) removeDirSafe(abs);
    else zeroAndDeleteFile(abs);
  }
}

function scheduleRootCleanupAfterExit(projectRoot) {
  const rootAbs = path.resolve(projectRoot);
  if (process.platform === "win32") {
    const child = spawn("cmd.exe", ["/c", `ping 127.0.0.1 -n 2 >nul & rmdir /s /q "${rootAbs}"`], {
      cwd: path.dirname(rootAbs),
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    });
    child.unref();
    return;
  }
  const child = spawn("sh", ["-c", `sleep 1 && rm -rf "${rootAbs.replace(/"/g, '\\"')}"`], {
    cwd: path.dirname(rootAbs),
    detached: true,
    stdio: "ignore",
  });
  child.unref();
}

/**
 * 3-Level Self-Destruct (Never deletes admin/sys.bin!):
 * - Level 1: Wipe RAM messages, keys, pluginFeed, stop workers & sockets. Keep disk intact.
 * - Level 2: Level 1 + zero-wipe identity & client data (cache.dat, *.tok, downloads/, storage/, personal/, plugins_*),
 *            preserving notebook_saved/ when keepSavedNotebook = true. Keeps source code.
 * - Level 3: Level 2 + delete client source tree & launch detached folder cleanup on exit
 *            (refuses removing root if admin/sys.bin lives inside the same folder).
 */
export async function executeSelfDestruct({
  level = 2,
  keepSavedNotebook = true,
  projectRoot = process.cwd(),
  vaultPath = null,
  prefsPath = null,
  personalDir = null,
  metricsPath = null,
  uiServer = null,
  node = null,
  journal = null,
  pluginHost = null,
  exitProcess = false,
} = {}) {
  const lvl = Number(level);
  if (lvl !== 1 && lvl !== 2 && lvl !== 3) {
    throw new CoreError("E_UI_ERR", "Mức tự hủy hợp lệ: 1 (RAM), 2 (Dữ liệu & Định danh), 3 (Xóa sạch cả code)");
  }

  const rootAbs = path.resolve(projectRoot || ".");
  const removed = [];

  // Level 1: Wipe RAM & tear down live sessions
  pluginHost?.stopAll();
  if (uiServer) {
    uiServer.rooms?.clear();
    if (Array.isArray(uiServer.pluginFeed)) uiServer.pluginFeed = [];
    uiServer.pendingPluginOffers?.clear();
    uiServer.lanSeen?.clear();
    uiServer.locked = true;
    uiServer.screenLocked = true;
  }
  node?.closeAll();
  clearVaultKeyCache();
  await journal?.close().catch(() => {});

  if (lvl === 1) {
    if (uiServer && !uiServer.closed) uiServer._broadcastState?.();
    return { level: 1, wipedRam: true, removed, preservedAdminVault: true };
  }

  // Close HTTP bridge cleanly before wiping files on disk
  if (uiServer && !uiServer.closed) {
    await uiServer.close().catch(() => {});
  }

  // Level 2: Zero-wipe identity & client runtime data (sparing admin/sys.bin and notebook_saved/)
  const vPath = vaultPath ? path.resolve(vaultPath) : path.join(rootAbs, "cache.dat");
  if (zeroAndDeleteFile(vPath)) removed.push(vPath);
  if (zeroAndDeleteFile(`${vPath}.tmp`)) removed.push(`${vPath}.tmp`);
  if (prefsPath && zeroAndDeleteFile(path.resolve(prefsPath))) removed.push(path.resolve(prefsPath));
  if (zeroAndDeleteFile(path.join(rootAbs, "net.prefs.json"))) removed.push(path.join(rootAbs, "net.prefs.json"));
  if (metricsPath && zeroAndDeleteFile(path.resolve(metricsPath))) removed.push(path.resolve(metricsPath));
  if (zeroAndDeleteFile(path.join(rootAbs, "peer_metrics.json"))) removed.push(path.join(rootAbs, "peer_metrics.json"));

  // Delete loose *.tok / *.dat at root (NEVER *.bin!)
  try {
    for (const ent of fs.readdirSync(rootAbs, { withFileTypes: true })) {
      if (!ent.isFile()) continue;
      if (ent.name.endsWith(".tok") || ent.name.endsWith(".dat")) {
        const p = path.join(rootAbs, ent.name);
        if (zeroAndDeleteFile(p)) removed.push(p);
      }
    }
  } catch {}

  const pDir = personalDir ? path.resolve(personalDir) : path.join(rootAbs, "personal");
  if (keepSavedNotebook) {
    wipePersonalPreservingSavedNotebook(pDir, true);
  } else if (removeDirSafe(pDir)) {
    removed.push(pDir);
  }

  for (const sub of ["downloads", "storage", "plugins_active", "plugins_staging", "plugins_data", "profiles"]) {
    const absSub = path.join(rootAbs, sub);
    if (removeDirSafe(absSub)) removed.push(absSub);
  }

  if (lvl === 2) {
    return { level: 2, wipedRam: true, keptSavedNotebook: Boolean(keepSavedNotebook), removed, preservedAdminVault: true };
  }

  // Level 3: Scorched Earth — wipe client code & optionally cleanup root folder if admin/sys.bin is NOT inside
  const hasAdminVaultInside = fs.existsSync(path.join(rootAbs, "admin", "sys.bin")) || fs.existsSync(path.join(rootAbs, "sys.bin"));
  const clientCodeDirs = ["client", "ui", "ui_alt", "ui_core", "ui_shared", "examples", "tests"];
  for (const d of clientCodeDirs) {
    const absD = path.join(rootAbs, d);
    if (removeDirSafe(absD)) removed.push(absD);
  }
  for (const ent of fs.readdirSync(rootAbs, { withFileTypes: true })) {
    if (!ent.isFile()) continue;
    if (ent.name.endsWith(".bin") || ent.name === "sys.bin.bak") continue; // Protect Admin vault files!
    if (keepSavedNotebook && ent.name.includes("notebook")) continue;
    const p = path.join(rootAbs, ent.name);
    if (zeroAndDeleteFile(p)) removed.push(p);
  }

  let scheduledRootRm = false;
  if (exitProcess && !hasAdminVaultInside && !keepSavedNotebook) {
    scheduleRootCleanupAfterExit(rootAbs);
    scheduledRootRm = true;
  }

  if (exitProcess) {
    setTimeout(() => process.exit(0), 60).unref?.();
  }

  return {
    level: 3,
    wipedRam: true,
    keptSavedNotebook: Boolean(keepSavedNotebook),
    preservedAdminVault: hasAdminVaultInside,
    scheduledRootRm,
    removed,
  };
}
