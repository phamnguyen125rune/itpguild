import { createAppServices } from "/services/index.js";

const $ = (id) => document.getElementById(id);
const svc = window.ITPServices || createAppServices({ itp: window.ITP });
window.ITPServices = svc;

let currentTab = "chat";
let currentShelf = null;
let currentPluginView = null;
let pluginCatalog = { adminTrusted: [], community: [] };
let pluginList = { active: [], staged: [], pendingOffers: [] };

const runner = window.ITPPluginRunner.createPluginRunner({
  itp: svc.itp,
  getFrameEl: () => $("pluginSandboxFrame"),
  getContext: () => svc.session.buildPluginContextForRoom(svc.session.getState().activeRoom),
  getContextForRoom: (rk) => svc.session.buildPluginContextForRoom(rk),
  getHistory: (pid) => svc.plugins.getHistory(pid),
  onWarn: (m) => showBanner(m),
});

function showBanner(msg) {
  const b = $("bannerMsg");
  b.textContent = msg;
  b.classList.remove("hidden");
  clearTimeout(showBanner._t);
  showBanner._t = setTimeout(() => b.classList.add("hidden"), 3200);
}

function peerName(id) {
  if (!id) return "";
  const st = svc.session.getState();
  if (id === st?.me?.id) return st?.me?.displayName || "Bạn";
  const p = (st?.peers || []).find((x) => x.id === id) || (st?.hidden || []).find((x) => x.id === id);
  if (p?.displayName) return p.displayName;
  const m = /^slot-(\d+)$/i.exec(String(id));
  return m ? `unknown${Number(m[1])}` : String(id);
}

function setTab(name) {
  currentTab = name;
  for (const btn of document.querySelectorAll(".tab")) {
    btn.classList.toggle("active", btn.dataset.tab === name);
  }
  for (const id of ["chat", "shelves", "plugins", "tools"]) {
    $(`tab-${id}`).classList.toggle("hidden", id !== name);
  }
  if (name === "shelves") refreshShelves().catch((e) => showBanner(svc.itp.formatError(e)));
  if (name === "plugins") refreshPlugins().catch((e) => showBanner(svc.itp.formatError(e)));
  if (name === "tools") refreshTools().catch((e) => showBanner(svc.itp.formatError(e)));
}

async function doSwitchFe(profile) {
  try {
    await svc.session.switchFe(profile);
    location.reload();
  } catch (e) {
    showBanner(svc.itp.formatError(e));
  }
}

