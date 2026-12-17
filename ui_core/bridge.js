/**
 * Core HTTP + SSE Bridge SDK (window.ITP & window.ITPCore)
 * Nằm ở tầng Core (/core/bridge.js) — dùng chung cho mọi FE (ui/, ui_alt/, plugin-window.html).
 */
(function () {
  const hash = new URLSearchParams(location.hash.replace(/^#/, ""));
  const query = new URLSearchParams(location.search);
  const token = hash.get("token") || sessionStorage.getItem("itp_ui_token") || "";
  const uiMode = query.get("mode") || sessionStorage.getItem("itp_ui_mode") || "tab";
  sessionStorage.setItem("itp_ui_mode", uiMode);
  if (token) {
    sessionStorage.setItem("itp_ui_token", token);
    if (location.hash) history.replaceState(null, "", location.pathname + location.search);
  }

  const Errors = window.ITPCoreErrors;

  async function api(method, url, body) {
    const res = await fetch(url, {
      method,
      headers: {
        "Content-Type": "application/json",
        "X-ITP-Token": token,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const msg = data.error || `HTTP ${res.status}`;
      const code = data.code || (res.status === 423 ? "E_LOCKED" : "E_UI_ERR");
      if (Errors?.ItpCoreClientError) {
        throw new Errors.ItpCoreClientError(msg, code, res.status);
      }
      const err = new Error(msg);
      err.code = code;
      err.status = res.status;
      throw err;
    }
    return data;
  }

  let es = null;
  const listeners = new Map();
  function emit(name, payload) {
    const set = listeners.get(name);
    if (set) {
      for (const fn of set) {
        try { fn(payload); } catch {}
      }
    }
  }

  const ITP = {
    uiMode,
    getToken: () => token,
    hasToken: () => Boolean(token),
    formatError: (err) => (Errors ? Errors.formatError(err) : String(err?.message || err || "")),
    switchMode: (mode) => api("POST", "/api/ui/switch", { mode }),
    getUiProfile: () => api("GET", "/api/ui/profile"),
    switchFe: (profile) => api("POST", "/api/ui/switch-fe", { profile }),
    disconnectEvents: () => { if (es) { es.close(); es = null; } },
    getState: () => api("GET", "/api/state"),
    enroll: (inviteCode, displayName, pin) => api("POST", "/api/enroll", { inviteCode, displayName, pin }),
    unlock: (pin, connPass) => api("POST", "/api/unlock", { pin, connPass }),
    lock: () => api("POST", "/api/lock", {}),
    getMetrics: () => api("GET", "/api/metrics"),
    selfDestruct: (level, keepSavedNotebook = true, exitProcess = false) =>
      api("POST", "/api/self-destruct", { level, keepSavedNotebook, exitProcess }),
    connect: (id, addr) => api("POST", "/api/connect", { id, addr }),
    sync: () => api("POST", "/api/sync", {}),
    trust: (id) => api("POST", "/api/trust", { id }),
    setLabel: (id, label) => api("POST", "/api/label", { id, label }),
    sendChat: (scope, target, text) => api("POST", "/api/chat", { scope, target, text }),
    editMessage: (roomKey, id, text, ts) => api("POST", "/api/chat/edit", ts !== undefined ? { roomKey, id, text, ts } : { roomKey, id, text }),
    deleteMessage: (roomKey, id) => api("POST", "/api/chat/delete", { roomKey, id }),
    clearRoomChat: (roomKey) => api("POST", "/api/chat/clear-room", { roomKey }),
    clearChat: (clearFiles = false) => api("POST", "/api/chat/clear", { clearFiles }),
    setTtl: (ttlMs) => api("POST", "/api/chat/ttl", { ttlMs }),
    pickFile: () => api("POST", "/api/file/pick", {}),
    offerFile: (scope, target, filePath, note = "") => api("POST", "/api/file/offer", { scope, target, filePath, note }),
    pullFile: (from, offerId, saveAs, roomKey) => api("POST", "/api/file/pull", { from, offerId, saveAs, roomKey }),
    revealFile: (filePath) => api("POST", "/api/file/reveal", { path: filePath }),
    listDownloads: () => api("GET", "/api/downloads/list"),
    deleteDownload: (name) => api("POST", "/api/downloads/delete", { name }),
    clearDownloads: () => api("POST", "/api/downloads/clear", {}),
    getShelvesOverview: () => api("GET", "/api/shelves/overview"),
    getShelfEntries: (shelfType, shelfId, subpath = "") =>
      api("GET", `/api/shelves/entries?shelfType=${encodeURIComponent(shelfType)}&shelfId=${encodeURIComponent(shelfId)}&subpath=${encodeURIComponent(subpath)}`),
    getRemoteShelvesOverview: (peerId) => api("GET", `/api/shelves/remote-overview?peerId=${encodeURIComponent(peerId)}`),
    getRemoteShelfEntries: (peerId, shelfType, shelfId, subpath = "") =>
      api("GET", `/api/shelves/remote-entries?peerId=${encodeURIComponent(peerId)}&shelfType=${encodeURIComponent(shelfType)}&shelfId=${encodeURIComponent(shelfId)}&subpath=${encodeURIComponent(subpath)}`),
    mkdirShelf: (shelfType, shelfId, subpath, name) => api("POST", "/api/shelves/mkdir", { shelfType, shelfId, subpath, name }),
    renameShelfEntry: (shelfType, shelfId, relPath, newName) => api("POST", "/api/shelves/rename", { shelfType, shelfId, relPath, newName }),
    deleteShelfEntry: (shelfType, shelfId, relPath) => api("POST", "/api/shelves/delete", { shelfType, shelfId, relPath }),
    importFileToShelf: (shelfType, shelfId, subpath, filePath) => api("POST", "/api/shelves/import-file", { shelfType, shelfId, subpath, filePath }),
    setShelfRule: (rule) => api("POST", "/api/shelves/rule", rule),
    saveShelvesConfig: (cfg) => api("POST", "/api/shelves/config", cfg),
    revealShelfFile: (shelfType, shelfId, relPath) => api("POST", "/api/shelves/reveal", { shelfType, shelfId, relPath }),
    pullRemoteShelfFile: (peerId, shelfType, shelfId, relPath, saveAs) =>
      api("POST", "/api/shelves/remote-pull", { peerId, shelfType, shelfId, relPath, saveAs }),
    async uploadFileToShelf(shelfType, shelfId, subpath, file) {
      const url = `/api/shelves/upload?shelfType=${encodeURIComponent(shelfType)}&shelfId=${encodeURIComponent(shelfId)}&subpath=${encodeURIComponent(subpath)}&name=${encodeURIComponent(file.name)}`;
      const res = await fetch(url, {
        method: "POST",
        headers: { "X-ITP-Token": token },
        body: file,
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        const msg = data.error || `HTTP ${res.status}`;
        const code = data.code || "E_FILE_POLICY";
        if (Errors?.ItpCoreClientError) throw new Errors.ItpCoreClientError(msg, code, res.status);
        throw new Error(msg);
      }
      return data;
    },
    getPersonal: () => api("GET", "/api/personal/me"),
    savePersonal: (patch) => api("POST", "/api/personal/me", patch),
    clearPersonal: (scope = "all") => api("POST", "/api/personal/clear", { scope }),
    getPeerPersonal: (id) => api("GET", `/api/personal/peer?id=${encodeURIComponent(id)}`),
    assetUrl: (name) => (name ? `/api/personal/assets/${encodeURIComponent(name)}?token=${encodeURIComponent(token)}` : ""),
    getJournalStatus: () => api("GET", "/api/journal/status"),
    toggleJournal: (enabled) => api("POST", "/api/journal/toggle", { enabled }),
    getJournalPages: (roomKey) => api("GET", `/api/journal/pages?roomKey=${encodeURIComponent(roomKey)}`),
    readJournalPage: (roomKey, page) => api("GET", `/api/journal/page?roomKey=${encodeURIComponent(roomKey)}&page=${encodeURIComponent(page)}`),
    editJournalRecord: (roomKey, uid, text, ts) => api("POST", "/api/journal/edit", { roomKey, uid, text, ts }),
    deleteJournalPage: (roomKey, page) => api("POST", "/api/journal/delete-page", { roomKey, page }),
    deleteJournalRecord: (roomKey, uid) => api("POST", "/api/journal/delete-record", { roomKey, uid }),
    dedupJournal: (roomKey) => api("POST", "/api/journal/dedup", roomKey ? { roomKey } : {}),
    clearJournal: (roomKey) => api("POST", "/api/journal/clear", roomKey ? { roomKey } : {}),
    listPlugins: () => api("GET", "/api/plugins/list"),
    getPluginGuide: () => api("GET", "/api/plugins/guide"),
    getPluginNetworkCatalog: () => api("GET", "/api/plugins/network-catalog"),
    inspectPlugin: (fileName) => api("GET", `/api/plugins/inspect?fileName=${encodeURIComponent(fileName)}`),
    importLocalPlugin: (payload) => api("POST", "/api/plugins/import-local", payload),
    deleteStagedPlugin: (fileName) => api("POST", "/api/plugins/delete-staged", { fileName }),
    pullPlugin: (fromPeerId, offerId) => api("POST", "/api/plugins/pull", { fromPeerId, offerId }),
    quickInstallPlugin: (fromPeerId, pluginId, quickRun = true, expectedSha256 = null) =>
      api("POST", "/api/plugins/quick-install", { fromPeerId, pluginId, quickRun, expectedSha256 }),
    offerPlugin: (payload) => api("POST", "/api/plugins/offer", payload),
    approvePlugin: (fileName, sha256, allowHazards = false) =>
      api("POST", "/api/plugins/approve", { fileName, sha256, allowHazards }),
    togglePlugin: (id, enabled) => api("POST", "/api/plugins/toggle", { id, enabled }),
    startPluginWorker: (id) => api("POST", "/api/plugins/start", { id }),
    stopPluginWorker: (id) => api("POST", "/api/plugins/stop", { id }),
    removePlugin: (id) => api("POST", "/api/plugins/remove", { id }),
    sendPluginMsg: (pluginId, scope, target, channel, payload, card = null) =>
      api("POST", "/api/plugins/send", { pluginId, scope, target, channel, payload, card }),
    updatePluginCard: (pluginId, scope, target, card) =>
      api("POST", "/api/plugins/card-update", { pluginId, scope, target, card }),
    on(event, fn) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event).add(fn);
      return () => listeners.get(event).delete(fn);
    },
    connectEvents() {
      if (es) es.close();
      es = new EventSource(`/api/events?token=${encodeURIComponent(token)}`);
      for (const ev of ["state", "chat:message", "chat:update", "chat:deleted", "chat:expired", "chat:cleared", "file:progress", "plugin:message", "plugin:offer", "plugin:staged", "warn"]) {
        es.addEventListener(ev, (e) => {
          try { emit(ev, JSON.parse(e.data)); } catch {}
        });
      }
      es.onerror = () => emit("disconnected", {});
      return es;
    },
  };

  window.ITP = ITP;
  window.ITPCore = { api, Errors, ITP };
})();
