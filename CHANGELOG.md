# Changelog

Tất cả các thay đổi đáng chú ý của dự án **ITP** được ghi lại tại đây.

## [1.0.0] - 2026-12-16
### Added
- **Kiến trúc Web 3 tầng (`Core → Services → 2 FE`):**
  - Tầng **Core Browser** (`ui_core/`): `error-catalog.js`, `bridge.js`, `plugin-runner.js`, và cửa sổ plugin độc lập (`/core/plugin-window.html`).
  - Tầng **Services dùng chung** (`ui_shared/services/`): tách toàn bộ state RAM, SSE và điều phối API khỏi DOM (`appSessionService`, `chatService`, `peerService`, `fileService`, `shelfService`, `personalJournalService`, `pluginService`).
  - **2 Giao diện thay thế nóng (`FE 1: ui/` & `FE 2: ui_alt/`):** chuyển đổi qua lại tức thì trong Cài đặt (`POST /api/ui/switch-fe` hoặc `?fe=alt|default`) mà không rớt kết nối TLS hay mất tin nhắn RAM.
- Tách OS helpers (`client/os_helpers.mjs`) và bổ sung `uiProfile` trong `client/prefs.mjs`.

### Fixed
- Sửa tách làn `CommandWire` (`client/wire_commands.mjs`) để làn `"data"` đi đúng vào `bulkQueue`, không chen vào `fastQueue`.
- Bổ sung đầy đủ mã lỗi (`E_PLUGIN_HASH`, `E_FILE_NOT_FOUND`, `E_LOCKED`, `E_PEER_OFFLINE_LAN`, `E_UI_ERR`) vào `ERROR_CATALOG` (`client/errors.mjs`).
- Khóa bất biến thẻ `plugin_card` đã ở trạng thái `summary`/`closed` chống ghi đè từ xa (`client/ui_server.mjs`), đối chiếu `sha256` trên thẻ chat, và dọn `iframe` khi tắt/gỡ plugin (`ui/app.js`).
- Sửa đồng bộ `vault` và xoay `pluginFrameSecret` + `clearVaultKeyCache()` khi Lock/Unlock phiên UI.
- Gỡ bỏ `client/ui.mjs` legacy không còn sử dụng.

## [0.4.0] - Plugin Platform & Sandboxing
- Triển khai `PluginHost` với parser tĩnh không `node:vm`, ghim SHA-256, Type A UI (`<iframe sandbox="allow-scripts">` + CSP `connect-src 'none'`), Type B Worker (`--permission`), chữ ký Admin `plugin-trust`, danh mục 3 tầng và thẻ chat tương tác `plugin_card`.

## [0.3.0] - Personal Space, Paginated Journal & 3-Tier Shelves
- Thêm `PersonalSpace` (`personal/` tự phục sinh), `MessageJournal` (NDJSON phân trang theo `uid` + Dual Hash, mặc định tắt), và `ShareShelves` 3 tầng (`public-admin` ≤ 50 MB, `groups/`, `peers/`).

## [0.2.0] - 3 Core Wires
- Triển khai `CommandWire` (đa payload `bin`/`text`/`json`, làn `fast`/`data`), `FileWire` (`Offer → Pull`, hạn mức `10 GiB`, kiểm tra SHA-256 nguyên tử qua `.part`) và `PluginWire` (`plugins_staging/` + `STATIC_HAZARDS`).

## [0.1.0] - TLS 1.3 LAN Transport & Identity
- Chuyển tầng vận chuyển sang `node:tls` (TLS 1.3 PSK + ECDHE + `exportKeyingMaterial` Channel Binding), xác thực chối bỏ được (`X25519 + HMAC`), UDP Stealth LAN discovery, kho bí mật `cache.dat` (`scrypt + AES-256-GCM`) và danh bạ mù.
