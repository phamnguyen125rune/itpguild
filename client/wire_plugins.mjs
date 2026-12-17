import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { CoreError, guardSync } from "./errors.mjs";
import { resolvePluginPrefs } from "./prefs.mjs";
import { ensureJailedDir, resolveJailedDir, sanitizeSafeFilename } from "./wire_files.mjs";

export const STATIC_HAZARDS = [
  { id: "process_exec", re: /\b(child_process|execSync|execFile|spawnSync|spawn)\b/, desc: "Gọi tiến trình hệ điều hành ngoài (child_process/spawn/exec)" },
  { id: "fs_access", re: /\b(node:fs|writeFile|rmSync|unlink|rmdir)\b|\bfrom\s+["']fs["']/, desc: "Truy cập/ghi xóa hệ thống file (fs)" },
  { id: "net_egress", re: /\b(node:net|node:http|node:https|WebSocket|dgram)\b|\bfetch\s*\(/, desc: "Mở kết nối mạng ra ngoài hoặc lắng nghe socket trực tiếp" },
  { id: "dynamic_eval", re: /\b(eval\s*\(|new\s+Function\b|node:vm|worker_threads|import\s*\()/, desc: "Thực thi mã động / import động / thoát luồng (eval/Function/import()/vm/worker)" },
  { id: "env_secrets", re: /\b(process\.|cache\.dat|sys\.bin|\.tok)\b/, desc: "Truy cập process (env/binding/dlopen/exit) hoặc tham chiếu file khóa bí mật" },
  { id: "path_escape", re: /\.\.[/\\]/, desc: "Có chuỗi leo ngược thư mục (../ hoặc ..\\)" },
];

export function scanStaticHazards(code) {
  const warnings = [];
  for (const rule of STATIC_HAZARDS) {
    if (rule.re.test(code)) warnings.push({ id: rule.id, desc: rule.desc });
  }
  return warnings;
}

/**
 * Sợi dây 3 (PluginWire): Kéo gói plugin vào thư mục staging cách ly (tuyệt đối không tự chạy),
 * cung cấp báo cáo kiểm tra tĩnh cho người/AI và khung Soft Config Override an toàn.
 */
export class PluginWire {
  constructor(node, fileWire) {
    this.node = node;
    this.fileWire = fileWire;
  }

  _projectRoot() {
    return path.resolve(this.node.prefs.files.projectRoot || ".");
  }

  _stagingDir(createIfMissing = false) {
    const p = this.node.prefs.plugins;
    const f = this.node.prefs.files;
    const downloadsSeg = path.relative(this._projectRoot(), path.resolve(this._projectRoot(), f.saveDir)).split(path.sep)[0];
    if (createIfMissing) {
      return ensureJailedDir(this._projectRoot(), p.stagingDir, p.allowOutsideProject, [downloadsSeg]);
    }
    return resolveJailedDir(this._projectRoot(), p.stagingDir, p.allowOutsideProject, [downloadsSeg]).targetAbs;
  }

  async offerPlugin(targetOrGroup, pluginPath, { scope = "1-1", note = "" } = {}) {
    const ext = path.extname(String(pluginPath || "")).toLowerCase();
    if (ext !== ".mjs" && ext !== ".js") {
      throw new CoreError("E_PLUGIN_POLICY", "Plugin chia sẻ phải có đuôi .mjs hoặc .js");
    }
    return this.fileWire.offerFile(targetOrGroup, pluginPath, { scope, kind: "plugin", note });
  }

  async pullPluginToStaging(fromPeerId, offerId) {
    const key = `${fromPeerId}:${offerId}`;
    const offer = this.fileWire.remoteOffers.get(key);
    if (!offer || offer.kind !== "plugin") {
      throw new CoreError("E_PLUGIN_POLICY", `Offer '${offerId}' từ '${fromPeerId}' không phải gói plugin hợp lệ`);
    }
    const ext = path.extname(offer.name).toLowerCase();
    if (ext !== ".mjs" && ext !== ".js") {
      throw new CoreError("E_PLUGIN_POLICY", `Phần mở rộng plugin không hợp lệ: '${offer.name}'`);
    }

    const stagingAbs = this._stagingDir(true);
    const res = await this.fileWire.pullFile(fromPeerId, offerId, {
      destDirOverride: this.node.prefs.plugins.stagingDir,
    });

    const meta = {
      name: res.name,
      sha256: res.sha256,
      size: res.size,
      from: res.from,
      receivedAt: new Date().toISOString(),
      status: "PENDING_REVIEW",
    };
    const metaPath = path.join(stagingAbs, `${res.name}.meta.json`);
    fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2), "utf8");
    this.node.emit("plugin:staged", { ...meta, path: res.path });
    return { ...meta, path: res.path, metaPath };
  }

  _readMetaSafe(metaPath) {
    if (!fs.existsSync(metaPath)) return null;
    const res = guardSync("E_CONFIG_CORRUPT", () => JSON.parse(fs.readFileSync(metaPath, "utf8")));
    return res.ok && res.value && typeof res.value === "object" ? res.value : { status: "CORRUPT_META", sha256: null };
  }

  listStagedPlugins() {
    const dir = this._stagingDir(false);
    if (!fs.existsSync(dir)) return [];
    return fs
      .readdirSync(dir)
      .filter((f) => (f.endsWith(".mjs") || f.endsWith(".js")) && !f.startsWith(".itp-"))
      .map((name) => {
        const meta = this._readMetaSafe(path.join(dir, `${name}.meta.json`)) || { status: "UNKNOWN" };
        return { name, ...meta };
      });
  }

  /**
   * Static, zero-execution inspection output designed for humans and AI code review.
   */
  inspectStagedPlugin(fileName) {
    const safeName = sanitizeSafeFilename(fileName);
    const dir = this._stagingDir(false);
    const filePath = path.join(dir, safeName);
    if (!fs.existsSync(filePath)) throw new CoreError("E_PLUGIN_POLICY", `Không thấy plugin '${safeName}' trong staging`);
    const st = fs.lstatSync(filePath);
    if (st.isSymbolicLink() || !st.isFile()) throw new CoreError("E_PLUGIN_POLICY", "Plugin không phải file thông thường");

    const code = fs.readFileSync(filePath, "utf8");
    const actualSha = crypto.createHash("sha256").update(code, "utf8").digest("hex");
    const meta = this._readMetaSafe(path.join(dir, `${safeName}.meta.json`));
    const integrityOk = meta ? (typeof meta.sha256 === "string" && meta.sha256 === actualSha) : null;

    const warnings = scanStaticHazards(code);

    return {
      name: safeName,
      path: filePath,
      size: st.size,
      sha256: actualSha,
      status: meta?.status || "PENDING_REVIEW",
      integrityOk,
      warnings,
      code,
    };
  }

  resolveSoftConfig(softOverrides) {
    return resolvePluginPrefs(this.node.prefs, softOverrides);
  }
}
