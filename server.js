
const express = require("express");
const http = require("node:http");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const helmet = require("helmet");
const cors = require("cors");
const rateLimit = require("express-rate-limit");
const Database = require("better-sqlite3");
const { Server } = require("socket.io");

// ===============================
// CONFIG
// ===============================

const PORT = Number(process.env.PORT || 3000);
const SECRET = process.env.APP_SECRET;

if (!SECRET || SECRET.length < 32) {
  throw new Error(
    "Set APP_SECRET to a random secret of at least 32 characters"
  );
}

const ORIGINS = (process.env.CLIENT_ORIGIN || "*")
  .split(",")
  .map(x => x.trim())
  .filter(Boolean);

const DB_FILE = process.env.DB_FILE || "./data/babin.sqlite";

fs.mkdirSync(path.dirname(path.resolve(DB_FILE)), {
  recursive: true
});

// ===============================
// DATABASE
// ===============================

const db = new Database(DB_FILE);

db.pragma("journal_mode = WAL");
db.pragma("foreign_keys = ON");
db.pragma("busy_timeout = 5000");

db.exec(`
CREATE TABLE IF NOT EXISTS rooms (
  code TEXT PRIMARY KEY,
  host_id TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT 'اتاق بابین',
  video_url TEXT NOT NULL DEFAULT '',
  playing INTEGER NOT NULL DEFAULT 0,
  current_time REAL NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  last_active INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS members (
  id TEXT PRIMARY KEY,
  room_code TEXT NOT NULL REFERENCES rooms(code) ON DELETE CASCADE,
  name TEXT NOT NULL,
  is_host INTEGER NOT NULL DEFAULT 0,
  online INTEGER NOT NULL DEFAULT 0,
  playback INTEGER NOT NULL DEFAULT 1,
  seek INTEGER NOT NULL DEFAULT 1,
  chat INTEGER NOT NULL DEFAULT 1,
  voice INTEGER NOT NULL DEFAULT 1,
  voice_enabled INTEGER NOT NULL DEFAULT 0,
  joined_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS members_room
ON members(room_code);

CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  room_code TEXT NOT NULL REFERENCES rooms(code) ON DELETE CASCADE,
  member_id TEXT NOT NULL,
  name TEXT NOT NULL,
  body TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS messages_room
ON messages(room_code, created_at);
`);

// تمام اتصال‌های قبلی با ری‌استارت سرور از بین رفته‌اند
// پس نباید اعضای باقی‌مانده آنلاین نمایش داده شوند

db.prepare(`
  UPDATE members
  SET online = 0, voice_enabled = 0
`).run();

// ===============================
// EXPRESS
// ===============================

const app = express();

app.disable("x-powered-by");

app.use(
  helmet({
    crossOriginEmbedderPolicy: false,
    contentSecurityPolicy: false
  })
);

app.use(
  cors({
    origin: ORIGINS.includes("*") ? true : ORIGINS
  })
);

app.use(express.json({ limit: "20kb" }));

app.use(
  "/api/",
  rateLimit({
    windowMs: 60_000,
    limit: 90,
    standardHeaders: true,
    legacyHeaders: false
  })
);

app.get("/", (_, res) => {
  res.json({
    name: "بابین API",
    ok: true
  });
});

app.get("/health", (_, res) => {
  res.json({
    ok: true,
    at: Date.now()
  });
});

app.get("/api/rooms/:code", (req, res) => {
  const code = String(req.params.code || "")
    .toUpperCase()
    .replace(/[^A-F0-9]/g, "")
    .slice(0, 8);

  const room = db.prepare(`
    SELECT
      code,
      title,
      video_url,
      playing,
      current_time,
      updated_at,
      created_at
    FROM rooms
    WHERE code = ?
  `).get(code);

  if (!room) {
    return res.status(404).json({
      error: "اتاق پیدا نشد"
    });
  }

  const count = db.prepare(`
    SELECT COUNT(*) AS n
    FROM members
    WHERE room_code = ? AND online = 1
  `).get(code).n;

  res.json({
    room: {
      ...room,
      online: count
    }
  });
});

