/* BABIN frontend — compatible with the current Socket.IO event contract */
"use strict";

const $ = selector => document.querySelector(selector);
const $$ = selector => [...document.querySelectorAll(selector)];

const SERVER = window.BABIN_SERVER_URL || "";
const ICE = window.BABIN_ICE_SERVERS || [{ urls: "stun:stun.l.google.com:19302" }];

let socket = null;
let room = null;
let myMemberId = null;
let myToken = localStorage.getItem("babin_token");
let myName = localStorage.getItem("babin_name") || "";
let hls = null;
let applyingRemote = false;
let localStream = null;
let voiceOn = false;
let pendingAction = null;
let toastTimer = null;
let latestVoiceMembers = [];
let syncTimer = null;

const peers = new Map();
const remoteAudio = new Map();
const mutedPeers = new Set();
const peerVolumes = new Map();

function toast(message) {
  const el = $("#toast");
  if (!el) return;
  el.textContent = message;
  el.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove("show"), 2800);
}

function showHome() {
  document.body.classList.remove("in-room");
  $("#homePage").style.display = "block";
  $("#roomView").style.display = "none";
  $$(".nav-link").forEach(link => link.classList.toggle("active", link.id === "homeNav"));
  window.scrollTo({ top: 0, behavior: "smooth" });
}

function showRoom() {
  document.body.classList.add("in-room");
  $("#homePage").style.display = "none";
  $("#roomView").style.display = "block";
  $$(".nav-link").forEach(link => link.classList.toggle("active", link.id === "roomNav"));
  window.scrollTo({ top: 0, behavior: "smooth" });
}

function openNameModal(action, title) {
  pendingAction = action;
  $("#nameModalTitle").textContent = title;
  $("#nameInput").value = myName;
  $("#nameModal").classList.add("visible");
  setTimeout(() => $("#nameInput").focus(), 80);
}

function closeNameModal() {
  $("#nameModal").classList.remove("visible");
  pendingAction = null;
}

function submitName() {
  const name = $("#nameInput").value.trim();
  if (!name) return toast("اول اسمت رو وارد کن");
  myName = name.slice(0, 24);
  localStorage.setItem("babin_name", myName);
  const action = pendingAction;
  closeNameModal();
  if (action?.type === "create") createRoom();
  if (action?.type === "join") joinRoom(action.code);
}

function emit(event, data, callback) {
  if (!socket?.connected) {
    toast("اتصال به سرور برقرار نیست");
    if (callback) callback({ ok: false, error: "not_connected" });
    return;
  }
  socket.emit(event, data, response => {
    if (response && response.ok === false) toast(response.error || "عملیات انجام نشد");
    if (callback) callback(response || { ok: false, error: "empty_response" });
  });
}

function connect() {
  if (!SERVER || SERVER.includes("YOUR-BABIN")) {
    toast("آدرس بک‌اند رو در config.js تنظیم کن");
    return;
  }
  if (typeof window.io !== "function") {
    toast("کتابخانه اتصال بارگذاری نشده");
    return;
  }
  if (socket) return;
  socket = io(SERVER, { transports: ["websocket", "polling"], auth: { token: myToken } });

  socket.on("connect", () => {
    console.log("BABIN connected");
    toast("به بابین وصل شدی");
  });
  socket.on("connect_error", error => {
    console.warn("Connection error:", error.message);
    toast("اتصال به سرور ناموفق بود");
  });
  socket.on("disconnect", () => console.log("BABIN disconnected"));

  socket.on("auth:invalid", () => {
    localStorage.removeItem("babin_token");
    myToken = null;
    myMemberId = null;
    room = null;
    stopVoice(false);
    showHome();
    toast("نشست قبلی معتبر نیست؛ دوباره وارد شو");
  });
  socket.on("session:identity", data => { myMemberId = data?.id || null; });
  socket.on("room:state", state => {
    if (!state || !Array.isArray(state.members)) return;
    room = state;
    renderRoom();
  });
  socket.on("chat:history", messages => {
    const content = $("#chatContent");
    if (!content || !Array.isArray(messages)) return;
    content.innerHTML = "";
    messages.forEach(addMessage);
    content.scrollTop = content.scrollHeight;
  });
  socket.on("chat:message", addMessage);
  socket.on("system:message", message => toast(message?.text || "پیام سیستمی"));
  socket.on("room:kicked", () => {
    leaveLocal();
    toast("از اتاق خارج شدی");
  });
  socket.on("playback:state", syncPlayback);
  socket.on("reaction:new", message => {
    if (!message) return;
    toast(`${message.name || "یکی از اعضا"} ${message.emoji || ""}`);
    showReaction(message.emoji);
  });
  socket.on("voice:members", members => {
    latestVoiceMembers = Array.isArray(members) ? members : [];
    updateVoicePeers(latestVoiceMembers);
  });
  socket.on("rtc:signal", handleSignal);
  socket.on("voice:peer-left", data => { if (data?.id) closePeer(data.id); });
}

