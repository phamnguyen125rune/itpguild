/**
 * Shelf Service: quản lý 3 Kho Lưu Trữ (Chung / Nhóm / 1-1), cả Local lẫn Remote P2P.
 */
export function createShelfService({ itp }) {
  return {
    getOverview: () => itp.getShelvesOverview(),
    getEntries: (shelfType, shelfId, subpath = "") => itp.getShelfEntries(shelfType, shelfId, subpath),
    getRemoteOverview: (peerId) => itp.getRemoteShelvesOverview(peerId),
    getRemoteEntries: (peerId, shelfType, shelfId, subpath = "") =>
      itp.getRemoteShelfEntries(peerId, shelfType, shelfId, subpath),
    mkdir: (shelfType, shelfId, subpath, name) => itp.mkdirShelf(shelfType, shelfId, subpath, name),
    rename: (shelfType, shelfId, relPath, newName) => itp.renameShelfEntry(shelfType, shelfId, relPath, newName),
    deleteEntry: (shelfType, shelfId, relPath) => itp.deleteShelfEntry(shelfType, shelfId, relPath),
    importFile: (shelfType, shelfId, subpath, filePath) => itp.importFileToShelf(shelfType, shelfId, subpath, filePath),
    uploadFile: (shelfType, shelfId, subpath, file) => itp.uploadFileToShelf(shelfType, shelfId, subpath, file),
    setRule: (rule) => itp.setShelfRule(rule),
    saveConfig: (cfg) => itp.saveShelvesConfig(cfg),
    reveal: (shelfType, shelfId, relPath) => itp.revealShelfFile(shelfType, shelfId, relPath),
    pullRemote: (peerId, shelfType, shelfId, relPath, saveAs = null) =>
      itp.pullRemoteShelfFile(peerId, shelfType, shelfId, relPath, saveAs),
  };
}
