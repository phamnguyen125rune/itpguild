(function () {
  const qs = new URLSearchParams(location.search);
  const pluginId = String(qs.get("id") || "").trim();
  let activeRoom = String(qs.get("roomKey") || "").trim();
  const initialFrameKey = String(qs.get("frameKey") || "").trim();

  const titleEl = document.getElementById("winPluginTitle");
  const roomSel = document.getElementById("winRoomSelect");
  const warnEl = document.getElementById("winWarnBar");
  const frameEl = document.getElementById("winSandboxFrame");

  let appState = null;

  function showWarn(msg) {
    warnEl.textContent = msg;
    warnEl.classList.remove("hidden");
    clearTimeout(showWarn._t);
    showWarn._t = setTimeout(() => warnEl.classList.add("hidden"), 4500);
  }

  function buildContextForRoom(roomKey) {
    if (!appState?.me || !roomKey) return null;
    if (roomKey.startsWith("grp:")) {
      const gid = roomKey.slice(4);
      const grp = (appState.groups || []).find((g) => g.id === gid);
      const allMembers = grp?.memberIds || [];
      const onlineMembers = allMembers.filter((m) => m === appState.me.id || Boolean((appState.peers || []).find((p) => p.id === m && p.online)));
      return {
        me: appState.me.id,
        roomKey,
        scope: "group",
        target: gid,
        targetLabel: `#${grp?.name || gid}`,
        peerOnline: true,
        onlineMembers,
        allMembers,
      };
    }
    const pid = roomKey.slice(3);
    const peer = (appState.peers || []).find((p) => p.id === pid);
    return {
      me: appState.me.id,
      roomKey,
      scope: "1-1",
      target: pid,
      targetLabel: pid,
      peerOnline: Boolean(peer?.online),
      onlineMembers: peer?.online ? [appState.me.id, pid] : [appState.me.id],
      allMembers: [appState.me.id, pid],
    };
  }

  const runner = window.ITPPluginRunner.createPluginRunner({
    itp: window.ITP,
    getFrameEl: () => frameEl,
    getContext: () => buildContextForRoom(activeRoom),
    getContextForRoom: (rk) => buildContextForRoom(rk),
    getHistory: (pid) => (appState?.pluginFeed || []).filter((m) => m.pluginId === pid),
    onWarn: showWarn,
  });

  function syncRoomOptions() {
    if (!appState || appState.locked || appState.screenLocked) return;
    const opts = [];
    for (const p of appState.peers || []) {
      opts.push({ value: `dm:${p.id}`, label: `1-1: ${p.id}${p.online ? " (Online)" : " (Offline)"}` });
    }
    for (const g of appState.groups || []) {
      opts.push({ value: `grp:${g.id}`, label: `Nhóm #${g.name || g.id}` });
    }
    if (!activeRoom && opts.length > 0) activeRoom = opts[0].value;
    roomSel.innerHTML = "";
    for (const o of opts) {
      const el = document.createElement("option");
      el.value = o.value;
      el.textContent = o.label;
      if (o.value === activeRoom) el.selected = true;
      roomSel.append(el);
    }
  }

  function applyState(next) {
    appState = next;
    if (!next || next.locked || next.screenLocked) {
      showWarn("Phiên ITP đang khóa — vui lòng mở khóa ở cửa sổ chính.");
      return;
    }
    syncRoomOptions();
    const plg = (next.plugins || []).find((p) => p.id === pluginId && p.enabled && p.integrityOk && p.mode === "ui");
    if (!plg) {
      showWarn(`Không thấy plugin UI '${pluginId}' đang bật.`);
      return;
    }
    titleEl.textContent = plg.name;
    document.title = `${plg.name} · ITP Plugin`;
    runner.mount(plg, next.pluginFrameKey || initialFrameKey);
    runner.syncContext();
  }

  roomSel.addEventListener("change", () => {
    activeRoom = roomSel.value;
    runner.syncContext();
  });

  window.ITP.on("state", applyState);
  window.ITP.on("plugin:message", (msg) => {
    if (!appState) return;
    appState.pluginFeed ??= [];
    if (!appState.pluginFeed.some((x) => x.id === msg.id)) {
      appState.pluginFeed.push(msg);
      if (appState.pluginFeed.length > 200) appState.pluginFeed.shift();
    }
    runner.forwardRx(msg);
  });

  window.ITP.getState().then(applyState).catch((e) => showWarn(window.ITP.formatError(e)));
  window.ITP.connectEvents();
})();
