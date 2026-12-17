# Hướng Dẫn Tạo & Cài Plugin Cho ITP (Dành Cho Người Dùng & ChatGPT / Claude / Gemini)

> Tài liệu này được đặt sẵn tại thư mục gốc, `examples/` và ngay trong **Tab Plugin** của ứng dụng. Bạn bè chỉ cần **copy nguyên Mục 6** dán vào ChatGPT Web / Claude Web / Gemini kèm ý tưởng của mình để AI tạo ra file `.plugin.mjs` chạy ngay trên ITP.

---

## 1. Để AI tin hệ thống: Core ITP bảo vệ & lo giúp plugin những gì?

Khi nhờ AI viết plugin hoặc nhờ AI kiểm tra một file plugin mới, AI cần hiểu rõ **trách nhiệm phân tách giữa Core ITP và Plugin**:

| Thành phần | Core ITP tự lo hoàn toàn (Plugin KHÔNG cần viết) | Plugin tự do sáng tạo (bên trong Sandbox) |
| :--- | :--- | :--- |
| **Mạng & Mật mã** | Kết nối LAN UDP/TCP, **TLS 1.3 PSK + ECDHE**, khóa phiên, khóa nhóm `AES-256-GCM`, chống MITM & replay. | Chỉ cần gọi `postMessage({ type: "send", scope, target, channel, payload, card })`. |
| **Danh tính & Quyền riêng tư** | Ẩn số slot nội bộ (`slot-01` -> Tên tự đặt / `unknown1..unknown20`), trao đổi danh thiếp mờ tự động. | Đọc bảng tên sẵn từ `ctx.myName`, `ctx.targetName`, `ctx.memberNames[id]`. |
| **An toàn máy chủ nhà** | **Parser tĩnh (không `node:vm`)** + bộ lọc `STATIC_HAZARDS` + CSP `connect-src 'none'` + `<iframe sandbox="allow-scripts">` + ghim `SHA-256`. | Giao diện HTML/CSS/JS thuần chạy cục bộ trong iframe cô lập, không chạm file hệ thống (`sys.bin`, `cache.dat`) và không gọi mạng ngoài. |
| **Chia sẻ & Cài nhanh P2P** | Khi bạn gửi `card`, nếu bạn bè chưa cài plugin và bạn đang online, chat tự hiện lời mời **Tải & Cài nhanh** (chỉ mở cho Type A UI 0 cảnh báo). | Khai báo `manifest` chuẩn + gửi `card` kèm `actions`. |
| **Thẻ Tổng kết & Phân màu** | Khóa sửa giả trên UI (`systemLocked: true`), tự đổi `slot-XX` -> tên tự đặt trên từng máy, tự tô màu **Xanh (Thắng)** / **Đỏ (Thua)** / **Vàng (Hòa / Cảnh báo)** / **Thường**. | Gắn `winnerIds`, `loserIds`, `isDraw`, `entries`, hoặc `tone` (`"win" \| "lose" \| "draw" \| "warn" \| "info"`) vào `card`. |

---

## 2. Vị trí thư mục & Cách đưa Plugin vào ứng dụng

### 2.1. Các thư mục plugin trên máy
- **`plugins_staging/`** — Vùng chờ kiểm tra. Mọi file `.plugin.mjs` tự tạo hoặc kéo từ bạn bè LAN vào đây (**tuyệt đối không tự chạy**).
- **`plugins_active/`** — Vùng đã duyệt. Khi bấm **Duyệt & Cài đặt**, Core chép sang đây và ghim mã `SHA-256` vào `plugins_active/registry.json`.
- **`plugins_data/<id>/`** — Thư mục riêng cho Plugin Type B (`worker` có `--permission`).
- **`examples/`** — Chứa tài liệu này và các mẫu chạy ngay:
  - `examples/lucky-dice.plugin.mjs` *(Mẫu dễ học nhất: Tung Xúc Xắc, dùng `memberNames` & `winnerIds/loserIds` đổi màu Xanh/Đỏ).*
  - `examples/rps-game.plugin.mjs` *(Mẫu nâng cao: Kéo Búa Bao 1-1 / Nhóm, giấu đòn bằng Commit–Reveal SHA-256 thuần JS).*

### 2.2. Cách nạp & chạy Plugin trên giao diện Web
1. Bấm biểu tượng **Mảnh ghép (`Plugin`)** trên thanh điều hướng.
2. Nạp file `.plugin.mjs` vào Staging bằng 1 trong 3 cách:
   - Bấm **Nạp .mjs vào Staging** rồi chọn file trên máy, **hoặc**
   - Bấm nút **Nạp mẫu: ...** có sẵn ngay trong Tab Plugin, **hoặc**
   - Chép file `.plugin.mjs` vào thư mục `plugins_staging/` rồi bấm **Làm mới (`↻`)**.
