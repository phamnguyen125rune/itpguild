# ITP (`itpguild`) — Nhắn tin & Truyền file LAN P2P Bảo mật

Ứng dụng giao tiếp mạng LAN ngang hàng (không cần server trung tâm), viết bằng **Node.js ESM thuần (0 dependency ngoài)** với kiến trúc **Core + Services + 2 Giao diện thay thế nóng**.

---

## Tính năng chính

- **Bảo mật vận chuyển TLS 1.3 (PSK + ECDHE + Channel Binding):** Quét LAN ẩn danh bằng UDP Stealth, bắt tay xác thực chối bỏ được (`X25519 + HMAC`), mã an toàn 8 ký tự đối chiếu chéo (`Safety Code`), và khóa bí mật `cache.dat` (`scrypt + AES-256-GCM`).
- **Chat RAM-only (mặc định không lưu đĩa):** Hỗ trợ TTL tự xóa tin trong RAM, sửa/xóa hiển thị cục bộ, xóa trắng RAM tức thì (`Ctrl+Shift+X`), và tùy chọn bật Nhật ký phân trang NDJSON (`personal/journal/`).
- **Truyền file tốc độ cao (`Offer → Pull`):** Kiểm tra kích thước & `SHA-256` nguyên tử qua `.part`, giới hạn chặt trong `downloads/` (trần 10 GiB), chống tự ý đẩy file lạ.
- **3 Kho chia sẻ (`storage/`):** Kho Chung Cộng Đồng (≤ 50 MB), Kho Nhóm (tự tin cậy chéo), và Kho 1-1 riêng theo quyền tin cậy.
- **Hệ thống Plugin cách ly:**
  - **Type A (UI Tĩnh):** Không chạy mã JS trên Node.js; chạy trong `<iframe sandbox="allow-scripts">` với CSP `connect-src 'none'`, hỗ trợ thẻ chat tương tác và **Cửa sổ Plugin độc lập** (`/core/plugin-window.html`).
  - **Type B (Worker nền):** Chạy trong tiến trình con riêng khóa bởi `node --permission`.
  - Xem hướng dẫn viết plugin tại [HUONG-DAN-TAO-PLUGIN.md](HUONG-DAN-TAO-PLUGIN.md) và plugin mẫu [examples/rps-game.plugin.mjs](examples/rps-game.plugin.mjs).
- **2 Giao diện thay thế nóng (`FE 1: ui/` & `FE 2: ui_alt/`):** Dùng chung 1 tầng Core & Services, đổi giao diện ngay trong Cài đặt không rớt kết nối TLS hay mất tin RAM.

---

## Yêu cầu & Bắt đầu nhanh

- **Yêu cầu:** `Node.js >= 22.0.0` (kiểm tra bằng `node -v`).

### 1. Nạp thẻ thành viên (`.tok`) do Admin mạng của bạn cấp
```powershell
node client/app.mjs import-token --token <duong-dan-file.tok> --transfer-pin "<PIN_CHUYEN_GIAO>" --pin "<PIN_CA_NHAN>"
```
*(Nếu Admin không đặt PIN chuyển giao hoặc bạn test nội bộ với PIN rỗng, có thể bỏ `--transfer-pin` / `--pin`.)*

### 2. Mở giao diện ứng dụng
- **Cách 1 (1-click trên Windows):** Nhấp đúp `Mo-Giao-Dien.bat` (mở cửa sổ app độc lập không thanh địa chỉ).
- **Cách 2 (Dòng lệnh):**
  ```powershell
  npm start
  # Hoặc mở thẳng giao diện tối giản FE 2:
  npm run ui:alt
  # Hoặc chạy chế độ CLI không giao diện web:
  npm run cli
  ```

---

## Cấu trúc 3 tầng (Dễ tự độ lại UI & Services)

```text
client/              # Core Backend (TLS 1.3, Vault, Wires, PluginHost, UiBridgeServer)
ui_core/             # Core Frontend SDK (/core/bridge.js, error-catalog.js, plugin-runner.js, plugin-window.html)
ui_shared/services/  # Tầng Services dùng chung, không chạm DOM (/services/*.js)
ui/                  # FE 1 (Giao diện đầy đủ)
ui_alt/              # FE 2 (Giao diện tối giản)
examples/            # Plugin mẫu (Kéo Búa Bao, kéo file...)
```

- Muốn tự thiết kế giao diện mới: chỉ cần sao chép `ui_alt/`, giữ nguyên script `/core/*` và `/services/index.js`, rồi chạy `node client/app.mjs ui --ui-dir <thu-muc-ui-moi>`.

---

## Lịch sử phiên bản & Giấy phép

- Xem chi tiết thay đổi qua từng phiên bản tại [CHANGELOG.md](CHANGELOG.md).
- Phát hành theo giấy phép **Apache License 2.0** — xem [LICENSE](LICENSE).
- **Lưu ý bảo mật:** Dự án là công cụ LAN P2P mã nguồn mở phục vụ nhóm nội bộ/học tập/cộng đồng, chưa qua kiểm toán mật mã độc lập từ bên thứ ba. Không chia sẻ file `cache.dat` hay `*.tok` của bạn cho người khác.