function render(st) {
  const needEnroll = Boolean(st.needsEnroll);
  const isLocked = needEnroll || Boolean(st.locked || st.screenLocked);
  $("unlockOverlay").classList.toggle("hidden", !isLocked);
  $("enrollForm").classList.toggle("hidden", !needEnroll);
  $("unlockForm").classList.toggle("hidden", needEnroll || !isLocked);
  if (isLocked || !st.me) return;

  $("meName").textContent = st.me.displayName || st.me.id;
  $("meVer").textContent = `v${st.me.dirVersion}`;
  const addr = (st.me.addrs || [])[0] || "";
  $("myAddrBtn").textContent = addr;
  $("myAddrBtn").classList.toggle("hidden", !addr);
  $("myAddrBtn").onclick = () => navigator.clipboard?.writeText(addr).then(() => showBanner(`Đã chép ${addr}`));

  $("ttlSelect").value = String(st.ttlMs || 0);
  if (st.disk) {
    $("diskFooter").textContent = `downloads: ${svc.fmtBytes(st.disk.usedBytes + st.disk.reservedBytes)} / ${svc.fmtBytes(st.disk.maxDirBytes)}`;
  }
  const pendingPlg = (st.pendingPluginOffers?.length || 0) + (st.stagedPluginCount || 0);
  $("plgDot").classList.toggle("hidden", pendingPlg === 0);

  // Sidebar rooms
  const { peers, groups } = svc.peers.getFilteredRooms($("searchInput").value);
  const pList = $("peerList");
  pList.innerHTML = "";
  for (const p of peers) {
    const rk = `dm:${p.id}`;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `item-btn${st.activeRoom === rk ? " active" : ""}`;
    const left = document.createElement("span");
    left.className = "row";
    const dot = document.createElement("span");
    dot.className = `dot${p.online ? " online" : ""}`;
    left.append(dot, document.createTextNode(p.displayName || p.id));
    const u = st.unread[rk] || 0;
    btn.append(left);
    if (u) btn.append(Object.assign(document.createElement("span"), { className: "pill", textContent: String(u) }));
    btn.onclick = () => { svc.session.selectRoom(rk); render(svc.session.getState()); };
    pList.append(btn);
  }

  const gList = $("groupList");
  gList.innerHTML = "";
  for (const g of groups) {
    const rk = `grp:${g.id}`;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `item-btn${st.activeRoom === rk ? " active" : ""}`;
    btn.textContent = `# ${g.name || g.id} (${g.memberIds.length})`;
    btn.onclick = () => { svc.session.selectRoom(rk); render(svc.session.getState()); };
    gList.append(btn);
  }

  // Active room & composer
  const info = svc.session.getActiveRoomInfo();
  if (!info) {
    $("roomTitle").textContent = "Chọn phòng bên trái";
    $("roomMeta").classList.add("hidden");
    $("trustBtn").classList.add("hidden");
    $("clearRoomBtn").classList.add("hidden");
    $("msgInput").disabled = true;
    $("sendBtn").disabled = true;
    $("offerFileBtn").disabled = true;
    $("pluginQuickSelect").disabled = true;
    $("openPluginBtn").disabled = true;
  } else {
    $("roomTitle").textContent = info.scope === "group" ? `# ${info.group?.name || info.target}` : (info.peer?.displayName || info.target);
    $("roomMeta").textContent = info.scope === "group"
      ? `${info.group?.memberIds.length || 0} thành viên`
      : (info.peer?.online
        ? `TLS 1.3 · Mã ${info.peer.safetyCode || "--"}${info.peer.metrics ? ` · Nối:${info.peer.metrics.connectCount} IP:${info.peer.metrics.ipCount}` : ""}`
        : `Offline${info.peer?.metrics ? ` · Nối:${info.peer.metrics.connectCount}` : ""}`);
    $("roomMeta").classList.remove("hidden");
    $("trustBtn").classList.toggle("hidden", !(info.scope === "1-1" && info.peer?.online && !info.peer.isKnownPeer));
    $("clearRoomBtn").classList.remove("hidden");
    $("msgInput").disabled = !info.canSend;
    $("sendBtn").disabled = !info.canSend;
    $("offerFileBtn").disabled = !info.canSend;

    const uiPlugins = (st.plugins || []).filter((p) => p.enabled && p.integrityOk && p.mode === "ui");
    const sel = $("pluginQuickSelect");
    const prev = sel.value;
    sel.innerHTML = "";
    for (const p of uiPlugins) {
      const o = document.createElement("option");
      o.value = p.id;
      o.textContent = p.name;
      sel.append(o);
    }
    if (prev && uiPlugins.some((p) => p.id === prev)) sel.value = prev;
    sel.disabled = !info.canSend || uiPlugins.length === 0;
    $("openPluginBtn").disabled = !info.canSend || uiPlugins.length === 0;
  }

  // Messages
  const msgList = $("msgList");
  msgList.innerHTML = "";
  const msgs = st.activeRoom ? (st.rooms[st.activeRoom] || []) : [];
  for (const m of msgs) {
    if (m.kind === "plugin_card") {
      msgList.append(renderPluginCard(m, st));
      continue;
    }
    const el = document.createElement("div");
    el.className = `msg${m.mine ? " mine" : ""}`;
    const head = document.createElement("div");
    head.className = "msg-head";
    head.textContent = `${m.mine ? "Bạn" : peerName(m.from)} · ${new Date(m.ts).toLocaleTimeString("vi-VN")}`;
    const body = document.createElement("div");
    if (m.kind === "file") {
      body.textContent = `[File] ${m.offer?.name} (${svc.fmtBytes(m.offer?.size)}) — ${m.offer?.status}`;
      if (!m.mine && m.offer?.status === "offered") {
        const pullBtn = document.createElement("button");
        pullBtn.type = "button";
        pullBtn.className = "btn small primary";
        pullBtn.style.marginLeft = "8px";
        pullBtn.textContent = "Tải về";
        pullBtn.onclick = () => svc.files.pullFile(m.from, m.offer.offerId, null, m.roomKey).catch((e) => showBanner(svc.itp.formatError(e)));
        body.append(pullBtn);
      }
    } else {
      body.textContent = m.text || "";
    }
    el.append(head, body);
    msgList.append(el);
  }
  msgList.scrollTop = msgList.scrollHeight;
}

