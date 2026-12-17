/**
 * Personal Space & Paginated NDJSON Journal Service.
 */
export function createPersonalJournalService({ itp }) {
  return {
    personal: {
      getMe: () => itp.getPersonal(),
      save: (patch) => itp.savePersonal(patch),
      clear: (scope = "all") => itp.clearPersonal(scope),
      getPeer: (id) => itp.getPeerPersonal(id),
      assetUrl: (name) => itp.assetUrl(name),
    },
    journal: {
      getStatus: () => itp.getJournalStatus(),
      toggle: (enabled) => itp.toggleJournal(Boolean(enabled)),
      getPages: (roomKey) => itp.getJournalPages(roomKey),
      readPage: (roomKey, page) => itp.readJournalPage(roomKey, page),
      editRecord: (roomKey, uid, text, ts) => itp.editJournalRecord(roomKey, uid, text, ts),
      deletePage: (roomKey, page) => itp.deleteJournalPage(roomKey, page),
      deleteRecord: (roomKey, uid) => itp.deleteJournalRecord(roomKey, uid),
      dedup: (roomKey = null) => itp.dedupJournal(roomKey),
      clear: (roomKey = null) => itp.clearJournal(roomKey),
    },
  };
}
