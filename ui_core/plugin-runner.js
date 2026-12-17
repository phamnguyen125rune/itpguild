/**
 * Core Plugin Runner (window.ITPPluginRunner)
 * Điều phối Sandbox Iframe (/plugin-frame.html) & Cửa sổ Plugin Độc Lập (/core/plugin-window.html).
 * Nằm cố định ở tầng Core để mọi FE (ui/, ui_alt/) dùng chung không bị gãy luồng plugin khi sửa giao diện.
 */
(function () {
  function createPluginRunner({ itp, getFrameEl, getContext, getContextForRoom, getHistory, onReady, onWarn } = {}) {
    let activePluginId = null;
    let frameReady = false;
    let pendingCardActions = [];

    function frameEl() {
      return typeof getFrameEl === "function" ? getFrameEl() : null;
    }

    function postToFrame(msgObj) {
      const f = frameEl();
      if (f?.contentWindow && frameReady) {
        f.contentWindow.postMessage(msgObj, "*");
      }
    }

    function mount(plugin, frameKey) {
      const f = frameEl();
      if (!f || !plugin) return false;
      const nextKey = `${plugin.id}:${plugin.sha256 || ""}:${frameKey || ""}`;
      if (f.dataset.loadedKey !== nextKey) {
        activePluginId = plugin.id;
        frameReady = false;
        f.dataset.loadedKey = nextKey;
        f.src = `/plugin-frame.html?id=${encodeURIComponent(plugin.id)}&frameKey=${encodeURIComponent(frameKey || "")}`;
        return true;
      }
      activePluginId = plugin.id;
      syncContext();
      return false;
    }

    function syncContext(ctxOverride = null, histOverride = null) {
      if (!activePluginId || !frameReady) return;
      postToFrame({
        source: "itp-host",
        type: "context",
        context: ctxOverride || getContext?.() || null,
        history: histOverride || getHistory?.(activePluginId) || [],
      });
    }

    function forwardRx(msg) {
      if (msg && msg.pluginId === activePluginId) {
        postToFrame({ source: "itp-host", type: "rx", msg });
      }
    }

    function invokeCardAction(plugin, cardMsg, act, frameKey) {
      const f = frameEl();
      if (!f || !plugin || plugin.mode !== "ui") return;
      const msg = {
        source: "itp-host",
        type: "card_action",
        cardId: cardMsg.card?.cardId || "",
        roomKey: cardMsg.roomKey,
        actionId: act.id,
        payload: act.payload ?? null,
        context: getContextForRoom ? getContextForRoom(cardMsg.roomKey) : getContext?.(),
        history: getHistory?.(plugin.id) || [],
      };
      const nextKey = `${plugin.id}:${plugin.sha256 || ""}:${frameKey || ""}`;
      if (f.dataset.loadedKey === nextKey && frameReady && activePluginId === plugin.id) {
        postToFrame(msg);
      } else {
        pendingCardActions.push({ pluginId: plugin.id, msg });
        activePluginId = plugin.id;
        frameReady = false;
        f.dataset.loadedKey = nextKey;
        f.src = `/plugin-frame.html?id=${encodeURIComponent(plugin.id)}&frameKey=${encodeURIComponent(frameKey || "")}`;
      }
    }

    function reset(pluginId = null) {
      if (pluginId && activePluginId !== pluginId) return;
      activePluginId = null;
      frameReady = false;
      const f = frameEl();
      if (f) {
        f.dataset.loadedKey = "";
        f.removeAttribute("src");
      }
    }

    function openWindow(plugin, { roomKey = "", frameKey = "" } = {}) {
      if (!plugin?.id) return null;
      const tok = itp?.getToken?.() || "";
      const url = `/core/plugin-window.html?id=${encodeURIComponent(plugin.id)}&roomKey=${encodeURIComponent(roomKey || "")}&frameKey=${encodeURIComponent(frameKey || "")}#token=${encodeURIComponent(tok)}`;
      const win = window.open(url, `itp_plg_${plugin.id}`, "width=780,height=660,resizable=yes");
      if (!win) {
        onWarn?.("Trình duyệt đang chặn cửa sổ bật lên (popup) — hãy cho phép để mở cửa sổ Plugin riêng.");
      }
      return win;
    }

    function onWindowMessage(ev) {
      const f = frameEl();
      if (!f?.contentWindow || ev.source !== f.contentWindow) return;
      const d = ev.data;
      if (!d || d.source !== "itp-plugin") return;

      if (d.type === "ready") {
        frameReady = true;
        onReady?.(activePluginId);
        postToFrame({
          source: "itp-host",
          type: "init",
          context: getContext?.() || null,
          history: getHistory?.(activePluginId) || [],
        });
        const flush = pendingCardActions.filter((x) => x.pluginId === activePluginId);
        pendingCardActions = pendingCardActions.filter((x) => x.pluginId !== activePluginId);
        for (const job of flush) postToFrame(job.msg);
      } else if (d.type === "send" && activePluginId) {
        itp.sendPluginMsg(activePluginId, d.scope, d.target, d.channel, d.payload, d.card || null)
          .catch((err) => onWarn?.(itp.formatError ? itp.formatError(err) : err.message));
      } else if (d.type === "card_update" && activePluginId && d.card) {
        itp.updatePluginCard(activePluginId, d.scope, d.target, d.card)
          .catch((err) => onWarn?.(itp.formatError ? itp.formatError(err) : err.message));
      }
    }

    window.addEventListener("message", onWindowMessage);

    return {
      getActivePluginId: () => activePluginId,
      isReady: () => frameReady,
      mount,
      syncContext,
      forwardRx,
      invokeCardAction,
      reset,
      openWindow,
      destroy: () => window.removeEventListener("message", onWindowMessage),
    };
  }

  window.ITPPluginRunner = { createPluginRunner };
})();