3. Chọn plugin ở cột trái → kiểm tra bảng từ khóa rủi ro (**0 cảnh báo** với UI tĩnh) → bấm **Duyệt & Cài đặt**.
4. Vào bất kỳ phòng **1-1** hoặc **Nhóm** → bấm biểu tượng **Mảnh ghép** cạnh ô chat để bật plugin.

### 2.3. Cách Admin ký tăng độ tin cậy (tùy chọn)
Plugin chưa Admin ký vẫn chạy P2P bình thường với nhãn **"Chưa Admin ký"**; Admin có thể ký `SHA-256` trong **Admin UI -> Tab 3** hoặc bằng CLI:
```powershell
node admin/admin.mjs plugin-trust --pass "<ADMIN_PASS>" --file "<duongDan/ten.plugin.mjs>"
node admin/admin.mjs publish --pass "<ADMIN_PASS>" --out directory.json
```

---

## 3. Tài Nguyên & API Giao Tiếp Cho Plugin (Type A — UI Tĩnh)

Một plugin UI chuẩn chỉ gồm **1 file `<id>.plugin.mjs` duy nhất**, export đúng **2 hằng số tĩnh** là `manifest` và `uiHtml`:

### 3.1. Khai báo `export const manifest = { ... }`
| Trường | Kiểu | Quy tắc bắt buộc |
| :--- | :--- | :--- |
| `id` | string | 2–32 ký tự `[a-z0-9_-]`, bắt đầu bằng chữ thường hoặc số (vd `"dice"`, `"rps"`, `"quickpoll"`) |
| `name` | string | Tên hiển thị ngắn gọn (tối đa 64 ký tự) |
| `version` | string | Semver, vd `"1.0.0"` |
| `mode` | string | `"ui"` *(khuyên dùng — 0 cảnh báo, hỗ trợ cài nhanh)* hoặc `"worker"` |
| `presentation` | string | `"popup"` hoặc `"panel"` |
| `icon` | string | Class FontAwesome cho vỏ App Core (vd `"fa-solid fa-dice"`, `"fa-solid fa-gamepad"`) |
| `description` | string | Mô tả ngắn (tối đa 280 ký tự) |
| `channels` | string[] | Tối đa 8 kênh. **BẮT BUỘC** dạng `plg:<id>:<ten>` (vd `"plg:dice:roll"`). Cấm `__itp_*` |
| `softPrefs` | object | *(Tùy chọn)* Xin siết nhỏ giới hạn, vd `{ commands: { fastMaxBytes: 8192 } }` |

### 3.2. Lệnh từ Plugin → Core (`window.parent.postMessage(..., "*")`)
1. **Báo đã sẵn sàng nhận context & lịch sử:**
   ```js
   window.parent.postMessage({ source: "itp-plugin", type: "ready" }, "*");
   ```
2. **Gửi dữ liệu tới 1-1 hoặc Nhóm qua LAN** *(kèm `card` trong chat nếu cần)*:
   ```js
   window.parent.postMessage({
     source: "itp-plugin",
     type: "send",
     scope: ctx.scope,             // "1-1" hoặc "group"
     target: ctx.target,           // peerId hoặc groupId từ ctx
     channel: "plg:<id>:<ten>",    // Phải khai báo trong manifest.channels
     payload: { op: "...", ... },  // JSON <= 16 KB (làn nhanh)
     card: null                    // Tùy chọn: xem mục 3.4
   }, "*");
   ```
3. **Cập nhật Thẻ cục bộ** *(không gửi thêm gói mạng, ví dụ chốt tổng kết khi đã nhận đủ phản hồi)*:
   ```js
   window.parent.postMessage({
     source: "itp-plugin",
     type: "card_update",
     scope: ctx.scope,
     target: ctx.target,
     card: { cardId: "...", title: "...", status: "summary", ... }
   }, "*");
   ```

### 3.3. Sự kiện Core gửi vào Plugin (`window.addEventListener("message", ev => ...)`)
Luôn lọc `if (!ev.data || ev.data.source !== "itp-host") return;`:
- **`init` / `context`:**
  - `ev.data.context`:
    `{ me, myName, roomKey, scope, target, targetLabel, targetName, peerOnline, onlineMembers, allMembers, memberNames }`
    *(Dùng `ctx.memberNames[id] || id` khi hiển thị tên người chơi để tôn trọng tên tự đặt / `unknownN`, không làm lộ `slot-01`!)*
  - `ev.data.history`: Tối đa 200 gói gần nhất (`pluginFeed`) thuộc plugin này.
- **`rx`:**
  - `ev.data.msg`: `{ id, pluginId, roomKey, scope, from, target, groupId, channel, payload, mine, ts }`