function renderPluginCard(msg, st) {
  const box = document.createElement("div");
  box.className = "msg-card";
  const plg = msg.plugin || {};
  const card = msg.card || {};
  const title = document.createElement("strong");
  title.textContent = `${card.title || plg.name || plg.id} · [${card.status === "summary" ? "Tổng kết" : "Đang mở"}]`;
  box.append(title);
  const resolvedCard = svc.session.resolvePluginCardDisplay(card);
  if (resolvedCard.bodyText) {
    const b = document.createElement("div");
    b.textContent = resolvedCard.bodyText;
    box.append(b);
  }
  const localPlg = svc.plugins.findMatchingActive(plg);
  const senderId = msg.senderHint || msg.from;
  if (card.status === "summary" || card.status === "closed") {
    const s = document.createElement("div");
    s.className = `msg-card-summary tone-${resolvedCard.tone}`;
    s.textContent = `${resolvedCard.outcomeLabel ? `[${resolvedCard.outcomeLabel}] ` : ""}${resolvedCard.resultText}`;
    box.append(s);
  } else if (!localPlg) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "btn small primary";
    b.textContent = "Tải & Cài để trả lời";
    b.onclick = async () => {
      try {
        const res = await svc.plugins.quickInstall(senderId, plg.id, true, plg.sha256 || null);
        if (res.status === "installed") {
          await svc.session.refreshState();
          showBanner(`Đã cài ${res.plugin.name}`);
        } else {
          setTab("plugins");
        }
      } catch (e) { showBanner(svc.itp.formatError(e)); }
    };
    box.append(b);
  } else {
    const row = document.createElement("div");
    row.className = "row";
    for (const act of card.actions || []) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "btn small primary";
      btn.textContent = act.label;
      btn.onclick = () => runner.invokeCardAction(localPlg, msg, act, st.pluginFrameKey);
      row.append(btn);
    }
    const openBtn = document.createElement("button");
    openBtn.type = "button";
    openBtn.className = "btn small";
    openBtn.textContent = "Mở UI";
    openBtn.onclick = () => openPopup(localPlg);
    row.append(openBtn);
    box.append(row);
  }
  return box;
}

function openPopup(plugin) {
  const st = svc.session.getState();
  $("pluginPopupTitle").textContent = plugin.name;
  runner.mount(plugin, st.pluginFrameKey);
  $("pluginPopupOverlay").classList.remove("hidden");
  $("openPluginWinBtn").onclick = () => runner.openWindow(plugin, { roomKey: st.activeRoom || "", frameKey: st.pluginFrameKey || "" });
}

