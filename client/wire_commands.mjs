import { openGroupRaw, sealGroupRaw } from "./crypto.mjs";
import { BIN_KIND_DATA_CMD, BIN_KIND_FAST_CMD, CoreError, guardSync } from "./errors.mjs";

const PTYPE_TEXT = 1;
const PTYPE_BIN = 2;
const PTYPE_JSON = 3;

const SCOPE_1TO1 = 1;
const SCOPE_GROUP = 2;

const TYPE_NAMES = { [PTYPE_TEXT]: "text", [PTYPE_BIN]: "bin", [PTYPE_JSON]: "json" };

function encodePayload(payload) {
  if (Buffer.isBuffer(payload)) return { type: PTYPE_BIN, body: payload };
  if (payload instanceof Uint8Array) return { type: PTYPE_BIN, body: Buffer.from(payload) };
  if (typeof payload === "string") return { type: PTYPE_TEXT, body: Buffer.from(payload, "utf8") };
  return { type: PTYPE_JSON, body: Buffer.from(JSON.stringify(payload === undefined ? null : payload), "utf8") };
}

function decodePayload(type, body) {
  if (type === PTYPE_BIN) return body;
  if (type === PTYPE_TEXT) return body.toString("utf8");
  if (type === PTYPE_JSON) return JSON.parse(body.toString("utf8"));
  throw new CoreError("E_FRAME_BAD", `Kiểu payload không hợp lệ: ${type}`);
}

/**
 * Sợi dây 1 (CommandWire): Truyền lệnh nguyên tử đa dạng payload (bin/text/json)
 * với bộ lọc thông minh tách Làn Nhanh (bắt buộc nhỏ) khỏi Làn Dữ Liệu.
 */
export class CommandWire {
  constructor(node) {
    this.node = node;
    this.handlers = new Map();
    this._attached = false;
  }

  attach() {
    if (this._attached) return this;
    this._attached = true;
    this.node.on("data:binary", (ev) => {
      if (ev.kind === BIN_KIND_FAST_CMD || ev.kind === BIN_KIND_DATA_CMD) {
        this._onBinaryFrame(ev);
      }
    });
    return this;
  }

  on(channel, handler, { internal = false } = {}) {
    if (typeof channel !== "string" || !channel || Buffer.byteLength(channel, "utf8") > 255) {
      throw new CoreError("E_FRAME_BAD", "Tên channel phải từ 1-255 bytes");
    }
    if (!internal && channel.startsWith("__itp_")) {
      throw new CoreError("E_FRAME_BAD", `Tên channel '${channel}' thuộc vùng dành riêng cho Core`);
    }
    this.handlers.set(channel, handler);
    return () => this.handlers.delete(channel);
  }

