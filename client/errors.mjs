/**
 * Bang ma loi tap trung (Single Source of Truth):
 * Gom toan bo cac truong hop loi, giai thich nguyen nhan va huong xu ly mac dinh vao 1 noi.
 */
export const BIN_KIND_FAST_CMD = 1;
export const BIN_KIND_DATA_CMD = 2;
export const BIN_KIND_FILE_CHUNK = 3;

export const ERROR_CATALOG = {
  E_CONFIG_CORRUPT: {
    desc: "File cấu hình JSON bị hỏng cú pháp hoặc ghi dở dang; tự sao lưu sang .bak và khôi phục mặc định.",
    action: "fallback",
  },
  E_VAULT_LOCKED: {
    desc: "Không mở được kho bí mật (sai PIN/mật khẩu hoặc file bị hỏng); giữ nguyên file để tránh mất dữ liệu.",
    action: "abort",
  },
  E_VAULT_LIMIT: {
    desc: "Dung lượng kho bí mật vượt quá giới hạn cho phép.",
    action: "abort",
  },
  E_HANDSHAKE_TIMEOUT: {
    desc: "Kết nối mở ra nhưng không hoàn tất bắt tay trong thời gian quy định (treo/half-open); tự ngắt để giải phóng RAM.",
    action: "drop",
  },
  E_HANDSHAKE_OVERFLOW: {
    desc: "Dữ liệu gửi lên trong lúc bắt tay vượt quá ngưỡng an toàn; tự ngắt chống tràn bộ nhớ.",
    action: "drop",
  },
  E_CRYPTO_KEY: {
    desc: "Khóa bất đối xứng (X25519/Ed25519) không hợp lệ hoặc không nằm trên đường cong toán học.",
    action: "drop",
  },
  E_FRAME_BAD: {
    desc: "Khung nhị phân sai kích thước, sai thứ tự (replay), hỏng tag xác thực hoặc sai cấu trúc JSON bên trong.",
    action: "drop",
  },
  E_AUTH_PSK: {
    desc: "Sai mật khẩu kết nối (PSK) hoặc chứng chỉ không hợp lệ / đã bị Admin cấm.",
    action: "abort",
  },
  E_PORT_BUSY: {
    desc: "Cổng mạng đang bị tiến trình khác chiếm dụng (EADDRINUSE); thử lùi sang cổng kế tiếp nếu cho phép.",
    action: "fallback",
  },
  E_SOCKET_IO: {
    desc: "Lỗi đường truyền TCP/UDP từ hệ điều hành (rút dây, reset kết nối, tắt card Wi-Fi).",
    action: "drop",
  },
  E_CHANNEL_CRASH: {
    desc: "Code plugin/kênh mở rộng (Sợi dây 2) phát sinh ngoại lệ; cô lập lỗi để không làm sập Core.",
    action: "isolate",
  },
  E_CMD_LIMIT: {
    desc: "Lệnh vượt quá ngưỡng kích thước của làn truyền hoặc sai định dạng payload.",
    action: "abort",
  },
  E_BACKPRESSURE: {
    desc: "Bộ đệm gửi đang quá tải; tạm từ chối gói mới để tránh tràn RAM.",
    action: "drop",
  },
  E_FILE_QUOTA: {
    desc: "File hoặc thư mục tải về vượt quá giới hạn dung lượng cấu hình (cần dọn bớt).",
    action: "abort",
  },
  E_FILE_POLICY: {
    desc: "Vi phạm chính sách an toàn file (đường dẫn thoát thư mục dự án, tên cấm, hoặc không cho phép đẩy file).",
    action: "abort",
  },
  E_FILE_INTEGRITY: {
    desc: "File nhận về sai kích thước hoặc sai mã băm SHA-256; đã tự động hủy và xóa bản tạm.",
    action: "abort",
  },
  E_PLUGIN_POLICY: {
    desc: "Plugin vi phạm chính sách đóng gói, giới hạn kích thước hoặc vượt trần cấu hình cứng.",
    action: "abort",
  },
  E_PLUGIN_HASH: {
    desc: "Mã băm SHA-256 của plugin bị lệch so với bản đã kiểm duyệt hoặc bản Admin ký.",
    action: "abort",
  },
  E_FILE_NOT_FOUND: {
    desc: "Không tìm thấy tệp hoặc tài nguyên được yêu cầu trên đĩa.",
    action: "abort",
  },
  E_LOCKED: {
    desc: "Phiên làm việc hoặc kho bí mật đang khóa; cần mở khóa PIN để tiếp tục.",
    action: "abort",
  },
  E_PEER_OFFLINE_LAN: {
    desc: "Chưa thấy thành viên này trực tuyến hoặc phát hiện trong mạng LAN.",
    action: "abort",
  },
  E_UI_ERR: {
    desc: "Lỗi thao tác hoặc tham số ở cầu nối giao diện.",
    action: "abort",
  },
};

export class CoreError extends Error {
  constructor(code, detail = "", cause = null) {
    const meta = ERROR_CATALOG[code] || { desc: "Lỗi hệ thống không xác định", action: "abort" };
    const msg = detail ? `[${code}] ${meta.desc} (${detail})` : `[${code}] ${meta.desc}`;
    super(msg, cause ? { cause } : undefined);
    this.name = "CoreError";
    this.code = code;
    this.action = meta.action;
  }
}

export function toCoreError(code, err) {
  if (err instanceof CoreError) return err;
  return new CoreError(code, err?.message || String(err), err);
}

/**
 * Smart synchronous guard: eliminates scattered try/catch blocks.
 */
export function guardSync(code, fn, onFail) {
  try {
    return { ok: true, value: fn() };
  } catch (err) {
    const coreErr = toCoreError(code, err);
    if (onFail) onFail(coreErr);
    return { ok: false, error: coreErr };
  }
}

/**
 * Smart asynchronous guard.
 */
export async function guardAsync(code, fn, onFail) {
  try {
    return { ok: true, value: await fn() };
  } catch (err) {
    const coreErr = toCoreError(code, err);
    if (onFail) onFail(coreErr);
    return { ok: false, error: coreErr };
  }
}

/**
 * Prevent Node.js 'Unhandled error event' crashes on sockets & event emitters.
 */
export function guardEmitter(emitter, code, onFault) {
  emitter.on("error", (err) => {
    const coreErr = toCoreError(code, err);
    if (onFault) onFault(coreErr);
  });
}

/**
 * Strip ANSI escape sequences & control characters before printing peer-controlled text to terminal.
 */
export function sanitizeCliText(input) {
  return String(input ?? "")
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/[\x00-\x1f\x7f\x80-\x9f]/g, "");
}