async function refreshShelves() {
  const ov = await svc.shelves.getOverview();
  const nav = $("shelfNavList");
  nav.innerHTML = "";
  const items = [
    ...(ov.overview.publicShelves || []).map((s) => ({ ...s, label: `Chung: ${s.id}` })),
    ...(ov.overview.groupShelves || []).map((s) => ({ ...s, label: `Nhóm: ${s.name || s.id}` })),
    ...(ov.overview.peerShelves || []).map((s) => ({ ...s, label: `1-1: ${s.id}` })),
  ];
  for (const s of items) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = `item-btn${currentShelf?.shelfType === s.shelfType && currentShelf?.shelfId === s.id ? " active" : ""}`;
    b.textContent = s.label;
    b.onclick = async () => {
      currentShelf = { shelfType: s.shelfType, shelfId: s.id, subpath: "" };
      await loadShelfEntries();
    };
    nav.append(b);
  }
}

async function loadShelfEntries() {
  if (!currentShelf) return;
  const res = await svc.shelves.getEntries(currentShelf.shelfType, currentShelf.shelfId, currentShelf.subpath);
  $("shelfHeading").textContent = `${currentShelf.shelfType}:${currentShelf.shelfId}/${currentShelf.subpath}`;
  const canWrite = currentShelf.shelfType !== "public";
  $("shelfMkdirBtn").classList.toggle("hidden", !canWrite);
  $("shelfUploadBtn").classList.toggle("hidden", !canWrite);
  const box = $("shelfEntries");
  box.innerHTML = "";
  if (currentShelf.subpath) {
    const up = document.createElement("div");
    up.className = "entry-row";
    up.style.cursor = "pointer";
    up.textContent = ".. (Quay lại thư mục trên)";
    up.onclick = () => {
      const parts = currentShelf.subpath.split("/").filter(Boolean);
      parts.pop();
      currentShelf.subpath = parts.join("/");
      loadShelfEntries();
    };
    box.append(up);
  }
  for (const e of res.entries || []) {
    const row = document.createElement("div");
    row.className = "entry-row";
    row.textContent = `${e.kind === "dir" ? "[DIR]" : "[FILE]"} ${e.name} ${e.kind === "file" ? `(${svc.fmtBytes(e.size)})` : ""}`;
    if (e.kind === "dir") {
      row.style.cursor = "pointer";
      row.onclick = () => { currentShelf.subpath = e.relPath; loadShelfEntries(); };
    }
    box.append(row);
  }
}

async function refreshPlugins() {
  const { list, catalog } = await svc.plugins.fetchWorkspaceData();
  pluginList = list;
  pluginCatalog = catalog;

  const catEl = $("plgCatalogList");
  catEl.innerHTML = "";
  for (const c of [...(catalog.adminTrusted || []), ...(catalog.community || [])]) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "item-btn";
    b.textContent = `${c.adminTrusted ? "★ " : ""}${c.name || c.id}`;
    b.onclick = () => showPluginDetail("catalog", c);
    catEl.append(b);
  }

  const stEl = $("plgStagedList");
  stEl.innerHTML = "";
  for (const s of list.staged || []) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "item-btn";
    b.textContent = s.manifest?.name || s.fileName;
    b.onclick = async () => showPluginDetail("staged", await svc.plugins.inspect(s.fileName));
    stEl.append(b);
  }

  const actEl = $("plgActiveList");
  actEl.innerHTML = "";
  for (const a of list.active || []) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "item-btn";
    b.textContent = `${a.name} (${a.enabled ? "ON" : "OFF"})`;
    b.onclick = () => showPluginDetail("active", a);
    actEl.append(b);
  }
}

