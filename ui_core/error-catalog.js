/**
 * Core Error Catalog (Browser-side mirror of client/errors.mjs).
 * Hạn chế thay đổi ở FE; mọi Service và FE dùng chung chuẩn lỗi từ đây.
 */
(function () {
  const CATALOG = {
    E_CONFIG_CORRUPT: { title: "Lỗi cấu hình", action: "fallback" },
    E_VAULT_LOCKED: { title: "Kho bí mật bị khóa / sai PIN", action: "abort" },
    E_VAULT_LIMIT: { title: "Kho bí mật vượt giới hạn", action: "abort" },
    E_AUTH_PSK: { title: "Sai mật khẩu phòng hoặc chứng chỉ bị thu hồi", action: "abort" },
    E_FRAME_BAD: { title: "Dữ liệu khung truyền không hợp lệ", action: "drop" },
    E_SOCKET_IO: { title: "Mất kết nối mạng LAN", action: "drop" },
    E_CMD_LIMIT: { title: "Lệnh vượt ngưỡng kích thước làn", action: "abort" },
    E_BACKPRESSURE: { title: "Đường truyền đang quá tải", action: "drop" },
    E_FILE_QUOTA: { title: "Vượt hạn mức dung lượng lưu trữ", action: "abort" },
    E_FILE_POLICY: { title: "Vi phạm chính sách an toàn tệp", action: "abort" },
    E_FILE_INTEGRITY: { title: "Tệp nhận về sai SHA-256 hoặc kích thước", action: "abort" },
    E_FILE_NOT_FOUND: { title: "Không tìm thấy tệp", action: "abort" },
    E_PLUGIN_POLICY: { title: "Plugin vi phạm chính sách bảo mật", action: "abort" },
    E_PLUGIN_HASH: { title: "Plugin bị lệch mã SHA-256", action: "abort" },
    E_LOCKED: { title: "Phiên đang khóa", action: "abort" },
    E_PEER_OFFLINE_LAN: { title: "Thành viên chưa online trong LAN", action: "abort" },
    E_UI_ERR: { title: "Lỗi giao diện / cầu nối", action: "abort" },
  };

  class ItpCoreClientError extends Error {
    constructor(message, code = "E_UI_ERR", status = 400) {
      super(message);
      this.name = "ItpCoreClientError";
      this.code = code;
      this.status = status;
      this.meta = CATALOG[code] || CATALOG.E_UI_ERR;
    }
  }

  function formatError(err) {
    if (!err) return "Lỗi không xác định";
    const msg = String(err.message || err);
    if (err.code && CATALOG[err.code] && !msg.includes(`[${err.code}]`)) {
      return `[${err.code}] ${msg}`;
    }
    return msg;
  }

  window.ITPCoreErrors = {
    CATALOG,
    ItpCoreClientError,
    formatError,
    describeCode: (code) => CATALOG[code] || null,
  };
})();