// ===============================
// SOCKET.IO
// ===============================

const server = http.createServer(app);

const io = new Server(server, {
  cors: {
    origin: ORIGINS.includes("*") ? true : ORIGINS,
    methods: ["GET", "POST"]
  },
  maxHttpBufferSize: 1e6,
  pingInterval: 25000,
  pingTimeout: 20000
});

// ===============================
// HELPERS
// ===============================

const uid = () => crypto.randomUUID();

const now = () => Date.now();

const code = () =>
  crypto.randomBytes(3).toString("hex").toUpperCase();

function clean(value, maxLength = 24) {
  const result = String(value ?? "")
    .replace(/[<>]/g, "")
    .trim()
    .slice(0, maxLength);

  return result || "مهمان";
}

function cleanTitle(value) {
  const result = String(value ?? "")
    .replace(/[<>]/g, "")
    .trim()
    .slice(0, 50);

  return result || "اتاق بابین";
}

function b64(value) {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

function sign(payload) {
  const body = b64(payload);

  const signature = crypto
    .createHmac("sha256", SECRET)
    .update(body)
    .digest("base64url");

  return body + "." + signature;
}

function verify(token) {
  try {
    if (typeof token !== "string") return null;

    const parts = token.split(".");

    if (parts.length !== 2) return null;

    const [body, signature] = parts;

    const expected = crypto
      .createHmac("sha256", SECRET)
      .update(body)
      .digest();

    const actual = Buffer.from(signature, "base64url");

    if (
      actual.length !== expected.length ||
      !crypto.timingSafeEqual(actual, expected)
    ) {
      return null;
    }

    const payload = JSON.parse(
      Buffer.from(body, "base64url").toString()
    );

    if (
      !payload.sub ||
      !payload.room ||
      !Number.isFinite(payload.exp) ||
      payload.exp < now()
    ) {
      return null;
    }

    return payload;
  } catch {
    return null;
  }
}

function tokenFor(member, roomCode) {
  return sign({
    sub: member.id,
    room: roomCode,
    exp: now() + 1000 * 60 * 60 * 24 * 30
  });
}

function roomRow(roomCode) {
  return db.prepare(`
    SELECT * FROM rooms WHERE code = ?
  `).get(roomCode);
}

function memberRow(memberId) {
  return db.prepare(`
    SELECT * FROM members WHERE id = ?
  `).get(memberId);
}

function memberFromSocket(socket) {
  if (!socket.data.auth) return null;

  return memberRow(socket.data.auth.sub);
}

function roomForSocket(socket) {
  const member = memberFromSocket(socket);

  return member ? roomRow(member.room_code) : null;
}

function isHost(member, room) {
  return !!member && !!room && member.id === room.host_id;
}

function hasPermission(member, key) {
  if (!member) return false;

  if (member.is_host === 1) return true;

  return member[key] === 1;
}

function publicMember(member) {
  return {
    id: member.id,
    name: member.name,
    isHost: !!member.is_host,
    online: !!member.online,
    voiceEnabled: !!member.voice_enabled,
    permissions: {
      playback: !!member.playback,
      seek: !!member.seek,
      chat: !!member.chat,
      voice: !!member.voice
    }
  };
}

function roomState(roomCode) {
  const room = roomRow(roomCode);

  if (!room) return null;

  const members = db.prepare(`
    SELECT *
    FROM members
    WHERE room_code = ?
    ORDER BY joined_at
  `).all(roomCode);

  return {
    code: room.code,
    title: room.title,
    hostId: room.host_id,
    videoUrl: room.video_url,
    playback: {
      playing: !!room.playing,
      currentTime: room.current_time,
      updatedAt: room.updated_at
    },
    members: members.map(publicMember)
  };
}

function emitState(roomCode) {
  const state = roomState(roomCode);

  if (state) {
    io.to(roomCode).emit("room:state", state);
  }
}

function emitVoiceMembers(roomCode) {
  const members = db.prepare(`
    SELECT id, name
    FROM members
    WHERE room_code = ?
      AND online = 1
      AND voice_enabled = 1
  `).all(roomCode);

  io.to(roomCode).emit("voice:members", members);
}

function sendHistory(socket, roomCode) {
  const rows = db.prepare(`
    SELECT
      id,
      member_id AS memberId,
      name,
      body AS text,
      created_at AS at
    FROM messages
    WHERE room_code = ?
    ORDER BY created_at DESC
    LIMIT 60
  `).all(roomCode).reverse();

  socket.emit("chat:history", rows);
}

function ack(callback, data) {
  if (typeof callback === "function") {
    callback(data);
  }
}

function fail(callback, error) {
  ack(callback, {
    ok: false,
    error
  });
}

// ===============================
// SOCKET RATE LIMIT
// ===============================

function allowRate(socket, key, limit, windowMs) {
  const time = now();

  if (!socket.data.rateLimits) {
    socket.data.rateLimits = {};
  }

  let bucket = socket.data.rateLimits[key];

  if (!bucket || time - bucket.started >= windowMs) {
    bucket = {
      started: time,
      count: 0
    };

    socket.data.rateLimits[key] = bucket;
  }

  bucket.count++;

  return bucket.count <= limit;
}

// ===============================
// SESSION MANAGEMENT
// ===============================

function activeSockets(memberId, exceptSocketId = null) {
  return [...io.sockets.sockets.values()].filter(socket => {
    return (
      socket.id !== exceptSocketId &&
      socket.data.auth?.sub === memberId
    );
  });
}

function markOfflineIfLast(memberId, exceptSocketId = null) {
  if (activeSockets(memberId, exceptSocketId).length > 0) {
    return;
  }

  const member = memberRow(memberId);

  if (!member) return;

  db.prepare(`
    UPDATE members
    SET online = 0, voice_enabled = 0
    WHERE id = ?
  `).run(memberId);

  const room = roomRow(member.room_code);

  if (!room) return;

  io.to(room.code).emit("voice:peer-left", {
    id: memberId
  });

  const remaining = db.prepare(`
    SELECT *
    FROM members
    WHERE room_code = ? AND online = 1
    ORDER BY joined_at
  `).all(room.code);

  if (remaining.length === 0) {
    db.prepare(`
      DELETE FROM rooms WHERE code = ?
    `).run(room.code);

    return;
  }

  if (room.host_id === memberId) {
    const nextHost = remaining[0];

    db.prepare(`
      UPDATE rooms
      SET host_id = ?
      WHERE code = ?
    `).run(nextHost.id, room.code);

    db.prepare(`
      UPDATE members
      SET is_host = CASE WHEN id = ? THEN 1 ELSE 0 END
      WHERE room_code = ?
    `).run(nextHost.id, room.code);

    io.to(room.code).emit("system:message", {
      text: "میزبان قطع شد؛ مدیریت به عضو دیگری منتقل شد"
    });
  }

  emitState(room.code);
  emitVoiceMembers(room.code);
}

function detachSocket(socket) {
  const memberId = socket.data.auth?.sub;

  if (!memberId) return;

  const member = memberRow(memberId);

  socket.data.auth = null;

  if (member) {
    socket.leave(member.room_code);

    markOfflineIfLast(memberId, socket.id);
  }
}

function enter(socket, token) {
  const auth = verify(token);

  if (!auth) return false;

  const member = memberRow(auth.sub);

  if (!member) return false;

  // نکته مهم:
  // توکن از فیلد room استفاده می‌کند
  // نه room_code

  if (member.room_code !== auth.room) {
    return false;
  }

  const room = roomRow(member.room_code);

  if (!room) return false;

  const previousMemberId = socket.data.auth?.sub;

  if (previousMemberId && previousMemberId !== member.id) {
    detachSocket(socket);
  }

  socket.data.auth = auth;

  db.prepare(`
    UPDATE members
    SET online = 1
    WHERE id = ?
  `).run(member.id);

  db.prepare(`
    UPDATE rooms
    SET last_active = ?
    WHERE code = ?
  `).run(now(), member.room_code);

  socket.emit("session:identity", {
    id: member.id
  });

  socket.join(member.room_code);

  sendHistory(socket, member.room_code);

  socket.emit("room:state", roomState(member.room_code));

  emitState(member.room_code);
  emitVoiceMembers(member.room_code);

  return true;
}

// ===============================
// ROOM CREATION
// ===============================

function createRoom(name, title) {
  const timestamp = now();

  for (let attempt = 0; attempt < 10; attempt++) {
    const roomCode = code();
    const memberId = uid();

    try {
      const create = db.transaction(() => {
        db.prepare(`
          INSERT INTO rooms (
            code,
            host_id,
            title,
            created_at,
            last_active
          )
          VALUES (?, ?, ?, ?, ?)
        `).run(
          roomCode,
          memberId,
          cleanTitle(title),
          timestamp,
          timestamp
        );

        db.prepare(`
          INSERT INTO members (
            id,
            room_code,
            name,
            is_host,
            online,
            joined_at
          )
          VALUES (?, ?, ?, 1, 1, ?)
        `).run(
          memberId,
          roomCode,
          clean(name),
          timestamp
        );
      });

      create();

      return {
        roomCode,
        memberId
      };
    } catch (error) {
      if (
        error.code === "SQLITE_CONSTRAINT_PRIMARYKEY" &&
        attempt < 9
      ) {
        continue;
      }

      throw error;
    }
  }

  throw new Error("Could not generate a unique room code");
}

// ===============================
// SOCKET CONNECTION
// ===============================

io.on("connection", socket => {

  // بازیابی نشست قبلی در زمان اتصال

  const suppliedToken = socket.handshake.auth?.token;

  if (suppliedToken && !enter(socket, suppliedToken)) {
    socket.emit("auth:invalid");
  }

  // =============================
  // CREATE ROOM
  // =============================

  socket.on("room:create", (data = {}, callback) => {
    if (!allowRate(socket, "create", 5, 60_000)) {
      return fail(callback, "تعداد درخواست‌ها بیش از حده");
    }

    try {
      detachSocket(socket);

      const result = createRoom(
        data.name,
        data.title
      );

      const member = memberRow(result.memberId);

      const token = tokenFor(
        member,
        result.roomCode
      );

      socket.data.auth = verify(token);

      socket.emit("session:identity", {
        id: member.id
      });

      socket.join(result.roomCode);

      const state = roomState(result.roomCode);

      ack(callback, {
        ok: true,
        token,
        room: state
      });

      sendHistory(socket, result.roomCode);
      emitState(result.roomCode);

    } catch (error) {
      console.error("room:create error:", error);

      fail(callback, "ساخت اتاق انجام نشد");
    }
  });

  // =============================
  // JOIN ROOM
  // =============================

  socket.on("room:join", (data = {}, callback) => {
    if (!allowRate(socket, "join", 10, 60_000)) {
      return fail(callback, "تعداد درخواست‌ها بیش از حده");
    }

    try {
      const requestedCode = String(data.code || "")
        .toUpperCase()
        .replace(/[^A-F0-9]/g, "")
        .slice(0, 8);

      if (!requestedCode) {
        return fail(callback, "کد اتاق رو وارد کن");
      }

      // اگر توکن قبلی مربوط به همین اتاق باشد
      // نشست قبلی بازیابی می‌شود

      if (data.token) {
        const auth = verify(data.token);

        if (auth && auth.room === requestedCode) {
          if (enter(socket, data.token)) {
            const member = memberFromSocket(socket);

            return ack(callback, {
              ok: true,
              token: data.token,
              room: roomState(member.room_code)
            });
          }
        }
      }

      const room = roomRow(requestedCode);

      if (!room) {
        return fail(callback, "این اتاق وجود نداره");
      }

      // قبل از ورود به اتاق جدید
      // نشست فعلی این سوکت جدا می‌شود

      detachSocket(socket);

      const online = db.prepare(`
        SELECT COUNT(*) AS n
        FROM members
        WHERE room_code = ? AND online = 1
      `).get(requestedCode).n;

      if (online >= 8) {
        return fail(callback, "ظرفیت نسخه فعلی اتاق ۸ نفره");
      }

      const memberId = uid();
      const timestamp = now();

      db.prepare(`
        INSERT INTO members (
          id,
          room_code,
          name,
          online,
          joined_at
        )
        VALUES (?, ?, ?, 1, ?)
      `).run(
        memberId,
        requestedCode,
        clean(data.name),
        timestamp
      );

      const member = memberRow(memberId);

      const token = tokenFor(
        member,
        requestedCode
      );

      socket.data.auth = verify(token);

      socket.emit("session:identity", {
        id: member.id
      });

      socket.join(requestedCode);

      db.prepare(`
        UPDATE rooms
        SET last_active = ?
        WHERE code = ?
      `).run(timestamp, requestedCode);

      ack(callback, {
        ok: true,
        token,
        room: roomState(requestedCode)
      });

      sendHistory(socket, requestedCode);

      socket.to(requestedCode).emit("system:message", {
        text: member.name + " وارد اتاق شد"
      });

      emitState(requestedCode);
      emitVoiceMembers(requestedCode);

    } catch (error) {
      console.error("room:join error:", error);

      fail(callback, "ورود به اتاق انجام نشد");
    }
  });

  // =============================
  // LEAVE ROOM
  // =============================

  socket.on("room:leave", (callback) => {
    detachSocket(socket);

    ack(callback, {
      ok: true
    });
  });

  // =============================
  // CHAT
  // =============================

  socket.on("chat:send", (data = {}, callback) => {
    if (!allowRate(socket, "chat", 12, 10_000)) {
      return fail(callback, "کمی صبر کن و دوباره پیام بده");
    }

    const member = memberFromSocket(socket);
    const room = roomForSocket(socket);

    if (!member || !room) {
      return fail(callback, "وارد اتاق نشدی");
    }

    if (!hasPermission(member, "chat")) {
      return fail(callback, "اجازه ارسال پیام نداری");
    }

    const body = String(data.text || "").trim();

    if (!body) {
      return fail(callback, "پیام خالیه");
    }

    if (body.length > 500) {
      return fail(callback, "پیام خیلی طولانیه");
    }

    const message = {
      id: uid(),
      memberId: member.id,
      name: member.name,
      text: body,
      at: now()
    };

    db.prepare(`
      INSERT INTO messages (
        id,
        room_code,
        member_id,
        name,
        body,
        created_at
      )
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(
      message.id,
      room.code,
      member.id,
      member.name,
      body,
      message.at
    );

    db.prepare(`
      DELETE FROM messages
      WHERE room_code = ?
      AND id NOT IN (
        SELECT id
        FROM messages
        WHERE room_code = ?
        ORDER BY created_at DESC
        LIMIT 200
      )
    `).run(room.code, room.code);

    io.to(room.code).emit("chat:message", message);

    ack(callback, {
      ok: true
    });
  });

  // =============================
  // PLAYBACK CONTROL
  // =============================

  socket.on("playback:control", (data = {}, callback) => {
    const member = memberFromSocket(socket);
    const room = roomForSocket(socket);

    if (!member || !room) {
      return fail(callback, "وارد اتاق نشدی");
    }

    const type = data.type === "seek"
      ? "seek"
      : "playback";

    if (!hasPermission(member, type)) {
      return fail(callback, "اجازه این کار رو نداری");
    }

    const rawTime = Number(data.currentTime);

    const currentTime = Number.isFinite(rawTime)
      ? Math.max(0, Math.min(rawTime, 86400))
      : 0;

    // فقط میزبان اجازه تغییر منبع ویدیو را دارد

    if (
      typeof data.videoUrl === "string" &&
      !isHost(member, room)
    ) {
      return fail(
        callback,
        "فقط میزبان می‌تونه منبع ویدیو رو عوض کنه"
      );
    }

    const videoUrl = typeof data.videoUrl === "string"
      ? data.videoUrl.trim().slice(0, 1500)
      : room.video_url;

    if (
      videoUrl &&
      !/^https?:\/\//i.test(videoUrl)
    ) {
      return fail(callback, "آدرس ویدیو معتبر نیست");
    }

    const playing = data.playing === true;

        const updatedAt = now();

    db.prepare(`
      UPDATE rooms
      SET
        video_url = ?,
        playing = ?,
        current_time = ?,
        updated_at = ?,
        last_active = ?
      WHERE code = ?
    `).run(
      videoUrl,
      playing ? 1 : 0,
      currentTime,
      updatedAt,
      updatedAt,
      room.code
    );

    emitState(room.code);

    ack(callback, {
      ok: true
    });
  });

  // =============================
  // ROOM PERMISSIONS
  // =============================

  socket.on("room:permissions", (data = {}, callback) => {
    const member = memberFromSocket(socket);
    const room = roomForSocket(socket);

    if (!member || !room) {
      return fail(callback, "وارد اتاق نشدی");
    }

    if (!isHost(member, room)) {
      return fail(callback, "فقط میزبان می‌تونه دسترسی‌ها رو تغییر بده");
    }

    const targetId = String(data.memberId || "");
    const target = memberRow(targetId);

    if (!target || target.room_code !== room.code) {
      return fail(callback, "عضو پیدا نشد");
    }

    const permissions = data.permissions || {};

    const allowed = ["playback", "seek", "chat", "voice"];
    const updates = {};

    for (const key of allowed) {
      if (typeof permissions[key] === "boolean") {
        updates[key] = permissions[key] ? 1 : 0;
      }
    }

    const keys = Object.keys(updates);

    if (!keys.length) {
      return fail(callback, "دسترسی معتبری ارسال نشده");
    }

    const sql = keys
      .map(key => `${key} = ?`)
      .join(", ");

    db.prepare(`
      UPDATE members
      SET ${sql}
      WHERE id = ? AND room_code = ?
    `).run(
      ...keys.map(key => updates[key]),
      targetId,
      room.code
    );

    emitState(room.code);

    ack(callback, {
      ok: true
    });
  });

  // =============================
  // KICK MEMBER
  // =============================

  socket.on("room:kick", (data = {}, callback) => {
    const member = memberFromSocket(socket);
    const room = roomForSocket(socket);

    if (!member || !room) {
      return fail(callback, "وارد اتاق نشدی");
    }

    if (!isHost(member, room)) {
      return fail(callback, "فقط میزبان می‌تونه عضو حذف کنه");
    }

    const targetId = String(data.memberId || "");

    if (!targetId || targetId === member.id) {
      return fail(callback, "نمی‌تونی خودت رو حذف کنی");
    }

    const target = memberRow(targetId);

    if (!target || target.room_code !== room.code) {
      return fail(callback, "عضو پیدا نشد");
    }

    const targetSockets = activeSockets(targetId);

    for (const targetSocket of targetSockets) {
      targetSocket.data.auth = null;
      targetSocket.leave(room.code);
      targetSocket.emit("room:kicked");
    }

    db.prepare(`
      DELETE FROM members
      WHERE id = ? AND room_code = ?
    `).run(targetId, room.code);

    io.to(room.code).emit("voice:peer-left", {
      id: targetId
    });

    io.to(room.code).emit("system:message", {
      text: target.name + " از اتاق حذف شد"
    });

    emitState(room.code);
    emitVoiceMembers(room.code);

    ack(callback, {
      ok: true
    });
  });

  // =============================
  // VOICE TOGGLE
  // =============================

  socket.on("voice:toggle", (data = {}, callback) => {
    const member = memberFromSocket(socket);
    const room = roomForSocket(socket);

    if (!member || !room) {
      return fail(callback, "وارد اتاق نشدی");
    }

    if (!hasPermission(member, "voice")) {
      return fail(callback, "اجازه استفاده از ویس رو نداری");
    }

    const enabled = data.enabled === true;

    db.prepare(`
      UPDATE members
      SET voice_enabled = ?
      WHERE id = ?
    `).run(
      enabled ? 1 : 0,
      member.id
    );

    if (!enabled) {
      io.to(room.code).emit("voice:peer-left", {
        id: member.id
      });
    }

    emitVoiceMembers(room.code);
    emitState(room.code);

    ack(callback, {
      ok: true,
      enabled
    });
  });

  // =============================
  // WEBRTC SIGNALING
  // =============================

  socket.on("rtc:signal", (data = {}, callback) => {
    const member = memberFromSocket(socket);
    const room = roomForSocket(socket);

    if (!member || !room) {
      return fail(callback, "وارد اتاق نشدی");
    }

    if (!member.voice_enabled) {
      return fail(callback, "اول ویس خودت رو فعال کن");
    }

    const targetId = String(data.to || "");

    if (!targetId || targetId === member.id) {
      return fail(callback, "مقصد معتبر نیست");
    }

    const target = memberRow(targetId);

    if (
      !target ||
      target.room_code !== room.code ||
      !target.online ||
      !target.voice_enabled
    ) {
      return fail(callback, "عضو مقصد در ویس فعال نیست");
    }

    const payload = {
      ...data,
      from: member.id,
      fromName: member.name
    };

    let delivered = false;

    for (const targetSocket of activeSockets(targetId)) {
      targetSocket.emit("rtc:signal", payload);
      delivered = true;
    }

    if (!delivered) {
      return fail(callback, "اتصال عضو مقصد پیدا نشد");
    }

    ack(callback, {
      ok: true
    });
  });

  // =============================
  // REACTIONS
  // =============================

  socket.on("reaction:send", (data = {}, callback) => {
    const member = memberFromSocket(socket);
    const room = roomForSocket(socket);

    if (!member || !room) {
      return fail(callback, "وارد اتاق نشدی");
    }

    if (!allowRate(socket, "reaction", 8, 5000)) {
      return fail(callback, "کمی صبر کن");
    }

    const reaction = String(data.reaction || "")
      .trim()
      .slice(0, 16);

    if (!reaction) {
      return fail(callback, "واکنش معتبر نیست");
    }

    io.to(room.code).emit("reaction:received", {
      memberId: member.id,
      name: member.name,
      reaction,
      at: now()
    });

    ack(callback, {
      ok: true
    });
  });

  // =============================
  // DISCONNECT
  // =============================

  socket.on("disconnect", () => {
    detachSocket(socket);
  });
});

// ===============================
// CLEANUP
// ===============================

const CLEANUP_INTERVAL = 60 * 60 * 1000;
const ROOM_MAX_AGE = 14 * 24 * 60 * 60 * 1000;

setInterval(() => {
  try {
    const cutoff = now() - ROOM_MAX_AGE;

    db.prepare(`
      DELETE FROM rooms
      WHERE last_active < ?
        AND NOT EXISTS (
          SELECT 1
          FROM members
          WHERE members.room_code = rooms.code
            AND members.online = 1
        )
    `).run(cutoff);
  } catch (error) {
    console.error("cleanup error:", error);
  }
}, CLEANUP_INTERVAL);

// ===============================
// START SERVER
// ===============================

server.listen(PORT, "0.0.0.0", () => {
  console.log(`بابین API is running on port ${PORT}`);
});

// ===============================
// GRACEFUL SHUTDOWN
// ===============================

function shutdown() {
  console.log("Shutting down Babin API...");

  server.close(() => {
    try {
      db.close();
    } catch (error) {
      console.error("Database close error:", error);
    }

    process.exit(0);
  });

  setTimeout(() => {
    process.exit(1);
  }, 10000).unref();
}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