function showPluginDetail(kind, detail) {
  currentPluginView = { kind, detail };
  const pane = $("plgDetailPane");
  pane.innerHTML = "";
  const title = document.createElement("h3");
  title.textContent = detail.name || detail.manifest?.name || detail.fileName || detail.id;
  pane.append(title);

  if (kind === "staged") {
    const info = document.createElement("div");
    info.textContent = `SHA-256: ${detail.sha256} | Cảnh báo: ${(detail.hazards || []).length}`;
    const pre = document.createElement("pre");
    pre.className = "code";
    pre.textContent = detail.code || "";
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "btn small primary";
    btn.textContent = "Duyệt & Cài đặt";
    btn.onclick = async () => {
      await svc.plugins.approve(detail.fileName, detail.sha256, detail.manifest?.mode === "worker");
      await refreshPlugins();
      showBanner("Đã duyệt cài plugin");
    };
    pane.append(info, pre, btn);
  } else if (kind === "active") {
    const row = document.createElement("div");
    row.className = "row";
    if (detail.mode === "ui") {
      const openBtn = document.createElement("button");
      openBtn.type = "button";
      openBtn.className = "btn small primary";
      openBtn.textContent = "Mở Popup";
      openBtn.onclick = () => openPopup(detail);
      const winBtn = document.createElement("button");
      winBtn.type = "button";
      winBtn.className = "btn small";
      winBtn.textContent = "Cửa sổ riêng";
      winBtn.onclick = () => runner.openWindow(detail, { roomKey: svc.session.getState().activeRoom || "", frameKey: svc.session.getState().pluginFrameKey || "" });
      row.append(openBtn, winBtn);
    }
    const rmBtn = document.createElement("button");
    rmBtn.type = "button";
    rmBtn.className = "btn small warn";
    rmBtn.textContent = "Gỡ plugin";
    rmBtn.onclick = async () => {
      await svc.plugins.remove(detail.id);
      runner.reset(detail.id);
      await refreshPlugins();
      pane.textContent = "Đã gỡ plugin.";
    };
    row.append(rmBtn);
    pane.append(row);
  } else if (kind === "catalog") {
    const p = document.createElement("div");
    p.textContent = `Providers: ${(detail.providers || []).join(", ") || "Không có peer online"}`;
    pane.append(p);
    if (detail.providers?.length && !detail.localInstalled) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "btn small primary";
      btn.textContent = "Tải & Cài nhanh";
      btn.onclick = async () => {
        await svc.plugins.quickInstall(detail.providers[0], detail.id, true, detail.sha256 || null);
        await refreshPlugins();
      };
      pane.append(btn);
    }
  }
}

async function refreshTools() {
  const [pRes, jRes, dRes] = await Promise.all([
    svc.personal.getMe(),
    svc.journal.getStatus(),
    svc.files.listDownloads(),
  ]);
  $("perDisplayName").value = svc.session.getState().me?.displayName || pRes.space?.profile?.displayName || "";
  $("perStatus").value = pRes.space?.profile?.statusText || "";
  $("perBio").value = pRes.space?.profile?.bio || "";
  $("perBoard").value = pRes.space?.boardMd || "";
  $("journalToggleChk").checked = Boolean(jRes.enabled);
  const box = $("downloadsBox");
  box.innerHTML = "";
  for (const f of dRes.files || []) {
    const row = document.createElement("div");
    row.className = "entry-row";
    row.textContent = `${f.name} (${svc.fmtBytes(f.size)})`;
    box.append(row);
  }
}

