export const manifest = {
  id: "lucky-dice",
  name: "Tung Xúc Xắc",
  version: "1.0.0",
  mode: "ui",
  presentation: "popup",
  icon: "fa-solid fa-dice",
  description: "Ví dụ chuẩn cho AI/người mới: tung xúc xắc 1-1, trả lời ngay trên thẻ chat và để Core tự tô màu thắng/thua",
  channels: ["plg:lucky-dice:roll"],
  softPrefs: {
    commands: {
      fastMaxBytes: 4096,
    },
  },
};

export const uiHtml = `<!DOCTYPE html>
<html lang="vi">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>Tung Xúc Xắc · Mẫu Plugin ITP</title>
<style>
  * { box-sizing: border-box; }
  body { margin: 0; padding: 14px; font-family: system-ui, -apple-system, sans-serif; background: #0f141b; color: #e6edf5; font-size: 13px; }
  .box { background: #161e29; border: 1px solid #273244; border-radius: 10px; padding: 14px; display: flex; flex-direction: column; gap: 10px; }
  .row { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
  .btn { background: #1f8f6e; color: #fff; border: none; border-radius: 8px; padding: 9px 14px; font-weight: 600; cursor: pointer; }
  .btn:disabled { opacity: 0.45; cursor: not-allowed; }
  .muted { color: #8b9bb4; font-size: 12px; }
  .list { display: flex; flex-direction: column; gap: 6px; }
  .item { background: #0c1118; border: 1px solid #232d3d; border-radius: 8px; padding: 8px 10px; display: flex; justify-content: space-between; }
</style>
</head>
<body>
  <div class="box">
    <div class="row">
      <strong id="roomTitle">Chờ chọn phòng...</strong>
      <span id="statusBadge" class="muted">Sẵn sàng</span>
    </div>
    <p class="muted" style="margin:0">Bấm nút để tung số ngẫu nhiên (1–6). Đối phương có thể bấm trả lời ngay trên thẻ chat.</p>
    <div class="row">
      <button id="rollBtn" type="button" class="btn">Tung Xúc Xắc (1–6)</button>
      <button id="warnDemoBtn" type="button" class="btn" style="background:#b45309">Gửi thẻ Cảnh báo thử</button>
    </div>
    <div id="roundsList" class="list"></div>
  </div>

<script>
(function () {
  var CHANNEL = "plg:lucky-dice:roll";
  var ctx = { me: "", myName: "", roomKey: "", scope: "1-1", target: "", targetLabel: "", peerOnline: false, memberNames: {} };
  var rounds = new Map();

  function nameOf(id) {
    if (!id) return "";
    if (ctx.memberNames && ctx.memberNames[id]) return ctx.memberNames[id];
    var m = /^slot-(\\d+)$/i.exec(String(id));
    return m ? "unknown" + Number(m[1]) : String(id);
  }

  function rollD6() {
    var buf = new Uint32Array(1);
    crypto.getRandomValues(buf);
    return (buf[0] % 6) + 1;
  }

  function buildSummaryCard(r) {
    var players = Object.keys(r.rolls);
    var maxVal = -1;
    for (var i = 0; i < players.length; i++) {
      if (r.rolls[players[i]] > maxVal) maxVal = r.rolls[players[i]];
    }
    var winners = players.filter(function (id) { return r.rolls[id] === maxVal; });
    var isDraw = winners.length >= 2;
    var losers = isDraw ? [] : players.filter(function (id) { return winners.indexOf(id) === -1; });
    var entries = players.map(function (id) {
      return { id: id, moveLabel: r.rolls[id] + " điểm" };
    });
    return {
      cardId: r.roundId,
      title: "Tung Xúc Xắc",
      status: "summary",
      body: "Đã mở kết quả tung xúc xắc (Core tự hiển thị màu Thắng/Thua)",
      isDraw: isDraw,
      winnerIds: isDraw ? [] : winners,
      loserIds: losers,
      entries: entries
    };
  }

  function ensureRound(id) {
    if (!rounds.has(id)) rounds.set(id, { roundId: id, rolls: {}, done: false });
    return rounds.get(id);
  }

  function applyMsg(msg) {
    if (!msg || !msg.payload || typeof msg.payload !== "object") return;
    var p = msg.payload;
    if (p.op === "challenge" && p.roundId && typeof p.roll === "number") {
      var r = ensureRound(p.roundId);
      r.rolls[msg.from || p.player] = p.roll;
    } else if (p.op === "reply" && p.roundId && typeof p.roll === "number") {
      var r2 = ensureRound(p.roundId);
      r2.rolls[msg.from || p.player] = p.roll;
      r2.done = true;
    }
  }

  function render() {
    document.getElementById("roomTitle").textContent = "Phòng: " + (ctx.targetLabel || "Chưa chọn");
    document.getElementById("statusBadge").textContent = ctx.scope === "group" ? "Nhóm" : (ctx.peerOnline ? "Online" : "Offline");
    document.getElementById("rollBtn").disabled = !ctx.target || (ctx.scope === "1-1" && !ctx.peerOnline);
    document.getElementById("warnDemoBtn").disabled = !ctx.target || (ctx.scope === "1-1" && !ctx.peerOnline);

    var box = document.getElementById("roundsList");
    box.innerHTML = "";
    var arr = Array.from(rounds.values()).slice(-6).reverse();
    for (var i = 0; i < arr.length; i++) {
      var r = arr[i];
      var row = document.createElement("div");
      row.className = "item";
      var txt = Object.keys(r.rolls).map(function (id) {
        return nameOf(id) + ": " + r.rolls[id];
      }).join(" vs ");
      var spanL = document.createElement("span");
      spanL.textContent = txt || r.roundId;
      var spanR = document.createElement("span");
      spanR.className = "muted";
      spanR.textContent = r.done ? "Đã xong" : "Đang chờ";
      row.append(spanL, spanR);
      box.append(row);
    }
  }

  document.getElementById("rollBtn").addEventListener("click", function () {
    if (!ctx.target) return;
    var rid = "dice_" + Date.now().toString(36);
    var v = rollD6();
    var r = ensureRound(rid);
    r.rolls[ctx.me] = v;
    window.parent.postMessage({
      source: "itp-plugin",
      type: "send",
      scope: ctx.scope,
      target: ctx.target,
      channel: CHANNEL,
      payload: { op: "challenge", roundId: rid, player: ctx.me, roll: v },
      card: {
        cardId: rid,
        title: "Tung Xúc Xắc",
        status: "open",
        body: nameOf(ctx.me) + " vừa tung xong (" + v + " điểm). Bạn bấm nút để tung đối đầu!",
        actions: [{ id: "roll_back", label: "Tung trả đòn", icon: "fa-solid fa-dice", mode: "invoke" }]
      }
    }, "*");
    render();
  });

  document.getElementById("warnDemoBtn").addEventListener("click", function () {
    if (!ctx.target) return;
    var rid = "warn_" + Date.now().toString(36);
    window.parent.postMessage({
      source: "itp-plugin",
      type: "send",
      scope: ctx.scope,
      target: ctx.target,
      channel: CHANNEL,
      payload: { op: "notice", roundId: rid },
      card: {
        cardId: rid,
        title: "Cảnh báo từ tiện ích",
        status: "summary",
        tone: "warn",
        body: "Ví dụ thẻ cảnh báo màu vàng gửi từ " + nameOf(ctx.me),
        resultText: nameOf(ctx.me) + " gửi thông báo kiểm tra trạng thái màu vàng!"
      }
    }, "*");
  });

  window.addEventListener("message", function (ev) {
    var d = ev.data;
    if (!d || d.source !== "itp-host") return;
    if (d.type === "init" || d.type === "context") {
      if (d.context) ctx = d.context;
      if (Array.isArray(d.history)) {
        rounds.clear();
        for (var i = 0; i < d.history.length; i++) applyMsg(d.history[i]);
      }
      render();
    } else if (d.type === "rx") {
      applyMsg(d.msg);
      render();
    } else if (d.type === "card_action" && d.actionId === "roll_back") {
      if (d.context) ctx = d.context;
      if (Array.isArray(d.history)) {
        rounds.clear();
        for (var j = 0; j < d.history.length; j++) applyMsg(d.history[j]);
      }
      var r = ensureRound(d.cardId);
      r.rolls[ctx.me] = rollD6();
      r.done = true;
      window.parent.postMessage({
        source: "itp-plugin",
        type: "send",
        scope: ctx.scope,
        target: ctx.target,
        channel: CHANNEL,
        payload: { op: "reply", roundId: d.cardId, player: ctx.me, roll: r.rolls[ctx.me] },
        card: buildSummaryCard(r)
      }, "*");
      render();
    }
  });

  window.parent.postMessage({ source: "itp-plugin", type: "ready" }, "*");
})();
</script>
</body>
</html>`;