function ensureConnected(callback) {
  if (socket?.connected) return callback();
  if (!socket) connect();
  if (!socket) return;
  if (socket.connected) return callback();
  socket.once("connect", callback);
}

function createRoom() {
  if (!myName) return openNameModal({ type: "create" }, "اسم نمایشی خودت رو وارد کن");
  // Creating a fresh room must not resume a previous room's token.
  if (myToken) {
    myToken = null;
    localStorage.removeItem("babin_token");
    if (socket) { socket.disconnect(); socket = null; }
    myMemberId = null;
  }
  ensureConnected(() => emit("room:create", { name: myName, title: "اتاق تماشای بابین" }, response => {
    if (!response?.ok || !response.room || !response.token) return;
    saveSession(response);
    history.replaceState({}, "", "?room=" + encodeURIComponent(response.room.code));
    renderRoom();
    toast("اتاقت ساخته شد");
  }));
}

function joinRoom(code) {
  code = String(code || "").trim().toUpperCase();
  if (!code) return toast("کد اتاق رو وارد کن");
  if (!myName) return openNameModal({ type: "join", code }, "برای ورود اسمت رو وارد کن");
  ensureConnected(() => {
    emit("room:join", { code, name: myName, token: myToken }, response => {
      if (!response?.ok || !response.room || !response.token) return;
      saveSession(response);
      history.replaceState({}, "", "?room=" + encodeURIComponent(response.room.code));
      renderRoom();
      toast("به اتاق پیوستی");
    });
  });
}

function saveSession(response) {
  myToken = response.token;
  localStorage.setItem("babin_token", myToken);
  room = response.room;
}

function renderRoom() {
  if (!room) return;
  showRoom();
  const members = room.members || [];
  const onlineMembers = members.filter(member => member.online);
  const count = onlineMembers.length;
  $("#memberCount").textContent = count;
  $("#peopleCount").textContent = `${members.length} عضو`;
  $(".room-name").textContent = room.title || "اتاق تماشای بابین";
  $("#roomCodeLabel").textContent = room.code || "—";
  const inviteLink = location.origin + location.pathname + "?room=" + encodeURIComponent(room.code);
  $("#inviteUrlText").textContent = inviteLink;
  $(".online-count").textContent = `${count} نفر آنلاین`;

  $(".people").innerHTML = members.map((member, index) => `
    <div class="person">
      <div class="avatar av${index % 4 + 1}">${escapeHTML((member.name || "?").slice(0, 1))}</div>
      <div class="person-info"><b>${escapeHTML(member.name || "مهمان")}</b>
        <small>${member.isHost ? "میزبان اتاق" : member.voiceEnabled ? "متصل به ویس" : "عضو اتاق"}</small>
      </div>${member.isHost ? '<span class="host-tag">میزبان</span>' : ""}
    </div>`).join("");

  if ($(".tab.active")?.dataset.tab === "manage") renderManage();
  if (room.videoUrl && $("#videoUrlInput").value !== room.videoUrl) loadVideo(room.videoUrl, false);
  if (room.playback) syncPlayback({ ...room.playback, videoUrl: room.videoUrl, updatedAt: room.playback.updatedAt || Date.now() });
}

