export const manifest = {
  id: "rps",
  name: "Kéo Búa Bao",
  version: "1.0.0",
  mode: "ui",
  presentation: "popup",
  icon: "fa-solid fa-hand-scissors",
  description: "Đấu 1-1 hoặc Nhóm: người đầu ra đòn bị ẩn, đối phương trả lời là mở kết quả",
  channels: ["plg:rps:match"],
  softPrefs: {
    commands: {
      fastMaxBytes: 8192,
    },
  },
};

export const uiHtml = `<!DOCTYPE html>
<html lang="vi">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>Kéo Búa Bao · ITP Plugin</title>
<style>
  :root {
    --bg: #0f1419;
    --surface: #161d24;
    --surface2: #1e2730;
    --border: #2a3540;
    --text: #e6edf3;
    --muted: #8b9bb0;
    --accent: #1f8f6e;
    --accent2: #7c5cff;
    --warn: #d99b26;
    --win: #26c281;
    --lose: #d94c4c;
  }
  * { box-sizing: border-box; }
  html, body {
    margin: 0; padding: 0; background: var(--bg); color: var(--text);
    font-family: "Segoe UI", system-ui, -apple-system, sans-serif; font-size: 13px;
  }
  .wrap { padding: 14px; display: flex; flex-direction: column; gap: 12px; min-height: 100vh; }
  .room-banner {
    background: var(--surface); border: 1px solid var(--border); border-radius: 10px;
    padding: 10px 12px; display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap;
  }
  .room-title { font-weight: 600; display: flex; align-items: center; gap: 8px; }
  .pill {
    font-size: 11px; padding: 2px 8px; border-radius: 99px;
    background: var(--surface2); color: var(--muted); border: 1px solid var(--border);
  }
  .pill.group { color: #c4b5fd; border-color: rgba(124,92,255,0.5); }
  .pill.dm { color: #6ae6b9; border-color: rgba(31,143,110,0.5); }

  .arena {
    background: var(--surface); border: 1px solid var(--border); border-radius: 12px;
    padding: 14px; display: flex; flex-direction: column; gap: 12px;
  }
  .status-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
  .status-main { font-size: 14px; font-weight: 600; display: flex; align-items: center; gap: 8px; }
  .sub-note { font-size: 12px; color: var(--muted); }

  .choices { display: grid; grid-template-columns: repeat(3, 1fr); gap: 10px; }
  .choice-btn {
    background: var(--surface2); border: 1.5px solid var(--border); border-radius: 12px;
    padding: 14px 8px; color: var(--text); cursor: pointer;
    display: flex; flex-direction: column; align-items: center; gap: 8px;
    transition: transform 0.1s, border-color 0.12s, background 0.12s;
  }
  .choice-btn:hover:not(:disabled) {
    transform: translateY(-2px); border-color: var(--accent); background: rgba(31,143,110,0.14);
  }
  .choice-btn.selected {
    border-color: var(--win); background: rgba(38,194,129,0.18); box-shadow: 0 0 0 1px rgba(38,194,129,0.35);
  }
  .choice-btn:disabled { opacity: 0.45; cursor: not-allowed; }
  .choice-label { font-weight: 600; font-size: 13px; }
  .choice-hint { font-size: 11px; color: var(--muted); }

  .players-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 8px; }
  .player-card {
    background: var(--bg); border: 1px solid var(--border); border-radius: 10px;
    padding: 10px; display: flex; align-items: center; justify-content: space-between; gap: 8px;
  }
  .player-card.winner { border-color: var(--win); background: rgba(38,194,129,0.12); }
  .player-card.loser { border-color: rgba(217,76,76,0.45); opacity: 0.85; }
  .player-name { font-weight: 600; display: flex; align-items: center; gap: 6px; min-width: 0; overflow: hidden; text-overflow: ellipsis; }
  .player-move { display: flex; align-items: center; gap: 6px; font-size: 12px; flex-shrink: 0; }

  .result-banner {
    border-radius: 10px; padding: 11px 14px; display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap;
    background: rgba(38,194,129,0.14); border: 1px solid rgba(38,194,129,0.45);
  }
  .result-banner.draw { background: rgba(217,155,38,0.14); border-color: rgba(217,155,38,0.45); }
  .result-banner.lose { background: rgba(217,76,76,0.14); border-color: rgba(217,76,76,0.45); }
  .result-title { font-weight: 700; font-size: 14px; display: flex; align-items: center; gap: 8px; }

  .actions-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
  .btn {
    background: var(--surface2); color: var(--text); border: 1px solid var(--border);
    border-radius: 8px; padding: 7px 12px; font: inherit; font-weight: 600; cursor: pointer;
    display: inline-flex; align-items: center; gap: 6px;
  }
  .btn:hover:not(:disabled) { filter: brightness(1.12); }
  .btn.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
  .btn:disabled { opacity: 0.45; cursor: not-allowed; }

  .history-box {
    background: var(--surface); border: 1px solid var(--border); border-radius: 10px;
    padding: 10px 12px; display: flex; flex-direction: column; gap: 6px;
  }
  .history-title { font-size: 11px; font-weight: 700; color: var(--muted); text-transform: uppercase; letter-spacing: 0.04em; }
  .history-list { display: flex; flex-direction: column; gap: 5px; max-height: 140px; overflow-y: auto; }
  .history-item {
    display: flex; align-items: center; justify-content: space-between; gap: 8px;
    padding: 5px 8px; border-radius: 7px; background: var(--bg); font-size: 12px;
  }
  .hidden { display: none !important; }
  .svg-ic { width: 32px; height: 32px; display: inline-block; flex-shrink: 0; }
  .svg-sm { width: 18px; height: 18px; display: inline-block; flex-shrink: 0; }
</style>
</head>
<body>
<div class="wrap">
  <div class="room-banner">
    <div class="room-title">
      <span id="roomScopeIcon"></span>
      <span id="roomLabel">Chưa chọn phòng</span>
    </div>
    <span id="roomModePill" class="pill">--</span>
  </div>

  <div class="arena">
    <div class="status-head">
      <div class="status-main" id="roundStatusText">Chọn Kéo, Búa hoặc Bao để gửi đòn ẩn</div>
      <span class="sub-note" id="roundSubText">Đối phương không thể xem trước lựa chọn của bạn</span>
    </div>

    <div class="choices" id="choicesRow">
      <button type="button" class="choice-btn" data-choice="rock" id="btnRock">
        <span class="svg-ic" data-svg="rock"></span>
        <span class="choice-label">Búa</span>
        <span class="choice-hint">Thắng Kéo</span>
      </button>
      <button type="button" class="choice-btn" data-choice="paper" id="btnPaper">
        <span class="svg-ic" data-svg="paper"></span>
        <span class="choice-label">Bao</span>
        <span class="choice-hint">Thắng Búa</span>
      </button>
      <button type="button" class="choice-btn" data-choice="scissors" id="btnScissors">
        <span class="svg-ic" data-svg="scissors"></span>
        <span class="choice-label">Kéo</span>
        <span class="choice-hint">Thắng Bao</span>
      </button>
    </div>

    <div id="playersGrid" class="players-grid"></div>

    <div id="resultBanner" class="result-banner hidden">
      <div class="result-title" id="resultTitle"></div>
      <span class="sub-note" id="resultDetail"></span>
    </div>

    <div class="actions-row">
      <button type="button" class="btn hidden" id="finalizeGroupBtn">Chốt ván &amp; Mở kết quả</button>
      <button type="button" class="btn primary hidden" id="newRoundBtn">Chơi ván mới</button>
    </div>
  </div>

  <div class="history-box">
    <div class="history-title">Lịch sử gần đây (trong RAM)</div>
    <div id="historyList" class="history-list"></div>
  </div>
</div>

<script>
(function () {
  const CHANNEL = "plg:rps:match";
  const SVGS = {
    rock: '<svg viewBox="0 0 24 24" fill="none" stroke="#f59e0b" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M9 11V6a1.5 1.5 0 0 1 3 0v5"/><path d="M12 10V5.5a1.5 1.5 0 0 1 3 0V11"/><path d="M15 11V7a1.5 1.5 0 0 1 3 0v6a6 6 0 0 1-6 6h-2a6 6 0 0 1-6-6v-2a1.5 1.5 0 0 1 3 0v1"/><path d="M6 12V8.5a1.5 1.5 0 0 1 3 0V11"/></svg>',
    paper: '<svg viewBox="0 0 24 24" fill="none" stroke="#38bdf8" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M18 11V6a1.5 1.5 0 0 0-3 0v4"/><path d="M15 10V4.5a1.5 1.5 0 0 0-3 0V10"/><path d="M12 10V5.5a1.5 1.5 0 0 0-3 0V11"/><path d="M9 12V8.5a1.5 1.5 0 0 0-3 0V14a6 6 0 0 0 6 6h1.5a5.5 5.5 0 0 0 5.5-5.5V11a1.5 1.5 0 0 0-3 0"/></svg>',
    scissors: '<svg viewBox="0 0 24 24" fill="none" stroke="#a78bfa" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="6" cy="6" r="2.5"/><circle cx="6" cy="18" r="2.5"/><path d="M8.1 7.5 19 17"/><path d="M8.1 16.5 19 7"/></svg>',
    hidden: '<svg viewBox="0 0 24 24" fill="none" stroke="#eab308" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="11" width="16" height="9" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/></svg>',
    win: '<svg viewBox="0 0 24 24" fill="none" stroke="#26c281" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M8 21h8"/><path d="M12 17v4"/><path d="M7 4h10v5a5 5 0 0 1-10 0V4Z"/><path d="M17 5h3v2a3 3 0 0 1-3 3"/><path d="M7 5H4v2a3 3 0 0 0 3 3"/></svg>',
    draw: '<svg viewBox="0 0 24 24" fill="none" stroke="#d99b26" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="9" cy="12" r="5"/><circle cx="15" cy="12" r="5"/></svg>',
    group: '<svg viewBox="0 0 24 24" fill="none" stroke="#a78bfa" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="3"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a3 3 0 0 1 0 5.74"/></svg>',
    dm: '<svg viewBox="0 0 24 24" fill="none" stroke="#6ae6b9" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/></svg>'
  };
  const LABELS = { rock: "Búa", paper: "Bao", scissors: "Kéo" };
  const BEATS = { rock: "scissors", scissors: "paper", paper: "rock" };

  for (const el of document.querySelectorAll("[data-svg]")) {
    el.innerHTML = SVGS[el.dataset.svg] || "";
  }

  // Pure-JS FIPS 180-4 SHA-256 (works inside opaque-origin sandbox iframes too)
  const K256 = new Uint32Array([
    0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,
    0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,
    0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,
    0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,
    0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,
    0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,
    0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,
    0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2
  ]);
  function sha256Hex(str) {
    const bytes = new TextEncoder().encode(str);
    const bitLen = bytes.length * 8;
    const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
    const buf = new Uint8Array(paddedLen);
    buf.set(bytes);
    buf[bytes.length] = 0x80;
    const view = new DataView(buf.buffer);
    view.setUint32(paddedLen - 8, Math.floor(bitLen / 4294967296), false);
    view.setUint32(paddedLen - 4, bitLen >>> 0, false);

    let h0=0x6a09e667,h1=0xbb67ae85,h2=0x3c6ef372,h3=0xa54ff53a,h4=0x510e527f,h5=0x9b05688c,h6=0x1f83d9ab,h7=0x5be0cd19;
    const w = new Uint32Array(64);
    const rotr = (x, n) => (x >>> n) | (x << (32 - n));
    for (let off = 0; off < paddedLen; off += 64) {
      for (let i = 0; i < 16; i++) w[i] = view.getUint32(off + i * 4, false);
      for (let i = 16; i < 64; i++) {
        const s0 = rotr(w[i-15],7) ^ rotr(w[i-15],18) ^ (w[i-15] >>> 3);
        const s1 = rotr(w[i-2],17) ^ rotr(w[i-2],19) ^ (w[i-2] >>> 10);
        w[i] = (w[i-16] + s0 + w[i-7] + s1) >>> 0;
      }
      let a=h0,b=h1,c=h2,d=h3,e=h4,f=h5,g=h6,h=h7;
      for (let i = 0; i < 64; i++) {
        const S1 = rotr(e,6) ^ rotr(e,11) ^ rotr(e,25);
        const ch = (e & f) ^ ((~e) & g);
        const t1 = (h + S1 + ch + K256[i] + w[i]) >>> 0;
        const S0 = rotr(a,2) ^ rotr(a,13) ^ rotr(a,22);
        const maj = (a & b) ^ (a & c) ^ (b & c);
        const t2 = (S0 + maj) >>> 0;
        h=g; g=f; f=e; e=(d+t1)>>>0; d=c; c=b; b=a; a=(t1+t2)>>>0;
      }
      h0=(h0+a)>>>0; h1=(h1+b)>>>0; h2=(h2+c)>>>0; h3=(h3+d)>>>0;
      h4=(h4+e)>>>0; h5=(h5+f)>>>0; h6=(h6+g)>>>0; h7=(h7+h)>>>0;
    }
    return [h0,h1,h2,h3,h4,h5,h6,h7].map(x => x.toString(16).padStart(8,"0")).join("");
  }

  function randomHex(nBytes) {
    const arr = new Uint8Array(nBytes);
    crypto.getRandomValues(arr);
    return Array.from(arr, b => b.toString(16).padStart(2, "0")).join("");
  }

  let ctx = { me: "", myName: "", roomKey: "", scope: "1-1", target: "", targetLabel: "", peerOnline: false, onlineMembers: [], allMembers: [], memberNames: {} };
  const rooms = new Map(); // roomKey -> { rounds: Map<roundId, round>, activeRoundId: string|null }
  const mySecrets = new Map(); // roundId -> { choice, salt, commit }

  function nameOf(id) {
    if (!id) return "";
    if (ctx.memberNames && ctx.memberNames[id]) return ctx.memberNames[id];
    const m = /^slot-(\\d+)$/i.exec(String(id));
    return m ? "unknown" + Number(m[1]) : String(id);
  }

  function ensureRoom(rk) {
    if (!rooms.has(rk)) rooms.set(rk, { rounds: new Map(), activeRoundId: null });
    return rooms.get(rk);
  }

  function sendWire(payload, roomOverride, card = null) {
    const scope = roomOverride ? roomOverride.scope : ctx.scope;
    const target = roomOverride ? roomOverride.target : ctx.target;
    window.parent.postMessage({
      source: "itp-plugin",
      type: "send",
      scope,
      target,
      channel: CHANNEL,
      payload,
      card,
    }, "*");
  }

  function makeOpenCard(round) {
    const scopeNote = round.scope === "group"
      ? ("Đã có " + Object.keys(round.commits).length + " người ra đòn (ẩn). Chọn đòn để tham gia:")
      : (nameOf(round.initiator) + " vừa ra đòn (đang ẩn bằng SHA-256). Trả lời ngay hoặc mở popup:");
    return {
      cardId: round.roundId,
      title: "Kéo Búa Bao",
      status: "open",
      body: scopeNote,
      actions: [
        { id: "rock", label: "Búa", icon: "fa-solid fa-hand-back-fist" },
        { id: "paper", label: "Bao", icon: "fa-solid fa-hand" },
        { id: "scissors", label: "Kéo", icon: "fa-solid fa-hand-scissors" },
      ],
    };
  }

  function makeSummaryCard(round) {
    const entries = Object.entries(round.reveals).map(([id, c]) => ({ id, moveLabel: LABELS[c] || c }));
    const movesTxt = entries.map((e) => nameOf(e.id) + ": " + e.moveLabel).join(" · ");
    const winnerIds = round.outcome?.winners || [];
    const loserIds = entries.map((e) => e.id).filter((id) => !round.outcome?.isDraw && !winnerIds.includes(id));
    const winTxt = round.outcome?.isDraw
      ? "Kết quả: HÒA! (" + movesTxt + ")"
      : ("Thắng: " + winnerIds.map(nameOf).join(", ") + " · " + movesTxt);
    return {
      cardId: round.roundId,
      title: "Kéo Búa Bao",
      status: "summary",
      body: "Ván đấu đã mở & kiểm chứng SHA-256 hợp lệ",
      resultText: winTxt,
      isDraw: Boolean(round.outcome?.isDraw),
      winnerIds,
      loserIds,
      entries,
    };
  }

  function computeOutcome(revealsObj) {
    const entries = Object.entries(revealsObj);
    if (entries.length < 2) return null;
    const distinct = new Set(entries.map(([, c]) => c));
    if (distinct.size !== 2) {
      return { isDraw: true, winners: [], winningChoice: null };
    }
    const pair = [...distinct];
    const winChoice = BEATS[pair[0]] === pair[1] ? pair[0] : pair[1];
    const winners = entries.filter(([, c]) => c === winChoice).map(([p]) => p);
    return { isDraw: false, winners, winningChoice: winChoice };
  }

  function maybeAutoReveal(roomKey, round) {
    if (!round || round.status === "revealed") return;
    const committedPlayers = Object.keys(round.commits);
    if (committedPlayers.length < 2) return;

    if (round.scope === "1-1") {
      // In 1-1, reply sends choice+salt immediately and initiator auto-reveals
      const allRevealed = committedPlayers.every((p) => Boolean(round.reveals[p]));
      if (allRevealed) {
        round.status = "revealed";
        round.outcome = computeOutcome(round.reveals);
      }
      return;
    }

    // Group mode: auto-reveal once all online members have committed OR after finalize
    const onlineSet = ctx.roomKey === roomKey ? ctx.onlineMembers : [];
    const everyoneOnlineCommitted = onlineSet.length >= 2 && onlineSet.every((m) => Boolean(round.commits[m]));
    if (everyoneOnlineCommitted || round.finalized) {
      round.finalized = true;
      const sec = mySecrets.get(round.roundId);
      if (sec && round.commits[ctx.me] && !round.myRevealed) {
        round.myRevealed = true;
        round.reveals[ctx.me] = sec.choice;
        sendWire(
          { op: "reveal", roundId: round.roundId, player: ctx.me, choice: sec.choice, salt: sec.salt, ts: Date.now() },
          { scope: round.scope, target: round.target }
        );
      }
      if (committedPlayers.every((p) => Boolean(round.reveals[p]))) {
        round.status = "revealed";
        round.outcome = computeOutcome(round.reveals);
        window.parent.postMessage({
          source: "itp-plugin",
          type: "card_update",
          scope: round.scope,
          target: round.target,
          card: makeSummaryCard(round),
        }, "*");
      }
    }
  }

  function applyPacket(msg, isHistoryReplay) {
    if (!msg || !msg.payload || typeof msg.payload !== "object") return;
    const p = msg.payload;
    const roundId = typeof p.roundId === "string" ? p.roundId : "";
    if (!roundId) return;

    const rk = msg.roomKey || (msg.scope === "group" ? "grp:" + msg.groupId : "dm:" + (msg.mine ? msg.target : msg.from));
    if (!rk) return;
    const room = ensureRoom(rk);
    const scope = msg.scope === "group" ? "group" : "1-1";
    const target = scope === "group" ? (msg.groupId || rk.slice(4)) : rk.slice(3);

    let r = room.rounds.get(roundId);
    if (!r) {
      r = {
        roundId,
        roomKey: rk,
        scope,
        target,
        initiator: p.initiator || msg.from || ctx.me,
        createdAt: Number(p.ts) || Number(msg.ts) || Date.now(),
        commits: {},
        reveals: {},
        finalized: false,
        myRevealed: false,
        status: "open",
        outcome: null,
      };
      room.rounds.set(roundId, r);
      room.activeRoundId = roundId;
    }

    if (p.op === "challenge" && typeof p.commit === "string" && /^[0-9a-f]{64}$/.test(p.commit)) {
      const who = String(p.initiator || msg.from || "");
      if (who && !r.commits[who]) r.commits[who] = p.commit;
      room.activeRoundId = roundId;
    } else if (p.op === "commit" && typeof p.commit === "string" && /^[0-9a-f]{64}$/.test(p.commit)) {
      const who = String(p.player || msg.from || "");
      if (who && !r.finalized && !r.commits[who]) r.commits[who] = p.commit;
    } else if (p.op === "reply" && LABELS[p.choice]) {
      const who = String(p.player || msg.from || "");
      if (who) {
        const expected = sha256Hex(roundId + ":" + who + ":" + p.choice + ":" + String(p.salt || ""));
        if (!p.commit || p.commit === expected) {
          r.commits[who] = p.commit || expected;
          r.reveals[who] = p.choice;
        }
      }
      // Initiator auto-reveals immediately on receiving 1-1 reply
      if (!isHistoryReplay && r.scope === "1-1" && r.initiator === ctx.me && !r.myRevealed) {
        const sec = mySecrets.get(roundId);
        if (sec) {
          r.myRevealed = true;
          r.reveals[ctx.me] = sec.choice;
          r.status = "revealed";
          r.outcome = computeOutcome(r.reveals);
          sendWire(
            { op: "reveal", roundId, player: ctx.me, choice: sec.choice, salt: sec.salt, ts: Date.now() },
            { scope: r.scope, target: r.target },
            makeSummaryCard(r)
          );
        }
      }
    } else if (p.op === "finalize") {
      if (Object.keys(r.commits).length >= 2) r.finalized = true;
    } else if (p.op === "reveal" && LABELS[p.choice]) {
      const who = String(p.player || msg.from || "");
      if (who) {
        const expected = sha256Hex(roundId + ":" + who + ":" + p.choice + ":" + String(p.salt || ""));
        if (!r.commits[who] || r.commits[who] === expected) {
          r.commits[who] = r.commits[who] || expected;
          r.reveals[who] = p.choice;
        }
      }
    }

    if (!isHistoryReplay) {
      maybeAutoReveal(rk, r);
    } else if (Object.keys(r.commits).length >= 2 && Object.keys(r.commits).every((k) => Boolean(r.reveals[k]))) {
      r.status = "revealed";
      r.outcome = computeOutcome(r.reveals);
    }
  }

  function startOrAnswer(choice) {
    if (!ctx.roomKey || !ctx.me) return;
    if (ctx.scope === "1-1" && !ctx.peerOnline) return;
    const room = ensureRoom(ctx.roomKey);
    const cur = room.activeRoundId ? room.rounds.get(room.activeRoundId) : null;

    // Answer an open round from someone else if we haven't committed yet
    if (cur && cur.status === "open" && !cur.finalized && !cur.commits[ctx.me]) {
      const salt = randomHex(16);
      const commit = sha256Hex(cur.roundId + ":" + ctx.me + ":" + choice + ":" + salt);
      mySecrets.set(cur.roundId, { choice, salt, commit });
      cur.commits[ctx.me] = commit;

      if (ctx.scope === "1-1") {
        cur.reveals[ctx.me] = choice;
        cur.myRevealed = true;
        sendWire({ op: "reply", roundId: cur.roundId, player: ctx.me, choice, salt, commit, ts: Date.now() });
      } else {
        sendWire({ op: "commit", roundId: cur.roundId, player: ctx.me, commit, ts: Date.now() });
      }
      maybeAutoReveal(ctx.roomKey, cur);
      render();
      return;
    }

    // Don't overwrite our own pending open round before opponent responds
    if (cur && cur.status === "open" && cur.commits[ctx.me]) return;

    const roundId = Date.now().toString(36) + "-" + randomHex(4);
    const salt = randomHex(16);
    const commit = sha256Hex(roundId + ":" + ctx.me + ":" + choice + ":" + salt);
    mySecrets.set(roundId, { choice, salt, commit });

    const r = {
      roundId,
      roomKey: ctx.roomKey,
      scope: ctx.scope,
      target: ctx.target,
      initiator: ctx.me,
      createdAt: Date.now(),
      commits: { [ctx.me]: commit },
      reveals: {},
      finalized: false,
      myRevealed: false,
      status: "open",
      outcome: null,
    };
    room.rounds.set(roundId, r);
    room.activeRoundId = roundId;
    sendWire({ op: "challenge", roundId, initiator: ctx.me, commit, ts: r.createdAt }, null, makeOpenCard(r));
    render();
  }

  function render() {
    const iconEl = document.getElementById("roomScopeIcon");
    iconEl.innerHTML = "<span class='svg-sm'>" + (ctx.scope === "group" ? SVGS.group : SVGS.dm) + "</span>";
    document.getElementById("roomLabel").textContent = ctx.targetLabel || "Chưa chọn phòng";
    const pill = document.getElementById("roomModePill");
    pill.className = "pill " + (ctx.scope === "group" ? "group" : "dm");
    pill.textContent = ctx.scope === "group"
      ? "Nhóm · " + ctx.onlineMembers.length + " đang online"
      : (ctx.peerOnline ? "1-1 · Online" : "1-1 · Offline");

    const room = ctx.roomKey ? ensureRoom(ctx.roomKey) : null;
    const round = room && room.activeRoundId ? room.rounds.get(room.activeRoundId) : null;
    const canAct = Boolean(ctx.roomKey) && (ctx.scope === "group" || ctx.peerOnline);

    const mySec = round ? mySecrets.get(round.roundId) : null;
    const iCommitted = Boolean(round && round.commits[ctx.me]);
    const buttonsLocked = !canAct || (round && round.status === "open" && iCommitted) || (round && round.status === "revealed");

    for (const btn of document.querySelectorAll(".choice-btn")) {
      const c = btn.dataset.choice;
      btn.disabled = Boolean(buttonsLocked);
      btn.classList.toggle("selected", Boolean(round && ((mySec && mySec.choice === c && iCommitted) || round.reveals[ctx.me] === c)));
    }

    const statusText = document.getElementById("roundStatusText");
    const subText = document.getElementById("roundSubText");
    if (!round) {
      statusText.textContent = canAct ? "Chọn Búa, Bao hoặc Kéo để gửi đòn ẩn" : "Hãy chọn phòng đang online để chơi";
      subText.textContent = "Lựa chọn đầu tiên sẽ được khóa ẩn cho tới khi đối phương trả lời";
    } else if (round.status === "open") {
      if (iCommitted) {
        statusText.textContent = "Đã gửi lựa chọn của bạn (đang ẩn với đối phương)";
        subText.textContent = round.scope === "1-1"
          ? "Chờ đối phương trả lời để tự động mở kết quả..."
          : "Đã có " + Object.keys(round.commits).length + " người chọn. Chờ bạn cùng nhóm trả lời...";
      } else {
        statusText.textContent = nameOf(round.initiator) + " đã ra đòn (đang ẩn)! Chọn nước đi của bạn";
        subText.textContent = "Ngay khi bạn trả lời, hệ thống sẽ kiểm chứng và công bố người thắng";
      }
    } else {
      statusText.textContent = "Ván đấu đã mở kết quả!";
      subText.textContent = "Tất cả lựa chọn đã được xác minh SHA-256 hợp lệ";
    }

    const grid = document.getElementById("playersGrid");
    grid.innerHTML = "";
    if (round) {
      const names = new Set([...Object.keys(round.commits), ...(ctx.scope === "group" ? ctx.onlineMembers : [ctx.me, ctx.target].filter(Boolean))]);
      for (const name of names) {
        const card = document.createElement("div");
        const isWin = Boolean(round.outcome && !round.outcome.isDraw && round.outcome.winners.includes(name));
        const isLose = Boolean(round.outcome && !round.outcome.isDraw && round.reveals[name] && !round.outcome.winners.includes(name));
        card.className = "player-card" + (isWin ? " winner" : isLose ? " loser" : "");

        const pName = document.createElement("div");
        pName.className = "player-name";
        pName.textContent = name === ctx.me ? nameOf(name) + " (bạn)" : nameOf(name);

        const pMove = document.createElement("div");
        pMove.className = "player-move";
        const revChoice = round.reveals[name];
        if (round.status === "revealed" && revChoice) {
          const ic = document.createElement("span");
          ic.className = "svg-sm";
          ic.innerHTML = SVGS[revChoice] || "";
          const lbl = document.createElement("span");
          lbl.textContent = LABELS[revChoice] + (isWin ? " 🏆" : "");
          pMove.append(ic, lbl);
        } else if (round.commits[name]) {
          const ic = document.createElement("span");
          ic.className = "svg-sm";
          ic.innerHTML = SVGS.hidden;
          const lbl = document.createElement("span");
          lbl.textContent = (name === ctx.me && mySec) ? LABELS[mySec.choice] + " (đang ẩn)" : "Đã chọn (ẩn)";
          pMove.append(ic, lbl);
        } else {
          const lbl = document.createElement("span");
          lbl.className = "sub-note";
          lbl.textContent = "Chưa chọn...";
          pMove.append(lbl);
        }
        card.append(pName, pMove);
        grid.append(card);
      }
    }

    const resBanner = document.getElementById("resultBanner");
    if (round && round.status === "revealed" && round.outcome) {
      resBanner.classList.remove("hidden", "draw", "lose");
      const rTitle = document.getElementById("resultTitle");
      const rDetail = document.getElementById("resultDetail");
      rTitle.innerHTML = "";
      if (round.outcome.isDraw) {
        resBanner.classList.add("draw");
        const ic = document.createElement("span");
        ic.className = "svg-sm";
        ic.innerHTML = SVGS.draw;
        rTitle.append(ic, document.createTextNode("Kết quả: HÒA!"));
        rDetail.textContent = "Các nước đi cân bằng";
      } else {
        const iWon = round.outcome.winners.includes(ctx.me);
        if (!iWon && round.reveals[ctx.me]) resBanner.classList.add("lose");
        const ic = document.createElement("span");
        ic.className = "svg-sm";
        ic.innerHTML = SVGS.win;
        rTitle.append(ic, document.createTextNode("Người thắng: " + round.outcome.winners.map(nameOf).join(", ")));
        rDetail.textContent = "Nước thắng: " + LABELS[round.outcome.winningChoice];
      }
    } else {
      resBanner.classList.add("hidden");
    }

    const finBtn = document.getElementById("finalizeGroupBtn");
    const canFinalize = Boolean(round && round.status === "open" && round.scope === "group" && Object.keys(round.commits).length >= 2 && round.commits[ctx.me] && !round.finalized);
    finBtn.classList.toggle("hidden", !canFinalize);

    const newBtn = document.getElementById("newRoundBtn");
    newBtn.classList.toggle("hidden", !(round && round.status === "revealed" && canAct));

    const histEl = document.getElementById("historyList");
    histEl.innerHTML = "";
    const finished = room ? [...room.rounds.values()].filter((x) => x.status === "revealed").slice(-6).reverse() : [];
    if (finished.length === 0) {
      const empty = document.createElement("div");
      empty.className = "sub-note";
      empty.textContent = "Chưa có ván nào kết thúc.";
      histEl.append(empty);
    } else {
      for (const h of finished) {
        const row = document.createElement("div");
        row.className = "history-item";
        const movesTxt = Object.entries(h.reveals).map(([p, c]) => nameOf(p) + ": " + LABELS[c]).join(" · ");
        const winTxt = h.outcome?.isDraw ? "Hòa" : "Thắng: " + (h.outcome?.winners || []).map(nameOf).join(", ");
        const left = document.createElement("span");
        left.textContent = movesTxt;
        const right = document.createElement("strong");
        right.textContent = winTxt;
        row.append(left, right);
        histEl.append(row);
      }
    }
  }

  for (const btn of document.querySelectorAll(".choice-btn")) {
    btn.addEventListener("click", () => startOrAnswer(btn.dataset.choice));
  }
  document.getElementById("finalizeGroupBtn").addEventListener("click", () => {
    const room = ctx.roomKey ? ensureRoom(ctx.roomKey) : null;
    const round = room && room.activeRoundId ? room.rounds.get(room.activeRoundId) : null;
    if (!round || round.status !== "open" || Object.keys(round.commits).length < 2) return;
    round.finalized = true;
    sendWire({ op: "finalize", roundId: round.roundId, by: ctx.me, ts: Date.now() });
    maybeAutoReveal(ctx.roomKey, round);
    render();
  });
  document.getElementById("newRoundBtn").addEventListener("click", () => {
    const room = ctx.roomKey ? ensureRoom(ctx.roomKey) : null;
    if (room) room.activeRoundId = null;
    render();
  });

  window.addEventListener("message", (ev) => {
    const data = ev.data;
    if (!data || data.source !== "itp-host") return;
    if (data.type === "init" || data.type === "context") {
      if (data.context) ctx = data.context;
      if (Array.isArray(data.history)) {
        for (const m of data.history) applyPacket(m, true);
      }
      render();
    } else if (data.type === "rx") {
      applyPacket(data.msg, false);
      render();
    } else if (data.type === "card_action") {
      if (data.context) ctx = data.context;
      if (Array.isArray(data.history)) {
        for (const m of data.history) applyPacket(m, true);
      }
      if (ctx.roomKey && data.cardId) {
        const rm = ensureRoom(ctx.roomKey);
        if (rm.rounds.has(data.cardId)) rm.activeRoundId = data.cardId;
      }
      if (LABELS[data.actionId]) startOrAnswer(data.actionId);
      render();
    }
  });

  window.parent.postMessage({ source: "itp-plugin", type: "ready" }, "*");
})();
</script>
</body>
</html>
`;
