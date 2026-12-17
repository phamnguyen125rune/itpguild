import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { initAdminVault, issueMemberToken, publishDirectory } from "../admin/vault.mjs";
import { TrustNode } from "../client/net.mjs";
import { defaultPrefs } from "../client/prefs.mjs";
import { applyDirectorySnapshot, importEnrollmentToken } from "../client/vault.mjs";

const SOURCE_FILE = path.resolve("./Meeting_09-10-2026.mp4");
const TARGET_NAME = "Meeting_09-10-2026 (1).mp4";

const tTotal = Date.now();
const tmpKeys = fs.mkdtempSync(path.join(os.tmpdir(), "itp-sample-keys-"));

// 1. Tạo chứng chỉ mẫu trong thư mục tạm (không làm rác workspace)
const admin = initAdminVault(path.join(tmpKeys, "sys.bin"), "adm");
const vAlice = importEnrollmentToken(path.join(tmpKeys, "a.dat"), issueMemberToken(admin, { memberId: "alice" }));
const vBob = importEnrollmentToken(path.join(tmpKeys, "b.dat"), issueMemberToken(admin, { memberId: "bob" }));
const dir = publishDirectory(admin);
applyDirectorySnapshot(vAlice, dir);
applyDirectorySnapshot(vBob, dir);

// 2. Khởi chạy 2 node qua TLS 1.3; Bob lưu thật vào ./downloads của dự án
const base = defaultPrefs();
const alice = new TrustNode({ prefs: { ...base, listenPort: 29601, discoveryPort: 29609 }, vault: vAlice });
const bob = new TrustNode({
  prefs: { ...base, listenPort: 29602, discoveryPort: 29610, files: { ...base.files, projectRoot: path.resolve(".") } },
  vault: vBob,
});

await bob.startHost();
await alice.startHost();

try {
  await alice.connectTo("bob", "127.0.0.1:29602", "lan-direct");

  // 3. Alice rao file (Offer) -> Bob nhận offer -> Bob chủ động kéo (Pull)
  const offerReady = new Promise((r) => bob.once("file:offer", r));
  const offer = await alice.offerFile("bob", SOURCE_FILE);
  await offerReady;

  const tPull = Date.now();
  const saved = await bob.pullFile("alice", offer.offerId, { saveAs: TARGET_NAME });
  const pullSec = ((Date.now() - tPull) / 1000).toFixed(2);
  const totalSec = ((Date.now() - tTotal) / 1000).toFixed(2);

  console.log(`[XONG] Đã lưu tại: ${saved.path}`);
  console.log(`       Kích thước: ${(saved.size / (1024 * 1024)).toFixed(2)} MiB | SHA-256: ${saved.sha256}`);
  console.log(`       Thời gian kéo: ${pullSec}s | Tổng cả phiên: ${totalSec}s`);
} finally {
  alice.closeAll();
  bob.closeAll();
  fs.rmSync(tmpKeys, { recursive: true, force: true });
}