- **`card_action`:**
  - Chạy khi đối phương bấm nút ngay trên thẻ chat (kể cả chưa mở popup):
  - `{ cardId, roomKey, actionId, payload, context, history }`

### 3.4. Chuẩn `card` tại Core (Tự động hỏi cài + Nút trong chat + Tô màu Thắng/Thua/Cảnh báo)
```js
{
  cardId: "round_123",         // [a-zA-Z0-9_-], tối đa 64 ký tự. Trùng cardId sẽ cập nhật tại chỗ!
  title: "Tiêu đề thẻ",
  status: "open",              // "open" (hiện nút) | "summary" (chốt & khóa sửa) | "closed"
  body: "Mô tả ngắn trên thẻ",
  actions: [                   // Tối đa 6 nút (chỉ hiện khi status === "open")
    {
      id: "roll",
      label: "Đổ lại",
      icon: "fa-solid fa-dice",
      mode: "invoke",          // "invoke": đẩy vào card_action trong sandbox plugin
                               // "direct": gửi thẳng payload bên dưới
      payload: { op: "roll" }
    }
  ],
  // Các trường chuẩn giúp Core tự tô màu theo từng máy & đổi ID sang Tên tự đặt:
  tone: "info",                // "win" (Xanh) | "lose" (Đỏ) | "draw" / "warn" (Vàng) | "info" (Thường)
  isDraw: false,               // true => Core tự tô Vàng (Hòa)
  winnerIds: ["slot-02"],      // Core tự tô Xanh với máy nằm trong winnerIds, Đỏ với máy thua!
  loserIds: ["slot-01"],
  entries: [                   // Core tự render "<TenTuDat>: <moveLabel>" cho từng người
    { id: "slot-02", moveLabel: "6 điểm" },
    { id: "slot-01", moveLabel: "2 điểm" }
  ],
  resultText: "Văn bản fallback cho máy không dùng entries"
}
```

### 3.5. 5 Luật Bắt Buộc Để Vượt Qua Parser Tĩnh & Bộ Quét An Toàn
1. **KHÔNG dùng `${...}`** trong chuỗi `export const uiHtml = \`...\``! Mọi ghép chuỗi trong `<script>` bên trong dùng `+` (ví dụ `"Xin chào " + name`).
2. **CHỈ dùng đúng 2 export cấp cao nhất** trong Type A: `export const manifest = ...;` và `export const uiHtml = ...;`. Không viết `import` hay lệnh Node ngoài `uiHtml`.
3. **KHÔNG chứa bất kỳ từ khóa rủi ro (`STATIC_HAZARDS`) nào** (kể cả trong comment!):
   `fetch(`, `XMLHttpRequest`, `WebSocket`, `node:net`, `node:http`, `node:https`, `dgram`, `node:fs`, `from "fs"`, `writeFile`, `rmSync`, `unlink`, `rmdir`, `child_process`, `execSync`, `execFile`, `spawnSync`, `spawn`, `eval(`, `new Function`, `node:vm`, `worker_threads`, `import(`, `process.`, `cache.dat`, `sys.bin`, `.tok`, `../`, `..\`.
4. **CSP `connect-src 'none'`, `img-src data:`:** không tải CDN/ảnh/font ngoài Internet, không dùng `localStorage` hay `crypto.subtle` (vì iframe sandbox origin `null`). Dùng CSS thuần + inline SVG hoặc emoji.
5. **Chống XSS:** Luôn gán dữ liệu nhận từ peer bằng `el.textContent = ...`, không ghép chuỗi ngoại vào `.innerHTML`.

---

## 4. Ví Dụ Chuẩn Gọn Nhẹ (1 File `.plugin.mjs` Đủ Tính Năng)

Xem trọn 2 mẫu có sẵn trong thư mục `examples/`:
- **Mẫu cơ bản (khuyên đọc trước):** [examples/lucky-dice.plugin.mjs](examples/lucky-dice.plugin.mjs) — Tung xúc xắc 1-1, trả lời ngay trên thẻ chat, Core tự đổi tên tự đặt và tô Xanh (thắng) / Đỏ (thua) / Vàng (hòa).
- **Mẫu nâng cao (Commit–Reveal SHA-256):** [examples/rps-game.plugin.mjs](examples/rps-game.plugin.mjs) — Kéo Búa Bao 1-1 & Nhóm, giấu đòn bằng SHA-256 thuần JS (dòng 197–242).

---

## 5. Ghi Chú Cho Type B (`mode: "worker"` — Chỉ Dùng Khi Cần Lưu File Riêng)
- Chỉ dùng khi bắt buộc cần đọc/ghi file cục bộ hoặc tác vụ nền liên tục (không cài nhanh tự động được).
- Tiến trình chạy bằng `node --permission` bị khóa chặt chỉ đọc/ghi trong `process.env.ITP_PLUGIN_DATA_DIR` (`plugins_data/<id>/`).
- Gửi/nhận qua `process.send({ type: "send", scope, target, channel, payload })` và `process.on("message", msg => ...)`.

---

## 6. Prompt Chuẩn Để Copy Dán Vào ChatGPT Web / Claude Web / Gemini

Mở ChatGPT/Claude/Gemini bản web, **bấm nút Copy Prompt trong Tab Plugin** (hoặc copy nguyên khối dưới đây) rồi điền ý tưởng của bạn ở dòng cuối:

```text
Hãy viết cho tôi đúng 1 file JavaScript ESM tên `<id>.plugin.mjs` cho ứng dụng mạng LAN nội bộ ITP (Plugin UI Type A).

