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

const PORT = Number(process.env.PORT || 3000);
const SECRET = process.env.APP_SECRET;
if (!SECRET || SECRET.length < 32) throw new Error("Set APP_SECRET to a random secret of at least 32 characters");
const ORIGINS = (process.env.CLIENT_ORIGIN || "*").split(",").map(x => x.trim());
const DB_FILE = process.env.DB_FILE || "./data/babin.sqlite";
fs.mkdirSync(path.dirname(path.resolve(DB_FILE)), { recursive: true });
const db = new Database(DB_FILE);
db.pragma("journal_mode = WAL");
db.pragma("foreign_keys = ON");
db.exec(`
CREATE TABLE IF NOT EXISTS rooms (
 code TEXT PRIMARY KEY, host_id TEXT NOT NULL, title TEXT NOT NULL DEFAULT 'اتاق بابین',
 video_url TEXT NOT NULL DEFAULT '', playing INTEGER NOT NULL DEFAULT 0,
 current_time REAL NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL DEFAULT 0,
 created_at INTEGER NOT NULL, last_active INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS members (
 id TEXT PRIMARY KEY, room_code TEXT NOT NULL REFERENCES rooms(code) ON DELETE CASCADE,
 name TEXT NOT NULL, is_host INTEGER NOT NULL DEFAULT 0, online INTEGER NOT NULL DEFAULT 0,
 playback INTEGER NOT NULL DEFAULT 1, seek INTEGER NOT NULL DEFAULT 1,
 chat INTEGER NOT NULL DEFAULT 1, voice INTEGER NOT NULL DEFAULT 1,
 voice_enabled INTEGER NOT NULL DEFAULT 0, joined_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS members_room ON members(room_code);
CREATE TABLE IF NOT EXISTS messages (
 id TEXT PRIMARY KEY, room_code TEXT NOT NULL REFERENCES rooms(code) ON DELETE CASCADE,
 member_id TEXT NOT NULL, name TEXT NOT NULL, body TEXT NOT NULL, created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS messages_room ON messages(room_code, created_at);
`);
const app = express();
app.disable("x-powered-by");
app.use(helmet({ crossOriginEmbedderPolicy: false, contentSecurityPolicy: false }));
app.use(cors({ origin: ORIGINS.includes("*") ? true : ORIGINS }));
app.use(express.json({ limit: "20kb" }));
app.use("/api/", rateLimit({ windowMs: 60_000, limit: 90, standardHeaders: true, legacyHeaders: false }));
app.get("/", (_,res)=>res.json({name:"بابین API",ok:true}));
app.get("/health", (_,res)=>res.json({ok:true,at:Date.now()}));
app.get("/api/rooms/:code", (req,res)=>{
 const room=db.prepare("SELECT code,title,video_url,playing,current_time,updated_at,created_at FROM rooms WHERE code=?").get(req.params.code.toUpperCase());
 if(!room)return res.status(404).json({error:"اتاق پیدا نشد"});
 const count=db.prepare("SELECT count(*) n FROM members WHERE room_code=? AND online=1").get(room.code).n;
 res.json({room:{...room,online:count}});
});
const server=http.createServer(app);
const io=new Server(server,{cors:{origin:ORIGINS.includes("*")?true:ORIGINS,methods:["GET","POST"]},maxHttpBufferSize:1e6,pingInterval:25000,pingTimeout:20000});
const uid=()=>crypto.randomUUID();
const code=()=>crypto.randomBytes(3).toString("hex").toUpperCase();
const clean=(v,n=24)=>String(v||"").replace(/[<>]/g,"").trim().slice(0,n)||"مهمان";
const b64=o=>Buffer.from(JSON.stringify(o)).toString("base64url");
function sign(payload){const body=b64(payload);const sig=crypto.createHmac("sha256",SECRET).update(body).digest("base64url");return body+"."+sig;}
function verify(token){try{const [body,sig]=String(token).split(".");const expected=crypto.createHmac("sha256",SECRET).update(body).digest();const actual=Buffer.from(sig,"base64url");if(actual.length!==expected.length||!crypto.timingSafeEqual(actual,expected))return null;const p=JSON.parse(Buffer.from(body,"base64url").toString());if(p.exp<Date.now())return null;return p;}catch{return null;}}
const roomRow=c=>db.prepare("SELECT * FROM rooms WHERE code=?").get(c);
const memberRow=id=>db.prepare("SELECT * FROM members WHERE id=?").get(id);
const publicMember=m=>({id:m.id,name:m.name,isHost:!!m.is_host,online:!!m.online,voiceEnabled:!!m.voice_enabled,permissions:{playback:!!m.playback,seek:!!m.seek,chat:!!m.chat,voice:!!m.voice}});
function roomState(c){const r=roomRow(c);if(!r)return null;return {code:r.code,title:r.title,hostId:r.host_id,videoUrl:r.video_url,playback:{playing:!!r.playing,currentTime:r.current_time,updatedAt:r.updated_at},members:db.prepare("SELECT * FROM members WHERE room_code=? ORDER BY joined_at").all(c).map(publicMember)};}
function emitState(c){const state=roomState(c);if(state)io.to(c).emit("room:state",state);}
function ack(cb,data){if(typeof cb==="function")cb(data);}
function fail(cb,error){ack(cb,{ok:false,error});}
function tokenFor(m,c){return sign({sub:m.id,room:c,exp:Date.now()+1000*60*60*24*30});}
function memberFromSocket(s){return s.data.auth?memberRow(s.data.auth.sub):null;}
function roomForSocket(s){const m=memberFromSocket(s);return m?roomRow(m.room_code):null;}
function isHost(m,r){return !!m&&!!r&&m.id===r.host_id;}
function has(m,key){return !!m&&(m.is_host===1||m[key]===1);}
function activeVoice(c){return db.prepare("SELECT id,name FROM members WHERE room_code=? AND online=1 AND voice_enabled=1").all(c);}
function emitVoiceMembers(c){io.to(c).emit("voice:members",activeVoice(c));}
function sendHistory(socket,c){const rows=db.prepare("SELECT id,member_id AS memberId,name,body AS text,created_at AS at FROM messages WHERE room_code=? ORDER BY created_at DESC LIMIT 60").all(c).reverse();socket.emit("chat:history",rows);}
function enter(socket,token){
 const auth=verify(token);if(!auth)return false;
 const m=memberRow(auth.sub);if(!m||m.room_code!==auth.room_code)return false;
 const r=roomRow(m.room_code);if(!r)return false;
 socket.data.auth=auth;socket.emit("session:identity",{id:m.id});socket.join(m.room_code);
 db.prepare("UPDATE members SET online=1,voice_enabled=0 WHERE id=?").run(m.id);
 db.prepare("UPDATE rooms SET last_active=? WHERE code=?").run(Date.now(),m.room_code);
 sendHistory(socket,m.room_code);socket.emit("room:state",roomState(m.room_code));emitState(m.room_code);emitVoiceMembers(m.room_code);
 return true;
}
io.on("connection",socket=>{
 const supplied=socket.handshake.auth?.token;
 if(supplied&&!enter(socket,supplied))socket.emit("auth:invalid");
 socket.on("room:create",({name,title},cb)=>{
   const c=code(),id=uid(),now=Date.now();
   db.prepare("INSERT INTO rooms(code,host_id,title,created_at,last_active) VALUES(?,?,?,?,?)").run(c,id,clean(title,50)||"اتاق بابین",now,now);
   db.prepare("INSERT INTO members(id,room_code,name,is_host,online,joined_at) VALUES(?,?,?,1,1,?)").run(id,c,clean(name),now);
   const m=memberRow(id),token=tokenFor(m,c);socket.data.auth=verify(token);socket.emit("session:identity",{id});socket.join(c);
   ack(cb,{ok:true,token,room:roomState(c)});sendHistory(socket,c);emitState(c);
 });
 socket.on("room:join",({code:raw,name,token:existing},cb)=>{
   if(existing){if(enter(socket,existing)){const m=memberFromSocket(socket);ack(cb,{ok:true,token:existing,room:roomState(m.room_code)});return;} }
   const c=String(raw||"").toUpperCase().replace(/[^A-F0-9]/g,"").slice(0,8),r=roomRow(c);
   if(!r)return fail(cb,"این اتاق وجود نداره");
   const online=db.prepare("SELECT count(*) n FROM members WHERE room_code=? AND online=1").get(c).n;
   if(online>=8)return fail(cb,"ظرفیت نسخه فعلی اتاق ۸ نفره");
   const id=uid(),now=Date.now();
   db.prepare("INSERT INTO members(id,room_code,name,online,joined_at) VALUES(?,?,?,1,?)").run(id,c,clean(name),now);
   const m=memberRow(id),token=tokenFor(m,c);socket.data.auth=verify(token);socket.emit("session:identity",{id});socket.join(c);
   ack(cb,{ok:true,token,room:roomState(c)});sendHistory(socket,c);socket.to(c).emit("system:message",{text:m.name+" وارد اتاق شد"});emitState(c);
 });
 socket.on("chat:send",({text},cb)=>{
   const m=memberFromSocket(socket),r=roomForSocket(socket);if(!m||!r)return fail(cb,"وارد اتاق نشدی");
   if(!has(m,"chat"))return fail(cb,"اجازه ارسال پیام نداری");
   const body=String(text||"").trim();if(!body)return fail(cb,"پیام خالیه");if(body.length>500)return fail(cb,"پیام خیلی طولانیه");
   const msg={id:uid(),memberId:m.id,name:m.name,text:body,at:Date.now()};
   db.prepare("INSERT INTO messages(id,room_code,member_id,name,body,created_at) VALUES(?,?,?,?,?,?)").run(msg.id,r.code,m.id,m.name,body,msg.at);
   db.prepare("DELETE FROM messages WHERE room_code=? AND id NOT IN (SELECT id FROM messages WHERE room_code=? ORDER BY created_at DESC LIMIT 200)").run(r.code,r.code);
   io.to(r.code).emit("chat:message",msg);ack(cb,{ok:true});
 });
 socket.on("playback:control",(data,cb)=>{
   const m=memberFromSocket(socket),r=roomForSocket(socket);if(!m||!r)return fail(cb,"وارد اتاق نشدی");
   const type=data?.type==="seek"?"seek":"playback";if(!has(m,type))return fail(cb,"اجازه این کار رو نداری");
   const t=Math.max(0,Math.min(Number(data.currentTime)||0,60*60*24));
   if(typeof data.videoUrl==="string"&&!isHost(m,r))return fail(cb,"فقط میزبان می‌تونه منبع ویدیو رو عوض کنه");
   const videoUrl=typeof data.videoUrl==="string"?data.videoUrl.slice(0,1500):r.video_url;
   if(videoUrl&&!/^https:\/\/|^http:\/\//i.test(videoUrl))return fail(cb,"آدرس ویدیو معتبر نیست");
   db.prepare("UPDATE rooms SET video_url=?,playing=?,current_time=?,updated_at=?,last_active=? WHERE code=?").run(videoUrl, data.playing?1:0,t,Date.now(),Date.now(),r.code);
   io.to(r.code).emit("playback:state",{videoUrl,playing:!!data.playing,currentTime:t,updatedAt:Date.now()});ack(cb,{ok:true});
 });
 socket.on("room:permissions",({memberId,permissions},cb)=>{
   const m=memberFromSocket(socket),r=roomForSocket(socket);if(!isHost(m,r))return fail(cb,"فقط میزبان می‌تونه دسترسی‌ها رو تغییر بده");
   const target=memberRow(memberId);if(!target||target.room_code!==r.code||target.id===m.id)return fail(cb,"عضو معتبر نیست");
   const keys=["playback","seek","chat","voice"],updates=[];
   for(const k of keys)if(typeof permissions?.[k]==="boolean")updates.push([k,permissions[k]?1:0]);
   if(updates.length){const sql="UPDATE members SET "+updates.map(x=>x[0]+"=?").join(",")+" WHERE id=?";db.prepare(sql).run(...updates.map(x=>x[1]),memberId);}
   ack(cb,{ok:true});emitState(r.code);
 });
 socket.on("room:kick",({memberId},cb)=>{
   const m=memberFromSocket(socket),r=roomForSocket(socket);if(!isHost(m,r))return fail(cb,"فقط میزبان می‌تونه اخراج کنه");
   const target=memberRow(memberId);if(!target||target.room_code!==r.code||target.id===m.id)return fail(cb,"عضو معتبر نیست");
   io.to(r.code).emit("voice:peer-left",{id:memberId});
   io.to(r.code).emit("system:message",{text:target.name+" از اتاق خارج شد"});
   for(const s of io.sockets.sockets.values())if(s.data.auth?.sub===memberId){s.emit("room:kicked");s.leave(r.code);s.data.auth=null;}
   db.prepare("DELETE FROM members WHERE id=?").run(memberId);ack(cb,{ok:true});emitState(r.code);emitVoiceMembers(r.code);
 });
 socket.on("voice:toggle",({enabled},cb)=>{
   const m=memberFromSocket(socket),r=roomForSocket(socket);if(!m||!r)return fail(cb,"وارد اتاق نشدی");
   if(!has(m,"voice"))return fail(cb,"اجازه ورود به ویس نداری");
   db.prepare("UPDATE members SET voice_enabled=? WHERE id=?").run(enabled?1:0,m.id);
   ack(cb,{ok:true});emitState(r.code);emitVoiceMembers(r.code);
 });
 socket.on("rtc:signal",({to,description,candidate})=>{
   const m=memberFromSocket(socket),r=roomForSocket(socket);if(!m||!r||!has(m,"voice"))return;
   const target=memberRow(to);if(!target||target.room_code!==r.code||!target.voice_enabled)return;
   for(const s of io.sockets.sockets.values())if(s.data.auth?.sub===to)s.emit("rtc:signal",{from:m.id,description,candidate});
 });
 socket.on("reaction:send",({emoji})=>{
   const m=memberFromSocket(socket),r=roomForSocket(socket);if(!m||!r)return;
   if(["🫠","🥹","🛐","❤️‍🔥","😭","🤣","🙄","🥳","😵‍💫","🤯","☠️"].includes(emoji))io.to(r.code).emit("reaction:new",{emoji,name:m.name,memberId:m.id});
 });
 socket.on("disconnect",()=>{
   const m=memberFromSocket(socket);if(!m)return;
   const another=[...io.sockets.sockets.values()].some(s=>s.id!==socket.id&&s.data.auth?.sub===m.id);if(another)return;
   db.prepare("UPDATE members SET online=0,voice_enabled=0 WHERE id=?").run(m.id);
   const r=roomRow(m.room_code);if(!r)return;
   io.to(r.code).emit("voice:peer-left",{id:m.id});
   const remaining=db.prepare("SELECT * FROM members WHERE room_code=? AND online=1 ORDER BY joined_at").all(r.code);
   if(!remaining.length){db.prepare("DELETE FROM rooms WHERE code=?").run(r.code);return;}
   if(r.host_id===m.id){const next=remaining[0];db.prepare("UPDATE rooms SET host_id=? WHERE code=?").run(next.id,r.code);db.prepare("UPDATE members SET is_host=CASE WHEN id=? THEN 1 ELSE 0 END WHERE room_code=?").run(next.id,r.code);io.to(r.code).emit("system:message",{text:"میزبان قطع شد؛ مدیریت به عضو دیگری منتقل شد"});}
   emitState(r.code);emitVoiceMembers(r.code);
 });
});
setInterval(()=>{const cutoff=Date.now()-1000*60*60*24*14;db.prepare("DELETE FROM rooms WHERE last_active<?").run(cutoff);},60*60*1000).unref();
server.listen(PORT,()=>console.log("Babin backend listening on "+PORT));