  /**
   * Smart atomic sender: inspects payload type & size, enforces lane ceilings,
   * and routes over fastQueue (high-speed small commands) or standardQueue.
   */
  send(targetOrGroup, channel, payload, { scope = "1-1", lane = "auto", internal = false } = {}) {
    if (typeof channel !== "string" || !channel) throw new CoreError("E_FRAME_BAD", "Thiếu tên channel");
    if (!internal && channel.startsWith("__itp_")) {
      throw new CoreError("E_FRAME_BAD", `Không được gửi trực tiếp vào channel hệ thống '${channel}'`);
    }
    const chBuf = Buffer.from(channel, "utf8");
    if (chBuf.length > 255) throw new CoreError("E_FRAME_BAD", "Tên channel vượt quá 255 bytes");
    if (scope !== "1-1" && scope !== "group") throw new CoreError("E_FRAME_BAD", `Scope không hợp lệ: ${scope}`);
    if (!["auto", "fast", "data"].includes(lane)) throw new CoreError("E_FRAME_BAD", `Lane không hợp lệ: ${lane}`);

    const { type, body } = encodePayload(payload);
    const { fastMaxBytes, standardMaxBytes } = this.node.prefs.commands;

    const resolvedLane = lane === "auto" ? (body.length <= fastMaxBytes ? "fast" : "data") : lane;
    if (resolvedLane === "fast" && body.length > fastMaxBytes) {
      throw new CoreError("E_CMD_LIMIT", `Làn nhanh chỉ nhận <= ${fastMaxBytes}B (nhận ${body.length}B)`);
    }
    if (resolvedLane === "data" && body.length > standardMaxBytes) {
      throw new CoreError("E_CMD_LIMIT", `Làn dữ liệu vượt quá ${standardMaxBytes}B (nhận ${body.length}B)`);
    }

    const kind = resolvedLane === "fast" ? BIN_KIND_FAST_CMD : BIN_KIND_DATA_CMD;
    const priority = resolvedLane === "fast" ? "fast" : "bulk";

    if (scope === "1-1") {
      const rec = this.node.peers.get(targetOrGroup);
      if (!rec) throw new CoreError("E_SOCKET_IO", `'${targetOrGroup}' hiện đang Offline`);
      const hdr = Buffer.from([type, SCOPE_1TO1, chBuf.length, 0]);
      const frame = Buffer.concat([hdr, chBuf, body]);
      rec.session.sendBinaryFrame(kind, frame, priority);
      return { sent: 1, lane: resolvedLane, payloadType: TYPE_NAMES[type], bytes: body.length };
    }

    const group = this.node.groups && Object.hasOwn(this.node.groups, targetOrGroup) ? this.node.groups[targetOrGroup] : null;
    if (!group) throw new CoreError("E_AUTH_PSK", `Bạn không có quyền / khóa của nhóm '${targetOrGroup}'`);
    const gBuf = Buffer.from(targetOrGroup, "utf8");
    if (gBuf.length > 255) throw new CoreError("E_FRAME_BAD", "groupId vượt quá 255 bytes");

    const plainForGroup = Buffer.concat([Buffer.from([type]), body]);
    const sealed = sealGroupRaw(group.groupKeyB64, targetOrGroup, this.node.vault.cert.claims.id, channel, plainForGroup);
    const hdr = Buffer.from([type, SCOPE_GROUP, chBuf.length, gBuf.length]);
    const frame = Buffer.concat([hdr, chBuf, gBuf, sealed]);

    let sent = 0;
    const myId = this.node.vault.cert.claims.id;
    for (const memberId of group.memberIds) {
      if (memberId === myId) continue;
      const rec = this.node.peers.get(memberId);
      if (rec) {
        rec.session.sendBinaryFrame(kind, frame, priority);
        sent += 1;
      }
    }
    return { sent, lane: resolvedLane, payloadType: TYPE_NAMES[type], bytes: body.length };
  }

  _onBinaryFrame({ from, isKnownPeer, kind, payload }) {
    if (payload.length < 4) return;
    const pType = payload[0];
    const scopeCode = payload[1];
    const chLen = payload[2];
    const gLen = payload[3];
    const bodyOff = 4 + chLen + gLen;
    if (bodyOff > payload.length || chLen === 0) return;

    const channel = payload.subarray(4, 4 + chLen).toString("utf8");
    const lane = kind === BIN_KIND_FAST_CMD ? "fast" : "data";
    const maxAllowed = lane === "fast" ? this.node.prefs.commands.fastMaxBytes : this.node.prefs.commands.standardMaxBytes;

    let decodedPayload;
    let finalType = pType;
    let groupId = null;

    if (scopeCode === SCOPE_1TO1) {
      const body = payload.subarray(bodyOff);
      if (body.length > maxAllowed) return;
      const res = guardSync("E_FRAME_BAD", () => decodePayload(pType, body));
      if (!res.ok) return;
      decodedPayload = res.value;
    } else if (scopeCode === SCOPE_GROUP) {
      if (gLen === 0) return;
      groupId = payload.subarray(4 + chLen, 4 + chLen + gLen).toString("utf8");
      const group = this.node.groups && Object.hasOwn(this.node.groups, groupId) ? this.node.groups[groupId] : null;
      if (!group || !group.memberIds.includes(from)) return;
      const opened = guardSync("E_FRAME_BAD", () =>
        openGroupRaw(group.groupKeyB64, groupId, from, channel, payload.subarray(bodyOff))
      );
      if (!opened.ok || opened.value.length < 1) return;
      finalType = opened.value[0];
      const innerBody = opened.value.subarray(1);
      if (innerBody.length > maxAllowed) return;
      const res = guardSync("E_FRAME_BAD", () => decodePayload(finalType, innerBody));
      if (!res.ok) return;
      decodedPayload = res.value;
    } else {
      return;
    }

    const handler = this.handlers.get(channel);
    if (!handler) return;
    guardSync(
      "E_CHANNEL_CRASH",
      () =>
        handler({
          scope: scopeCode === SCOPE_1TO1 ? "1-1" : "group",
          lane,
          payloadType: TYPE_NAMES[finalType] || "unknown",
          from,
          isKnownPeer,
          groupId,
          channel,
          payload: decodedPayload,
        }),
      (err) => this.node.emit("node:warn", err)
    );
  }
}