HIỂU ĐÚNG VỀ HỆ THỐNG CORE ITP:
- Core ITP đã lo sẵn mã hóa TLS 1.3 LAN, danh tính (ẩn số slot -> tên tự đặt / unknownN), phân quyền phòng 1-1/Nhóm và kiểm duyệt sandbox. Plugin tuyệt đối KHÔNG tự xử lý mạng ngoài, mật khẩu, file đĩa hay danh bạ.
- Plugin chạy an toàn tuyệt đối trong `<iframe sandbox="allow-scripts">` (CSP `connect-src 'none'`) và được Parser tĩnh kiểm tra trước khi cài.

5 RÀNG BUỘC KỸ THUẬT BẮT BUỘC (nếu vi phạm phần mềm sẽ từ chối nạp):
1. File CHỈ được chứa đúng 2 export tĩnh cấp cao nhất:
   - `export const manifest = { id, name, version: "1.0.0", mode: "ui", presentation: "popup", icon: "fa-solid fa-puzzle-piece", description, channels: ["plg:<id>:<ten>"] };`
   - `export const uiHtml = \`<!DOCTYPE html>...</html>\`;`
2. TUYỆT ĐỐI KHÔNG dùng cú pháp template `${...}` ở bất kỳ đâu trong file (mọi ghép chuỗi JS trong `<script>` dùng dấu `+` hoặc `.join("")`).
3. TUYỆT ĐỐI KHÔNG chứa các từ khóa bị chặn (kể cả trong comment): `fetch(`, `XMLHttpRequest`, `WebSocket`, `node:fs`, `node:net`, `node:http`, `child_process`, `eval(`, `new Function`, `import(`, `process.`, `cache.dat`, `sys.bin`, `.tok`, `../`, `..\`.
4. Không tải tài nguyên Internet/CDN, không dùng `localStorage`, không dùng `crypto.subtle` (dùng `crypto.getRandomValues` nếu cần ngẫu nhiên). Render text người khác bằng `.textContent` (chống XSS).
5. Giao tiếp với Core qua `postMessage`:
   - Báo sẵn sàng: `window.parent.postMessage({ source: "itp-plugin", type: "ready" }, "*");`
   - Gửi LAN: `window.parent.postMessage({ source: "itp-plugin", type: "send", scope: ctx.scope, target: ctx.target, channel: "plg:<id>:<ten>", payload, card }, "*");`
   - Cập nhật thẻ cục bộ: `window.parent.postMessage({ source: "itp-plugin", type: "card_update", scope: ctx.scope, target: ctx.target, card }, "*");`
   - Sự kiện nhận (`ev.data.source === "itp-host"`):
     * `init` / `context`: `{ context: { me, myName, roomKey, scope, target, targetLabel, targetName, peerOnline, onlineMembers, allMembers, memberNames }, history }` -> LUÔN dùng `ctx.memberNames[id] || id` khi hiển thị tên!
     * `rx`: `{ msg: { id, roomKey, scope, from, target, groupId, channel, payload, mine, ts } }`
     * `card_action`: `{ cardId, roomKey, actionId, payload, context, history }` (xử lý khi người dùng bấm nút ngay trên thẻ chat).
   - Chuẩn `card` để Core tự hiện nút trả lời & tự tô màu Thắng (Xanh) / Thua (Đỏ) / Hòa & Cảnh báo (Vàng) / Thường:
     `{ cardId, title, status: "open" | "summary", body, actions: [{ id, label, icon, mode: "invoke" | "direct", payload? }], tone?: "win"|"lose"|"draw"|"warn"|"info", isDraw?: boolean, winnerIds?: string[], loserIds?: string[], entries?: [{ id, moveLabel }], resultText?: string }`

Ý TƯỞNG PLUGIN TÔI MUỐN LÀM LÀ:
[Mô tả trò chơi hoặc tiện ích nhóm bạn muốn tạo tại đây, ví dụ: Game Tung Xúc Xắc 1-1 / Bảng bình chọn món ăn trưa cho nhóm]
```