function escapeHTML(value) {
  return String(value ?? "").replace(/[&<>"']/g, char => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  })[char]);
}

function addMessage(message) {
  const content = $("#chatContent");
  if (!content || !message) return;
  const row = document.createElement("div");
  row.className = "message" + (message.memberId === myMemberId ? " mine" : "");
  const avatar = document.createElement("div");
  avatar.className = "avatar tiny";
  avatar.textContent = (message.name || "?").slice(0, 1);
  const wrap = document.createElement("div");
  const meta = document.createElement("small");
  const paragraph = document.createElement("p");
  const date = new Date(message.at || Date.now());
  meta.textContent = `${message.name || "مهمان"} · ${date.toLocaleTimeString("fa-IR", { hour: "2-digit", minute: "2-digit" })}`;
  paragraph.textContent = message.text || "";
  wrap.append(meta, paragraph);
  row.append(avatar, wrap);
  content.append(row);
  while (content.children.length > 100) content.firstElementChild.remove();
  content.scrollTop = content.scrollHeight;
}

function setActiveTab(tab) {
  $$(".tab").forEach(button => button.classList.toggle("active", button.dataset.tab === tab));
  $(".chat-tabs").classList.toggle("manage-active", tab === "manage");
  if (tab === "manage") renderManage();
  else {
    $("#chatContent").className = "chat-content";
    $(".chat-compose").style.display = "flex";
  }
}

function renderManage() {
  const content = $("#chatContent");
  if (!room || !content) return;
  const me = room.members.find(member => member.id === myMemberId);
  if (!me?.isHost) {
    content.className = "manage-view";
    content.innerHTML = '<p class="manage-intro">فقط میزبان می‌تونه دسترسی‌ها رو تغییر بده.</p>';
    $(".chat-compose").style.display = "none";
    return;
  }
  $(".chat-compose").style.display = "none";
  content.className = "manage-view";
  const labels = [["playback", "پخش و توقف"], ["seek", "جلو و عقب بردن"], ["chat", "ارسال پیام"], ["voice", "ورود به ویس"]];
  content.innerHTML = '<p class="manage-intro">دسترسی هر عضو رو جداگانه تنظیم کن.</p>' +
    room.members.filter(member => !member.isHost).map(member => `
      <div class="permission-card">
        <div class="permission-head"><b>${escapeHTML(member.name)}</b><button class="kick" data-kick="${escapeHTML(member.id)}">اخراج</button></div>
        <div class="perm-grid">${labels.map(([key, label]) => `
          <label><input type="checkbox" data-member="${escapeHTML(member.id)}" data-perm="${key}" ${member.permissions?.[key] ? "checked" : ""}>${label}</label>`).join("")}</div>
      </div>`).join("");
  content.querySelectorAll("[data-member]").forEach(input => input.addEventListener("change", () => {
    emit("room:permissions", { memberId: input.dataset.member, permissions: { [input.dataset.perm]: input.checked } });
  }));
  content.querySelectorAll("[data-kick]").forEach(button => button.addEventListener("click", () => {
    if (confirm("این عضو از اتاق خارج بشه؟")) emit("room:kick", { memberId: button.dataset.kick });
  }));
}

function loadVideo(url, broadcast = true) {
  const video = $("#roomVideo");
  if (!url) return;
  let parsed;
  try { parsed = new URL(url); } catch { return toast("لینک ویدیو معتبر نیست"); }
  if (!["http:", "https:"].includes(parsed.protocol)) return toast("فقط لینک HTTP یا HTTPS قابل استفاده است");
  if (hls) { hls.destroy(); hls = null; }
  video.pause();
  video.removeAttribute("src");
  video.load();
  $("#videoPlaceholder").style.display = "none";
  video.style.display = "block";

  if (/\.m3u8($|\?)/i.test(parsed.pathname + parsed.search) && window.Hls && Hls.isSupported()) {
    hls = new Hls();
    hls.loadSource(url);
    hls.attachMedia(video);
    hls.on(Hls.Events.ERROR, (_event, data) => {
      if (data?.fatal) toast("بارگذاری HLS ناموفق بود؛ لینک یا دسترسی سرور ویدیو رو بررسی کن");
    });
  } else {
    video.src = url;
  }
  $("#videoUrlInput").value = url;
  if (broadcast) emit("playback:control", { type: "seek", videoUrl: url, playing: false, currentTime: 0 });
}

function syncPlayback(playback) {
  if (!playback) return;
  if (playback.videoUrl && $("#videoUrlInput").value !== playback.videoUrl) loadVideo(playback.videoUrl, false);
  const video = $("#roomVideo");
  if (!video.src && !playback.videoUrl) return;
  const updatedAt = Number(playback.updatedAt || Date.now());
  const currentTime = Number(playback.currentTime || 0);
  const target = currentTime + (playback.playing ? Math.max(0, Date.now() - updatedAt) / 1000 : 0);
  applyingRemote = true;
  if (Number.isFinite(target) && Math.abs((video.currentTime || 0) - target) > 1.8) {
    try { video.currentTime = target; } catch (_) {}
  }
  if (playback.playing) {
    const promise = video.play();
    if (promise?.catch) promise.catch(() => toast("برای شروع پخش روی ویدیو کلیک کن"));
  } else video.pause();
  clearTimeout(syncTimer);
  syncTimer = setTimeout(() => { applyingRemote = false; }, 700);
}

function can(permission) {
  const member = room?.members.find(item => item.id === myMemberId);
  return !!member && (member.isHost || !!member.permissions?.[permission]);
}

function broadcastPlayback(type) {
  if (applyingRemote || !room) return;
  const permission = type === "seek" ? "seek" : "playback";
  if (!can(permission)) {
    toast("اجازه انجام این کار رو نداری");
    syncPlayback(room.playback || { currentTime: 0, playing: false });
    return;
  }
  const video = $("#roomVideo");
  emit("playback:control", { type, playing: !video.paused, currentTime: video.currentTime });
}

function showReaction(emoji) {
  const button = $$(".reactions button").find(item => item.textContent === emoji);
  if (button && button.animate) button.animate([{ transform: "scale(1)" }, { transform: "scale(1.3)" }, { transform: "scale(1)" }], { duration: 380 });
}

function closePeer(id) {
  const peer = peers.get(id);
  if (peer) { peer.onicecandidate = null; peer.ontrack = null; peer.close(); peers.delete(id); }
  const audio = remoteAudio.get(id);
  if (audio) { audio.srcObject = null; audio.remove(); remoteAudio.delete(id); }
}

function updateVoicePeers(members) {
  latestVoiceMembers = Array.isArray(members) ? members : [];
  renderVoiceControls(latestVoiceMembers);
  if (!voiceOn) return;
  const others = latestVoiceMembers.filter(member => member.id !== myMemberId);
  for (const member of others) {
    if (!peers.has(member.id) && String(myMemberId) < String(member.id)) createPeer(member.id, true);
  }
  for (const id of [...peers.keys()]) if (!others.some(member => member.id === id)) closePeer(id);
}

function renderVoiceControls(members) {
  const panel = $(".voice-members");
  if (!panel) return;
  panel.innerHTML = "";
  members.filter(member => member.id !== myMemberId).forEach((member, index) => {
    const row = document.createElement("div");
    row.className = "volume-person";
    const volume = peerVolumes.has(member.id) ? peerVolumes.get(member.id) : 80;
    const muted = mutedPeers.has(member.id);
    row.innerHTML = `<span class="avatar av${index % 4 + 1} tiny">${escapeHTML((member.name || "?").slice(0, 1))}</span>
      <b>${escapeHTML(member.name || "عضو")}</b>
      <button class="mute ${muted ? "muted" : ""}" data-peer-mute="${escapeHTML(member.id)}">${muted ? "×" : "◖))"}</button>
      <input type="range" min="0" max="100" value="${volume}" data-peer-volume="${escapeHTML(member.id)}" aria-label="تنظیم صدای ${escapeHTML(member.name || "عضو")}">`;
    panel.append(row);
  });
  panel.querySelectorAll("[data-peer-mute]").forEach(button => button.addEventListener("click", () => {
    const id = button.dataset.peerMute;
    if (mutedPeers.has(id)) mutedPeers.delete(id); else mutedPeers.add(id);
    applyAudio(id);
    button.classList.toggle("muted", mutedPeers.has(id));
    button.textContent = mutedPeers.has(id) ? "×" : "◖))";
  }));
  panel.querySelectorAll("[data-peer-volume]").forEach(input => input.addEventListener("input", () => {
    peerVolumes.set(input.dataset.peerVolume, Number(input.value));
    applyAudio(input.dataset.peerVolume);
  }));
}

function applyAudio(id) {
  const audio = remoteAudio.get(id);
  if (!audio) return;
  audio.muted = mutedPeers.has(id);
  audio.volume = (peerVolumes.get(id) ?? 80) / 100;
}

async function startVoice() {
  if (voiceOn) return;
  if (!room) return toast("اول وارد اتاق شو");
  if (!navigator.mediaDevices?.getUserMedia) return toast("مرورگرت از میکروفون پشتیبانی نمی‌کنه");
  try {
    localStream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }, video: false });
  } catch (_) { return toast("برای ویس اجازه میکروفون لازمه"); }

  emit("voice:toggle", { enabled: true }, response => {
    if (!response?.ok) {
      localStream?.getTracks().forEach(track => track.stop());
      localStream = null;
      return;
    }
    voiceOn = true;
    $("#micBtn").classList.add("on");
    $("#micBtn b").textContent = "قطع ویس";
    // The members event may have arrived before the acknowledgement.
    updateVoicePeers(latestVoiceMembers);
  });
}

