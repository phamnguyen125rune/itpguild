import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { sanitizeCliText } from "./errors.mjs";
import { MessageJournal } from "./journal.mjs";
import { getLocalIPs, TrustNode } from "./net.mjs";
import { PersonalSpace } from "./personal_space.mjs";
import { loadPrefs, savePrefs } from "./prefs.mjs";
import { launchAppWindow, UiBridgeServer } from "./ui_server.mjs";
import {
  applyDirectorySnapshot,
  clearVaultKeyCache,
  DEFAULT_EASY_PIN,
  getDirectoryVersion,
  getPersonalLabel,
  importEnrollmentToken,
  loadSecretVault,
  saveSecretVault,
  setPersonalLabel,
  trustPeer,
} from "./vault.mjs";

function parseArgs(argv) {
  const cmd = argv[0];
  const flags = {};
  for (let i = 1; i < argv.length; i++) {
    if (argv[i].startsWith("--")) {
      const k = argv[i].slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) flags[k] = true;
      else {
        flags[k] = next;
        i++;
      }
    }
  }
  return { cmd, flags };
}

function strFlag(flags, key, fallback = "") {
  return typeof flags[key] === "string" ? flags[key] : fallback;
}

function parsePortFlag(val, label) {
  const n = Number(val);
  if (!Number.isInteger(n) || n < 1 || n > 65535) {
    throw new Error(`Cổng ${label} không hợp lệ (1-65535): ${val}`);
  }
  return n;
}

