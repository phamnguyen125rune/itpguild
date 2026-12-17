/**
 * Peer & Group Service: kết nối LAN, đồng bộ danh bạ, Tin cậy, gắn nhãn, lọc danh sách.
 */
export function createPeerService({ itp, session }) {
  return {
    connect: (id, addr = null) => itp.connect(String(id || "").trim(), addr ? String(addr).trim() : null),
    sync: () => itp.sync(),
    trust: (id) => itp.trust(id),
    setLabel: (id, label) => itp.setLabel(id, label),
    getPeer(id) {
      return (session.getState().peers || []).find((p) => p.id === id) || null;
    },
    getGroup(id) {
      return (session.getState().groups || []).find((g) => g.id === id) || null;
    },
    getFilteredRooms(query = "") {
      const st = session.getState();
      const q = String(query || "").trim().toLowerCase();
      const peers = (st.peers || []).filter((p) => !q || p.id.toLowerCase().includes(q));
      const groups = (st.groups || []).filter((g) => !q || `${g.name || ""} ${g.id}`.toLowerCase().includes(q));
      return { peers, groups, hidden: st.hidden || [] };
    },
  };
}