function stopVoice(notifyServer = true) {
  voiceOn = false;
  if (notifyServer && socket?.connected) emit("voice:toggle", { enabled: false });
  for (const id of [...peers.keys()]) closePeer(id);
  if (localStream) { localStream.getTracks().forEach(track => track.stop()); localStream = null; }
  if ($("#micBtn")) {
    $("#micBtn").classList.remove("on");
    $("#micBtn b").textContent = "میکروفون";
  }
  if ($(".voice-members")) $(".voice-members").innerHTML = "";
}

function createPeer(id, initiator) {
  const peer = new RTCPeerConnection({ iceServers: ICE });
  peers.set(id, peer);
  if (localStream) localStream.getTracks().forEach(track => peer.addTrack(track, localStream));
  peer.onicecandidate = event => {
    if (event.candidate) emit("rtc:signal", { to: id, candidate: event.candidate });
  };
  peer.ontrack = event => {
    let audio = remoteAudio.get(id);
    if (!audio) {
      audio = new Audio();
      audio.autoplay = true;
      audio.playsInline = true;
      remoteAudio.set(id, audio);
    }
    audio.srcObject = event.streams[0];
    applyAudio(id);
    audio.play().catch(() => toast("برای شنیدن صدای اعضا، تعامل با صفحه رو فعال کن"));
  };
  peer.onconnectionstatechange = () => {
    if (["failed", "closed"].includes(peer.connectionState)) closePeer(id);
  };
  if (initiator) {
    peer.createOffer()
      .then(offer => peer.setLocalDescription(offer))
      .then(() => emit("rtc:signal", { to: id, description: peer.localDescription }))
      .catch(error => { console.warn("Offer failed", error); closePeer(id); });
  }
  return peer;
}