async function runTrustShell({ prefs, vault, vaultPath, pin, flags }) {
  const node = new TrustNode({
    prefs,
    vault,
    connectionPassword: flags["conn-pass"] ?? "",
    requireKnownPeer: Boolean(flags["known-only"]),
    onVaultSave: (v) => saveSecretVault(vaultPath, v, pin),
  });

  // --- SOI DAY 2 (Hook kiem nghiem 1-1 & Nhom trong 2 CMD) ---
  node.registerChannel("probe", ({ scope, from, groupId, payload }) => {
    const safeFrom = sanitizeCliText(from);
    const safeText = sanitizeCliText(payload?.text);
    if (scope === "1-1") logAsync(`[PROBE 1-1 từ ${safeFrom}] ${safeText}`);
    else logAsync(`[PROBE NHÓM ${sanitizeCliText(groupId)} từ ${safeFrom}] ${safeText}`);
  });

  if (flags["udp-port"] !== undefined) {
    prefs.discoveryPort = parsePortFlag(flags["udp-port"], "--udp-port");
  }
  const listenPort = flags.port !== undefined ? parsePortFlag(flags.port, "--port") : prefs.listenPort;
  const port = await node.startHost(listenPort);
  const myId = vault.cert.claims.id;

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const refresh = () => {
    rl.setPrompt(`${myId}[v${getDirectoryVersion(vault)}]> `);
    rl.prompt();
  };
  const logAsync = (msg) => {
    if (process.stdout.isTTY) {
      readline.clearLine(process.stdout, 0);
      readline.cursorTo(process.stdout, 0);
    }
    console.log(msg);
    refresh();
  };

  node.on("peer:online", ({ claims, isKnownPeer, endpoint }) => {
    const safeId = sanitizeCliText(claims.id);
    const label = getPersonalLabel(vault, claims.id);
    logAsync(`[ONLINE] ${safeId} (${sanitizeCliText(endpoint)}) | known=${isKnownPeer} | label=${label}`);
  });
  node.on("peer:offline", ({ id, reason }) => logAsync(`[OFFLINE] ${sanitizeCliText(id)} (${sanitizeCliText(reason)})`));
  node.on("peer:rejected", ({ endpoint, reason }) => logAsync(`[REJECTED] ${sanitizeCliText(endpoint)}: ${sanitizeCliText(reason)}`));
  node.on("directory:updated", ({ version, groupIds }) => {
    logAsync(`[DIR] Đã cập nhật Danh bạ Version=${version} | Tự mở khóa nhóm: [${groupIds.map(sanitizeCliText).join(", ")}]`);
  });
  node.on("file:offer", (o) => {
    logAsync(`[OFFER ${o.kind.toUpperCase()}] '${sanitizeCliText(o.name)}' (${o.size}B) từ '${sanitizeCliText(o.from)}' | ID=${o.offerId} | Gõ: /get ${o.from} ${o.offerId}`);
  });
  node.on("file:complete", (r) => logAsync(`[FILE OK] Đã tải '${sanitizeCliText(r.name)}' (${r.size}B) -> ${r.path}`));
  node.on("file:dropbox", (r) => logAsync(`[DROPBOX] Nhận file '${sanitizeCliText(r.name)}' (${r.size}B) từ '${sanitizeCliText(r.from)}' -> ${r.path}`));
  node.on("file:quota_exceeded", (u) => logAsync(`[CẢNH BÁO QUOTA] Thư mục dùng ${u.usedBytes}/${u.maxDirBytes}B. Gõ /downloads-clear để dọn!`));
  node.on("file:error", ({ name, error }) => logAsync(`[FILE LỖI] ${sanitizeCliText(name)}: ${sanitizeCliText(error.message)}`));
  node.on("plugin:staged", (m) => logAsync(`[PLUGIN STAGED] '${sanitizeCliText(m.name)}' SHA256=${m.sha256.slice(0, 12)}... | Trạng thái=${m.status} | Gõ: /plugin-inspect ${m.name}`));
  node.on("node:warn", (err) => logAsync(`[WARN] ${sanitizeCliText(err.message)}`));

  console.log(`\n[TrustNode] ID='${myId}' | Port=${port} | Version=${getDirectoryVersion(vault)}`);
  console.log("IP LAN:", getLocalIPs().map((x) => `${x.iface}: ${x.ip}`).join(" | "));
  console.log("Lệnh: /peers | /groups | /dir | /sync | /connect <id> [ip:port] | /trust <id> | /label <id> <tag> | /test1 <id> <txt> | /testg <grp> <txt> | /offer | /offers | /get | /drop | /disk | /downloads-clear | /plugins | /plugin-inspect | /exit");
  refresh();

  // Cap nhat danh ba dung 1 lan luc khoi chay online (khong chan ban phim)
  node.syncDirectoryOnce()
    .then((syncRes) => {
      if (syncRes.synced) {
        logAsync(`[Startup Sync] Đã lấy Danh bạ Version=${syncRes.version} từ '${syncRes.from}'.`);
      }
    })
    .catch(() => {});

  let closing = false;
  const shutdown = () => {
    if (closing) return;
    closing = true;
    node.closeAll();
    clearVaultKeyCache();
    rl.close();
    process.exit(0);
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);

  const handleLine = async (raw) => {
    const line = raw.trim();
    if (!line) return refresh();

    if (line === "/exit") return shutdown();

    const spCmd = line.indexOf(" ");
    const verb = spCmd === -1 ? line : line.slice(0, spCmd);
    const argStr = spCmd === -1 ? "" : line.slice(spCmd + 1).trim();

    if (verb === "/peers") {
      if (node.peers.size === 0) console.log("  (Không có kết nối trực tiếp nào đang mở)");
      for (const [id, rec] of node.peers.entries()) {
        console.log(`  - ${id} | known=${rec.isKnownPeer} | label=${getPersonalLabel(vault, id)} | ${rec.endpoint}`);
      }
      return refresh();
    }
    if (verb === "/groups") {
      const gs = Object.values(node.groups);
      if (gs.length === 0) console.log("  (Chưa mở khóa nhóm nào hoặc chưa có danh bạ)");
      for (const g of gs) {
        console.log(`  - ${g.groupId} (${g.name}) | thành viên: [${g.memberIds.join(", ")}]`);
      }
      return refresh();
    }
    if (verb === "/dir") {
      const members = vault.directory?.activeMembers ?? [];
      console.log(`  Version=${getDirectoryVersion(vault)} | Tổng hợp lệ=${members.length}`);
      for (const m of members) {
        const id = Array.isArray(m) ? m[0] : m.id;
        console.log(`  - ${id} | label=${getPersonalLabel(vault, id)} | online=${node.peers.has(id)}`);
      }
      return refresh();
    }
    if (verb === "/sync") {
      try {
        const res = await node.syncDirectoryOnce();
        console.log(res.synced ? `[OK] Lên Version=${res.version} từ ${res.from}` : `[OK] Đang ở bản mới nhất (v${res.version})`);
      } catch (e) {
        console.log("Lỗi đồng bộ:", e.message);
      }
      return refresh();
    }
    if (verb === "/connect") {
      const [id, addr] = argStr.split(/\s+/);
      if (!id) {
        console.log("Cú pháp: /connect <id> [ip:port]");
        return refresh();
      }
      try {
        await node.connectTo(id, addr || null);
      } catch (e) {
        console.log("Lỗi kết nối:", e.message);
      }
      return refresh();
    }
    if (verb === "/trust") {
      const id = argStr.split(/\s+/)[0];
      if (!id) {
        console.log("Cú pháp: /trust <id>");
        return refresh();
      }
      const rec = node.peers.get(id);
      if (!rec) console.log(`Cần kết nối với '${id}' trước để mở khóa ô danh bạ.`);
      else {
        trustPeer(vault, rec.claims, rec.endpoint);
        rec.isKnownPeer = true;
        saveSecretVault(vaultPath, vault, pin);
        console.log(`[OK] Đã thêm '${id}' vào danh bạ cá nhân.`);
      }
      return refresh();
    }
    if (verb === "/label") {
      const [id, tag] = argStr.split(/\s+/);
      try {
        if (!id || !tag) throw new Error("Cú pháp: /label <id> <best_friend|normal|hidden>");
        setPersonalLabel(vault, id, tag);
        saveSecretVault(vaultPath, vault, pin);
        if (tag === "hidden") {
          const rec = node.peers.get(id);
          if (rec) rec.session._abort(`Đã ẩn '${id}'`);
        }
        console.log(`[OK] Gắn nhãn '${id}' -> ${tag}`);
      } catch (e) {
        console.log("Lỗi:", e.message);
      }
      return refresh();
    }

    if (verb === "/test1") {
      if (!argStr) {
        console.log("Cú pháp: /test1 <id> [nội dung]");
        return refresh();
      }
      const sp = argStr.indexOf(" ");
      const id = sp === -1 ? argStr : argStr.slice(0, sp);
      const text = sp === -1 ? "ping-1to1" : argStr.slice(sp + 1);
      try {
        node.send1to1(id, "probe", { text });
      } catch (e) {
        console.log("Lỗi gửi 1-1:", e.message);
      }
      return refresh();
    }
    if (verb === "/testg") {
      if (!argStr) {
        console.log("Cú pháp: /testg <groupId> [nội dung]");
        return refresh();
      }
      const sp = argStr.indexOf(" ");
      const gid = sp === -1 ? argStr : argStr.slice(0, sp);
      const text = sp === -1 ? "ping-group" : argStr.slice(sp + 1);
      try {
        const n = node.sendGroup(gid, "probe", { text });
        console.log(`[OK] Đã gửi probe tới ${n} thành viên đang online của nhóm '${gid}'.`);
      } catch (e) {
        console.log("Lỗi gửi nhóm:", e.message);
      }
      return refresh();
    }

    if (verb === "/offer") {
      let cleanStr = argStr;
      let isGroup = false;
      if (/(?:^|\s)--group(?:\s|$)/.test(cleanStr)) {
        isGroup = true;
        cleanStr = cleanStr.replace(/(?:^|\s)--group(?=\s|$)/g, " ").trim();
      }
      const sp = cleanStr.indexOf(" ");
      const target = sp === -1 ? "" : cleanStr.slice(0, sp).trim();
      const rawPath = sp === -1 ? "" : cleanStr.slice(sp + 1).trim().replace(/^"(.*)"$/, "$1");
      if (!target || !rawPath) {
        console.log("Cú pháp: /offer <id|groupId> <filePath> [--group]");
        return refresh();
      }
      try {
        const res = await node.offerFile(target, rawPath, { scope: isGroup ? "group" : "1-1" });
        console.log(`[OK] Đã rao '${res.name}' (${res.size}B) | ID=${res.offerId}`);
      } catch (e) {
        console.log("Lỗi offer:", e.message);
      }
      return refresh();
    }
    if (verb === "/offers") {
      const list = node.files.listRemoteOffers();
      if (list.length === 0) console.log("  (Chưa có file nào được rao)");
      for (const o of list) console.log(`  - ${o.offerId} | từ ${o.from} | ${o.kind} | ${o.name} (${o.size}B)`);
      return refresh();
    }
    if (verb === "/get") {
      const m = argStr.match(/^(\S+)\s+(\S+)(?:\s+(.+))?$/);
      if (!m) {
        console.log("Cú pháp: /get <fromId> <offerId> [tenMoi]");
        return refresh();
      }
      const [, fromId, offerId, rawSaveAs] = m;
      const saveAs = rawSaveAs ? rawSaveAs.trim().replace(/^"(.*)"$/, "$1") : null;
      try {
        const offer = node.files.remoteOffers.get(`${fromId}:${offerId}`);
        const res = offer?.kind === "plugin"
          ? await node.pullPlugin(fromId, offerId)
          : await node.pullFile(fromId, offerId, { saveAs });
        console.log(`[OK] Đã lấy '${res.name}' (${res.size}B) -> ${res.path}`);
      } catch (e) {
        console.log("Lỗi lấy file:", e.message);
      }
      return refresh();
    }
    if (verb === "/drop") {
      const sp = argStr.indexOf(" ");
      const id = sp === -1 ? "" : argStr.slice(0, sp).trim();
      const rawPath = sp === -1 ? "" : argStr.slice(sp + 1).trim().replace(/^"(.*)"$/, "$1");
      if (!id || !rawPath) {
        console.log("Cú pháp: /drop <id> <filePath>");
        return refresh();
      }
      try {
        const res = await node.pushToDropBox(id, rawPath);
        console.log(`[OK] Đã đẩy '${res.name}' (${res.size}B) vào Drop-box của '${id}'.`);
      } catch (e) {
        console.log("Lỗi Drop-box:", e.message);
      }
      return refresh();
    }
    if (verb === "/disk") {
      const u = node.files.getDiskUsage();
      console.log(`  Thư mục: ${u.saveDir}`);
      console.log(`  Đã dùng: ${u.usedBytes}B + Đang giữ chỗ: ${u.reservedBytes}B / Trần: ${u.maxDirBytes}B`);
      return refresh();
    }
    if (verb === "/downloads-clear") {
      const c = node.clearDownloads();
      console.log(`[OK] Đã dọn ${c.removed} mục trong ${c.dir}`);
      return refresh();
    }
    if (verb === "/plugins") {
      const list = node.plugins.listStagedPlugins();
      if (list.length === 0) console.log("  (Chưa có plugin nào trong staging)");
      for (const p of list) console.log(`  - ${p.name} | ${p.status} | sha256=${String(p.sha256 || "").slice(0, 12)}...`);
      return refresh();
    }
    if (verb === "/plugin-inspect") {
      const name = argStr.split(/\s+/)[0];
      if (!name) {
        console.log("Cú pháp: /plugin-inspect <tenFile.mjs>");
        return refresh();
      }
      try {
        const info = node.inspectPlugin(name);
        console.log(`  File: ${info.name} | Size=${info.size}B | SHA256=${info.sha256} | Integrity=${info.integrityOk}`);
        console.log(`  Cảnh báo quét tĩnh (${info.warnings.length}):`, info.warnings.map((w) => w.id).join(", ") || "Không có");
      } catch (e) {
        console.log("Lỗi inspect:", e.message);
      }
      return refresh();
    }

    console.log("Lệnh: /peers | /groups | /dir | /sync | /connect | /trust | /label | /test1 | /testg | /exit");
    refresh();
  };

  let lineQueue = Promise.resolve();
  rl.on("line", (raw) => {
    lineQueue = lineQueue.then(() => handleLine(raw)).catch((e) => console.error("Lỗi lệnh:", e.message));
  });
}

