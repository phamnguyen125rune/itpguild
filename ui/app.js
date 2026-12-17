import { createAppServices } from "/services/index.js";

const $ = (id) => document.getElementById(id);
const svc = window.ITPServices || createAppServices({ itp: window.ITP });
window.ITPServices = svc;
const ITP = svc.itp;
const fmtBytes = svc.fmtBytes;

let state = svc.session.getState();
let pluginListData = { active: [], staged: [], trustedPlugins: [], pendingOffers: [], examples: [], stagingDir: "", activeDir: "" };
let pluginCatalogData = { adminTrusted: [], community: [], allDiscoverable: [] };
let pluginTabView = { kind: null, key: null, detail: null };
let journalView = { roomKey: "", page: "" };
let activeRoom = null; // mirrored from svc.session.getState().activeRoom
let editingMsgId = null;
let inspectorOpen = false;
let roomFilter = "";
let blurOnUnfocus = false;
let pinOpen = false;
let seenNoticeVer = 0;

function unreadCount(rk) { return Number(state.unread?.[rk] || 0); }
function hasFileBadge(rk) { return Boolean(state.fileOfferBadges?.[rk]); }
function hasPluginAlert(rk) { return Boolean(state.pluginAlertRooms?.[rk]); }
function getProgress(name) {
  const map = state.progressMap || {};
  return Object.values(map).find((p) => p.name === name) || null;
}

  let toastTimer = null;
  function showToast(msg) {
    const bar = $("toastBar");
    bar.textContent = msg;
    bar.classList.remove("hidden");
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => bar.classList.add("hidden"), 2600);
  }

  function showWarn(msg) {
    const bar = $("warnBar");
    bar.textContent = msg;
    bar.classList.remove("hidden");
  }
  $("warnBar").addEventListener("click", () => $("warnBar").classList.add("hidden"));

  async function copyText(txt, toastMsg = "Đã sao chép") {
    try {
      await navigator.clipboard?.writeText(txt);
      showToast(toastMsg);
    } catch {
      showToast(txt);
    }
  }

  function updateTitle() {
    const total = svc.session.totalUnread();
    document.title = total > 0 ? `(${total}) ITP · Nhắn tin & File` : "ITP · Nhắn tin & File";
    $("railUnreadDot").classList.toggle("hidden", total === 0);
  }

  function selectRoom(roomKey) {
    editingMsgId = null;
    svc.session.selectRoom(roomKey);
    state = svc.session.getState();
    activeRoom = state.activeRoom;
    updateTitle();
    renderAll();
    $("msgInput").focus();
  }

  function makeIcon(cls) {
    const i = document.createElement("i");
    i.className = cls;
    return i;
  }

  function peerName(id) {
    if (!id) return "";
    if (id === state?.me?.id) return state?.me?.displayName || "Bạn";
    const p = (state?.peers || []).find((x) => x.id === id) || (state?.hidden || []).find((x) => x.id === id);
    if (p?.displayName) return p.displayName;
    const m = /^slot-(\d+)$/i.exec(String(id));
    return m ? `unknown${Number(m[1])}` : String(id);
  }

  function renderSidebar() {
    if (!state.me) return;
    $("meName").textContent = state.me.displayName || state.me.id;
    $("meVer").textContent = `v${state.me.dirVersion}`;

    const chip = $("myAddrChip");
    const addrs = Array.isArray(state.me.addrs) ? state.me.addrs : [];
    const preferred = addrs.find((a) => !a.startsWith("127.")) || addrs[0] || (state.me.port ? `127.0.0.1:${state.me.port}` : "");
    chip.classList.toggle("hidden", !preferred);
    if (preferred) {
      chip.textContent = "";
      chip.append(makeIcon("fa-regular fa-copy"), document.createTextNode(` ${preferred}`));
      chip.dataset.addr = preferred;
    }

    const q = roomFilter.trim().toLowerCase();

    const peerList = $("peerList");
    peerList.innerHTML = "";
    for (const p of state.peers) {
      const labelName = p.displayName || p.id;
      if (q && !labelName.toLowerCase().includes(q) && !p.id.toLowerCase().includes(q)) continue;
      const rk = `dm:${p.id}`;
      const btn = document.createElement("button");
      btn.className = `room-item${activeRoom === rk ? " active" : ""}`;
      btn.onclick = () => selectRoom(rk);

      const left = document.createElement("span");
      left.className = "room-left";
      const dot = document.createElement("span");
      dot.className = `dot${p.online ? " online" : p.lanSeen ? " seen" : ""}`;
      dot.title = p.online ? "Đã kết nối TLS 1.3" : p.lanSeen ? `Phát hiện trên LAN (${p.lanEndpoint})` : "Chưa thấy trên LAN";
      const name = document.createElement("span");
      name.className = "room-name";
      if (p.label === "best_friend") {
        left.append(dot, makeIcon("fa-solid fa-star"), name);
        name.textContent = labelName;
      } else {
        name.textContent = labelName;
        left.append(dot, name);
      }

      const badges = document.createElement("span");
      badges.className = "room-badges";
      if (hasFileBadge(rk)) badges.append(makeIcon("fa-solid fa-box-open"));
      const cnt = unreadCount(rk);
      if (cnt > 0) {
        const u = document.createElement("span");
        u.className = "unread-badge";
        u.textContent = String(cnt);
        badges.append(u);
      }
      btn.append(left, badges);
      peerList.append(btn);
    }

    const groupList = $("groupList");
    groupList.innerHTML = "";
    for (const g of state.groups) {
      const labelTxt = `${g.name || ""} ${g.id}`.toLowerCase();
      if (q && !labelTxt.includes(q)) continue;
      const rk = `grp:${g.id}`;
      const btn = document.createElement("button");
      btn.className = `room-item group${activeRoom === rk ? " active" : ""}`;
      btn.onclick = () => selectRoom(rk);

      const left = document.createElement("span");
      left.className = "room-left";
      const name = document.createElement("span");
      name.className = "room-name";
      name.textContent = `${g.name || g.id} (${g.memberIds.length})`;
      left.append(makeIcon("fa-solid fa-hashtag"), name);

      const badges = document.createElement("span");
      badges.className = "room-badges";
      if (hasFileBadge(rk)) badges.append(makeIcon("fa-solid fa-box-open"));
      const cnt = unreadCount(rk);
      if (cnt > 0) {
        const u = document.createElement("span");
        u.className = "unread-badge";
        u.textContent = String(cnt);
        badges.append(u);
      }
      btn.append(left, badges);
      groupList.append(btn);
    }

    const hiddenWrap = $("hiddenWrap");
    const hiddenList = $("hiddenList");
    $("hiddenCount").textContent = String(state.hidden.length);
    hiddenWrap.classList.toggle("hidden", state.hidden.length === 0);
    hiddenList.innerHTML = "";
    for (const h of state.hidden) {
      const row = document.createElement("div");
      row.className = "room-item";
      const nm = document.createElement("span");
      nm.textContent = h.id;
      const unhide = document.createElement("button");
      unhide.type = "button";
      unhide.className = "btn small";
      unhide.textContent = "Bỏ ẩn";
      unhide.onclick = () => ITP.setLabel(h.id, "normal").catch((e) => showWarn(e.message));
      row.append(nm, unhide);
      hiddenList.append(row);
    }
  }

  function renderNoticeAndSwitch() {
    const isApp = ITP.uiMode === "app";
    const sw = $("switchModeBtn");
    sw.innerHTML = "";
    sw.append(makeIcon(isApp ? "fa-solid fa-up-right-from-square" : "fa-regular fa-window-restore"));
    sw.title = isApp ? "Chuyển sang Tab Web & đóng cửa sổ nhỏ (Alt+W)" : "Mở lại Cửa sổ App độc lập (Alt+A)";

    const n = state.notice;
    const pinBtn = $("pinBtn");
    const banner = $("pinBanner");
    if (!n || !n.body) {
      pinBtn.classList.add("hidden");
      banner.classList.add("hidden");
      pinOpen = false;
      return;
    }
    pinBtn.classList.remove("hidden");
    pinBtn.classList.toggle("has-new", !pinOpen && n.version > seenNoticeVer);
    $("pinTitle").textContent = `${n.title} [v${n.version}]:`;
    $("pinBody").textContent = n.body;
    banner.classList.toggle("hidden", !pinOpen);
  }

  function renderInspector() {
    const insp = $("roomInspector");
    if (!activeRoom || !inspectorOpen) {
      insp.classList.add("hidden");
      $("inspectorToggleBtn").classList.remove("active");
      return;
    }
    insp.classList.remove("hidden");
    $("inspectorToggleBtn").classList.add("active");

    const isDm = activeRoom.startsWith("dm:");
    const isGrp = activeRoom.startsWith("grp:");
    $("inspectorDmSection").classList.toggle("hidden", !isDm);
    $("inspectorGrpSection").classList.toggle("hidden", !isGrp);

    if (isDm) {
      const id = activeRoom.slice(3);
      const peer = state.peers.find((p) => p.id === id);
      $("inspSafetyCode").textContent = peer?.safetyCode || "--";
      $("trustBtn").classList.toggle("hidden", !(peer?.online && !peer.isKnownPeer));
      $("inspManualConnectBtn").classList.toggle("hidden", Boolean(peer?.online));
      $("labelSelect").value = peer?.label || "normal";
      $("peerSpaceBtn").classList.toggle("hidden", !peer?.online);
      $("peerSpaceBtn").textContent = "";
      $("peerSpaceBtn").append(makeIcon("fa-solid fa-id-card"), document.createTextNode(` Xem Trang Word của ${peerName(id)}`));
      const m = peer?.metrics;
      if (!m) {
        $("inspMetricsBox").textContent = "Chưa ghi nhận lưu lượng với peer này.";
      } else {
        const flagsText = (m.flags || []).length ? m.flags.join(", ") : "Bình thường";
        $("inspMetricsBox").textContent = `Nối: ${m.connectCount} (đỉnh ${m.burst1mPeak}/p) · Lệnh: F=${m.cmdFast} D=${m.cmdData} · IP: ${m.ipCount} (${m.topIp || "--"}) · Lỗi khung/Auth: ${m.badFrames}/${m.authRejects} · Cờ: ${flagsText}`;
      }
    } else if (isGrp) {
      const gid = activeRoom.slice(4);
      const grp = state.groups.find((g) => g.id === gid);
      const list = $("groupMembersList");
      list.innerHTML = "";
      for (const mid of grp?.memberIds || []) {
        const isMe = mid === state.me?.id;
        const p = state.peers.find((x) => x.id === mid);
        const online = isMe || Boolean(p?.online);
        const chip = document.createElement("div");
        chip.className = "member-chip";
        const dot = document.createElement("span");
        dot.className = `dot${online ? " online" : ""}`;
        const txt = document.createElement("span");
        txt.textContent = isMe ? `${peerName(mid)} (bạn)` : peerName(mid);
        chip.append(dot, txt);
        list.append(chip);
      }
    }
  }

  function renderHeader() {
    renderNoticeAndSwitch();
    $("railRecDot").classList.toggle("hidden", !state.journalEnabled);
    const pendingPlg = (state.pendingPluginOffers?.length || 0) + (state.stagedPluginCount || 0);
    $("railPluginDot").classList.toggle("hidden", pendingPlg === 0);
    $("journalStatePill").textContent = state.journalEnabled ? "Nhật ký: BẬT" : "RAM-only";
    $("ramNoticeBar").textContent = state.journalEnabled
      ? "Nhật ký phân trang ĐANG BẬT (50 tin / khi peer off) · Vẫn sửa hoặc xóa hiển thị từng tin được."
      : "Phiên RAM-only: không lưu đĩa · Tắt cửa sổ là xóa sạch · Có thể sửa/xóa hiển thị từng tin.";
    applyPersonalAmbience();
    $("ttlSelect").value = String(state.ttlMs || 0);
    if (state.disk) {
      const used = state.disk.usedBytes + state.disk.reservedBytes;
      const max = state.disk.maxDirBytes;
      $("diskText").textContent = `downloads: ${fmtBytes(used)} / ${fmtBytes(max)}`;
      $("downloadsQuotaLabel").textContent = `Đang dùng: ${fmtBytes(used)} / ${fmtBytes(max)}`;
    }

    const isDm = activeRoom?.startsWith("dm:");
    const isGrp = activeRoom?.startsWith("grp:");
    const composer = $("composerBar");

    $("inspectorToggleBtn").classList.toggle("hidden", !activeRoom);

    if (!activeRoom) {
      $("roomTitle").textContent = "Bắt đầu phiên làm việc";
      $("roomBadge").classList.add("hidden");
      $("roomStatusPill").classList.add("hidden");
      $("safetyBadge").classList.add("hidden");
      $("msgInput").disabled = true;
      $("sendBtn").disabled = true;
      $("attachBtn").disabled = true;
      $("pluginMenuBtn").disabled = true;
      $("pluginComposerWrap").classList.add("disabled");
      $("pluginPopover").classList.remove("open");
      renderPluginPopover();
      syncPluginIframeContext();
      renderInspector();
      return;
    }

    if (isDm) {
      const id = activeRoom.slice(3);
      const peer = state.peers.find((p) => p.id === id);
      const labelName = peer?.displayName || id;
      $("roomTitle").textContent = labelName;
      $("roomBadge").classList.toggle("hidden", !peer?.online);
      $("roomStatusPill").classList.toggle("hidden", Boolean(peer?.online));
      if (!peer?.online) {
        $("roomStatusPill").textContent = peer?.lanSeen ? "Thấy trên LAN · Đang tự nối..." : "Chờ online trên LAN";
      }
      $("safetyBadge").classList.toggle("hidden", !peer?.safetyCode);
      if (peer?.safetyCode) $("safetyBadge").textContent = `Mã: ${peer.safetyCode}`;

      composer.classList.remove("group-mode");
      composer.classList.add("dm-mode");
      $("msgInput").placeholder = peer?.online
        ? `Nhắn riêng 1-1 cho ${labelName}... (Enter gửi, Shift+Enter xuống dòng)`
        : `Chờ ${labelName} mở máy trên LAN (hệ thống sẽ tự kết nối)...`;
      $("msgInput").disabled = !peer?.online;
      $("sendBtn").disabled = !peer?.online;
      $("attachBtn").disabled = !peer?.online;
      $("pluginMenuBtn").disabled = !peer?.online;
      $("pluginComposerWrap").classList.toggle("disabled", !peer?.online);
    } else if (isGrp) {
      const gid = activeRoom.slice(4);
      const grp = state.groups.find((g) => g.id === gid);
      $("roomTitle").textContent = `# ${grp?.name || gid}`;
      $("roomBadge").classList.remove("hidden");
      $("roomStatusPill").classList.add("hidden");
      $("safetyBadge").classList.add("hidden");

      composer.classList.remove("dm-mode");
      composer.classList.add("group-mode");
      $("msgInput").placeholder = `Nhắn NHÓM #${gid} (${grp?.memberIds.length || 0} người)...`;
      $("msgInput").disabled = false;
      $("sendBtn").disabled = false;
      $("attachBtn").disabled = false;
      $("pluginMenuBtn").disabled = false;
      $("pluginComposerWrap").classList.remove("disabled");
    }
    $("pluginBadgeDot").classList.toggle("hidden", !hasPluginAlert(activeRoom));
    renderPluginPopover();
    syncPluginIframeContext();
    renderInspector();
  }

  function startInlineEdit(bubbleWrap, msg) {
    if (msg?.systemLocked || editingMsgId === msg.id) return;
    editingMsgId = msg.id;
    bubbleWrap.innerHTML = "";

    const box = document.createElement("div");
    box.className = "inline-edit-box";
    const editor = document.createElement("textarea");
    editor.className = "inline-edit";
    editor.value = msg.text;
    editor.rows = Math.min(6, Math.max(2, msg.text.split("\n").length));

    const btns = document.createElement("div");
    btns.className = "inline-edit-btns";
    const cancelBtn = document.createElement("button");
    cancelBtn.type = "button";
    cancelBtn.className = "btn small";
    cancelBtn.append(makeIcon("fa-solid fa-xmark"), document.createTextNode(" Hủy"));
    const saveBtn = document.createElement("button");
    saveBtn.type = "button";
    saveBtn.className = "btn small primary";
    saveBtn.append(makeIcon("fa-solid fa-check"), document.createTextNode(" Lưu"));
    btns.append(cancelBtn, saveBtn);
    box.append(editor, btns);
    bubbleWrap.append(box);
    editor.focus();
    editor.select();

    let closed = false;
    const finish = async (save) => {
      if (closed) return;
      closed = true;
      const next = editor.value;
      editingMsgId = null;
      if (save && next !== msg.text) {
        await ITP.editMessage(msg.roomKey, msg.id, next).catch((e) => showWarn(e.message));
      }
      renderMessages();
    };

    saveBtn.onclick = () => finish(true);
    cancelBtn.onclick = () => finish(false);
    editor.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); finish(true); }
      if (e.key === "Escape") { e.preventDefault(); finish(false); }
    });
  }

  function renderFileCard(msg) {
    const o = msg.offer;
    const card = document.createElement("div");
    card.className = "file-card";

    const title = document.createElement("div");
    title.className = "file-title";
    const nm = document.createElement("span");
    nm.append(makeIcon("fa-regular fa-file-lines"), document.createTextNode(` ${o.name}`));
    const sz = document.createElement("span");
    sz.className = "muted";
    sz.textContent = fmtBytes(o.size);
    title.append(nm, sz);
    card.append(title);

    if (o.note) {
      const note = document.createElement("div");
      note.className = "file-sub";
      note.textContent = o.note;
      card.append(note);
    }

    const prog = getProgress(o.pullTargetName || o.name);
    if (o.status === "offered" && msg.direction === "in") {
      const actions = document.createElement("div");
      actions.className = "file-actions";
      const rename = document.createElement("input");
      rename.className = "save-as-input";
      rename.placeholder = "Tên lưu mới (tùy chọn)";
      const pullBtn = document.createElement("button");
      pullBtn.type = "button";
      pullBtn.className = "btn small primary";
      pullBtn.append(makeIcon("fa-solid fa-download"), document.createTextNode(" Kéo về"));
      pullBtn.onclick = async () => {
        pullBtn.disabled = true;
        pullBtn.textContent = "Đang kéo...";
        const customName = rename.value.trim();
        o.pullTargetName = customName || o.name;
        try {
          await ITP.pullFile(msg.from, o.offerId, customName || null, msg.roomKey);
        } catch (e) {
          showWarn(e.message);
          pullBtn.disabled = false;
          pullBtn.textContent = "";
          pullBtn.append(makeIcon("fa-solid fa-download"), document.createTextNode(" Thử kéo lại"));
        }
      };
      actions.append(rename, pullBtn);
      card.append(actions);
    }

    if (prog && o.status !== "done") {
      const track = document.createElement("div");
      track.className = "progress-track";
      const fill = document.createElement("div");
      fill.className = "progress-fill";
      const pct = o.size > 0 ? Math.min(100, Math.round((prog.bytesReceived / o.size) * 100)) : 100;
      fill.style.width = `${pct}%`;
      track.append(fill);
      const sub = document.createElement("div");
      sub.className = "file-sub";
      sub.textContent = `Đang tải: ${pct}% (${fmtBytes(prog.bytesReceived)} / ${fmtBytes(o.size)})`;
      card.append(track, sub);
    }

    if (o.status === "done") {
      const sub = document.createElement("div");
      sub.className = "file-sub";
      sub.textContent = `Đã lưu vào downloads/: ${o.name}`;
      card.append(sub);
      if (o.savedPath) {
        const revBtn = document.createElement("button");
        revBtn.type = "button";
        revBtn.className = "btn small";
        revBtn.append(makeIcon("fa-regular fa-folder-open"), document.createTextNode(" Mở thư mục"));
        revBtn.onclick = () => ITP.revealFile(o.savedPath).catch((e) => showWarn(e.message));
        card.append(revBtn);
      }
    }
    return card;
  }

  function renderPluginChatCard(msg) {
    const plg = msg.plugin || {};
    const cardData = msg.card || {};
    const isSummary = cardData.status === "summary" || cardData.status === "closed";
    const box = document.createElement("div");
    box.className = `plg-chat-card${isSummary ? " summary" : ""}`;

    const head = document.createElement("div");
    head.className = "plg-chat-head";
    const title = document.createElement("div");
    title.className = "plg-chat-title";
    title.append(makeIcon(plg.icon || "fa-solid fa-puzzle-piece"), document.createTextNode(cardData.title || plg.name || plg.id));

    const badges = document.createElement("div");
    badges.className = "plg-chat-badges";
    const sysPill = document.createElement("span");
    sysPill.className = "pill sys";
    sysPill.textContent = "Nhãn hệ thống";
    const trustPill = document.createElement("span");
    trustPill.className = `pill ${plg.adminTrusted ? "admin-ok" : "comm"}`;
    trustPill.textContent = plg.adminTrusted ? "Admin đã ký" : "Chưa Admin ký";
    const stPill = document.createElement("span");
    stPill.className = "pill";
    stPill.textContent = cardData.status === "summary" ? "Tổng kết" : (cardData.status === "closed" ? "Đã đóng" : "Đang mở");
    badges.append(sysPill, trustPill, stPill);
    head.append(title, badges);
    box.append(head);

    const resolvedCard = svc.session.resolvePluginCardDisplay(cardData);
    if (resolvedCard.bodyText) {
      const bodyEl = document.createElement("div");
      bodyEl.className = "plg-chat-body";
      bodyEl.textContent = resolvedCard.bodyText;
      box.append(bodyEl);
    }

    const localPlg = svc.plugins.findMatchingActive(plg);
    const senderId = msg.senderHint || msg.from;
    const senderLabel = peerName(senderId);
    const senderOnline = Boolean((state.peers || []).find((p) => p.id === senderId && p.online));

    if (isSummary) {
      const sumEl = document.createElement("div");
      sumEl.className = `plg-chat-summary tone-${resolvedCard.tone}`;
      if (resolvedCard.outcomeLabel) {
        const tag = document.createElement("span");
        tag.className = "plg-tone-tag";
        tag.textContent = resolvedCard.outcomeLabel;
        sumEl.append(tag);
      }
      sumEl.append(document.createTextNode(resolvedCard.resultText));
      box.append(sumEl);
    } else if (!localPlg) {
      const promptBox = document.createElement("div");
      promptBox.className = "plg-chat-prompt";
      const ask = document.createElement("div");
      ask.textContent = senderOnline
        ? `${senderLabel} vừa dùng tiện ích '${plg.name || plg.id}' (v${plg.version || "1.0.0"}). Bạn chưa cài — có muốn tải về ngay không?`
        : `Tiện ích '${plg.name || plg.id}' chưa được cài trên máy bạn (hiện ${senderLabel} đang offline nên chưa tải trực tiếp được).`;
      promptBox.append(ask);

      if (senderOnline) {
        const rowActs = document.createElement("div");
        rowActs.className = "plg-chat-actions";

        const quickBtn = document.createElement("button");
        quickBtn.type = "button";
        quickBtn.className = "btn small primary";
        quickBtn.append(makeIcon("fa-solid fa-bolt"), document.createTextNode(" Tải & Cài để trả lời ngay"));
        quickBtn.onclick = async () => {
          quickBtn.disabled = true;
          try {
            const res = await ITP.quickInstallPlugin(senderId, plg.id, true, plg.sha256 || null);
            if (res.status === "installed") {
              showToast(`Đã kiểm tra sạch & cài '${res.plugin.name}'!`);
              await ITP.getState().then((next) => { state = next; renderAll(); });
            } else {
              showWarn(res.reason || "Cần xem mã nguồn trước khi duyệt");
              setMainTab("plugins");
              await refreshPluginsWorkspace();
              if (res.staged) {
                pluginTabView = { kind: "staged", key: res.staged.fileName, detail: res.staged };
                renderPluginsWorkspace();
              }
            }
          } catch (err) {
            showWarn(err.message);
            quickBtn.disabled = false;
          }
        };

        const inspectBtn = document.createElement("button");
        inspectBtn.type = "button";
        inspectBtn.className = "btn small";
        inspectBtn.append(makeIcon("fa-solid fa-magnifying-glass"), document.createTextNode(" Kéo về Staging soi mã"));
        inspectBtn.onclick = async () => {
          inspectBtn.disabled = true;
          try {
            const res = await ITP.quickInstallPlugin(senderId, plg.id, false, plg.sha256 || null);
            setMainTab("plugins");
            await refreshPluginsWorkspace();
            if (res.staged) {
              pluginTabView = { kind: "staged", key: res.staged.fileName, detail: res.staged };
              renderPluginsWorkspace();
            }
          } catch (err) {
            showWarn(err.message);
            inspectBtn.disabled = false;
          }
        };
        rowActs.append(quickBtn, inspectBtn);
        promptBox.append(rowActs);
      }
      box.append(promptBox);
    } else {
      const actRow = document.createElement("div");
      actRow.className = "plg-chat-actions";
      for (const act of cardData.actions || []) {
        const b = document.createElement("button");
        b.type = "button";
        b.className = "btn small primary";
        if (act.icon) b.append(makeIcon(act.icon));
        b.append(document.createTextNode(act.icon ? ` ${act.label}` : act.label));
        b.onclick = async () => {
          if (msg.scope === "1-1" && !senderOnline) {
            return showWarn(`${senderId} hiện đang offline — không thể gửi phản hồi ngay`);
          }
          if (act.mode === "direct" && act.payload !== undefined) {
            const tgt = msg.scope === "group" ? msg.groupId : msg.roomKey.slice(3);
            const ch = (localPlg.channels || [])[0];
            if (!ch) return showWarn("Plugin chưa khai báo kênh gửi");
            await ITP.sendPluginMsg(localPlg.id, msg.scope, tgt, ch, act.payload).catch((e) => showWarn(e.message));
          } else {
            invokePluginCardAction(localPlg, msg, act);
          }
        };
        actRow.append(b);
      }
      const openBtn = document.createElement("button");
      openBtn.type = "button";
      openBtn.className = "btn small";
      openBtn.append(makeIcon("fa-solid fa-up-right-from-square"), document.createTextNode(" Mở giao diện"));
      openBtn.onclick = () => openPluginPopup(localPlg);
      actRow.append(openBtn);
      box.append(actRow);
    }
    return box;
  }

  function renderMessages() {
    const listEl = $("msgList");
    if ((editingMsgId && listEl.querySelector(".inline-edit")) || document.activeElement?.classList?.contains("save-as-input")) return;
    const emptyEl = $("emptyHint");
    listEl.innerHTML = "";
    const msgs = activeRoom ? (state.rooms[activeRoom] || []) : [];
    emptyEl.classList.toggle("hidden", Boolean(activeRoom));
    if (!activeRoom) return;

    for (const msg of msgs) {
      const row = document.createElement("div");
      const isMine = msg.mine || msg.from === state.me?.id;
      row.className = `msg-row${isMine ? " mine" : ""}`;

      const meta = document.createElement("div");
      meta.className = "msg-meta";
      const time = new Date(msg.ts).toLocaleTimeString("vi-VN", { hour: "2-digit", minute: "2-digit" });
      meta.textContent = `${isMine ? "bạn" : peerName(msg.from)} · ${time}${msg.systemLocked ? " · Nhãn hệ thống" : ""}${msg.editedLocally ? " · đã sửa" : ""}`;
      row.append(meta);

      if (msg.kind === "plugin_card") {
        row.append(renderPluginChatCard(msg));
      } else if (msg.kind === "file") {
        row.append(renderFileCard(msg));
      } else {
        const wrap = document.createElement("div");
        wrap.className = "bubble-wrap";

        const bubble = document.createElement("div");
        bubble.className = "bubble";
        bubble.textContent = msg.text;
        bubble.ondblclick = () => startInlineEdit(wrap, msg);

        const acts = document.createElement("div");
        acts.className = "bubble-actions";

        const copyBtn = document.createElement("button");
        copyBtn.type = "button";
        copyBtn.className = "icon-btn";
        copyBtn.title = "Sao chép nội dung";
        copyBtn.append(makeIcon("fa-regular fa-copy"));
        copyBtn.onclick = () => copyText(msg.text, "Đã sao chép tin nhắn");

        const editBtn = document.createElement("button");
        editBtn.type = "button";
        editBtn.className = "icon-btn";
        editBtn.title = "Sửa chữ hiển thị trên màn hình mình";
        editBtn.append(makeIcon("fa-solid fa-pen"));
        editBtn.onclick = () => startInlineEdit(wrap, msg);

        const delBtn = document.createElement("button");
        delBtn.type = "button";
        delBtn.className = "icon-btn danger";
        delBtn.title = "Xóa tin nhắn này khỏi màn hình";
        delBtn.append(makeIcon("fa-regular fa-trash-can"));
        delBtn.onclick = () => ITP.deleteMessage(msg.roomKey, msg.id).catch((e) => showWarn(e.message));

        acts.append(copyBtn, editBtn, delBtn);
        wrap.append(bubble, acts);
        row.append(wrap);
      }
      listEl.append(row);
    }

    const area = $("chatArea");
    area.scrollTop = area.scrollHeight;
  }

  function renderAll() {
    const needEnroll = Boolean(state.needsEnroll);
    const needLock = needEnroll || Boolean(state.locked || state.screenLocked);
    $("unlockOverlay").classList.toggle("hidden", !needLock);
    $("enrollForm").classList.toggle("hidden", !needEnroll);
    $("unlockForm").classList.toggle("hidden", needEnroll || !needLock);
    if (needLock) return;
    renderSidebar();
    renderHeader();
    renderMessages();
  }

  // Unlock & eye toggle
  for (const btn of document.querySelectorAll(".toggle-eye")) {
    btn.onclick = () => {
      const target = $(btn.dataset.target);
      const show = target.type === "password";
      target.type = show ? "text" : "password";
      btn.innerHTML = "";
      btn.append(makeIcon(show ? "fa-regular fa-eye-slash" : "fa-regular fa-eye"));
    };
  }

  $("enrollForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    $("enrollErr").textContent = "";
    try {
      await svc.session.enroll($("enrollCodeInput").value, $("enrollNameInput").value, $("enrollPinInput").value);
      state = svc.session.getState();
      activeRoom = state.activeRoom;
      $("enrollCodeInput").value = "";
      $("enrollPinInput").value = "";
      renderAll();
      showToast("Đã kích hoạt thành công");
    } catch (err) {
      $("enrollErr").textContent = ITP.formatError(err);
    }
  });

  $("unlockForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    $("unlockErr").textContent = "";
    try {
      await svc.session.unlock($("pinInput").value, $("connPassInput").value);
      state = svc.session.getState();
      activeRoom = state.activeRoom;
      $("pinInput").value = "";
      renderAll();
    } catch (err) {
      $("unlockErr").textContent = ITP.formatError(err);
    }
  });

  // Composer
  $("sendBtn").addEventListener("click", sendCurrentText);
  $("msgInput").addEventListener("input", () => {
    const el = $("msgInput");
    el.style.height = "auto";
    el.style.height = `${Math.min(112, Math.max(38, el.scrollHeight))}px`;
  });
  $("msgInput").addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); sendCurrentText(); }
  });
  async function sendCurrentText() {
    if (!activeRoom) return;
    const text = $("msgInput").value;
    if (!text.trim()) return;
    const scope = activeRoom.startsWith("grp:") ? "group" : "1-1";
    const target = activeRoom.slice(scope === "group" ? 4 : 3);
    $("msgInput").value = "";
    $("msgInput").style.height = "38px";
    try {
      await ITP.sendChat(scope, target, text);
    } catch (e) {
      $("msgInput").value = text;
      showWarn(e.message);
    }
  }

  // Sidebar & Onboarding
  $("roomSearchInput").addEventListener("input", (e) => {
    roomFilter = e.target.value;
    renderSidebar();
  });
  $("myAddrChip").onclick = () => {
    const addr = $("myAddrChip").dataset.addr;
    if (addr) copyText(addr, `Đã sao chép địa chỉ: ${addr}`);
  };

  function openConnectModal() {
    $("connErr").textContent = "";
    $("connectOverlay").classList.remove("hidden");
    $("connIdInput").focus();
  }
  $("openConnectBtn").onclick = openConnectModal;
  $("obConnectBtn").onclick = openConnectModal;
  $("obHelpBtn").onclick = () => $("helpOverlay").classList.remove("hidden");
  $("obSpaceBtn").onclick = () => $("spaceBtn").click();
  $("closeConnectBtn").onclick = () => $("connectOverlay").classList.add("hidden");

  $("connectForm").onsubmit = async (e) => {
    e.preventDefault();
    $("connErr").textContent = "";
    try {
      const id = $("connIdInput").value.trim();
      await ITP.connect(id, $("connAddrInput").value.trim() || null);
      $("connectOverlay").classList.add("hidden");
      selectRoom(`dm:${id}`);
      showToast(`Đã kết nối với ${id}`);
    } catch (err) {
      $("connErr").textContent = err.message;
    }
  };

  $("inspManualConnectBtn").onclick = () => {
    if (!activeRoom?.startsWith("dm:")) return;
    $("connIdInput").value = activeRoom.slice(3);
    $("connAddrInput").value = "";
    $("connErr").textContent = "";
    $("connectOverlay").classList.remove("hidden");
    $("connAddrInput").focus();
  };

  $("syncBtn").onclick = () => ITP.sync().then((r) => {
    if (r.synced) showToast(`Đồng bộ danh bạ v${r.version}`);
    else if (r.connected > 0) showToast(`Đã tự nối ${r.connected} thành viên trên LAN`);
    else showToast("Đã quét LAN · Danh bạ là mới nhất");
  }).catch((e) => showWarn(e.message));
  $("trustBtn").onclick = () => {
    if (activeRoom?.startsWith("dm:")) ITP.trust(activeRoom.slice(3)).then(() => showToast("Đã đánh dấu Tin cậy")).catch((e) => showWarn(e.message));
  };
  $("labelSelect").onchange = () => {
    if (activeRoom?.startsWith("dm:")) ITP.setLabel(activeRoom.slice(3), $("labelSelect").value).catch((e) => showWarn(e.message));
  };
  $("toggleHiddenBtn").onclick = () => $("hiddenList").classList.toggle("hidden");

  // Inspector & Clear room
  $("inspectorToggleBtn").onclick = () => { inspectorOpen = !inspectorOpen; renderInspector(); };
  $("closeInspectorBtn").onclick = () => { inspectorOpen = false; renderInspector(); };
  $("clearRoomChatBtn").onclick = async () => {
    if (!activeRoom) return;
    await ITP.clearRoomChat(activeRoom).catch((e) => showWarn(e.message));
    showToast("Đã xóa tin phòng này khỏi màn hình");
  };

  // Offer file
  $("attachBtn").onclick = () => {
    if (!activeRoom) return;
    $("offerTargetLabel").textContent = activeRoom.startsWith("grp:") ? `#${activeRoom.slice(4)}` : activeRoom.slice(3);
    $("offerErr").textContent = "";
    $("offerPathInput").value = "";
    $("offerNoteInput").value = "";
    $("offerOverlay").classList.remove("hidden");
    $("offerPathInput").focus();
  };
  $("closeOfferBtn").onclick = () => $("offerOverlay").classList.add("hidden");
  $("nativePickBtn").onclick = async () => {
    try {
      const res = await ITP.pickFile();
      if (res.path) $("offerPathInput").value = res.path;
    } catch (e) {
      $("offerErr").textContent = e.message;
    }
  };
  $("offerForm").onsubmit = async (e) => {
    e.preventDefault();
    $("offerErr").textContent = "";
    const scope = activeRoom.startsWith("grp:") ? "group" : "1-1";
    const target = activeRoom.slice(scope === "group" ? 4 : 3);
    try {
      await ITP.offerFile(scope, target, $("offerPathInput").value, $("offerNoteInput").value);
      $("offerOverlay").classList.add("hidden");
    } catch (err) {
      $("offerErr").textContent = err.message;
    }
  };

  // App <-> Web Switch (sửa lỗi ngắt SSE khi browser chặn window.close)
  async function switchUiMode(targetMode) {
    try {
      const res = await ITP.switchMode(targetMode);
      if (targetMode === "tab") {
        ITP.disconnectEvents();
        window.close();
        showToast(`Đã mở sang Tab Web (${res.url}). Bạn có thể đóng cửa sổ nhỏ này.`);
      } else {
        window.close();
        showToast("Đã mở cửa sổ App độc lập. Có thể đóng tab trình duyệt này.");
      }
    } catch (e) {
      showWarn(e.message);
    }
  }

  $("switchModeBtn").onclick = () => switchUiMode(ITP.uiMode === "app" ? "tab" : "app");
  $("settingsSwitchBtn").onclick = () => switchUiMode(ITP.uiMode === "app" ? "tab" : "app");
  $("switchFeBtn").onclick = async () => {
    try {
      await svc.session.switchFe("alt");
      location.reload();
    } catch (e) {
      showWarn(ITP.formatError(e));
    }
  };
  async function triggerSelfDestruct(level) {
    const keepNotebook = Boolean($("sdKeepNotebookChk").checked);
    const msg = level === 1
      ? "Xác nhận Tự hủy Cấp 1 (ngắt kết nối & xóa trắng RAM chat)?"
      : level === 2
        ? "Xác nhận Tự hủy Cấp 2 (xóa danh tính cache.dat, nhật ký & kho chia sẻ)?"
        : "CẢNH BÁO: Tự hủy Cấp 3 sẽ xóa cả danh tính lẫn mã ứng dụng client! Tiếp tục?";
    if (!confirm(msg)) return;
    try {
      await svc.session.selfDestruct(level, keepNotebook, level >= 3);
      if (level === 1) {
        $("settingsOverlay").classList.add("hidden");
        showToast("Đã thực thi Tự hủy Cấp 1");
      } else {
        document.body.textContent = "Đã thực thi tự hủy dữ liệu cục bộ. Có thể đóng cửa sổ.";
      }
    } catch (e) {
      showWarn(ITP.formatError(e));
    }
  }
  $("sdLvl1Btn").onclick = () => triggerSelfDestruct(1);
  $("sdLvl2Btn").onclick = () => triggerSelfDestruct(2);
  $("sdLvl3Btn").onclick = () => triggerSelfDestruct(3);
  $("pinBtn").onclick = () => {
    pinOpen = !pinOpen;
    if (pinOpen && state.notice) seenNoticeVer = Math.max(seenNoticeVer, state.notice.version || 0);
    renderNoticeAndSwitch();
  };
  $("closePinBtn").onclick = () => { pinOpen = false; renderNoticeAndSwitch(); };

  // Rail & Global tools
  let currentMainTab = "chat";
  function setMainTab(tabName) {
    currentMainTab = tabName;
    const isChat = tabName === "chat";
    const isShelves = tabName === "shelves";
    const isPlugins = tabName === "plugins";
    $("railChatBtn").classList.toggle("active", isChat);
    $("railShelvesBtn").classList.toggle("active", isShelves);
    $("railPluginsBtn").classList.toggle("active", isPlugins);
    $("chatSidebar").classList.toggle("hidden", !isChat);
    $("chatMainPane").classList.toggle("hidden", !isChat);
    $("roomInspector").classList.toggle("hidden", !isChat || !activeRoom || !inspectorOpen);
    $("shelvesWorkspace").classList.toggle("hidden", !isShelves);
    $("pluginsWorkspace").classList.toggle("hidden", !isPlugins);
  }

  $("railChatBtn").onclick = () => {
    setMainTab("chat");
    for (const id of ["spaceOverlay", "journalOverlay", "downloadsOverlay", "settingsOverlay", "shelfRuleOverlay"]) $(id).classList.add("hidden");
  };
  $("railShelvesBtn").onclick = async () => {
    setMainTab("shelves");
    await refreshShelvesView().catch((e) => showWarn(e.message));
  };
  $("railPluginsBtn").onclick = async () => {
    setMainTab("plugins");
    await refreshPluginsWorkspace().catch((e) => showWarn(e.message));
  };
  $("settingsBtn").onclick = () => $("settingsOverlay").classList.remove("hidden");
  $("closeSettingsBtn").onclick = () => $("settingsOverlay").classList.add("hidden");
  $("ttlSelect").onchange = () => ITP.setTtl(Number($("ttlSelect").value)).then(() => showToast("Đã cập nhật TTL tự hủy RAM")).catch((e) => showWarn(e.message));
  $("lockBtn").onclick = () => ITP.lock().catch((e) => showWarn(e.message));
  $("panicBtn").onclick = () => ITP.clearChat(false).then(() => showToast("Đã xóa trắng toàn bộ RAM chat")).catch((e) => showWarn(e.message));
  $("helpBtn").onclick = () => $("helpOverlay").classList.remove("hidden");
  $("closeHelpBtn").onclick = () => $("helpOverlay").classList.add("hidden");

  $("blurToggleBtn").onclick = () => {
    blurOnUnfocus = !blurOnUnfocus;
    $("blurToggleBtn").classList.toggle("active", blurOnUnfocus);
    if (!blurOnUnfocus) $("appShell").classList.remove("blurred");
    showToast(blurOnUnfocus ? "Đã bật tự làm mờ khi rời cửa sổ" : "Đã tắt tự làm mờ");
  };
  window.addEventListener("blur", () => { if (blurOnUnfocus) $("appShell").classList.add("blurred"); });
  window.addEventListener("focus", () => $("appShell").classList.remove("blurred"));

  window.addEventListener("keydown", (e) => {
    if (e.ctrlKey && e.shiftKey && e.key.toLowerCase() === "x") {
      e.preventDefault();
      ITP.clearChat(false).catch(() => {});
    } else if (e.altKey && e.key.toLowerCase() === "w" && ITP.uiMode === "app") {
      e.preventDefault();
      switchUiMode("tab");
    } else if (e.altKey && e.key.toLowerCase() === "a" && ITP.uiMode !== "app") {
      e.preventDefault();
      switchUiMode("app");
    } else if (e.key === "Escape") {
      for (const id of ["helpOverlay", "connectOverlay", "offerOverlay", "spaceOverlay", "peerSpaceOverlay", "journalOverlay", "downloadsOverlay", "settingsOverlay", "shelfRuleOverlay", "pluginPopupOverlay"]) {
        $(id).classList.add("hidden");
      }
      $("pluginPopover").classList.remove("open");
      if (pinOpen) { pinOpen = false; renderNoticeAndSwitch(); }
    }
  });

  // --- Downloads Panel ---
  async function refreshDownloadsModal() {
    const res = await ITP.listDownloads();
    const listEl = $("downloadsList");
    listEl.innerHTML = "";
    const used = res.disk.usedBytes + res.disk.reservedBytes;
    $("downloadsQuotaLabel").textContent = `Đang dùng: ${fmtBytes(used)} / ${fmtBytes(res.disk.maxDirBytes)} (${res.files.length} file)`;
    if (res.files.length === 0) {
      const empty = document.createElement("div");
      empty.className = "muted";
      empty.textContent = "Thư mục downloads/ hiện đang trống.";
      listEl.append(empty);
      return;
    }
    for (const f of res.files) {
      const row = document.createElement("div");
      row.className = "dl-row";
      const left = document.createElement("span");
      left.textContent = `${f.name} (${fmtBytes(f.size)})`;
      const acts = document.createElement("div");
      acts.className = "journal-actions";
      const openBtn = document.createElement("button");
      openBtn.type = "button";
      openBtn.className = "btn small";
      openBtn.append(makeIcon("fa-regular fa-folder-open"));
      openBtn.title = "Mở trong Explorer";
      openBtn.onclick = () => ITP.revealFile(f.path).catch((e) => showWarn(e.message));
      const delBtn = document.createElement("button");
      delBtn.type = "button";
      delBtn.className = "btn small warn";
      delBtn.append(makeIcon("fa-regular fa-trash-can"));
      delBtn.title = "Xóa file này khỏi downloads/";
      delBtn.onclick = async () => {
        await ITP.deleteDownload(f.name);
        await refreshDownloadsModal();
        showToast(`Đã xóa ${f.name}`);
      };
      acts.append(openBtn, delBtn);
      row.append(left, acts);
      listEl.append(row);
    }
  }
  $("downloadsBtn").onclick = async () => {
    try {
      await refreshDownloadsModal();
      $("downloadsOverlay").classList.remove("hidden");
    } catch (e) { showWarn(e.message); }
  };
  $("closeDownloadsBtn").onclick = () => $("downloadsOverlay").classList.add("hidden");
  $("clearDiskBtn").onclick = async () => {
    try {
      await ITP.clearDownloads();
      await refreshDownloadsModal();
      showToast("Đã dọn sạch toàn bộ downloads/");
    } catch (e) { showWarn(e.message); }
  };

  // --- PersonalSpace Panel ---
  function applyPersonalAmbience() {
    const prof = state.personal?.profile;
    const chatArea = $("chatArea");
    if (prof?.background) {
      chatArea.style.backgroundImage = `linear-gradient(rgba(11, 16, 22, 0.84), rgba(11, 16, 22, 0.84)), url("${ITP.assetUrl(prof.background)}")`;
      chatArea.classList.add("has-bg");
    } else {
      chatArea.style.backgroundImage = "";
      chatArea.classList.remove("has-bg");
    }
    const bar = $("miniAudioBar");
    const audio = $("bgMusicPlayer");
    if (prof?.music) {
      const nextSrc = ITP.assetUrl(prof.music);
      $("miniAudioLabel").textContent = "";
      $("miniAudioLabel").append(makeIcon("fa-solid fa-music"), document.createTextNode(` ${prof.music}`));
      if (audio.dataset.asset !== prof.music) {
        audio.dataset.asset = prof.music;
        audio.src = nextSrc;
      }
      bar.classList.remove("hidden");
    } else {
      audio.pause();
      audio.removeAttribute("src");
      delete audio.dataset.asset;
      bar.classList.add("hidden");
    }
  }

  function populateSpaceForm(space) {
    state.personal = space;
    $("spacePathHint").textContent = `Thư mục tự phục sinh: ${space.baseDir} (xóa thư mục là tự tạo lại)`;
    $("spaceDisplayNameInput").value = state.me?.displayName || space.profile.displayName || "";
    $("spaceStatusInput").value = space.profile.statusText || "";
    $("spaceBioInput").value = space.profile.bio || "";
    $("spaceBoardInput").value = space.boardMd || "";

    const fillSelect = (sel, kind, curVal, emptyLabel) => {
      sel.innerHTML = "";
      const opt0 = document.createElement("option");
      opt0.value = "";
      opt0.textContent = emptyLabel;
      sel.append(opt0);
      for (const a of space.assets || []) {
        if (a.kind !== kind) continue;
        const opt = document.createElement("option");
        opt.value = a.name;
        opt.textContent = a.name;
        sel.append(opt);
      }
      sel.value = curVal || "";
    };
    fillSelect($("spaceBgSelect"), "image", space.profile.background, "(Mặc định)");
    fillSelect($("spaceMusicSelect"), "audio", space.profile.music, "(Tắt nhạc)");
    applyPersonalAmbience();
  }

  $("spaceBtn").onclick = async () => {
    try {
      const res = await ITP.getPersonal();
      populateSpaceForm(res.space);
      $("spaceOverlay").classList.remove("hidden");
    } catch (e) { showWarn(e.message); }
  };
  $("closeSpaceBtn").onclick = () => $("spaceOverlay").classList.add("hidden");
  $("spaceForm").onsubmit = async (e) => {
    e.preventDefault();
    try {
      const res = await ITP.savePersonal({
        displayName: $("spaceDisplayNameInput").value,
        statusText: $("spaceStatusInput").value,
        bio: $("spaceBioInput").value,
        boardMd: $("spaceBoardInput").value,
        background: $("spaceBgSelect").value,
        music: $("spaceMusicSelect").value,
      });
      populateSpaceForm(res.space);
      $("spaceOverlay").classList.add("hidden");
      showToast("Đã lưu Kho cá nhân");
    } catch (err) { showWarn(err.message); }
  };
  $("clearSpaceBtn").onclick = async () => {
    try {
      const res = await ITP.clearPersonal("all");
      populateSpaceForm(res.space);
      showToast("Đã làm rỗng & tự phục sinh khung mặc định");
    } catch (e) { showWarn(e.message); }
  };

  $("peerSpaceBtn").onclick = async () => {
    if (!activeRoom?.startsWith("dm:")) return;
    const id = activeRoom.slice(3);
    try {
      const res = await ITP.getPeerPersonal(id);
      const p = res.peer;
      $("peerSpaceTitle").textContent = `Trang cá nhân của ${peerName(p.id)}`;
      $("peerSpaceStatus").textContent = p.statusText ? `Trạng thái: ${p.statusText}` : "Chưa đặt trạng thái";
      $("peerSpaceBio").textContent = p.bio ? `Giới thiệu: ${p.bio}` : "";
      $("peerSpaceBoard").textContent = p.boardMd || "(Trống)";
      $("peerSpaceOverlay").classList.remove("hidden");
    } catch (e) { showWarn(e.message); }
  };
  $("closePeerSpaceBtn").onclick = () => $("peerSpaceOverlay").classList.add("hidden");

  // --- Journal Panel ---
  async function loadJournalPage(roomKey, page) {
    journalView = { roomKey, page };
    const listEl = $("journalList");
    listEl.innerHTML = "";
    $("deletePageBtn").classList.toggle("hidden", !page);
    if (!roomKey || !page) {
      const empty = document.createElement("div");
      empty.className = "muted";
      empty.textContent = "Chưa có trang nhật ký nào cho phòng này.";
      listEl.append(empty);
      return;
    }
    const res = await ITP.readJournalPage(roomKey, page);
    if (res.messages.length === 0) {
      const empty = document.createElement("div");
      empty.className = "muted";
      empty.textContent = "(Trang trống)";
      listEl.append(empty);
      return;
    }
    for (const m of res.messages) {
      const row = document.createElement("div");
      row.className = "journal-item";

      const meta = document.createElement("div");
      meta.className = "journal-meta";
      const left = document.createElement("span");
      left.textContent = `${peerName(m.from)} · ${new Date(m.ts).toLocaleString("vi-VN")}`;
      const right = document.createElement("span");
      right.className = "hash-pill";
      const tag = m.editHash ? "đã sửa" : m.hashStatus === "disk_modified" ? "sửa file" : "nguyên bản";
      right.textContent = `${tag} · r:${String(m.rawHash || "").slice(0, 6)}${m.editHash ? ` -> e:${m.editHash.slice(0, 6)}` : ""}`;
      right.title = `rawHash=${m.rawHash || ""}\neditHash=${m.editHash || ""}`;
      meta.append(left, right);

      const body = document.createElement("div");
      body.className = "journal-body";
      const txt = document.createElement("span");
      txt.textContent = m.text;

      const acts = document.createElement("div");
      acts.className = "journal-actions";

      const copyBtn = document.createElement("button");
      copyBtn.type = "button";
      copyBtn.className = "icon-btn";
      copyBtn.title = "Sao chép dòng";
      copyBtn.append(makeIcon("fa-regular fa-copy"));
      copyBtn.onclick = () => copyText(m.text, "Đã sao chép dòng nhật ký");

      const editBtn = document.createElement("button");
      editBtn.type = "button";
      editBtn.className = "icon-btn";
      editBtn.title = "Sửa chữ hoặc ngày giờ (giữ nguyên rawHash gốc)";
      editBtn.append(makeIcon("fa-solid fa-pen"));
      editBtn.onclick = () => {
        if (row.querySelector(".journal-edit-box")) return;
        const box = document.createElement("div");
        box.className = "journal-edit-box";
        const textInp = document.createElement("input");
        textInp.value = m.text;
        textInp.placeholder = "Nội dung...";
        const timeInp = document.createElement("input");
        timeInp.value = new Date(m.ts - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 19);
        timeInp.placeholder = "YYYY-MM-DDTHH:mm:ss";
        const btns = document.createElement("div");
        btns.className = "row-gap";
        const saveB = document.createElement("button");
        saveB.type = "button";
        saveB.className = "btn small primary";
        saveB.textContent = "Lưu";
        saveB.onclick = async () => {
          const parsedTs = Date.parse(timeInp.value.trim());
          const nextTs = Number.isFinite(parsedTs) ? parsedTs : m.ts;
          await ITP.editJournalRecord(roomKey, m.uid, textInp.value, nextTs);
          await loadJournalPage(roomKey, page);
          showToast("Đã cập nhật dòng nhật ký (giữ rawHash gốc)");
        };
        const cancelB = document.createElement("button");
        cancelB.type = "button";
        cancelB.className = "btn small";
        cancelB.textContent = "Hủy";
        cancelB.onclick = () => box.remove();
        btns.append(saveB, cancelB);
        box.append(textInp, timeInp, btns);
        row.append(box);
        textInp.focus();
      };

      const delBtn = document.createElement("button");
      delBtn.type = "button";
      delBtn.className = "icon-btn danger";
      delBtn.title = "Xóa dòng này khỏi trang nhật ký";
      delBtn.append(makeIcon("fa-regular fa-trash-can"));
      delBtn.onclick = async () => {
        await ITP.deleteJournalRecord(roomKey, m.uid);
        await refreshJournalModal();
        showToast("Đã xóa dòng nhật ký");
      };

      acts.append(copyBtn, editBtn, delBtn);
      body.append(txt, acts);
      row.append(meta, body);
      listEl.append(row);
    }
  }

  async function refreshJournalModal() {
    const st = await ITP.getJournalStatus();
    $("journalToggleChk").checked = Boolean(st.enabled);
    const sel = $("journalRoomSelect");
    sel.innerHTML = "";
    for (const r of st.rooms) {
      const opt = document.createElement("option");
      opt.value = r.roomKey;
      opt.textContent = `${r.roomKey} (${r.pages.length} trang)`;
      sel.append(opt);
    }
    if (st.rooms.length === 0) {
      const opt = document.createElement("option");
      opt.value = "";
      opt.textContent = "(Chưa có dữ liệu nhật ký nào trên đĩa)";
      sel.append(opt);
      $("journalPageTabs").innerHTML = "";
      await loadJournalPage("", "");
      return;
    }
    const chosenRoom = st.rooms.some((r) => r.roomKey === journalView.roomKey)
      ? journalView.roomKey
      : (activeRoom && st.rooms.some((r) => r.roomKey === activeRoom) ? activeRoom : st.rooms[0].roomKey);
    sel.value = chosenRoom;

    const roomObj = st.rooms.find((r) => r.roomKey === chosenRoom);
    const pages = roomObj?.pages || [];
    const tabsEl = $("journalPageTabs");
    tabsEl.innerHTML = "";
    const chosenPage = pages.some((p) => p.page === journalView.page)
      ? journalView.page
      : (pages[pages.length - 1]?.page || "");

    for (const p of pages) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = `page-tab${p.page === chosenPage ? " active" : ""}`;
      b.textContent = `${p.page.replace(".jsonl", "")}${p.active ? " (mở)" : ""}`;
      b.onclick = async () => {
        for (const el of tabsEl.children) el.classList.remove("active");
        b.classList.add("active");
        await loadJournalPage(chosenRoom, p.page);
      };
      tabsEl.append(b);
    }
    await loadJournalPage(chosenRoom, chosenPage);
  }

  $("journalBtn").onclick = async () => {
    try {
      await refreshJournalModal();
      $("journalOverlay").classList.remove("hidden");
    } catch (e) { showWarn(e.message); }
  };
  $("closeJournalBtn").onclick = () => $("journalOverlay").classList.add("hidden");
  $("journalToggleChk").onchange = async () => {
    try {
      await ITP.toggleJournal($("journalToggleChk").checked);
      await refreshJournalModal();
    } catch (e) { showWarn(e.message); }
  };
  $("journalRoomSelect").onchange = async () => {
    journalView = { roomKey: $("journalRoomSelect").value, page: "" };
    await refreshJournalModal();
  };
  $("deletePageBtn").onclick = async () => {
    if (!journalView.roomKey || !journalView.page) return;
    try {
      await ITP.deleteJournalPage(journalView.roomKey, journalView.page);
      journalView.page = "";
      await refreshJournalModal();
      showToast("Đã xóa trang");
    } catch (e) { showWarn(e.message); }
  };
  $("clearAllJournalBtn").onclick = async () => {
    try {
      await ITP.clearJournal();
      journalView = { roomKey: "", page: "" };
      await refreshJournalModal();
      showToast("Đã xóa sạch toàn bộ nhật ký");
    } catch (e) { showWarn(e.message); }
  };
  $("dedupJournalBtn").onclick = async () => {
    try {
      const res = await ITP.dedupJournal();
      await refreshJournalModal();
      showToast(`Chống trùng xong: gỡ ${res.removedPages} trang trùng, rút gọn ${res.trimmedPages} trang.`);
    } catch (e) { showWarn(e.message); }
  };

  for (const overlayId of ["helpOverlay", "connectOverlay", "offerOverlay", "spaceOverlay", "peerSpaceOverlay", "journalOverlay", "downloadsOverlay", "settingsOverlay", "shelfRuleOverlay"]) {
    $(overlayId).addEventListener("click", (e) => {
      if (e.target === $(overlayId)) $(overlayId).classList.add("hidden");
    });
  }

  // --- Tab Kho Luu Tru & Chia Se (Drive / MyPikPak Style) ---
  let shelfNav = {
    mode: "local", // "local" | "remote"
    remotePeerId: "",
    shelfType: "public",
    shelfId: "public",
    subpath: "",
    filter: "",
    overview: null,
    remoteOverview: null,
    publicManifest: null,
  };

  function iconClassForFile(name) {
    const ext = (String(name).split(".").pop() || "").toLowerCase();
    if (["png", "jpg", "jpeg", "webp", "gif", "svg"].includes(ext)) return "fa-regular fa-file-image";
    if (["mp4", "mkv", "avi", "mov", "webm"].includes(ext)) return "fa-regular fa-file-video";
    if (["mp3", "wav", "ogg", "m4a", "flac"].includes(ext)) return "fa-regular fa-file-audio";
    if (["zip", "rar", "7z", "tar", "gz"].includes(ext)) return "fa-regular fa-file-zipper";
    if (["js", "mjs", "json", "ts", "py", "html", "css", "md"].includes(ext)) return "fa-regular fa-file-code";
    return "fa-regular fa-file-lines";
  }

  function renderShelvesSidebar() {
    $("shelfModeLocalBtn").classList.toggle("active", shelfNav.mode === "local");
    $("shelfModeRemoteBtn").classList.toggle("active", shelfNav.mode === "remote");
    $("remotePeerSelect").classList.toggle("hidden", shelfNav.mode !== "remote");
    $("addPeerShelfBtn").classList.toggle("hidden", shelfNav.mode !== "local");

    const pubList = $("shelfPublicList");
    const grpList = $("shelfGroupList");
    const peerList = $("shelfPeerList");
    pubList.innerHTML = "";
    grpList.innerHTML = "";
    peerList.innerHTML = "";

    const makeNavItem = (s, iconCls, subBadge = "") => {
      const btn = document.createElement("button");
      btn.type = "button";
      const isAct = shelfNav.shelfType === s.shelfType && shelfNav.shelfId === s.shelfId;
      btn.className = `room-item${isAct ? " active" : ""}`;
      btn.onclick = () => {
        shelfNav.shelfType = s.shelfType;
        shelfNav.shelfId = s.shelfId;
        shelfNav.subpath = "";
        renderShelvesSidebar();
        loadShelfEntries().catch((e) => showWarn(e.message));
      };
      const left = document.createElement("span");
      left.className = "room-left";
      const name = document.createElement("span");
      name.className = "room-name";
      name.textContent = s.title;
      left.append(makeIcon(iconCls), name);

      const right = document.createElement("span");
      right.className = "room-badges";
      right.textContent = subBadge || fmtBytes(s.usedBytes);
      btn.append(left, right);
      return btn;
    };

    if (shelfNav.mode === "local" && shelfNav.overview) {
      const ov = shelfNav.overview;
      $("shelvesStoragePath").textContent = ov.baseDir;
      pubList.append(makeNavItem(ov.publicAdmin, "fa-solid fa-globe", `${fmtBytes(ov.publicAdmin.usedBytes)} / 50 MB`));
      for (const g of ov.groups) {
        grpList.append(makeNavItem(g, "fa-solid fa-users", fmtBytes(g.usedBytes)));
      }
      for (const p of ov.peers) {
        const badge = p.enabled ? (p.requireTrust && !p.isKnownPeer ? "chờ trust" : fmtBytes(p.usedBytes)) : "tắt";
        peerList.append(makeNavItem(p, "fa-solid fa-user-lock", badge));
      }
    } else if (shelfNav.mode === "remote") {
      const list = shelfNav.remoteOverview || [];
      $("shelvesStoragePath").textContent = shelfNav.remotePeerId ? `Đang xem kho của: ${shelfNav.remotePeerId}` : "Chọn thành viên online ở trên";
      for (const s of list) {
        if (s.shelfType === "public") pubList.append(makeNavItem(s, "fa-solid fa-globe"));
        else if (s.shelfType === "group") grpList.append(makeNavItem(s, "fa-solid fa-users"));
        else if (s.shelfType === "peer") peerList.append(makeNavItem(s, "fa-solid fa-user-lock"));
      }
    }
  }

  function renderShelfBreadcrumbs(shelfTitle, subpath) {
    const bc = $("shelfBreadcrumbs");
    bc.innerHTML = "";
    const addCrumb = (label, targetSub, isLast) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = `crumb-btn${isLast ? " active" : ""}`;
      b.textContent = label;
      b.onclick = () => {
        shelfNav.subpath = targetSub;
        loadShelfEntries().catch((e) => showWarn(e.message));
      };
      bc.append(b);
    };
    const parts = subpath ? subpath.split("/").filter(Boolean) : [];
    addCrumb(shelfTitle, "", parts.length === 0);
    let acc = "";
    parts.forEach((seg, idx) => {
      acc = acc ? `${acc}/${seg}` : seg;
      const sep = document.createElement("span");
      sep.className = "muted";
      sep.textContent = "/";
      bc.append(sep);
      addCrumb(seg, acc, idx === parts.length - 1);
    });
  }

  async function loadShelfEntries() {
    const isRemote = shelfNav.mode === "remote";
    if (isRemote && !shelfNav.remotePeerId) {
      $("shelfItemsList").innerHTML = '<div class="muted" style="padding:14px">Hiện chưa có thành viên nào đang online để duyệt kho.</div>';
      return;
    }

    const data = isRemote
      ? await ITP.getRemoteShelfEntries(shelfNav.remotePeerId, shelfNav.shelfType, shelfNav.shelfId, shelfNav.subpath)
      : await ITP.getShelfEntries(shelfNav.shelfType, shelfNav.shelfId, shelfNav.subpath);

    const isReadOnlyPublic = !isRemote && shelfNav.shelfType === "public" && shelfNav.overview?.publicAdmin?.readonly;
    const canWrite = !isRemote && !isReadOnlyPublic;

    $("shelfMkdirBtn").classList.toggle("hidden", !canWrite);
    $("shelfPickUploadBtn").classList.toggle("hidden", !canWrite);
    $("shelfDropzone").classList.toggle("hidden", !canWrite);
    $("shelfReadonlyHint").classList.toggle("hidden", !isReadOnlyPublic);
    $("shelfConfigBtn").classList.toggle("hidden", isRemote);

    const titleMap = shelfNav.shelfType === "public"
      ? "Chung (public-admin)"
      : shelfNav.shelfType === "group"
        ? `Nhóm (${shelfNav.shelfId})`
        : `1-1 (${shelfNav.shelfId})`;
    renderShelfBreadcrumbs(titleMap, data.subpath || "");

    const used = (data.usage?.usedBytes || 0) + (data.usage?.reservedBytes || 0);
    const limit = data.usage?.limitBytes || 1;
    const pct = Math.min(100, Math.round((used / limit) * 100));
    $("shelfQuotaFill").style.width = `${pct}%`;
    $("shelfQuotaText").textContent = `${fmtBytes(used)} / ${fmtBytes(limit)}`;

    const verifiedMap = new Map((shelfNav.publicManifest?.files || []).map((f) => [f.relPath, f]));
    const filterQ = shelfNav.filter.trim().toLowerCase();
    const listEl = $("shelfItemsList");
    listEl.innerHTML = "";

    const filtered = (data.items || []).filter((it) => !filterQ || it.name.toLowerCase().includes(filterQ));
    if (filtered.length === 0) {
      const empty = document.createElement("div");
      empty.className = "muted";
      empty.style.padding = "18px 8px";
      empty.textContent = filterQ ? "Không tìm thấy mục nào khớp bộ lọc." : "Thư mục này đang trống.";
      listEl.append(empty);
      return;
    }

    for (const it of filtered) {
      const row = document.createElement("div");
      row.className = "shelf-row";

      const left = document.createElement("div");
      left.className = "shelf-row-left";
      const ic = makeIcon(it.kind === "dir" ? "fa-solid fa-folder" : iconClassForFile(it.name));
      ic.className += ` shelf-row-icon${it.kind === "dir" ? " folder" : ""}`;
      const nm = document.createElement("span");
      nm.className = "shelf-row-name";
      nm.textContent = it.name;
      left.append(ic, nm);

      if (shelfNav.shelfType === "public" && it.kind === "file") {
        const vMeta = verifiedMap.get(it.relPath);
        if (vMeta && vMeta.size === it.size) {
          const vPill = document.createElement("span");
          vPill.className = "pill tls";
          vPill.textContent = "Admin Verified";
          left.append(vPill);
        }
      }

      if (it.kind === "dir") {
        left.onclick = () => {
          shelfNav.subpath = it.relPath;
          loadShelfEntries().catch((e) => showWarn(e.message));
        };
      }

      const meta = document.createElement("span");
      meta.className = "shelf-row-meta";
      meta.textContent = it.kind === "dir" ? "Thư mục" : fmtBytes(it.size);

      const acts = document.createElement("div");
      acts.className = "shelf-row-acts";

      if (isRemote) {
        if (it.kind === "dir") {
          const openB = document.createElement("button");
          openB.type = "button";
          openB.className = "btn small";
          openB.textContent = "Mở";
          openB.onclick = () => { shelfNav.subpath = it.relPath; loadShelfEntries().catch((e) => showWarn(e.message)); };
          acts.append(openB);
        } else {
          const pullB = document.createElement("button");
          pullB.type = "button";
          pullB.className = "btn small primary";
          pullB.append(makeIcon("fa-solid fa-download"), document.createTextNode(" Kéo về"));
          pullB.onclick = async () => {
            pullB.disabled = true;
            pullB.textContent = "Đang kéo...";
            try {
              const r = await ITP.pullRemoteShelfFile(shelfNav.remotePeerId, shelfNav.shelfType, shelfNav.shelfId, it.relPath);
              showToast(`Đã tải '${r.file.name}' vào downloads/`);
            } catch (e) {
              showWarn(e.message);
            } finally {
              pullB.disabled = false;
              pullB.textContent = "";
              pullB.append(makeIcon("fa-solid fa-download"), document.createTextNode(" Kéo về"));
            }
          };
          acts.append(pullB);
        }
      } else {
        if (it.kind === "file") {
          const expB = document.createElement("button");
          expB.type = "button";
          expB.className = "icon-btn";
          expB.title = "Mở trong Windows Explorer";
          expB.append(makeIcon("fa-regular fa-folder-open"));
          expB.onclick = () => ITP.revealShelfFile(shelfNav.shelfType, shelfNav.shelfId, it.relPath).catch((e) => showWarn(e.message));
          acts.append(expB);
        }
        if (canWrite) {
          const renB = document.createElement("button");
          renB.type = "button";
          renB.className = "icon-btn";
          renB.title = "Đổi tên";
          renB.append(makeIcon("fa-solid fa-pen"));
          renB.onclick = () => {
            if (row.querySelector(".inline-mkdir")) return;
            const rBox = document.createElement("form");
            rBox.className = "row-gap";
            const rInp = document.createElement("input");
            rInp.value = it.name;
            rInp.style.cssText = "background:var(--bg);color:var(--text);border:1px solid var(--accent);border-radius:5px;padding:3px 7px;font-size:12px";
            const rOk = document.createElement("button");
            rOk.type = "submit";
            rOk.className = "btn small primary";
            rOk.textContent = "Lưu";
            const rNo = document.createElement("button");
            rNo.type = "button";
            rNo.className = "btn small";
            rNo.textContent = "Hủy";
            rNo.onclick = () => loadShelfEntries().catch(() => {});
            rBox.append(rInp, rOk, rNo);
            rBox.onsubmit = async (e) => {
              e.preventDefault();
              await ITP.renameShelfEntry(shelfNav.shelfType, shelfNav.shelfId, it.relPath, rInp.value).catch((err) => showWarn(err.message));
              await loadShelfEntries();
            };
            acts.replaceWith(rBox);
            rInp.focus();
            rInp.select();
          };

          const delB = document.createElement("button");
          delB.type = "button";
          delB.className = "icon-btn danger";
          delB.title = "Xóa khỏi kho";
          delB.append(makeIcon("fa-regular fa-trash-can"));
          delB.onclick = async () => {
            await ITP.deleteShelfEntry(shelfNav.shelfType, shelfNav.shelfId, it.relPath).catch((e) => showWarn(e.message));
            await refreshShelvesView();
            showToast(`Đã xóa '${it.name}'`);
          };
          acts.append(renB, delB);
        }
      }

      row.append(left, meta, acts);
      listEl.append(row);
    }
  }

  async function refreshShelvesView() {
    const res = await ITP.getShelvesOverview();
    shelfNav.overview = res.overview;
    shelfNav.publicManifest = res.publicManifest || null;

    const addSel = $("addPeerShelfSelect");
    addSel.innerHTML = "";
    for (const p of res.allPeers || []) {
      const opt = document.createElement("option");
      opt.value = p.id;
      opt.textContent = `${peerName(p.id)}${p.isKnownPeer ? " (Tin cậy)" : ""}`;
      addSel.append(opt);
    }

    const remSel = $("remotePeerSelect");
    remSel.innerHTML = "";
    for (const p of res.onlinePeers || []) {
      const opt = document.createElement("option");
      opt.value = p.id;
      opt.textContent = `${peerName(p.id)} (Online)`;
      remSel.append(opt);
    }
    if ((res.onlinePeers || []).length === 0) {
      const opt = document.createElement("option");
      opt.value = "";
      opt.textContent = "(Chưa có bạn bè online)";
      remSel.append(opt);
      shelfNav.remotePeerId = "";
    } else if (!res.onlinePeers.some((p) => p.id === shelfNav.remotePeerId)) {
      shelfNav.remotePeerId = res.onlinePeers[0].id;
    }
    remSel.value = shelfNav.remotePeerId;

    if (shelfNav.mode === "remote" && shelfNav.remotePeerId) {
      const remOv = await ITP.getRemoteShelvesOverview(shelfNav.remotePeerId);
      shelfNav.remoteOverview = remOv.shelves || [];
      if (shelfNav.remoteOverview.length > 0 && !shelfNav.remoteOverview.some((s) => s.shelfType === shelfNav.shelfType && s.shelfId === shelfNav.shelfId)) {
        shelfNav.shelfType = shelfNav.remoteOverview[0].shelfType;
        shelfNav.shelfId = shelfNav.remoteOverview[0].shelfId;
        shelfNav.subpath = "";
      }
    }

    renderShelvesSidebar();
    await loadShelfEntries();
  }

  $("shelfModeLocalBtn").onclick = () => {
    shelfNav.mode = "local";
    shelfNav.shelfType = "public";
    shelfNav.shelfId = "public";
    shelfNav.subpath = "";
    refreshShelvesView().catch((e) => showWarn(e.message));
  };
  $("shelfModeRemoteBtn").onclick = () => {
    shelfNav.mode = "remote";
    shelfNav.subpath = "";
    refreshShelvesView().catch((e) => showWarn(e.message));
  };
  $("remotePeerSelect").onchange = () => {
    shelfNav.remotePeerId = $("remotePeerSelect").value;
    shelfNav.subpath = "";
    refreshShelvesView().catch((e) => showWarn(e.message));
  };
  $("addPeerShelfBtn").onclick = () => $("addPeerShelfBar").classList.toggle("hidden");
  $("confirmAddPeerShelfBtn").onclick = async () => {
    const pid = $("addPeerShelfSelect").value;
    if (!pid) return;
    await ITP.setShelfRule({ shelfType: "peer", shelfId: pid, enabled: true }).catch((e) => showWarn(e.message));
    $("addPeerShelfBar").classList.add("hidden");
    shelfNav.mode = "local";
    shelfNav.shelfType = "peer";
    shelfNav.shelfId = pid;
    shelfNav.subpath = "";
    await refreshShelvesView();
    showToast(`Đã tạo kho 1-1 dành riêng cho ${pid}`);
  };

  $("shelfRefreshBtn").onclick = () => refreshShelvesView().catch((e) => showWarn(e.message));
  $("shelfFilterInput").addEventListener("input", (e) => {
    shelfNav.filter = e.target.value;
    loadShelfEntries().catch(() => {});
  });
  $("shelfMkdirBtn").onclick = () => {
    $("shelfMkdirBar").classList.remove("hidden");
    $("shelfMkdirInput").value = "";
    $("shelfMkdirInput").focus();
  };
  $("cancelMkdirBtn").onclick = () => $("shelfMkdirBar").classList.add("hidden");
  $("shelfMkdirBar").onsubmit = async (e) => {
    e.preventDefault();
    try {
      await ITP.mkdirShelf(shelfNav.shelfType, shelfNav.shelfId, shelfNav.subpath, $("shelfMkdirInput").value);
      $("shelfMkdirBar").classList.add("hidden");
      await loadShelfEntries();
      showToast("Đã tạo thư mục mới");
    } catch (err) { showWarn(err.message); }
  };

  async function handleUploadFiles(fileList) {
    if (!fileList || fileList.length === 0) return;
    let okCount = 0;
    for (const file of fileList) {
      try {
        await ITP.uploadFileToShelf(shelfNav.shelfType, shelfNav.shelfId, shelfNav.subpath, file);
        okCount += 1;
      } catch (e) {
        showWarn(`Lỗi tải '${file.name}': ${e.message}`);
      }
    }
    if (okCount > 0) {
      await refreshShelvesView();
      showToast(`Đã đưa ${okCount} tệp vào kho`);
    }
  }
  $("shelfPickUploadBtn").onclick = () => $("shelfFileInput").click();
  $("shelfFileInput").onchange = async (e) => {
    await handleUploadFiles(e.target.files);
    e.target.value = "";
  };

  const shelvesMainEl = document.querySelector(".shelves-main");
  for (const ev of ["dragenter", "dragover"]) {
    shelvesMainEl.addEventListener(ev, (e) => {
      if ($("shelfDropzone").classList.contains("hidden")) return;
      e.preventDefault();
      shelvesMainEl.classList.add("dragover");
    });
  }
  shelvesMainEl.addEventListener("dragleave", (e) => {
    if (!shelvesMainEl.contains(e.relatedTarget)) shelvesMainEl.classList.remove("dragover");
  });
  shelvesMainEl.addEventListener("drop", async (e) => {
    shelvesMainEl.classList.remove("dragover");
    if ($("shelfDropzone").classList.contains("hidden")) return;
    e.preventDefault();
    await handleUploadFiles(e.dataTransfer?.files);
  });

  $("shelfConfigBtn").onclick = () => {
    const ov = shelfNav.overview;
    if (!ov) return;
    const MIB = 1024 * 1024;
    $("cfgGroupMaxMb").value = Math.round(ov.config.groupMaxBytes / MIB);
    $("cfgPeerMaxMb").value = Math.round(ov.config.peerMaxBytes / MIB);
    $("cfgPeerTrustChk").checked = Boolean(ov.config.peerRequireTrust);

    const isPeer = shelfNav.shelfType === "peer";
    const isGrp = shelfNav.shelfType === "group";
    $("shelfRuleTargetSection").classList.toggle("hidden", !isPeer && !isGrp);
    $("shelfRuleEnabledRow").classList.toggle("hidden", !isPeer);
    $("shelfRuleTrustRow").classList.toggle("hidden", !isPeer);

    if (isPeer) {
      const pObj = ov.peers.find((x) => x.shelfId === shelfNav.shelfId);
      $("shelfRuleTargetTitle").textContent = `Quyền & hạn mức Kho 1-1 (${shelfNav.shelfId})`;
      $("shelfRuleEnabledChk").checked = pObj ? pObj.enabled : true;
      $("shelfRuleTrustChk").checked = pObj ? pObj.requireTrust : ov.config.peerRequireTrust;
      $("shelfRuleLimitMb").value = pObj ? Math.round(pObj.limitBytes / MIB) : "";
    } else if (isGrp) {
      const gObj = ov.groups.find((x) => x.shelfId === shelfNav.shelfId);
      $("shelfRuleTargetTitle").textContent = `Hạn mức Kho Nhóm (#${shelfNav.shelfId})`;
      $("shelfRuleLimitMb").value = gObj ? Math.round(gObj.limitBytes / MIB) : "";
    }
    $("shelfRuleOverlay").classList.remove("hidden");
  };
  $("closeShelfRuleBtn").onclick = () => $("shelfRuleOverlay").classList.add("hidden");
  $("shelfRuleForm").onsubmit = async (e) => {
    e.preventDefault();
    const MIB = 1024 * 1024;
    try {
      await ITP.saveShelvesConfig({
        groupMaxBytes: Math.max(1, Number($("cfgGroupMaxMb").value) || 2048) * MIB,
        peerMaxBytes: Math.max(1, Number($("cfgPeerMaxMb").value) || 2048) * MIB,
        peerRequireTrust: $("cfgPeerTrustChk").checked,
      });
      if (shelfNav.shelfType === "peer" || shelfNav.shelfType === "group") {
        const customMb = Number($("shelfRuleLimitMb").value);
        await ITP.setShelfRule({
          shelfType: shelfNav.shelfType,
          shelfId: shelfNav.shelfId,
          ...(shelfNav.shelfType === "peer"
            ? { enabled: $("shelfRuleEnabledChk").checked, requireTrust: $("shelfRuleTrustChk").checked }
            : {}),
          ...(Number.isInteger(customMb) && customMb >= 1 ? { limitBytes: customMb * MIB } : {}),
        });
      }
      $("shelfRuleOverlay").classList.add("hidden");
      await refreshShelvesView();
      showToast("Đã cập nhật hạn mức & phân quyền kho");
    } catch (err) { showWarn(err.message); }
  };

  // --- Plugin Tooltip & Sandboxed Popup Host (Core ITPPluginRunner) ---
  const pluginRunner = window.ITPPluginRunner.createPluginRunner({
    itp: ITP,
    getFrameEl: () => $("pluginSandboxFrame"),
    getContext: () => svc.session.buildPluginContextForRoom(activeRoom),
    getContextForRoom: (rk) => svc.session.buildPluginContextForRoom(rk),
    getHistory: (pid) => svc.plugins.getHistory(pid),
    onReady: () => {
      $("pluginPopupRoomPill").textContent = activeRoom ? (activeRoom.startsWith("grp:") ? `Nhóm #${activeRoom.slice(4)}` : `1-1: ${activeRoom.slice(3)}`) : "Chưa chọn phòng";
    },
    onWarn: (msg) => showWarn(msg),
  });

  function invokePluginCardAction(plugin, cardMsg, act) {
    pluginRunner.invokeCardAction(plugin, cardMsg, act, state.pluginFrameKey);
  }

  function syncPluginIframeContext() {
    if (!pluginRunner.getActivePluginId() || !pluginRunner.isReady()) return;
    $("pluginPopupRoomPill").textContent = activeRoom ? (activeRoom.startsWith("grp:") ? `Nhóm #${activeRoom.slice(4)}` : `1-1: ${activeRoom.slice(3)}`) : "Chưa chọn phòng";
    pluginRunner.syncContext();
  }

  function resetActivePluginFrame(pluginId) {
    pluginRunner.reset(pluginId);
    if (!pluginRunner.getActivePluginId()) {
      $("pluginPopupOverlay")?.classList.add("hidden");
    }
  }

  function openPluginPopup(plugin) {
    if (!plugin || !plugin.enabled) return;
    if (plugin.mode !== "ui") {
      showWarn(`Plugin '${plugin.name}' là Worker nền, hãy quản lý trong Tab Plugin.`);
      return;
    }
    if (!activeRoom) {
      showWarn("Hãy chọn một phòng 1-1 hoặc Nhóm trước khi mở tiện ích.");
      return;
    }
    $("pluginPopover").classList.remove("open");
    svc.session.store.setState((cur) => {
      const nextAlerts = { ...cur.pluginAlertRooms };
      delete nextAlerts[activeRoom];
      return { ...cur, pluginAlertRooms: nextAlerts };
    });
    state = svc.session.getState();
    $("pluginBadgeDot").classList.add("hidden");

    $("pluginPopupIcon").className = plugin.icon || "fa-solid fa-puzzle-piece";
    $("pluginPopupTitle").textContent = plugin.name;
    $("pluginPopupRoomPill").textContent = activeRoom.startsWith("grp:") ? `Nhóm #${activeRoom.slice(4)}` : `1-1: ${activeRoom.slice(3)}`;
    $("openPluginWinBtn").onclick = () => pluginRunner.openWindow(plugin, { roomKey: activeRoom, frameKey: state.pluginFrameKey || "" });

    pluginRunner.mount(plugin, state.pluginFrameKey);
    $("pluginPopupOverlay").classList.remove("hidden");
  }

  function renderPluginPopover() {
    const listEl = $("pluginPopoverList");
    if (!listEl) return;
    listEl.innerHTML = "";
    const plugins = (state.plugins || []).filter((p) => p.enabled && p.mode === "ui" && p.integrityOk);
    if (plugins.length === 0) {
      const empty = document.createElement("div");
      empty.className = "muted";
      empty.style.padding = "6px 8px";
      empty.textContent = "Chưa có tiện ích UI nào đang bật (Mở Tab Plugin bên trái để duyệt).";
      listEl.append(empty);
      return;
    }
    for (const plg of plugins) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "plugin-pop-item";
      btn.dataset.pluginId = plg.id;

      const icWrap = document.createElement("span");
      icWrap.className = "plugin-pop-ic";
      icWrap.append(makeIcon(plg.icon || "fa-solid fa-puzzle-piece"));

      const info = document.createElement("div");
      info.className = "plugin-pop-info";
      const titleRow = document.createElement("strong");
      const nameSpan = document.createElement("span");
      nameSpan.textContent = plg.name;
      const modeBadge = document.createElement("span");
      modeBadge.className = "pill";
      modeBadge.textContent = plg.presentation === "panel" ? "Panel" : "Popup";
      titleRow.append(nameSpan, modeBadge);

      const desc = document.createElement("span");
      desc.textContent = plg.description || "Tiện ích phòng LAN";
      info.append(titleRow, desc);

      btn.append(icWrap, info);
      btn.onclick = () => openPluginPopup(plg);
      listEl.append(btn);
    }
  }

  // --- Tab Quản lý & Duyệt Plugin ---
  function copyTextSafely(txt) {
    if (navigator.clipboard?.writeText) {
      return navigator.clipboard.writeText(txt).catch(() => {
        const ta = document.createElement("textarea");
        ta.value = txt;
        document.body.append(ta);
        ta.select();
        document.execCommand("copy");
        ta.remove();
      });
    }
    const ta = document.createElement("textarea");
    ta.value = txt;
    document.body.append(ta);
    ta.select();
    document.execCommand("copy");
    ta.remove();
    return Promise.resolve();
  }

  function makeMetaCard(label, val) {
    const c = document.createElement("div");
    c.className = "plg-meta-card";
    const k = document.createElement("span");
    k.className = "k";
    k.textContent = label;
    const v = document.createElement("span");
    v.className = "v";
    v.textContent = val;
    c.append(k, v);
    return c;
  }

  let pluginGuideCache = null;
  async function openPluginGuide() {
    pluginTabView = { kind: "guide", key: "guide", detail: null };
    renderPluginDetail();
    if (!pluginGuideCache) {
      pluginGuideCache = await svc.plugins.getGuide();
    }
    $("plgGuideMarkdownPre").textContent = pluginGuideCache.markdown || "Không tìm thấy HUONG-DAN-TAO-PLUGIN.md";
  }

  function renderPluginDetail() {
    const emptyEl = $("plgDetailEmpty");
    const bodyEl = $("plgDetailBody");
    const guideEl = $("plgGuideBody");
    const { kind, key, detail } = pluginTabView;
    if (kind === "guide") {
      emptyEl.classList.add("hidden");
      bodyEl.classList.add("hidden");
      guideEl.classList.remove("hidden");
      return;
    }
    guideEl.classList.add("hidden");
    if (!kind || !key) {
      emptyEl.classList.remove("hidden");
      bodyEl.classList.add("hidden");
      return;
    }

    emptyEl.classList.add("hidden");
    bodyEl.classList.remove("hidden");
    const topActs = $("plgDetailTopActions");
    const metaGrid = $("plgMetaGrid");
    const hazBox = $("plgHazardBanner");
    const shareBar = $("plgActiveShareBar");
    const codeSec = $("plgCodeSection");
    const footer = $("plgDetailFooter");
    topActs.innerHTML = "";
    metaGrid.innerHTML = "";
    hazBox.innerHTML = "";
    footer.innerHTML = "";

    if (kind === "staged" && detail) {
      const m = detail.manifest;
      $("plgDetailIcon").className = m?.icon || "fa-solid fa-file-code";
      $("plgDetailTitle").textContent = m?.name || detail.fileName;
      $("plgDetailModePill").textContent = m ? (m.mode === "ui" ? "Type A · UI Tĩnh" : "Type B · Worker") : "Không rõ";
      $("plgDetailStatusPill").textContent = "Chờ duyệt (Staging)";
      $("plgDetailSub").textContent = `${detail.fileName} · ${fmtBytes(detail.sizeBytes)}`;

      metaGrid.append(
        makeMetaCard("File Staging", detail.fileName),
        makeMetaCard("Plugin ID & Version", m ? `${m.id} @ ${m.version}` : (detail.parseError || "Lỗi parse manifest")),
        makeMetaCard("Kênh dữ liệu (Channels)", m?.channels?.length ? m.channels.join(", ") : "(Không khai báo kênh)"),
        makeMetaCard("SHA-256 Pin", detail.sha256)
      );

      hazBox.className = "plg-hazard-box";
      if (detail.parseError) {
        hazBox.classList.add("err");
        hazBox.textContent = `Lỗi cú pháp / chính sách: ${detail.parseError}`;
      } else if (detail.hazards.length === 0) {
        hazBox.classList.add("safe");
        hazBox.textContent = m.mode === "ui"
          ? "0 cảnh báo từ khóa rủi ro · Không chạy mã trên Node.js (chỉ render sandbox iframe)."
          : "0 cảnh báo từ khóa rủi ro · Worker sẽ chạy trong tiến trình riêng bị khóa bởi --permission.";
      } else {
        hazBox.classList.add(m?.mode === "ui" ? "err" : "warn");
        const title = document.createElement("div");
        title.style.fontWeight = "600";
        title.textContent = m?.mode === "ui"
          ? `CHẶN CÀI UI PLUGIN: Phát hiện ${detail.hazards.length} từ khóa rủi ro:`
          : `Cảnh báo Worker (${detail.hazards.length} từ khóa cần bạn đọc kỹ):`;
        const ul = document.createElement("ul");
        ul.style.margin = "6px 0 0 18px";
        for (const h of detail.hazards) {
          const li = document.createElement("li");
          li.textContent = `${h.id}: ${h.desc || h.reason || ""}`;
          ul.append(li);
        }
        hazBox.append(title, ul);
      }

      shareBar.classList.add("hidden");
      codeSec.classList.remove("hidden");
      $("plgCodePreview").textContent = detail.code || "";
      $("plgCopyAiBtn").onclick = () => {
        const prompt = [
          "Hãy kiểm tra bảo mật mã nguồn plugin ITP dưới đây trước khi tôi duyệt cài.",
          `File: ${detail.fileName} | SHA-256: ${detail.sha256}`,
          `Static Hazards: ${detail.hazards.map((h) => h.id).join(", ") || "Không có"}`,
          "",
          "Tìm: (1) rò rỉ dữ liệu ra ngoài LAN, (2) truy cập file nhạy cảm ngoài scope, (3) mã độc ẩn / XSS.",
          "",
          "```javascript",
          detail.code || "",
          "```",
        ].join("\n");
        copyTextSafely(prompt).then(() => showToast("Đã copy Prompt + mã nguồn để dán cho AI")).catch(() => showWarn("Không copy được clipboard"));
      };

      const leftFoot = document.createElement("div");
      leftFoot.className = "row-gap";
      let ackChk = null;
      if (m?.mode === "worker" && detail.hazards.length > 0) {
        const lbl = document.createElement("label");
        lbl.className = "inline-check";
        ackChk = document.createElement("input");
        ackChk.type = "checkbox";
        const sp = document.createElement("span");
        sp.textContent = "Tôi đã đọc code & đồng ý chạy Worker kèm cảnh báo trên";
        lbl.append(ackChk, sp);
        leftFoot.append(lbl);
      } else {
        const note = document.createElement("span");
        note.className = "muted";
        note.textContent = "Plugin chỉ chạy khi bạn bấm Duyệt (khóa theo SHA-256).";
        leftFoot.append(note);
      }

      const rightFoot = document.createElement("div");
      rightFoot.className = "row-gap";
      const delBtn = document.createElement("button");
      delBtn.type = "button";
      delBtn.className = "btn small warn";
      delBtn.append(makeIcon("fa-solid fa-trash"), document.createTextNode(" Xóa file"));
      delBtn.onclick = async () => {
        await ITP.deleteStagedPlugin(detail.fileName);
        pluginTabView = { kind: null, key: null, detail: null };
        await refreshPluginsWorkspace();
        showToast("Đã xóa khỏi plugins_staging");
      };

      const appBtn = document.createElement("button");
      appBtn.type = "button";
      appBtn.className = "btn small primary";
      appBtn.disabled = Boolean(detail.parseError || (m?.mode === "ui" && detail.hazards.length > 0));
      appBtn.append(makeIcon("fa-solid fa-shield-check"), document.createTextNode(" Duyệt & Cài đặt"));
      appBtn.onclick = async () => {
        try {
          const allowHazards = Boolean(ackChk?.checked);
          const plg = await ITP.approvePlugin(detail.fileName, detail.sha256, allowHazards);
          pluginTabView = { kind: "active", key: plg.id, detail: null };
          await refreshPluginsWorkspace();
          showToast(`Đã duyệt cài plugin '${plg.name}'`);
        } catch (err) {
          showWarn(err.message);
        }
      };

      rightFoot.append(delBtn, appBtn);
      footer.append(leftFoot, rightFoot);
      return;
    }

    if (kind === "active") {
      const plg = pluginListData.active.find((x) => x.id === key);
      if (!plg) {
        pluginTabView = { kind: null, key: null, detail: null };
        renderPluginDetail();
        return;
      }

      $("plgDetailIcon").className = plg.icon || "fa-solid fa-puzzle-piece";
      $("plgDetailTitle").textContent = plg.name;
      $("plgDetailModePill").textContent = plg.mode === "ui" ? "Type A · UI Tĩnh" : "Type B · Worker";
      $("plgDetailStatusPill").textContent = !plg.integrityOk ? "Lệch SHA-256!" : (plg.enabled ? "Đang bật" : "Đang tắt");
      $("plgDetailSub").textContent = `${plg.id} v${plg.version} · ${plg.description || ""}`;

      if (plg.mode === "ui" && plg.enabled && plg.integrityOk) {
        const openBtn = document.createElement("button");
        openBtn.type = "button";
        openBtn.className = "btn small primary";
        openBtn.append(makeIcon("fa-solid fa-up-right-from-square"), document.createTextNode(" Mở trong phòng đang chọn"));
        openBtn.onclick = () => openPluginPopup(plg);
        topActs.append(openBtn);
      } else if (plg.mode === "worker" && plg.enabled && plg.integrityOk) {
        const wBtn = document.createElement("button");
        wBtn.type = "button";
        wBtn.className = `btn small ${plg.workerRunning ? "warn" : "primary"}`;
        wBtn.textContent = plg.workerRunning ? "Dừng Worker" : "Chạy Worker (--permission)";
        wBtn.onclick = async () => {
          try {
            if (plg.workerRunning) await ITP.stopPluginWorker(plg.id);
            else await ITP.startPluginWorker(plg.id);
            await refreshPluginsWorkspace();
          } catch (err) { showWarn(err.message); }
        };
        topActs.append(wBtn);
      }

      const toggleBtn = document.createElement("button");
      toggleBtn.type = "button";
      toggleBtn.className = "btn small";
      toggleBtn.textContent = plg.enabled ? "Tạm tắt" : "Bật lại";
      toggleBtn.onclick = async () => {
        const nextEnabled = !plg.enabled;
        await ITP.togglePlugin(plg.id, nextEnabled);
        if (!nextEnabled) resetActivePluginFrame(plg.id);
        await refreshPluginsWorkspace();
      };
      topActs.append(toggleBtn);

      metaGrid.append(
        makeMetaCard("File đã duyệt", `plugins_active/${plg.fileName}`),
        makeMetaCard("Kênh được phép", plg.channels?.length ? plg.channels.join(", ") : "(Không có)"),
        makeMetaCard("Soft Prefs (kẹp trong Hard Policy)", plg.softPrefs ? JSON.stringify(plg.softPrefs) : "Mặc định hệ thống"),
        makeMetaCard("SHA-256 Pin", plg.sha256)
      );

      hazBox.className = `plg-hazard-box ${plg.integrityOk ? "safe" : "err"}`;
      hazBox.textContent = plg.integrityOk
        ? "Toàn vẹn SHA-256 hợp lệ — file khớp đúng phiên bản bạn đã duyệt."
        : "CẢNH BÁO: File trong plugins_active/ bị sửa ngoài ý muốn so với SHA-256 lúc duyệt! Plugin đã bị khóa.";

      // Populate P2P Offer targets
      const sel = $("plgShareTarget");
      sel.innerHTML = "";
      for (const p of (state.peers || []).filter((x) => x.online)) {
        const opt = document.createElement("option");
        opt.value = `1-1:${p.id}`;
        opt.textContent = `1-1 · ${peerName(p.id)} (Online)`;
        sel.append(opt);
      }
      for (const g of state.groups || []) {
        const opt = document.createElement("option");
        opt.value = `group:${g.id}`;
        opt.textContent = `Nhóm · #${g.name || g.id}`;
        sel.append(opt);
      }
      shareBar.classList.toggle("hidden", sel.options.length === 0);
      $("plgShareBtn").onclick = async () => {
        const raw = sel.value;
        if (!raw) return;
        const idx = raw.indexOf(":");
        const scope = raw.slice(0, idx);
        const target = raw.slice(idx + 1);
        try {
          await ITP.offerPlugin({ pluginId: plg.id, scope, target, note: `Chia sẻ plugin ${plg.name} v${plg.version}` });
          showToast(`Đã gửi lời mời plugin '${plg.name}' tới ${target}`);
        } catch (err) { showWarn(err.message); }
      };

      codeSec.classList.add("hidden");

      const leftFoot = document.createElement("span");
      leftFoot.className = "muted";
      leftFoot.textContent = `Duyệt lúc ${new Date(plg.approvedAt).toLocaleString("vi-VN")}`;
      const rmBtn = document.createElement("button");
      rmBtn.type = "button";
      rmBtn.className = "btn small warn";
      rmBtn.append(makeIcon("fa-solid fa-trash-can"), document.createTextNode(" Gỡ khỏi plugins_active"));
      rmBtn.onclick = async () => {
        await ITP.removePlugin(plg.id);
        resetActivePluginFrame(plg.id);
        pluginTabView = { kind: null, key: null, detail: null };
        await refreshPluginsWorkspace();
        showToast(`Đã gỡ plugin '${plg.name}'`);
      };
      footer.append(leftFoot, rmBtn);
      return;
    }

    if (kind === "catalog" && detail) {
      const c = detail;
      $("plgDetailIcon").className = c.icon || "fa-solid fa-puzzle-piece";
      $("plgDetailTitle").textContent = c.name || c.id;
      $("plgDetailModePill").textContent = c.mode === "ui" ? "Type A · UI Tĩnh" : "Type B · Worker";
      $("plgDetailStatusPill").textContent = c.adminTrusted ? "Admin đã ký SHA-256" : "Cộng đồng · Chưa Admin ký";
      $("plgDetailSub").textContent = `${c.id} v${c.version || "1.0.0"} · ${c.description || ""}`;

      metaGrid.append(
        makeMetaCard("Nguồn tin cậy", c.adminTrusted ? "Kho Đáng Tin (Admin ký vào directory.json)" : "Kho Người Khác / Cộng đồng P2P (chưa Admin ký)"),
        makeMetaCard("Bạn bè online đang có", c.providers?.length ? c.providers.join(", ") : "(Chưa có peer nào online giữ bản này)"),
        makeMetaCard("Trạng thái trên máy", c.localInstalled ? "Đã cài đặt & khớp SHA-256" : (c.localStagedFile ? `Đã tải vào Staging (${c.localStagedFile})` : "Chưa có trên máy")),
        makeMetaCard("SHA-256 Kỳ vọng", c.sha256 || "")
      );

      hazBox.className = `plg-hazard-box ${c.adminTrusted ? "safe" : "warn"}`;
      hazBox.textContent = c.adminTrusted
        ? "Plugin này khớp chữ ký SHA-256 do Admin phát hành trong danh bạ. Khi tải về sẽ kiểm tra lại SHA-256 + STATIC_HAZARDS trước khi chạy."
        : "Plugin này do thành viên LAN tự chia sẻ (chưa có chữ ký Admin). Với UI Tĩnh không cảnh báo có thể chạy thử ngay, hoặc kéo về Staging đọc mã nguồn trước.";

      shareBar.classList.add("hidden");
      codeSec.classList.add("hidden");

      const leftFoot = document.createElement("span");
      leftFoot.className = "muted";
      leftFoot.textContent = c.providers?.length ? `Sẵn sàng tải từ: ${c.providers[0]}` : "Cần 1 người bạn giữ bản này đang online để kéo về.";
      const rightFoot = document.createElement("div");
      rightFoot.className = "row-gap";

      if (c.providers?.length > 0 && !c.localInstalled) {
        const provider = c.providers[0];
        const stageBtn = document.createElement("button");
        stageBtn.type = "button";
        stageBtn.className = "btn small";
        stageBtn.append(makeIcon("fa-solid fa-magnifying-glass"), document.createTextNode(" Kéo về Staging soi mã"));
        stageBtn.onclick = async () => {
          try {
            const res = await ITP.quickInstallPlugin(provider, c.id, false, c.sha256 || null);
            await refreshPluginsWorkspace();
            if (res.staged) {
              pluginTabView = { kind: "staged", key: res.staged.fileName, detail: res.staged };
              renderPluginsWorkspace();
            }
          } catch (err) { showWarn(err.message); }
        };

        const runBtn = document.createElement("button");
        runBtn.type = "button";
        runBtn.className = "btn small primary";
        runBtn.append(makeIcon("fa-solid fa-bolt"), document.createTextNode(" Đem về & Cài chạy ngay"));
        runBtn.onclick = async () => {
          try {
            const res = await ITP.quickInstallPlugin(provider, c.id, true, c.sha256 || null);
            await refreshPluginsWorkspace();
            if (res.status === "installed") {
              pluginTabView = { kind: "active", key: res.plugin.id, detail: null };
              renderPluginsWorkspace();
              showToast(`Đã kiểm chứng & cài '${res.plugin.name}'!`);
            } else if (res.staged) {
              showWarn(res.reason || "Cần duyệt tay trong Staging");
              pluginTabView = { kind: "staged", key: res.staged.fileName, detail: res.staged };
              renderPluginsWorkspace();
            }
          } catch (err) { showWarn(err.message); }
        };
        rightFoot.append(stageBtn, runBtn);
      } else if (c.localInstalled) {
        const openBtn = document.createElement("button");
        openBtn.type = "button";
        openBtn.className = "btn small primary";
        openBtn.textContent = "Đã cài — Xem trong Đã Duyệt";
        openBtn.onclick = () => {
          pluginTabView = { kind: "active", key: c.id, detail: null };
          renderPluginsWorkspace();
        };
        rightFoot.append(openBtn);
      }
      footer.append(leftFoot, rightFoot);
    }
  }

  function renderCatalogTier(listEl, items, emptyText) {
    listEl.innerHTML = "";
    if (!items || items.length === 0) {
      const emp = document.createElement("div");
      emp.className = "muted";
      emp.style.padding = "6px 8px";
      emp.style.fontSize = "12px";
      emp.textContent = emptyText;
      listEl.append(emp);
      return;
    }
    for (const c of items) {
      const item = document.createElement("button");
      item.type = "button";
      const curKey = `${c.id}:${c.sha256}`;
      item.className = `room-item${pluginTabView.kind === "catalog" && pluginTabView.key === curKey ? " active" : ""}`;
      const dot = document.createElement("span");
      dot.className = `dot${c.localInstalled || c.providers?.length ? " online" : ""}`;
      const label = document.createElement("span");
      label.className = "room-name";
      label.textContent = c.name || c.id;
      const badge = document.createElement("span");
      badge.className = `pill ${c.adminTrusted ? "admin-ok" : "comm"}`;
      badge.textContent = c.localInstalled ? "Đã cài" : (c.providers?.length ? `Tải (${c.providers.length})` : "Offline");
      item.append(dot, label, badge);
      item.onclick = () => {
        pluginTabView = { kind: "catalog", key: curKey, detail: c };
        renderPluginsWorkspace();
      };
      listEl.append(item);
    }
  }

  function renderPluginsWorkspace() {
    const exRow = $("plgExamplesRow");
    exRow.innerHTML = "";
    const examples = pluginListData.examples || [];
    exRow.classList.toggle("hidden", examples.length === 0);
    for (const ex of examples) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "btn small";
      btn.append(makeIcon("fa-solid fa-flask"), document.createTextNode(` Nạp mẫu: ${ex.name}`));
      btn.onclick = async () => {
        try {
          const res = await ITP.importLocalPlugin({ srcPath: `examples/${ex.name}`, overwrite: true });
          await refreshPluginsWorkspace();
          pluginTabView = { kind: "staged", key: res.staged.fileName, detail: res.staged };
          renderPluginsWorkspace();
          showToast(`Đã nạp '${ex.name}' vào plugins_staging để kiểm duyệt`);
        } catch (err) { showWarn(err.message); }
      };
      exRow.append(btn);
    }

    const offers = pluginListData.pendingOffers || state.pendingPluginOffers || [];
    $("plgOffersSection").classList.toggle("hidden", offers.length === 0);
    const offersEl = $("plgOffersList");
    offersEl.innerHTML = "";
    for (const o of offers) {
      const card = document.createElement("div");
      card.className = "room-item";
      card.style.flexDirection = "column";
      card.style.alignItems = "stretch";
      card.style.gap = "6px";
      const top = document.createElement("div");
      top.className = "row-between";
      const name = document.createElement("strong");
      name.textContent = o.name;
      const sz = document.createElement("span");
      sz.className = "muted";
      sz.style.fontSize = "11px";
      sz.textContent = fmtBytes(o.size);
      top.append(name, sz);
      const sub = document.createElement("div");
      sub.className = "muted";
      sub.style.fontSize = "11px";
      sub.textContent = `Từ ${peerName(o.from)}${o.note ? ` · ${o.note}` : ""}`;
      const pullBtn = document.createElement("button");
      pullBtn.type = "button";
      pullBtn.className = "btn small primary";
      pullBtn.textContent = "Kéo vào Staging để soi mã";
      pullBtn.onclick = async () => {
        try {
          const res = await ITP.pullPlugin(o.from, o.offerId);
          await refreshPluginsWorkspace();
          pluginTabView = { kind: "staged", key: res.staged.fileName, detail: res.staged };
          renderPluginsWorkspace();
          showToast(`Đã kéo '${o.name}' về plugins_staging`);
        } catch (err) { showWarn(err.message); }
      };
      card.append(top, sub, pullBtn);
      offersEl.append(card);
    }

    renderCatalogTier(
      $("plgAdminTrustedList"),
      pluginCatalogData.adminTrusted || [],
      "(Admin chưa ký plugin nào trong danh bạ)"
    );
    renderCatalogTier(
      $("plgCommunityList"),
      pluginCatalogData.community || [],
      "(Chưa thấy bạn bè online chia sẻ plugin nào khác)"
    );

    const stagedEl = $("plgStagedList");
    stagedEl.innerHTML = "";
    if (pluginListData.staged.length === 0) {
      const emp = document.createElement("div");
      emp.className = "muted";
      emp.style.padding = "6px 8px";
      emp.style.fontSize = "12px";
      emp.textContent = "(Trống — chưa có file nào chờ duyệt)";
      stagedEl.append(emp);
    } else {
      for (const s of pluginListData.staged) {
        const item = document.createElement("button");
        item.type = "button";
        item.className = `room-item${pluginTabView.kind === "staged" && pluginTabView.key === s.fileName ? " active" : ""}`;
        const label = document.createElement("span");
        label.className = "room-name";
        label.textContent = s.manifest?.name || s.fileName;
        const badge = document.createElement("span");
        badge.className = `pill ${s.adminTrusted ? "admin-ok" : ""}`;
        badge.textContent = s.parseError ? "Lỗi" : (s.hazards.length ? `${s.hazards.length} cảnh báo` : (s.adminTrusted ? "Admin ký" : "Sạch"));
        item.append(label, badge);
        item.onclick = async () => {
          const detail = await ITP.inspectPlugin(s.fileName);
          pluginTabView = { kind: "staged", key: s.fileName, detail };
          renderPluginsWorkspace();
        };
        stagedEl.append(item);
      }
    }

    const activeEl = $("plgActiveList");
    activeEl.innerHTML = "";
    if (pluginListData.active.length === 0) {
      const emp = document.createElement("div");
      emp.className = "muted";
      emp.style.padding = "6px 8px";
      emp.style.fontSize = "12px";
      emp.textContent = "(Chưa có plugin nào được duyệt)";
      activeEl.append(emp);
    } else {
      for (const a of pluginListData.active) {
        const item = document.createElement("button");
        item.type = "button";
        item.className = `room-item${pluginTabView.kind === "active" && pluginTabView.key === a.id ? " active" : ""}`;
        const dot = document.createElement("span");
        dot.className = `dot${a.enabled && a.integrityOk ? " online" : ""}`;
        const label = document.createElement("span");
        label.className = "room-name";
        label.textContent = a.name;
        const badge = document.createElement("span");
        badge.className = `pill ${a.adminTrusted ? "admin-ok" : ""}`;
        badge.textContent = a.adminTrusted ? "Admin ký" : (a.mode === "ui" ? "UI" : (a.workerRunning ? "Worker:ON" : "Worker"));
        item.append(dot, label, badge);
        item.onclick = () => {
          pluginTabView = { kind: "active", key: a.id, detail: null };
          renderPluginsWorkspace();
        };
        activeEl.append(item);
      }
    }

    if (pluginListData.stagingDir) {
      $("plgDirHint").textContent = `Staging: ${pluginListData.stagingDir}`;
    }
    renderPluginDetail();
  }

  async function refreshPluginsWorkspace() {
    const [list, catalog] = await Promise.all([
      ITP.listPlugins(),
      ITP.getPluginNetworkCatalog().catch(() => ({ adminTrusted: [], community: [], allDiscoverable: [] })),
    ]);
    pluginListData = list;
    pluginCatalogData = catalog;
    renderPluginsWorkspace();
  }

  $("plgRefreshBtn").onclick = () => refreshPluginsWorkspace().catch((e) => showWarn(e.message));
  $("plgGuideBtn").onclick = () => openPluginGuide().catch((e) => showWarn(e.message));
  $("plgEmptyGuideBtn").onclick = () => openPluginGuide().catch((e) => showWarn(e.message));
  $("plgCopyCreatePromptBtn").onclick = async () => {
    try {
      if (!pluginGuideCache) pluginGuideCache = await svc.plugins.getGuide();
      await copyTextWithFallback(pluginGuideCache.aiPrompt || pluginGuideCache.markdown || "");
      showToast("Đã copy Prompt chuẩn — chỉ cần dán vào ChatGPT/Claude Web và thêm ý tưởng!");
    } catch (e) { showWarn(e.message); }
  };
  $("plgDownloadGuideBtn").onclick = async () => {
    try {
      if (!pluginGuideCache) pluginGuideCache = await svc.plugins.getGuide();
      const blob = new Blob([pluginGuideCache.markdown || ""], { type: "text/markdown;charset=utf-8" });
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = "HUONG-DAN-TAO-PLUGIN.md";
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 1500);
    } catch (e) { showWarn(e.message); }
  };
  $("plgImportBtn").onclick = () => $("plgFileInput").click();
  $("plgFileInput").onchange = async (e) => {
    const file = e.target.files?.[0];
    $("plgFileInput").value = "";
    if (!file) return;
    try {
      const code = await file.text();
      const res = await ITP.importLocalPlugin({ fileName: file.name, code, overwrite: true });
      await refreshPluginsWorkspace();
      pluginTabView = { kind: "staged", key: res.staged.fileName, detail: res.staged };
      renderPluginsWorkspace();
      showToast(`Đã nạp '${file.name}' vào plugins_staging để kiểm tra`);
    } catch (err) {
      showWarn(err.message);
    }
  };

  $("pluginMenuBtn").addEventListener("click", (e) => {
    e.stopPropagation();
    if ($("pluginMenuBtn").disabled) return;
    $("pluginPopover").classList.toggle("open");
  });
  document.addEventListener("click", (e) => {
    if (!$("pluginComposerWrap").contains(e.target)) {
      $("pluginPopover").classList.remove("open");
    }
  });
  $("closePluginPopupBtn").onclick = () => $("pluginPopupOverlay").classList.add("hidden");

  // Realtime Session Events (Tầng Services & Core Plugin Runner)
  svc.session.subscribe((next) => {
    state = next;
    activeRoom = next.activeRoom;
  });
  svc.session.on("state", () => {
    renderAll();
    if (currentMainTab === "plugins") refreshPluginsWorkspace().catch(() => {});
  });
  svc.session.on("plugin:offer", (offer) => {
    showToast(`${peerName(offer.from)} gửi lời mời plugin '${offer.name}' (xem trong Tab Plugin)`);
    if (currentMainTab === "plugins") refreshPluginsWorkspace().catch(() => {});
  });
  svc.session.on("plugin:staged", (meta) => {
    showToast(`Plugin '${meta.name}' đã vào plugins_staging để duyệt`);
    if (currentMainTab === "plugins") refreshPluginsWorkspace().catch(() => {});
  });
  svc.session.on("plugin:message", (msg) => {
    pluginRunner.forwardRx(msg);
    if (!msg.mine) {
      const plg = (state.plugins || []).find((p) => p.id === msg.pluginId);
      const plgName = plg?.name || msg.pluginId;
      if (msg.roomKey !== activeRoom) {
        updateTitle();
        renderSidebar();
        showToast(`${peerName(msg.from)} vừa gửi dữ liệu qua tiện ích '${plgName}'`);
      } else {
        $("pluginBadgeDot").classList.remove("hidden");
      }
    }
  });
  svc.session.on("chat:message", (msg) => {
    if (msg.roomKey !== activeRoom && !msg.mine) {
      updateTitle();
      renderSidebar();
    } else {
      renderMessages();
    }
  });
  svc.session.on("chat:update", (msg) => {
    if (msg.roomKey === activeRoom) renderMessages();
  });
  svc.session.on("chat:deleted", ({ roomKey, id }) => {
    if (editingMsgId === id) editingMsgId = null;
    if (roomKey === activeRoom) renderMessages();
  });
  svc.session.on("chat:expired", () => {
    if (activeRoom) renderMessages();
  });
  svc.session.on("chat:cleared", () => {
    renderAll();
  });
  svc.session.on("file:progress", () => {
    if (activeRoom) renderMessages();
  });
  svc.session.on("warn", ({ message }) => showWarn(message));

  svc.session.start().then(() => renderAll()).catch((e) => showWarn(ITP.formatError(e)));
