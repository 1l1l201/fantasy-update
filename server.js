/**
 * 幻想 FANTASY 授权服务器 —— 独立部署版（VPS / 轻量云 / 任何能跑 Node 的机器）
 * =====================================================================
 * 为什么有这个版本：
 *   CloudBase 按调用量计费（有积分/额度概念），人一多就贵；
 *   这个版本跑在自己的机器上，**月租固定、调用量不限**。
 *
 * 特点：
 *   - 纯 Node.js，零第三方依赖（不用 npm install）
 *   - 数据存同目录 data.json（自动备份 data.json.bak）
 *   - 接口路径 / 返回字段与原 CloudBase 版**完全一致**，
 *     客户端和管理器只需要把「服务器地址」改成 http://你的IP:8787
 *
 * 启动：
 *   node server.js
 *   或  set PORT=8787 && node server.js
 *
 * 默认管理员密钥：change-me-please-123456（第一次登录后立刻用管理器改掉）
 */

const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const PORT = Number(process.env.PORT) || 8787;
const DATA_FILE = path.join(__dirname, "data.json");
const BACKUP_FILE = DATA_FILE + ".bak";

const DEFAULT_ADMIN_KEY = "change-me-please-123456";
const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const OFFSET_PAD = "3f8ac1527e19b466d203954ce82b71af";   // 与 DLL 构建期一致，别改
// 暴力杀戮 .fxbrut 服务器独占密钥：只在 /api/login 中对该卡已授权 enh 时下发。
const BRUTE_KEY_HEX = "f96234995164068225aa3e9d3b06ff13e140cf48945b735ac2e0770b08e06d16";
const BRUTE_NONCE_HEX = "b201d280f02901632ce64014";
function grantBruteKey(r) {
  if (r && r.ok && r.enh) {
    r.brute_key = BRUTE_KEY_HEX;
    r.brute_nonce = BRUTE_NONCE_HEX;
  }
  return r;
}
const DAY_MS = 24 * 60 * 60 * 1000;

/* ---------------- 存储 ---------------- */

let DB = { settings: {}, cards: {}, announcements: [] };

function loadDb() {
  try {
    if (fs.existsSync(DATA_FILE)) {
      const s = fs.readFileSync(DATA_FILE, "utf8");
      const o = JSON.parse(s);
      DB.settings = o.settings || {};
      DB.cards = o.cards || {};
      DB.announcements = Array.isArray(o.announcements) ? o.announcements : [];
      console.log("[db] 载入", Object.keys(DB.cards).length, "张卡密");
      return;
    }
  } catch (e) {
    console.error("[db] 读取失败，尝试备份:", e.message);
    try {
      if (fs.existsSync(BACKUP_FILE)) {
        const o = JSON.parse(fs.readFileSync(BACKUP_FILE, "utf8"));
        DB.settings = o.settings || {};
        DB.cards = o.cards || {};
        DB.announcements = o.announcements || [];
        console.log("[db] 已从备份恢复");
        return;
      }
    } catch (e2) { console.error("[db] 备份也坏了:", e2.message); }
  }
  console.log("[db] 新建数据库");
}

let saveTimer = null;
function saveDb(now) {
  const doSave = () => {
    try {
      const tmp = DATA_FILE + ".tmp";
      fs.writeFileSync(tmp, JSON.stringify(DB, null, 1), "utf8");
      if (fs.existsSync(DATA_FILE)) {
        try { fs.copyFileSync(DATA_FILE, BACKUP_FILE); } catch (e) {}
      }
      fs.renameSync(tmp, DATA_FILE);
    } catch (e) {
      console.error("[db] 保存失败:", e.message);
    }
  };
  if (now) { if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; } doSave(); return; }
  if (saveTimer) return;
  saveTimer = setTimeout(() => { saveTimer = null; doSave(); }, 250);
}

/* ---------------- 业务逻辑 ---------------- */