// Wire events
for (const btn of document.querySelectorAll(".tab")) {
  btn.onclick = () => setTab(btn.dataset.tab);
}
$("enrollForm").onsubmit = async (e) => {
  e.preventDefault();
  $("enrollErr").textContent = "";
  try {
    await svc.session.enroll($("enrollCodeInput").value, $("enrollNameInput").value, $("enrollPinInput").value);
    $("enrollCodeInput").value = "";
    $("enrollPinInput").value = "";
    showBanner("Đã kích hoạt thành công");
  } catch (err) {
    $("enrollErr").textContent = svc.itp.formatError(err);
  }
};
$("unlockForm").onsubmit = async (e) => {
  e.preventDefault();
  $("unlockErr").textContent = "";
  try {
    await svc.session.unlock($("pinInput").value, $("connPassInput").value);
    $("pinInput").value = "";
  } catch (err) {
    $("unlockErr").textContent = svc.itp.formatError(err);
  }
};
$("searchInput").oninput = () => render(svc.session.getState());
$("connectBtn").onclick = () => $("connectForm").classList.toggle("hidden");
$("cancelConnectBtn").onclick = () => $("connectForm").classList.add("hidden");
$("connectForm").onsubmit = async (e) => {
  e.preventDefault();
  try {
    const id = $("connIdInput").value.trim();
    await svc.peers.connect(id, $("connAddrInput").value.trim() || null);
    $("connectForm").classList.add("hidden");
    svc.session.selectRoom(`dm:${id}`);
  } catch (err) { showBanner(svc.itp.formatError(err)); }
};
$("syncBtn").onclick = () => svc.peers.sync().then(() => showBanner("Đã đồng bộ LAN")).catch((e) => showBanner(svc.itp.formatError(e)));
$("switchFeBtn").onclick = () => doSwitchFe("default");
$("toolSwitchFeBtn").onclick = () => doSwitchFe("default");
$("toolSwitchModeBtn").onclick = () => svc.session.switchMode(svc.itp.uiMode === "app" ? "tab" : "app").catch((e) => showBanner(svc.itp.formatError(e)));
$("panicBtn").onclick = () => svc.chat.clearAllRam(false).then(() => showBanner("Đã xóa RAM chat")).catch((e) => showBanner(svc.itp.formatError(e)));
$("lockBtn").onclick = () => svc.session.lock().catch((e) => showBanner(svc.itp.formatError(e)));
$("trustBtn").onclick = () => {
  const rk = svc.session.getState().activeRoom;
  if (rk?.startsWith("dm:")) svc.peers.trust(rk.slice(3)).catch((e) => showBanner(svc.itp.formatError(e)));
};
$("clearRoomBtn").onclick = () => svc.chat.clearRoom().catch((e) => showBanner(svc.itp.formatError(e)));
$("composerForm").onsubmit = async (e) => {
  e.preventDefault();
  const txt = $("msgInput").value;
  if (!txt.trim()) return;
  $("msgInput").value = "";
  await svc.chat.sendText(txt).catch((err) => showBanner(svc.itp.formatError(err)));
};
$("offerFileBtn").onclick = async () => {
  try {
    const r = await svc.files.pickFile();
    if (r?.path) await svc.files.offerFile(r.path);
  } catch (err) { showBanner(svc.itp.formatError(err)); }
};
$("openPluginBtn").onclick = () => {
  const pid = $("pluginQuickSelect").value;
  const plg = (svc.session.getState().plugins || []).find((p) => p.id === pid);
  if (plg) openPopup(plg);
};
$("closePluginPopupBtn").onclick = () => $("pluginPopupOverlay").classList.add("hidden");
$("shelfRefreshBtn").onclick = () => refreshShelves().catch((e) => showBanner(svc.itp.formatError(e)));
$("shelfMkdirBtn").onclick = async () => {
  if (!currentShelf) return;
  const name = prompt("Tên thư mục mới:");
  if (name) { await svc.shelves.mkdir(currentShelf.shelfType, currentShelf.shelfId, currentShelf.subpath, name); await loadShelfEntries(); }
};
$("shelfUploadBtn").onclick = () => $("shelfFileInput").click();
$("shelfFileInput").onchange = async (e) => {
  const f = e.target.files?.[0];
  $("shelfFileInput").value = "";
  if (f && currentShelf) { await svc.shelves.uploadFile(currentShelf.shelfType, currentShelf.shelfId, currentShelf.subpath, f); await loadShelfEntries(); }
};
$("plgRefreshBtn").onclick = () => refreshPlugins().catch((e) => showBanner(svc.itp.formatError(e)));
$("plgGuideBtn").onclick = async () => {
  try {
    const g = await svc.plugins.getGuide();
    const pane = $("plgDetailPane");
    pane.innerHTML = "";
    const row = document.createElement("div");
    row.className = "row";
    const copyBtn = document.createElement("button");
    copyBtn.type = "button";
    copyBtn.className = "btn small primary";
    copyBtn.textContent = "Copy Prompt cho AI (ChatGPT/Claude)";
    copyBtn.onclick = () => navigator.clipboard?.writeText(g.aiPrompt || g.markdown || "").then(() => showBanner("Đã copy Prompt tạo plugin!"));
    const dlBtn = document.createElement("button");
    dlBtn.type = "button";
    dlBtn.className = "btn small";
    dlBtn.textContent = "Tải HUONG-DAN-TAO-PLUGIN.md";
    dlBtn.onclick = () => {
      const b = new Blob([g.markdown || ""], { type: "text/markdown;charset=utf-8" });
      const a = document.createElement("a");
      a.href = URL.createObjectURL(b);
      a.download = "HUONG-DAN-TAO-PLUGIN.md";
      a.click();
    };
    row.append(copyBtn, dlBtn);
    const pre = document.createElement("pre");
    pre.style.whiteSpace = "pre-wrap";
    pre.textContent = g.markdown || "";
    pane.append(row, pre);
  } catch (e) { showBanner(svc.itp.formatError(e)); }
};
$("plgImportBtn").onclick = () => $("plgFileInput").click();
$("plgFileInput").onchange = async (e) => {
  const f = e.target.files?.[0];
  $("plgFileInput").value = "";
  if (!f) return;
  await svc.plugins.importLocal({ fileName: f.name, code: await f.text(), overwrite: true });
  await refreshPlugins();
};
$("ttlSelect").onchange = () => svc.session.setTtl($("ttlSelect").value).catch((e) => showBanner(svc.itp.formatError(e)));
$("personalForm").onsubmit = async (e) => {
  e.preventDefault();
  await svc.personal.save({ displayName: $("perDisplayName").value, statusText: $("perStatus").value, bio: $("perBio").value, boardMd: $("perBoard").value });
  showBanner("Đã lưu kho cá nhân & đồng bộ danh thiếp");
};
$("journalToggleChk").onchange = () => svc.journal.toggle($("journalToggleChk").checked).catch((e) => showBanner(svc.itp.formatError(e)));
$("clearDlBtn").onclick = () => svc.files.clearDownloads().then(refreshTools).catch((e) => showBanner(svc.itp.formatError(e)));
async function triggerSdAlt(level) {
  const keepNotebook = Boolean($("sdKeepNotebookChk").checked);
  const msg = level === 1
    ? "Xác nhận Tự hủy Cấp 1 (xóa RAM chat)?"
    : level === 2
      ? "Xác nhận Tự hủy Cấp 2 (xóa cache.dat & dữ liệu)?"
      : "CẢNH BÁO: Tự hủy Cấp 3 sẽ xóa cả mã ứng dụng client! Tiếp tục?";
  if (!confirm(msg)) return;
  try {
    await svc.session.selfDestruct(level, keepNotebook, level >= 3);
    if (level === 1) showBanner("Đã thực thi Tự hủy Cấp 1");
    else document.body.textContent = "Đã tự hủy dữ liệu cục bộ. Có thể đóng cửa sổ.";
  } catch (e) { showBanner(svc.itp.formatError(e)); }
}
$("sdLvl1Btn").onclick = () => triggerSdAlt(1);
$("sdLvl2Btn").onclick = () => triggerSdAlt(2);
$("sdLvl3Btn").onclick = () => triggerSdAlt(3);

svc.session.subscribe(render);
svc.session.on("plugin:message", (msg) => runner.forwardRx(msg));
svc.session.on("warn", (w) => showBanner(w.message));
svc.session.start().then(() => render(svc.session.getState())).catch((e) => showBanner(svc.itp.formatError(e)));
