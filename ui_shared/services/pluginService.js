/**
 * Plugin Service: Catalog 3 tầng, Staging/Inspect/Approve, Worker lifecycle, Quick-install & AI Audit Prompt.
 */
export function createPluginService({ itp, session }) {
  return {
    list: () => itp.listPlugins(),
    getGuide: () => itp.getPluginGuide(),
    getCatalog: () => itp.getPluginNetworkCatalog().catch(() => ({ adminTrusted: [], community: [], allDiscoverable: [] })),
    async fetchWorkspaceData() {
      const [list, catalog] = await Promise.all([
        itp.listPlugins(),
        itp.getPluginNetworkCatalog().catch(() => ({ adminTrusted: [], community: [], allDiscoverable: [] })),
      ]);
      return { list, catalog };
    },
    inspect: (fileName) => itp.inspectPlugin(fileName),
    importLocal: (payload) => itp.importLocalPlugin(payload),
    deleteStaged: (fileName) => itp.deleteStagedPlugin(fileName),
    pull: (fromPeerId, offerId) => itp.pullPlugin(fromPeerId, offerId),
    quickInstall: (fromPeerId, pluginId, quickRun = true, expectedSha256 = null) =>
      itp.quickInstallPlugin(fromPeerId, pluginId, quickRun, expectedSha256),
    offer: (payload) => itp.offerPlugin(payload),
    approve: (fileName, sha256, allowHazards = false) => itp.approvePlugin(fileName, sha256, allowHazards),
    toggle: (id, enabled) => itp.togglePlugin(id, enabled),
    startWorker: (id) => itp.startPluginWorker(id),
    stopWorker: (id) => itp.stopPluginWorker(id),
    remove: (id) => itp.removePlugin(id),
    send: (pluginId, scope, target, channel, payload, card = null) =>
      itp.sendPluginMsg(pluginId, scope, target, channel, payload, card),
    updateCard: (pluginId, scope, target, card) => itp.updatePluginCard(pluginId, scope, target, card),
    getHistory(pluginId) {
      return (session.getState().pluginFeed || []).filter((m) => m.pluginId === pluginId);
    },
    findMatchingActive(pluginMeta) {
      if (!pluginMeta?.id) return null;
      return (session.getState().plugins || []).find(
        (p) => p.id === pluginMeta.id && p.enabled && p.integrityOk && (!pluginMeta.sha256 || p.sha256 === pluginMeta.sha256)
      ) || null;
    },
    buildAiAuditPrompt(detail) {
      return [
        "Hãy kiểm tra bảo mật mã nguồn plugin ITP dưới đây trước khi tôi duyệt cài.",
        `File: ${detail.fileName} | SHA-256: ${detail.sha256}`,
        `Static Hazards: ${(detail.hazards || []).map((h) => h.id).join(", ") || "Không có"}`,
        "",
        "Tìm: (1) rò rỉ dữ liệu ra ngoài LAN, (2) truy cập file nhạy cảm ngoài scope, (3) mã độc ẩn / XSS.",
        "",
        "```javascript",
        detail.code || "",
        "```",
      ].join("\n");
    },
  };
}