async function handleSignal(signal) {
  if (!voiceOn || !signal?.from) return;
  const { from, description, candidate } = signal;
  let peer = peers.get(from);
  try {
    if (description?.type === "offer") {
      if (peer) closePeer(from);
      peer = createPeer(from, false);
      await peer.setRemoteDescription(description);
      const answer = await peer.createAnswer();
      await peer.setLocalDescription(answer);
      emit("rtc:signal", { to: from, description: peer.localDescription });
    } else if (description?.type === "answer" && peer) {
      await peer.setRemoteDescription(description);
    }
    if (candidate && peer) await peer.addIceCandidate(candidate);
  } catch (error) { console.warn("WebRTC signal error:", error); }
}

function leaveLocal() {
  stopVoice();
  room = null;
  myToken = null;
  myMemberId = null;
  localStorage.removeItem("babin_token");
  history.replaceState({}, "", location.pathname);
  $("#roomCodeLabel").textContent = "—";
  $("#chatContent").innerHTML = "";
  $("#videoUrlInput").value = "";
  $("#roomVideo").pause();
  $("#roomVideo").removeAttribute("src");
  $("#roomVideo").style.display = "none";
  $("#videoPlaceholder").style.display = "grid";
  if (hls) { hls.destroy(); hls = null; }
  showHome();
}

async function copyInvite() {
  if (!room) return toast("اول وارد اتاق شو");
  const link = location.origin + location.pathname + "?room=" + encodeURIComponent(room.code);
  try { awai
