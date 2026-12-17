import { createEmitter, createStore } from "./store.js";

const DEFAULT_SNAPSHOT = {
  locked: true,
  needsEnroll: false,
  screenLocked: false,
  uiProfile: "default",
  hasAltUi: false,
  customUiOverride: false,
  ttlMs: 0,
  me: null,
  peers: [],
  groups: [],
  hidden: [],
  rooms: {},
  disk: null,
  notice: null,
  journalEnabled: false,
  personal: null,
  plugins: [],
  stagedPluginCount: 0,
  trustedPlugins: [],
  pendingPluginOffers: [],
  pluginFrameKey: null,
  pluginFeed: [],
};

/**
 * Trung tâm quản lý phiên, SSE và state RAM cho mọi FE.
 * FE chỉ cần subscribe và gọi action — không giữ logic SSE hay tính unread thủ công.
 */
export function createAppSessionService({ itp }) {
  const emitter = createEmitter();
  const store = createStore({
    ...DEFAULT_SNAPSHOT,
    activeRoom: null,
    unread: {},
    fileOfferBadges: {},
    pluginAlertRooms: {},
    progressMap: {},
    connectedSse: false,
  });

  let started = false;
  const unsubs = [];

  function applyCoreSnapshot(snap) {
    if (!snap || typeof snap !== "object") return store.getState();
    return store.setState((cur) => {
      const nextRooms = snap.rooms || {};
      let activeRoom = cur.activeRoom;
      if (snap.locked || snap.screenLocked) {
        // Giữ activeRoom hoặc cho phép khôi phục khi mở lại
      } else if (activeRoom) {
        if (activeRoom.startsWith("dm:")) {
          const id = activeRoom.slice(3);
          const stillExists = (snap.peers || []).some((p) => p.id === id);
          if (!stillExists) activeRoom = null;
        } else if (activeRoom.startsWith("grp:")) {
          const gid = activeRoom.slice(4);
          const stillExists = (snap.groups || []).some((g) => g.id === gid);
          if (!stillExists) activeRoom = null;
        }
      }
      return {
        ...cur,
        ...snap,
        rooms: nextRooms,
        activeRoom,
        connectedSse: true,
      };
    });
  }

  function totalUnread() {
    const u = store.getState().unread || {};
    let total = 0;
    for (const v of Object.values(u)) total += Number(v) || 0;
    return total;
  }

  function selectRoom(roomKey) {
    store.setState((cur) => {
      const unread = { ...cur.unread };
      const fileOfferBadges = { ...cur.fileOfferBadges };
      const pluginAlertRooms = { ...cur.pluginAlertRooms };
      delete unread[roomKey];
      delete fileOfferBadges[roomKey];
      delete pluginAlertRooms[roomKey];
      return { ...cur, activeRoom: roomKey, unread, fileOfferBadges, pluginAlertRooms };
    });
    emitter.emit("room:selected", roomKey);
  }

  function formatMemberName(id, stOverride = null) {
    const st = stOverride || store.getState();
    const raw = String(id || "").trim();
    if (!raw) return "";
    if (st.me?.id === raw) return st.me.displayName || raw;
    const p = (st.peers || []).find((x) => x.id === raw) || (st.hidden || []).find((x) => x.id === raw);
    if (p?.displayName) return p.displayName;
    const m = /^slot-(\d+)$/i.exec(raw);
    return m ? `unknown${Number(m[1])}` : raw;
  }

  function replaceSlotTokens(text, stOverride = null) {
    const s = String(text || "");
    if (!s) return "";
    return s.replace(/\bslot-\d+\b/gi, (tok) => formatMemberName(tok, stOverride));
  }

  function resolvePluginCardDisplay(card) {
    const st = store.getState();
    if (!card || typeof card !== "object") {
      return { tone: "info", outcomeLabel: "", bodyText: "", resultText: "" };
    }
    const myId = st.me?.id || "";
    const winners = Array.isArray(card.winnerIds) ? card.winnerIds : [];
    const losers = Array.isArray(card.loserIds) ? card.loserIds : [];

    let tone = "info";
    let outcomeLabel = "";
    if (card.isDraw || card.tone === "draw") {
      tone = "draw";
      outcomeLabel = "Hòa";
    } else if (winners.length > 0) {
      if (winners.includes(myId)) {
        tone = "win";
        outcomeLabel = "Bạn thắng";
      } else if (losers.includes(myId) || myId) {
        tone = "lose";
        outcomeLabel = "Bạn thua";
      } else {
        tone = "info";
      }
    } else if (card.tone === "win") {
      tone = "win";
      outcomeLabel = "Thắng / Tốt";
    } else if (card.tone === "lose") {
      tone = "lose";
      outcomeLabel = "Thua / Báo động";
    } else if (card.tone === "warn") {
      tone = "warn";
      outcomeLabel = "Cảnh báo";
    }

    const bodyText = replaceSlotTokens(card.body || "", st);
    let resultText = "";
    if (Array.isArray(card.entries) && card.entries.length > 0) {
      const movesTxt = card.entries
        .map((e) => `${formatMemberName(e.id, st)}${e.moveLabel ? `: ${e.moveLabel}` : ""}`)
        .join(" · ");
      if (card.isDraw) {
        resultText = `Kết quả: HÒA! (${movesTxt})`;
      } else if (winners.length > 0) {
        const winNames = winners.map((id) => formatMemberName(id, st)).join(", ");
        resultText = `Thắng: ${winNames} · ${movesTxt}`;
      } else {
        resultText = movesTxt;
      }
    } else {
      resultText = replaceSlotTokens(card.resultText || card.body || "Đã hoàn tất.", st);
    }

    return { tone, outcomeLabel, bodyText, resultText };
  }

  function buildPluginContextForRoom(roomKey) {
    const st = store.getState();
    if (!st.me || !roomKey) return null;
    const memberNames = { [st.me.id]: st.me.displayName || formatMemberName(st.me.id, st) };
    if (roomKey.startsWith("grp:")) {
      const gid = roomKey.slice(4);
      const grp = (st.groups || []).find((g) => g.id === gid);
      const allMembers = grp?.memberIds || [];
      for (const m of allMembers) memberNames[m] = formatMemberName(m, st);
      const onlineMembers = allMembers.filter(
        (m) => m === st.me.id || Boolean((st.peers || []).find((p) => p.id === m && p.online))
      );
      return {
        me: st.me.id,
        myName: memberNames[st.me.id],
        roomKey,
        scope: "group",
        target: gid,
        targetLabel: `#${grp?.name || gid}`,
        targetName: `#${grp?.name || gid}`,
        peerOnline: true,
        onlineMembers,
        allMembers,
        memberNames,
      };
    }
    const pid = roomKey.slice(3);
    const peer = (st.peers || []).find((p) => p.id === pid);
    memberNames[pid] = peer?.displayName || formatMemberName(pid, st);
    return {
      me: st.me.id,
      myName: memberNames[st.me.id],
      roomKey,
      scope: "1-1",
      target: pid,
      targetLabel: memberNames[pid],
      targetName: memberNames[pid],
      peerOnline: Boolean(peer?.online),
      onlineMembers: peer?.online ? [st.me.id, pid] : [st.me.id],
      allMembers: [st.me.id, pid],
      memberNames,
    };
  }

  function getActiveRoomInfo() {
    const st = store.getState();
    const rk = st.activeRoom;
    if (!rk) return null;
    if (rk.startsWith("dm:")) {
      const id = rk.slice(3);
      const peer = (st.peers || []).find((p) => p.id === id) || null;
      return { roomKey: rk, scope: "1-1", target: id, peer, group: null, canSend: Boolean(peer?.online) };
    }
    if (rk.startsWith("grp:")) {
      const gid = rk.slice(4);
      const group = (st.groups || []).find((g) => g.id === gid) || null;
      return { roomKey: rk, scope: "group", target: gid, peer: null, group, canSend: Boolean(group) };
    }
    return null;
  }

  function start() {
    if (started) return;
    started = true;

    unsubs.push(itp.on("state", (snap) => {
      applyCoreSnapshot(snap);
      emitter.emit("state", store.getState());
    }));

    unsubs.push(itp.on("chat:message", (msg) => {
      store.setState((cur) => {
        const list = [...(cur.rooms[msg.roomKey] || []), msg];
        const rooms = { ...cur.rooms, [msg.roomKey]: list };
        const unread = { ...cur.unread };
        const fileOfferBadges = { ...cur.fileOfferBadges };
        if (msg.roomKey !== cur.activeRoom && !msg.mine) {
          unread[msg.roomKey] = (unread[msg.roomKey] || 0) + 1;
          if (msg.kind === "file") fileOfferBadges[msg.roomKey] = true;
        }
        return { ...cur, rooms, unread, fileOfferBadges };
      });
      emitter.emit("chat:message", msg);
    }));

    unsubs.push(itp.on("chat:update", (msg) => {
      store.setState((cur) => {
        const list = cur.rooms[msg.roomKey];
        if (!list) return cur;
        const idx = list.findIndex((m) => m.id === msg.id);
        const nextList = [...list];
        if (idx >= 0) nextList[idx] = msg;
        else nextList.push(msg);
        return { ...cur, rooms: { ...cur.rooms, [msg.roomKey]: nextList } };
      });
      emitter.emit("chat:update", msg);
    }));

    unsubs.push(itp.on("chat:deleted", ({ roomKey, id }) => {
      store.setState((cur) => {
        const list = cur.rooms[roomKey];
        if (!list) return cur;
        return { ...cur, rooms: { ...cur.rooms, [roomKey]: list.filter((m) => m.id !== id) } };
      });
      emitter.emit("chat:deleted", { roomKey, id });
    }));

    unsubs.push(itp.on("chat:expired", (removed) => {
      store.setState((cur) => {
        const rooms = { ...cur.rooms };
        for (const r of removed || []) {
          if (rooms[r.roomKey]) rooms[r.roomKey] = rooms[r.roomKey].filter((m) => m.id !== r.id);
        }
        return { ...cur, rooms };
      });
      emitter.emit("chat:expired", removed);
    }));

    unsubs.push(itp.on("chat:cleared", (info) => {
      store.setState((cur) => {
        if (info?.roomKey) {
          const rooms = { ...cur.rooms };
          delete rooms[info.roomKey];
          return {
            ...cur,
            rooms,
            pluginFeed: (cur.pluginFeed || []).filter((m) => m.roomKey !== info.roomKey),
          };
        }
        return {
          ...cur,
          rooms: {},
          pluginFeed: [],
          unread: {},
          fileOfferBadges: {},
          pluginAlertRooms: {},
          ...(info?.disk ? { disk: info.disk } : {}),
        };
      });
      emitter.emit("chat:cleared", info);
    }));

    unsubs.push(itp.on("file:progress", (p) => {
      store.setState((cur) => ({
        ...cur,
        progressMap: { ...cur.progressMap, [`${p.from}:${p.name}`]: p },
      }));
      emitter.emit("file:progress", p);
    }));

    unsubs.push(itp.on("plugin:message", (msg) => {
      store.setState((cur) => {
        const feed = [...(cur.pluginFeed || [])];
        if (!feed.some((x) => x.id === msg.id)) {
          feed.push(msg);
          if (feed.length > 200) feed.shift();
        }
        const unread = { ...cur.unread };
        const pluginAlertRooms = { ...cur.pluginAlertRooms };
        if (!msg.mine) {
          pluginAlertRooms[msg.roomKey] = true;
          if (msg.roomKey !== cur.activeRoom) {
            unread[msg.roomKey] = (unread[msg.roomKey] || 0) + 1;
          }
        }
        return { ...cur, pluginFeed: feed, unread, pluginAlertRooms };
      });
      emitter.emit("plugin:message", msg);
    }));

    unsubs.push(itp.on("plugin:offer", (offer) => emitter.emit("plugin:offer", offer)));
    unsubs.push(itp.on("plugin:staged", (meta) => emitter.emit("plugin:staged", meta)));
    unsubs.push(itp.on("warn", (w) => emitter.emit("warn", w)));
    unsubs.push(itp.on("disconnected", () => {
      store.setState({ connectedSse: false });
      emitter.emit("disconnected", {});
    }));

    itp.connectEvents();
    return itp.getState().then(applyCoreSnapshot);
  }

  function stop() {
    for (const u of unsubs.splice(0)) u();
    itp.disconnectEvents?.();
    started = false;
  }

  return {
    store,
    on: emitter.on,
    start,
    stop,
    refreshState: () => itp.getState().then(applyCoreSnapshot),
    getState: store.getState,
    subscribe: store.subscribe,
    totalUnread,
    selectRoom,
    getActiveRoomInfo,
    buildPluginContextForRoom,
    formatMemberName,
    resolvePluginCardDisplay,
    unlock: async (pin, connPass) => {
      const res = await itp.unlock(pin, connPass);
      if (res?.state) applyCoreSnapshot(res.state);
      return res;
    },
    enroll: async (inviteCode, displayName, pin) => {
      const res = await itp.enroll(inviteCode, displayName, pin);
      if (res?.state) applyCoreSnapshot(res.state);
      return res;
    },
    getMetrics: () => itp.getMetrics(),
    selfDestruct: (level, keepSavedNotebook, exitProcess) => itp.selfDestruct(level, keepSavedNotebook, exitProcess),
    lock: () => itp.lock(),
    setTtl: (ttlMs) => itp.setTtl(Number(ttlMs)),
    switchMode: (mode) => itp.switchMode(mode),
    switchFe: (profile) => itp.switchFe(profile),
    getUiProfile: () => itp.getUiProfile(),
  };
}