async function main() {
  const { cmd, flags } = parseArgs(process.argv.slice(2));
  const profile = strFlag(flags, "profile");
  const profileDir = profile ? `./profiles/${profile}` : ".";
  const prefsPath = strFlag(flags, "prefs", `${profileDir}/net.prefs.json`);
  const prefs = loadPrefs(prefsPath, (err) => console.warn("[WARN]", err.message));
  const vaultPath = strFlag(flags, "vault") || (profile ? `${profileDir}/cache.dat` : prefs.vaultFile);
  const pin = flags.pin !== undefined ? strFlag(flags, "pin", DEFAULT_EASY_PIN) : (process.env.ITP_PIN ?? DEFAULT_EASY_PIN);

  if (!cmd || cmd === "help") {
    console.log(`
[CLIENT - TIN CAY, NHOM & TRANG THAI ONLINE] (hỗ trợ ITP_PIN / ITP_TRANSFER_PIN / ITP_CONN_PASS)
  import-token  --token <file.tok> [--profile <ten>] [--transfer-pin ""] [--pin ""]
  import-dir    --dir <directory.json> [--profile <ten>] [--pin ""]
  change-pin    --old "" --new <newPin> [--profile <ten>]
  set-priority  --list lan-direct,lan-auto [--profile <ten>]
  label         --id <member> --as best_friend|normal|hidden [--profile <ten>]
  start         [--profile <ten>] [--port <n>] [--pin ""] [--conn-pass ""] [--known-only]
  ui            [--profile <ten>] [--port <n>] [--ui-dir <thuMuc>] [--no-browser] [--keep-alive]
  personal      [--profile <ten>] [--dir <thuMuc>] [--clear]
  journal       [--profile <ten>] [--dir <thuMuc>] [--room <rk>] [--page <file>] [--dedup] [--clear]
`);
    return;
  }

  if (cmd === "import-token") {
    const tokFile = strFlag(flags, "token");
    if (!tokFile) throw new Error("Cần --token <file.tok>");
    const tokBytes = fs.readFileSync(path.resolve(tokFile));
    const transferPin = flags["transfer-pin"] !== undefined ? strFlag(flags, "transfer-pin") : (process.env.ITP_TRANSFER_PIN ?? "");
    const vault = importEnrollmentToken(vaultPath, tokBytes, { vaultPin: pin, transferPin });
    console.log(`[OK] Nạp thẻ '${vault.cert.claims.id}' -> ${vaultPath}`);
    return;
  }
  if (cmd === "import-dir") {
    const dirFile = strFlag(flags, "dir");
    if (!dirFile) throw new Error("Cần --dir <directory.json>");
    const vault = loadSecretVault(vaultPath, pin);
    const dir = JSON.parse(fs.readFileSync(path.resolve(dirFile), "utf8"));
    const res = applyDirectorySnapshot(vault, dir);
    if (!res.updated) throw new Error(res.reason);
    saveSecretVault(vaultPath, vault, pin);
    console.log(`[OK] Nạp Danh bạ Version=${res.version}, mở khóa nhóm: [${Object.keys(res.unlockedGroups).join(", ")}]`);
    return;
  }
  if (cmd === "change-pin") {
    const oldPin = strFlag(flags, "old", DEFAULT_EASY_PIN);
    const newPin = strFlag(flags, "new", DEFAULT_EASY_PIN);
    const vault = loadSecretVault(vaultPath, oldPin);
    saveSecretVault(vaultPath, vault, newPin);
    console.log(`[OK] Đã đổi PIN mở ${vaultPath}`);
    return;
  }
  if (cmd === "set-priority") {
    const list = strFlag(flags, "list").split(",").map((s) => s.trim()).filter(Boolean);
    if (list.length === 0) throw new Error("Cần --list <transport1,transport2>");
    prefs.connectionPriority = list;
    savePrefs(prefsPath, prefs);
    console.log("[OK] Đã lưu ưu tiên:", prefs.connectionPriority);
    return;
  }
  if (cmd === "label") {
    const id = strFlag(flags, "id");
    const as = strFlag(flags, "as");
    if (!id || !as) throw new Error("Cần --id <member> --as best_friend|normal|hidden");
    const vault = loadSecretVault(vaultPath, pin);
    setPersonalLabel(vault, id, as);
    saveSecretVault(vaultPath, vault, pin);
    console.log(`[OK] Nhãn '${id}' -> ${as}`);
    return;
  }
  if (cmd === "start") {
    const vault = loadSecretVault(vaultPath, pin);
    if (!vault.cert) throw new Error(`Kho ${vaultPath} chưa có thẻ. Chạy import-token trước.`);
    const connPass = flags["conn-pass"] !== undefined ? strFlag(flags, "conn-pass") : (process.env.ITP_CONN_PASS ?? "");
    await runTrustShell({ prefs, vault, vaultPath, pin, flags: { ...flags, "conn-pass": connPass } });
    return;
  }
  if (cmd === "ui") {
    if (flags["udp-port"] !== undefined) prefs.discoveryPort = parsePortFlag(flags["udp-port"], "--udp-port");
    const nodePortOverride = flags.port !== undefined ? parsePortFlag(flags.port, "--port") : null;
    const uiPort = flags["ui-port"] !== undefined ? parsePortFlag(flags["ui-port"], "--ui-port") : 0;
    const connPass = flags["conn-pass"] !== undefined ? strFlag(flags, "conn-pass") : (process.env.ITP_CONN_PASS ?? "");
    const uiDir = strFlag(flags, "ui-dir") || null;

    let initialVault = null;
    if (fs.existsSync(path.resolve(vaultPath))) {
      try {
        const v = loadSecretVault(vaultPath, pin);
        if (v.cert) initialVault = v;
      } catch (e) {
        if (flags.pin !== undefined) throw e;
      }
    }

    const bridge = new UiBridgeServer({
      prefs,
      prefsPath,
      vaultPath,
      initialVault,
      initialPin: pin,
      initialConnPass: connPass,
      requireKnownPeer: Boolean(flags["known-only"]),
      uiDir,
      keepAlive: Boolean(flags["keep-alive"]),
      nodePortOverride,
      onShutdown: () => process.exit(0),
    });

    const info = await bridge.start({ listenPort: uiPort });
    console.log(`[ITP UI] Bridge: ${info.url}`);
    if (info.nodePort) console.log(`[ITP UI] TrustNode Port=${info.nodePort} | ID=${initialVault.cert.claims.id}`);
    else console.log("[ITP UI] Đang chờ mở khóa PIN trên cửa sổ UI...");

    if (!flags["no-browser"]) {
      const win = launchAppWindow(info.appUrl);
      if (win.launched) {
        bridge.browserProfileDir = win.browserProfileDir;
        console.log(`[ITP UI] Đã mở cửa sổ ứng dụng độc lập.`);
      } else {
        console.log(`[ITP UI] Không tìm thấy Edge/Chrome --app, hãy mở link trên bằng trình duyệt: ${info.url}`);
      }
    }

    const cleanupExit = async () => { await bridge.close(); process.exit(0); };
    process.once("SIGINT", cleanupExit);
    process.once("SIGTERM", cleanupExit);
    return;
  }

  if (cmd === "personal") {
    const pDir = strFlag(flags, "dir") || path.join(path.dirname(path.resolve(vaultPath)), "personal");
    const space = new PersonalSpace({ baseDir: pDir });
    const data = flags.clear ? space.clearSpace("all") : space.getSpace();
    console.log(JSON.stringify(data, null, 2));
    return;
  }
  if (cmd === "journal") {
    const jDir = strFlag(flags, "dir") || path.join(path.dirname(path.resolve(vaultPath)), "personal", "journal");
    const journal = new MessageJournal({ baseDir: jDir });
    if (flags.clear) {
      const room = strFlag(flags, "room");
      if (room) await journal.clearRoom(room);
      else await journal.clearAll();
      console.log("[OK] Đã xóa sạch nhật ký.");
      return;
    }
    const room = strFlag(flags, "room");
    if (flags.dedup) {
      const resDedup = room ? await journal.dedupRoomPages(room) : await journal.dedupAll();
      console.log(JSON.stringify(resDedup, null, 2));
      return;
    }
    const page = strFlag(flags, "page");
    if (room && page) {
      console.log(JSON.stringify(journal.readPage(room, page), null, 2));
    } else if (room) {
      console.log(JSON.stringify(journal.listPages(room), null, 2));
    } else {
      console.log(JSON.stringify(journal.listRooms(), null, 2));
    }
    return;
  }

  throw new Error(`Lệnh không hợp lệ: ${cmd}`);
}

main().catch((e) => {
  console.error("Lỗi:", e.message);
  process.exit(1);
});