function normalizeCard(s) { return String(s || "").trim().toUpperCase(); }

function randomCard() {
  const bytes = crypto.randomBytes(30);
  let out = "";
  for (const b of bytes) out += B32[b & 31];
  const groups = [];
  for (let i = 0; i < 30; i += 5) groups.push(out.slice(i, i + 5));
  return "FX-" + groups.join("-");
}

function getSetting(key, def) {
  const v = DB.settings[key];
  return v === undefined || v === null ? def : String(v);
}
function setSetting(key, value) {
  DB.settings[key] = String(value);
  saveDb();
  return value;
}
// 首页公告/广告牌内容版本：仅管理员上传新公告或保存广告牌时变化。
function bumpContentVer() {
  return setSetting("content_ver", Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 8));
}
/* ---------------- 首页广告牌：三个广告位 ---------------- */
function cleanAds(input) {
  let arr = input;
  if (typeof arr === "string") { try { arr = JSON.parse(arr); } catch (e) { arr = []; } }
  if (!Array.isArray(arr)) arr = [];
  const out = [];
  for (let i = 0; i < 3; ++i) {
    const src = (arr[i] && typeof arr[i] === "object") ? arr[i] : {};
    const image = String(src.image || "");
    // 只接收管理器上传的 JPEG data URL；图片固定 808×200 / 4.04:1，单张上限约 1.3MB。
    out.push({ image: /^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(image) ? image.slice(0, 2000000) : "" });
  }
  return out;
}
function getAds() { return cleanAds(getSetting("billboard", "")); }
function getAdminKey() {
  if (!DB.settings.admin_key) { DB.settings.admin_key = DEFAULT_ADMIN_KEY; saveDb(); }
  return DB.settings.admin_key;
}
function getCharity() { return Number(getSetting("charity", "0")) ? 1 : 0; }
function setCharity(on) { return setSetting("charity", on ? 1 : 0); }
function isOffline() { return getSetting("online", "1") === "0"; }

/* ---- 「暴力杀戮」按卡授权：存 settings.enh_cards（逗号分隔） ---- */
function enhList() {
  return String(getSetting("enh_cards", "") || "")
    .split(/[,\s|]+/).map(normalizeCard).filter((x) => x.length > 0);
}
function enhAuthorized(card) {
  const c = normalizeCard(card);
  return c ? enhList().includes(c) : false;
}
function enhSet(card, on) {
  const c = normalizeCard(card);
  if (!c) return false;
  const l = enhList();
  const has = l.includes(c);
  let out = l;
  if (on && !has) out = l.concat([c]);
  if (!on && has) out = l.filter((x) => x !== c);
  setSetting("enh_cards", out.join(","));
  return true;
}

/* ---- 卡密校验 ---- */
function durationSeconds(info) {
  if (!info) return 0;
  const ds = Number(info.duration_sec);
  if (Number.isFinite(ds) && ds > 0) return ds;
  const d = Number(info.days);
  return (Number.isFinite(d) && d > 0) ? d * 86400 : 0;
}

