/**
 * Chat Service: gửi tin nhắn RAM-only, sửa/xóa hiển thị cục bộ, xóa phòng/xóa trắng RAM.
 */
export function createChatService({ itp, session }) {
  return {
    sendText(text, roomOverride = null) {
      const rk = roomOverride || session.getState().activeRoom;
      if (!rk) throw new Error("Chưa chọn phòng để gửi tin");
      const clean = String(text ?? "");
      if (!clean.trim()) return null;
      const scope = rk.startsWith("grp:") ? "group" : "1-1";
      const target = rk.slice(scope === "group" ? 4 : 3);
      return itp.sendChat(scope, target, clean);
    },
    editLocalMessage(roomKey, id, text, ts) {
      return itp.editMessage(roomKey, id, text, ts);
    },
    deleteLocalMessage(roomKey, id) {
      return itp.deleteMessage(roomKey, id);
    },
    clearRoom(roomKey = null) {
      const rk = roomKey || session.getState().activeRoom;
      if (!rk) return Promise.resolve({ ok: true });
      return itp.clearRoomChat(rk);
    },
    clearAllRam(clearFiles = false) {
      return itp.clearChat(Boolean(clearFiles));
    },
  };
}
