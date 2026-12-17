/**
 * File Service: Offer -> Pull, chọn file gốc OS, mở Explorer, quản lý thư mục downloads/.
 */
export function createFileService({ itp, session }) {
  return {
    pickFile: () => itp.pickFile(),
    offerFile(filePath, note = "", roomOverride = null) {
      const rk = roomOverride || session.getState().activeRoom;
      if (!rk) throw new Error("Chưa chọn phòng để rao file");
      const scope = rk.startsWith("grp:") ? "group" : "1-1";
      const target = rk.slice(scope === "group" ? 4 : 3);
      return itp.offerFile(scope, target, filePath, note);
    },
    pullFile: (from, offerId, saveAs = null, roomKey = null) => itp.pullFile(from, offerId, saveAs, roomKey),
    revealFile: (filePath) => itp.revealFile(filePath),
    listDownloads: () => itp.listDownloads(),
    deleteDownload: (name) => itp.deleteDownload(name),
    clearDownloads: () => itp.clearDownloads(),
  };
}