function checkCard(card, machine) {
  const c = normalizeCard(card);
  if (!c) return { ok: false, code: "EMPTY", msg: "卡密为空" };

  const info = DB.cards[c];
  if (!info) return { ok: false, code: "NOT_FOUND", msg: "卡密不存在" };

  if (info.revoked) {
    if (Number(info.strikes) >= 3)
      return { ok: false, code: "FROZEN", msg: "你的卡密已冻结，请找管理员解释" };
    return { ok: false, code: "REVOKED", msg: "卡密已被封禁" };
  }

  if (info.bind) {
    if (!machine) return { ok: false, code: "NO_MACHINE", msg: "该卡需绑定机器，但未上报机器码" };
    if (!info.machine) { info.machine = String(machine); saveDb(); }
    else if (info.machine !== String(machine))
      return { ok: false, code: "MACHINE_MISMATCH", msg: "卡密与当前机器不匹配（绑定卡不能换机）" };
  }

  const now = Date.now();
  const durSec = durationSeconds(info);
  if (durSec > 0) {
    let expireAt = Number(info.expire_at) || 0;
    if (!info.activated_at) {
      expireAt = now + Math.round(durSec * 1000);
      info.activated_at = now;
      info.expire_at = expireAt;
      saveDb();
    }
    if (now >= expireAt) return { ok: false, code: "EXPIRED", msg: "卡密已过期", expireAt };
    return {
      ok: true, code: "OK", msg: "授权有效",
      daysLeft: Math.ceil((expireAt - now) / DAY_MS),   // 不满 1 天按 1 天算
      expireAt,
      enh: enhAuthorized(c),
    };
  }
  return { ok: true, code: "OK", msg: "授权有效（永久）", daysLeft: -1, expireAt: 0, enh: enhAuthorized(c) };
}

/* ---------------- 路由 ---------------- */

function handle(apiPath, method, headers, body) {
  if (apiPath === "/api/ping") {
    return { status: 200, data: { ok: true, name: "fantasy-auth", time: Date.now(), dbReady: true, vps: true } };
  }

  const hdrKey = headers["x-admin-key"] || "";

  // ---------- 公开接口 ----------
  if (apiPath === "/api/announcement") {
    const rows = DB.announcements
      .filter((a) => !a.deleted)
      .sort((a, b) => Number(b.time) - Number(a.time));
    const latest = rows[0] || null;
    return { status: 200, data: {
      ok: true,
      announcement: latest,
      title: latest ? latest.title : "",
      content: latest ? latest.content : "",
      time: latest ? Number(latest.time) : 0,
      list: rows.slice(0, 50).map((a) => ({ title: a.title, content: a.content, time: Number(a.time) })),
    } };
  }

  if (apiPath === "/api/billboard") {
    return { status: 200, data: { ok: true, ads: getAds() } };
  }

  if (apiPath === "/api/config") {
    return { status: 200, data: {
      ok: true, name: "Fantasy", ver: "gate1", heartbeatSec: 60,
      charity: getCharity(), online: isOffline() ? 0 : 1,
      contentVer: getSetting("content_ver", ""),
    } };
  }

  if (apiPath === "/api/login" && method === "POST") {
    if (isOffline()) return { status: 200, data: { ok: false, code: "OFFLINE", msg: "服务器已关停" } };
    if (getCharity())
      return { status: 200, data: { ok: true, code: "OK", msg: "公益模式已开启", daysLeft: -1, expireAt: 0, enh: true } };
    const r = checkCard(body.card, body.machine);
    if (r.ok) {
      const c = normalizeCard(body.card);
      if (DB.cards[c]) {
        DB.cards[c].last_login = Date.now();
        DB.cards[c].last_machine = String(body.machine || "");
        saveDb();
      }
    }
    return { status: 200, data: grantBruteKey(r) };
  }

  if (apiPath === "/api/offsets" && method === "POST") {
    if (isOffline()) return { status: 200, data: { ok: false, code: "OFFLINE", msg: "服务器已关停" } };

    // 构建闸门：只给官方构建下发偏移
    {
      const needBuild = getSetting("build", "");
      const gotBuild = String(body.build || "");
      if (needBuild && gotBuild !== needBuild)
        return { status: 200, data: { ok: false, code: "BUILD", msg: "客户端版本过旧，请更新后再用" } };
      if (needBuild && gotBuild === needBuild) {
        const gotCrc = String(body.crc || "").toLowerCase();
        const savedCrc = String(getSetting("build_crc", "")).toLowerCase();
        if (gotCrc) {
          const list = savedCrc.split(/[,\s|]+/).filter((x) => x.length > 0);
          if (list.length === 0) setSetting("build_crc", gotCrc);
          else if (!list.includes(gotCrc))
            return { status: 200, data: { ok: false, code: "BUILD", msg: "客户端文件被修改，拒绝下发" } };
        }
      }
    }

    if (!getCharity()) {
      const r = checkCard(body.card, body.machine);
      if (!r.ok) return { status: 200, data: { ok: false, code: r.code, msg: r.msg } };
    }
    const salt = crypto.randomBytes(8).toString("hex");
    const der = crypto.createHash("sha256")
      .update(String(body.card || "") + "|" + String(body.machine || "") + "|" + salt)
      .digest();
    const padBuf = Buffer.from(OFFSET_PAD, "hex");
    const wrapped = Buffer.alloc(16);
    for (let i = 0; i < 16; ++i) wrapped[i] = padBuf[i] ^ der[i];
    return { status: 200, data: { ok: true, salt, pad: wrapped.toString("hex") } };
  }

  if (apiPath === "/api/report" && method === "POST") {
    const c = normalizeCard(body.card);
    const info = DB.cards[c];
    if (!info) return { status: 200, data: { ok: false, code: "NOT_FOUND" } };
    const strikes = (Number(info.strikes) || 0) + 1;
    info.strikes = strikes;
    info.last_strike = Date.now();
    info.last_reason = String(body.reason || "").slice(0, 80);
    info.revoked = strikes >= 3 ? true : !!info.revoked;
    saveDb();
    return { status: 200, data: { ok: true, strikes, banned: strikes >= 3 } };
  }

  if (apiPath === "/api/heartbeat" && method === "POST") {
    if (getCharity())
      return { status: 200, data: { ok: true, code: "OK", msg: "公益模式已开启", daysLeft: -1, expireAt: 0, enh: true } };
    return { status: 200, data: checkCard(body.card, body.machine) };
  }

  // ---------- 管理接口（鉴权） ----------
  const adminKey = getAdminKey();
  const effective = hdrKey || body.adminKey || "";
  if (effective !== adminKey)
    return { status: 401, data: { ok: false, code: "UNAUTHORIZED", msg: "管理员密钥错误" } };

  // 版本闸门等设置：GET 读取，POST 修改（原来在 CloudBase 只能在控制台改库）
  if (apiPath === "/api/admin/settings") {
    if (method === "GET") {
      return { status: 200, data: {
        ok: true,
        build: getSetting("build", ""),
        build_crc: getSetting("build_crc", ""),
        charity: getCharity(),
        online: isOffline() ? 0 : 1,
      } };
    }
    if (method === "POST") {
      if (body.build !== undefined) setSetting("build", String(body.build || ""));
      if (body.build_crc !== undefined) {
        const list = String(body.build_crc || "").split(/[,\s|]+/).filter((x) => x.length > 0);
        setSetting("build_crc", list.join(","));
      }
      return { status: 200, data: {
        ok: true,
        build: getSetting("build", ""),
        build_crc: getSetting("build_crc", ""),
      } };
    }
  }

  if (apiPath === "/api/admin/card-set" && method === "POST") {
    const c = normalizeCard(body.card);
    const info = DB.cards[c];
    if (!info) return { status: 404, data: { ok: false, msg: "卡密不存在" } };
    if (body.revoked !== undefined) {
      info.revoked = !!body.revoked;
      if (!info.revoked) info.strikes = 0;
    }
    if (body.enh !== undefined) enhSet(c, !!body.enh);
    if (body.unbind) {
      // 只清空当前机器绑定，保留卡类型(bind)、激活时间和到期时间。
      info.machine = "";
      info.last_machine = "";
    }
    if (body.days !== undefined) {
      const d = Math.max(0, Number(body.days) || 0);
      const sec = Math.round(d * 86400);
      info.days = sec / 86400;
      info.duration_sec = sec;
      if (d === 0) { info.expire_at = 0; }
      else {
        info.activated_at = Number(info.activated_at) || Date.now();
        info.expire_at = Date.now() + d * DAY_MS;
      }
    }
    if (body.duration_sec !== undefined) {
      const sec = Math.max(0, Math.floor(Number(body.duration_sec) || 0));
      info.duration_sec = sec;
      info.days = sec / 86400;
      if (sec === 0) { info.expire_at = 0; }
      else {
        info.activated_at = Number(info.activated_at) || Date.now();
        info.expire_at = Date.now() + sec * 1000;
      }
    }
    saveDb();
    return { status: 200, data: { ok: true, revoked: !!info.revoked, days: info.days,
      expireAt: info.expire_at, enh: enhAuthorized(c), unbound: body.unbind ? true : undefined } };
  }

  if (apiPath === "/api/admin/offline" && method === "POST") {
    const v = setSetting("online", body.on ? "1" : "0");
    return { status: 200, data: { ok: true, online: Number(v) } };
  }

  if (apiPath === "/api/admin/charity" && method === "POST") {
    const v = setCharity(body.on ? 1 : 0);
    return { status: 200, data: { ok: true, charity: Number(v) } };
  }

  if (apiPath === "/api/admin/gen" && method === "POST") {
    const durationSec = body.duration_sec !== undefined
      ? Math.max(0, Math.floor(Number(body.duration_sec) || 0))
      : Math.max(0, Math.round((Number(body.days) || 0) * 86400));
    const days = durationSec / 86400;
    const count = Math.min(500, Math.max(1, parseInt(body.count, 10) || 1));
    const bind = body.bind ? 1 : 0;
    const note = String(body.note || "").slice(0, 200);

    const customOne = String(body.card || "").trim();
    const customList = Array.isArray(body.cards) ? body.cards.map((x) => String(x || "").trim()) : [];
    const toMake = [];
    if (customOne) toMake.push(customOne);
    else if (customList.length) for (const c of customList) if (c) toMake.push(c);
    if (toMake.length > 500) toMake.length = 500;

    const created = [];
    const insertOne = (raw) => {
      const c = normalizeCard(raw);
      if (!c) return { ok: false, msg: "卡密为空" };
      if (DB.cards[c]) return { ok: false, msg: "卡密已存在：" + c };
      DB.cards[c] = {
        card: c, days, duration_sec: durationSec, bind, note,
        created: Date.now(), activated_at: 0, expire_at: 0,
        machine: "", last_machine: "", revoked: false, last_login: 0, strikes: 0,
      };
      created.push(c);
      return { ok: true };
    };

    if (toMake.length > 0) {
      let dupMsg = "";
      for (const c of toMake) {
        const r = insertOne(c);
        if (!r.ok) dupMsg = r.msg;
      }
      saveDb(true);
      if (created.length === 0)
        return { status: 400, data: { ok: false, msg: dupMsg || "自定义卡密全部重复" } };
      return { status: 200, data: { ok: true, cards: created, dup: dupMsg || undefined } };
    }

    for (let i = 0; i < count; ++i) insertOne(randomCard());
    saveDb(true);
    return { status: 200, data: { ok: true, cards: created } };
  }

  if (apiPath === "/api/admin/revoke" && method === "POST") {
    const c = normalizeCard(body.card);
    if (!DB.cards[c]) return { status: 404, data: { ok: false, msg: "卡密不存在" } };
    delete DB.cards[c];
    saveDb(true);
    return { status: 200, data: { ok: true, msg: "已删除" } };
  }

  if (apiPath === "/api/admin/cards") {
    const enhNow = enhList();
    const cards = Object.values(DB.cards)
      .sort((a, b) => Number(b.created) - Number(a.created))
      .slice(0, 1000)
      .map((i) => ({
        card: i.card, days: Number(i.days), durationSec: Math.round(durationSeconds(i)), bind: Number(i.bind), note: i.note || "",
        created: Number(i.created), activatedAt: Number(i.activated_at),
        expireAt: Number(i.expire_at), machine: i.machine || "",
        revoked: !!i.revoked, strikes: Number(i.strikes) || 0,
        enh: enhNow.includes(normalizeCard(i.card)),
      }));
    return { status: 200, data: { ok: true, cards } };
  }

  if (apiPath === "/api/admin/announce" && method === "POST") {
    const title = String(body.title || "").slice(0, 120);
    const content = String(body.content || "").slice(0, 4000);
    if (!title) return { status: 400, data: { ok: false, msg: "标题不能为空" } };
    const nextId = DB.announcements.reduce((m, a) => Math.max(m, Number(a.id) || 0), 0) + 1;
    DB.announcements.push({ id: nextId, title, content, time: Date.now(), pinned: !!body.pinned, deleted: false });
    bumpContentVer();
    saveDb(true);
    return { status: 200, data: { ok: true, id: nextId } };
  }

  if (apiPath === "/api/admin/announcements") {
    const rows = DB.announcements
      .filter((a) => !a.deleted)
      .sort((a, b) => Number(a.id) - Number(b.id));
    return { status: 200, data: { ok: true, announcements: rows } };
  }

  if (apiPath === "/api/admin/announce-del" && method === "POST") {
    const id = parseInt(body.id, 10);
    const idx = DB.announcements.findIndex((a) => Number(a.id) === id);
    if (idx < 0) return { status: 404, data: { ok: false, msg: "公告不存在" } };
    DB.announcements.splice(idx, 1);
    bumpContentVer();
    saveDb(true);
    return { status: 200, data: { ok: true } };
  }

  if (apiPath === "/api/admin/billboard" && method !== "POST") {
    return { status: 200, data: { ok: true, ads: getAds() } };
  }

  if (apiPath === "/api/admin/billboard-set" && method === "POST") {
    const ads = cleanAds(body.ads);
    setSetting("billboard", JSON.stringify(ads));
    bumpContentVer();
    saveDb(true);
    return { status: 200, data: { ok: true, ads } };
  }

  if (apiPath === "/api/admin/stats") {
    return { status: 200, data: {
      ok: true,
      total: Object.keys(DB.cards).length,
      announcements: DB.announcements.filter((a) => !a.deleted).length,
    } };
  }

  if (apiPath === "/api/admin/key" && method === "POST") {
    const nk = String(body.newKey || "").trim();
    if (nk.length < 8) return { status: 400, data: { ok: false, msg: "新密钥至少 8 位" } };
    setSetting("admin_key", nk);
    return { status: 200, data: { ok: true, msg: "管理员密钥已更新" } };
  }

  return { status: 404, data: { ok: false, msg: "not found" } };
}

/* ---------------- HTTP ---------------- */

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "Content-Type, x-admin-key",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};

function readBody(req) {
  return new Promise((resolve) => {
    let raw = "";
    req.on("data", (c) => {
      raw += c;
      if (raw.length > 4 * 1024 * 1024) raw = raw.slice(0, 4 * 1024 * 1024);
    });
    req.on("end", () => resolve(raw));
    req.on("error", () => resolve(""));
  });
}

// 内存级接口限流：敏感接口 30/分钟/IP，只读接口 120/分钟/IP。
const rateBuckets = new Map();
function rateAllow(ip, sensitive) {
  const minute = Math.floor(Date.now() / 60000);
  let b = rateBuckets.get(ip);
  if (!b || b.minute !== minute) { b = { minute, sensitive: 0, read: 0 }; rateBuckets.set(ip, b); }
  if (sensitive) ++b.sensitive; else ++b.read;
  return sensitive ? b.sensitive <= 30 : b.read <= 120;
}
setInterval(() => {
  const minute = Math.floor(Date.now() / 60000);
  for (const [k, v] of rateBuckets) if (v.minute !== minute) rateBuckets.delete(k);
}, 60000).unref();

const server = http.createServer(async (req, res) => {
  let apiPath = String(req.url || "/").split("?")[0];
  const i = apiPath.indexOf("/api/");
  if (i >= 0) apiPath = apiPath.slice(i);
  if (apiPath.length > 1 && apiPath.endsWith("/")) apiPath = apiPath.slice(0, -1);
  const method = String(req.method || "GET").toUpperCase();

  if (method === "OPTIONS") { res.writeHead(204, CORS); res.end(""); return; }

  // ---------- 自动更新文件（不需要鉴权，放 update/ 目录） ----------
  if (apiPath.startsWith("/update/")) {
    const name = decodeURIComponent(apiPath.slice("/update/".length)).replace(/[\\/]/g, "");
    const file = path.join(__dirname, "update", name);
    if (!name || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("not found");
      return;
    }
    const stat = fs.statSync(file);
    const type = name.endsWith(".txt") ? "text/plain; charset=utf-8" : "application/octet-stream";
    res.writeHead(200, { "Content-Type": type, "Content-Length": stat.size });
    fs.createReadStream(file).pipe(res);
    return;
  }

  // 根路径给个状态页，方便浏览器确认服务活着
  if (apiPath === "/" || apiPath === "/index.html") {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(`<h2>Fantasy 授权服务器</h2>
<p>状态：<b>运行中</b></p>
<p>卡密数：${Object.keys(DB.cards).length}　公告数：${DB.announcements.filter(a=>!a.deleted).length}</p>
<p>公益模式：${getCharity() ? "开" : "关"}　服务器：${isOffline() ? "已关停" : "正常"}</p>
<p>客户端服务器地址填：<code>http://你的IP:${PORT}</code></p>
<p>自动更新源：<code>http://你的IP:${PORT}/update/version.txt</code>（把文件放 update/ 目录）</p>`);
    return;
  }

  // update/ 与根状态页在上面已放行，不限流。
  if (apiPath.startsWith("/api/")) {
    const ip = String((req.socket && req.socket.remoteAddress) || "").replace(/^::ffff:/, "");
    const sensitive = apiPath === "/api/login" || apiPath === "/api/offsets" ||
                      apiPath === "/api/report" || apiPath === "/api/heartbeat" ||
                      apiPath.startsWith("/api/admin/");
    if (!rateAllow(ip, sensitive)) {
      res.writeHead(429, Object.assign({ "Content-Type": "application/json; charset=utf-8" }, CORS));
      res.end(JSON.stringify({ ok: false, code: "RATE_LIMIT", msg: "请求过于频繁，请稍后再试" }));
      return;
    }
  }

  let body = {};
  try {
    const raw = await readBody(req);
    body = raw ? JSON.parse(raw) : {};
  } catch (e) { body = {}; }

  const headers = {};
  for (const k of Object.keys(req.headers || {})) headers[k.toLowerCase()] = req.headers[k];

  try {
    const r = handle(apiPath, method, headers, body);
    res.writeHead(r.status, Object.assign({ "Content-Type": "application/json; charset=utf-8" }, CORS));
    res.end(JSON.stringify(r.data));
  } catch (e) {
    console.error("[500]", apiPath, e && e.stack);
    res.writeHead(500, Object.assign({ "Content-Type": "application/json; charset=utf-8" }, CORS));
    res.end(JSON.stringify({ ok: false, msg: "server error: " + (e && e.message) }));
  }
});

loadDb();

server.listen(PORT, "0.0.0.0", () => {
  console.log("======================================");
  console.log(" fantasy-auth 已启动");
  console.log(" 端口:", PORT);
  console.log(" 卡密:", Object.keys(DB.cards).length, "张");
  console.log(" 客户端服务器地址: http://<本机IP>:" + PORT);
  console.log("======================================");
});

// 退出前落盘
for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => { saveDb(true); process.exit(0); });
}
