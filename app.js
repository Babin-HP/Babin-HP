
const $ = s => document.querySelector(s);
const $$ = s => [...document.querySelectorAll(s)];

const SERVER = window.BABIN_SERVER_URL || "";
const ICE = window.BABIN_ICE_SERVERS || [
  { urls: "stun:stun.l.google.com:19302" }
];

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

function esc(value) {
  return String(value ?? "").replace(/[&<>"']/g, char => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;"
  })[char]);
}

function showHome() {
  document.body.classList.remove("in-room");
  $("#homePage").style.display = "block";
  $("#roomView").style.display = "none";
  window.scrollTo({ top: 0, behavior: "smooth" });
}

function showRoom() {
  document.body.classList.add("in-room");
  $("#homePage").style.display = "none";
  $("#roomView").style.display = "block";
  window.scrollTo({ top: 0, behavior: "smooth" });
}

function openNameModal(action, title) {
  pendingAction = action;
  $("#nameModalTitle").textContent = title;
  $("#nameInput").value = myName;
  $("#nameModal").classList.add("visible");

  setTimeout(() => $("#nameInput").focus(), 100);
}

function closeNameModal() {
  $("#nameModal").classList.remove("visible");
  pendingAction = null;
}

function submitName() {
  const name = $("#nameInput").value.trim();

  if (!name) {
    toast("اول اسمت رو وارد کن");
    return;
  }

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
    return;
  }

  socket.emit(event, data, response => {
    if (response && !response.ok) {
      toast(response.error || "عملیات انجام نشد");
    }

    if (callback) callback(response);
  });
}

function connect() {
  if (!SERVER || SERVER.includes("YOUR-BABIN")) {
    toast("آدرس بک‌اند رو در config.js تنظیم کن");
    return;
  }

  if (socket) return;

  socket = io(SERVER, {
    transports: ["websocket", "polling"],
    auth: { token: myToken }
  });

  socket.on("connect", () => {
    console.log("BABIN connected");
    toast("به بابین وصل شدی");
  });

  socket.on("connect_error", error => {
    console.warn("Connection error:", error.message);
    toast("اتصال به سرور ناموفق بود");
  });

  socket.on("disconnect", () => {
    console.log("BABIN disconnected");
  });

  socket.on("auth:invalid", () => {
    localStorage.removeItem("babin_token");
    myToken = null;
    myMemberId = null;
    room = null;
    showHome();
    toast("نشست قبلی معتبر نیست؛ دوباره وارد شو");
  });

  socket.on("session:identity", data => {
    myMemberId = data.id;
  });

  socket.on("room:state", state => {
    room = state;
    renderRoom();
  });

  socket.on("chat:history", messages => {
    const content = $("#chatContent");
    content.innerHTML = "";

    messages.forEach(addMessage);
    content.scrollTop = content.scrollHeight;
  });

  socket.on("chat:message", addMessage);

  socket.on("system:message", message => {
    toast(message.text);
  });

  socket.on("room:kicked", () => {
    leaveLocal();
    toast("از اتاق خارج شدی");
  });

  socket.on("playback:state", syncPlayback);

  socket.on("reaction:new", message => {
    toast(`${message.name} ${message.emoji}`);
    showReaction(message.emoji);
  });

  socket.on("voice:members", updateVoicePeers);
  socket.on("rtc:signal", handleSignal);

  socket.on("voice:peer-left", ({ id }) => {
    closePeer(id);
  });
}

function ensureConnected(callback) {
  if (socket?.connected) {
    callback();
    return;
  }

  if (!socket) connect();

  if (!socket) return;

  if (socket.connected) {
    callback();
  } else {
    socket.once("connect", callback);
  }
}

function createRoom() {
  if (!myName) {
    openNameModal({ type: "create" }, "اسم نمایشی خودت رو وارد کن");
    return;
  }

  if (myToken) {
    myToken = null;
    localStorage.removeItem("babin_token");

    socket?.disconnect();
    socket = null;
    myMemberId = null;
  }

  ensureConnected(() => {
    emit("room:create", {
      name: myName,
      title: "اتاق تماشای بابین"
    }, response => {
      if (!response?.ok) return;

      saveSession(response);
      history.replaceState({}, "", "?room=" + response.room.code);

      room = response.room;
      renderRoom();
      toast("اتاقت ساخته شد");
    });
  });
}

function joinRoom(code) {
  code = String(code || "").trim().toUpperCase();

  if (!code) {
    toast("کد اتاق رو وارد کن");
    return;
  }

  if (!myName) {
    openNameModal({ type: "join", code }, "برای ورود اسمت رو وارد کن");
    return;
  }

  ensureConnected(() => {
    emit("room:join", {
      code,
      name: myName,
      token: myToken
    }, response => {
      if (!response?.ok) return;

      saveSession(response);
      history.replaceState({}, "", "?room=" + response.room.code);

      room = response.room;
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

  const onlineMembers = room.members.filter(member => member.online);
  const count = onlineMembers.length;

  $("#memberCount").textContent = count;
  $("#peopleCount").textContent = `${room.members.length} عضو`;
  $(".room-name").textContent = room.title || "اتاق تماشای بابین";
  $("#roomCodeLabel").textContent = room.code;

  $("#inviteUrlText").textContent =
    location.origin + location.pathname + "?room=" + room.code;

  $(".online-count").textContent = `${count} نفر آنلاین`;

  $(".people").innerHTML = room.members.map((member, index) => `
    <div class="person">
      <div class="avatar av${index % 4 + 1}">
        ${esc((member.name || "?").slice(0, 1))}
      </div>

      <div class="person-info">
        <b>${esc(member.name)}</b>
        <small>
          ${member.isHost ? "میزبان اتاق" :
            member.voiceEnabled ? "متصل به ویس" : "عضو اتاق"}
        </small>
      </div>

      ${member.isHost ? '<span class="host-tag">میزبان</span>' : ""}
    </div>
  `).join("");

  if ($(".tab.active")?.dataset.tab === "manage") {
    renderManage();
  }

  if (room.videoUrl && $("#videoUrlInput").value !== room.videoUrl) {
    loadVideo(room.videoUrl, false);
  }

  if (room.playback) {
    syncPlayback({
      ...room.playback,
      videoUrl: room.videoUrl,
      updatedAt: room.playback.updatedAt || Date.now()
    });
  }
}

function addMessage(message) {
  const content = $("#chatContent");
  if (!content) return;

  const row = document.createElement("div");
  row.className = "message" +
    (message.memberId === myMemberId ? " mine" : "");

  const avatar = document.createElement("div");
  avatar.className = "avatar tiny";
  avatar.textContent = (message.name || "?").slice(0, 1);

  const wrap = document.createElement("div");
  const meta = document.createElement("small");
  const paragraph = document.createElement("p");

  meta.textContent =
    `${message.name || "مهمان"} · ` +
    new Date(message.at).toLocaleTimeString("fa-IR", {
      hour: "2-digit",
      minute: "2-digit"
    });

  paragraph.textContent = message.text;

  wrap.append(meta, paragraph);
  row.append(avatar, wrap);
  content.append(row);

  content.scrollTop = content.scrollHeight;
}

function setActiveTab(tab) {
  $$(".tab").forEach(button => {
    button.classList.toggle("active", button.dataset.tab === tab);
  });

  $(".chat-tabs").classList.toggle("manage-active", tab === "manage");

  if (tab === "manage") {
    renderManage();
  } else {
    $("#chatContent").className = "chat-content";
    $(".chat-compose").style.display = "flex";
  }
}

function renderManage() {
  const content = $("#chatContent");
  if (!room) return;

  const me = room.members.find(member => member.id === myMemberId);

  if (!me?.isHost) {
    content.className = "manage-view";
    content.innerHTML =
      '<p class="manage-intro">فقط میزبان می‌تونه دسترسی‌ها رو تغییر بده.</p>';

    $(".chat-compose").style.display = "none";
    return;
  }

  $(".chat-compose").style.display = "none";
  content.className = "manage-view";

  const labels = [
    ["playback", "پخش و توقف"],
    ["seek", "جلو و عقب بردن"],
    ["chat", "ارسال پیام"],
    ["voice", "ورود به ویس"]
  ];

  content.innerHTML =
    '<p class="manage-intro">دسترسی هر عضو رو جداگانه تنظیم کن.</p>' +
    room.members.filter(member => !member.isHost).map(member => `
      <div class="permission-card">
        <div class="permission-head">
          <b>${esc(member.name)}</b>
          <button class="kick" data-kick="${esc(member.id)}">اخراج</button>
        </div>

        <div class="perm-grid">
          ${labels.map(([key, label]) => `
            <label>
              <input
                type="checkbox"
                data-member="${esc(member.id)}"
                data-perm="${key}"
                ${member.permissions?.[key] ? "checked" : ""}
              >
              ${label}
            </label>
          `).join("")}
        </div>
      </div>
    `).join("");

  content.querySelectorAll("[data-member]").forEach(input => {
    input.addEventListener("change", () => {
      emit("room:permissions", {
        memberId: input.dataset.member,
        permissions: {
          [input.dataset.perm]: input.checked
        }
      });
    });
  });

  content.querySelectorAll("[data-kick]").forEach(button => {
    button.addEventListener("click", () => {
      if (!confirm("این عضو از اتاق خارج بشه؟")) return;

      emit("room:kick", {
        memberId: button.dataset.kick
      });
    });
  });
}

function loadVideo(url, broadcast = true) {
  const video = $("#roomVideo");
  if (!url) return;

  try {
    new URL(url);
  } catch {
    toast("لینک ویدیو معتبر نیست");
    return;
  }

  if (hls) {
    hls.destroy();
    hls = null;
  }

  video.pause();
  video.removeAttribute("src");
  video.load();

  $("#videoPlaceholder").style.display = "none";
  video.style.display = "block";

  if (/\.m3u8($|\?)/i.test(url) && window.Hls && Hls.isSupported()) {
    hls = new Hls();
    hls.loadSource(url);
    hls.attachMedia(video);
  } else if (video.canPlayType("application/vnd.apple.mpegurl")) {
    video.src = url;
  } else {
    video.src = url;
  }

  $("#videoUrlInput").value = url;

  if (broadcast) {
    emit("playback:control", {
      type: "seek",
      videoUrl: url,
      playing: false,
      currentTime: 0
    });
  }
}

function syncPlayback(playback) {
  if (!playback) return;

  if (
    playback.videoUrl &&
    $("#videoUrlInput").value !== playback.videoUrl
  ) {
    loadVideo(playback.videoUrl, false);
  }

  const video = $("#roomVideo");

  if (!video.src && !playback.videoUrl) return;

  const updatedAt = playback.updatedAt || Date.now();

  const target = playback.currentTime +
    (playback.playing ? (Date.now() - updatedAt) / 1000 : 0);

  applyingRemote = true;

  if (Math.abs(video.currentTime - target) > 1.8) {
    try {
      video.currentTime = target;
    } catch {}
  }

  if (playback.playing) {
    const promise = video.play();

    if (promise?.catch) {
      promise.catch(() => {
        toast("برای شروع پخش روی ویدیو کلیک کن");
      });
    }
  } else {
    video.pause();
  }

  setTimeout(() => {
    applyingRemote = false;
  }, 600);
}

function can(permission) {
  const member = room?.members.find(item => item.id === myMemberId);
  return !!member &&
    (member.isHost || member.permissions?.[permission]);
}

function broadcastPlayback(type) {
  if (applyingRemote || !room) return;

  const permission = type === "seek" ? "seek" : "playback";

  if (!can(permission)) {
    toast("اجازه انجام این کار رو نداری");
    return;
  }

  const video = $("#roomVideo");

  emit("playback:control", {
    type,
    playing: !video.paused,
    currentTime: video.currentTime
  });
}

function showReaction(emoji) {
  const button = $$(".reactions button")
    .find(item => item.textContent === emoji);

  if (button) {
    button.animate(
      [
        { transform: "scale(1)" },
        { transform: "scale(1.35)" },
        { transform: "scale(1)" }
      ],
      { duration: 400 }
    );
  }
}

function closePeer(id) {
  const peer = peers.get(id);

  if (peer) {
    peer.close();
    peers.delete(id);
  }

  const audio = remoteAudio.get(id);

  if (audio) {
    audio.srcObject = null;
    audio.remove();
    remoteAudio.delete(id);
  }
}

function updateVoicePeers(members) {
  if (!voiceOn) return;

  const others = members.filter(member => member.id !== myMemberId);

  for (const member of others) {
    if (!peers.has(member.id) && myMemberId < member.id) {
      createPeer(member.id, true);
    }
  }

  for (const id of [...peers.keys()]) {
    if (!others.some(member => member.id === id)) {
      closePeer(id);
    }
  }

  renderVoiceControls(members);
}

function renderVoiceControls(members) {
  const panel = $(".voice-members");
  panel.innerHTML = "";

  members
    .filter(member => member.id !== myMemberId)
    .forEach((member, index) => {
      const row = document.createElement("div");
      row.className = "volume-person";

      const volume = peerVolumes.has(member.id)
        ? peerVolumes.get(member.id)
        : 80;

      const muted = mutedPeers.has(member.id);

      row.innerHTML = `
        <span class="avatar av${index % 4 + 1} tiny">
          ${esc((member.name || "?").slice(0, 1))}
        </span>

        <b>${esc(member.name)}</b>

        <button
          class="mute ${muted ? "muted" : ""}"
          data-peer-mute="${esc(member.id)}"
        >${muted ? "×" : "◖))"}</button>

        <input
          type="range"
          min="0"
          max="100"
          value="${volume}"
          data-peer-volume="${esc(member.id)}"
        >
      `;

      panel.append(row);
    });

  panel.querySelectorAll("[data-peer-mute]").forEach(button => {
    button.addEventListener("click", () => {
      const id = button.dataset.peerMute;

      if (mutedPeers.has(id)) mutedPeers.delete(id);
      else mutedPeers.add(id);

      applyAudio(id);

      button.classList.toggle("muted", mutedPeers.has(id));
      button.textContent = mutedPeers.has(id) ? "×" : "◖))";
    });
  });

  panel.querySelectorAll("[data-peer-volume]").forEach(input => {
    input.addEventListener("input", () => {
      peerVolumes.set(input.dataset.peerVolume, Number(input.value));
      applyAudio(input.dataset.peerVolume);
    });
  });
}

function applyAudio(id) {
  const audio = remoteAudio.get(id);

  if (!audio) return;

  audio.muted = mutedPeers.has(id);
  audio.volume = (peerVolumes.get(id) ?? 80) / 100;
}

async function startVoice() {
  if (voiceOn) return;

  if (!navigator.mediaDevices?.getUserMedia) {
    toast("مرورگرت از میکروفون پشتیبانی نمی‌کنه");
    return;
  }

  try {
    localStream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true
      },
      video: false
    });
  } catch {
    toast("برای ویس اجازه میکروفون لازمه");
    return;
  }

  emit("voice:toggle", { enabled: true }, response => {
    if (!response?.ok) {
      localStream?.getTracks().forEach(track => track.stop());
      localStream = null;
      return;
    }

    voiceOn = true;
    $("#micBtn").classList.add("on");
    $("#micBtn b").textContent = "قطع ویس";
  });
}

function stopVoice() {
  voiceOn = false;

  if (socket?.connected) {
    emit("voice:toggle", { enabled: false });
  }

  for (const id of [...peers.keys()]) {
    closePeer(id);
  }

  if (localStream) {
    localStream.getTracks().forEach(track => track.stop());
    localStream = null;
  }

  $("#micBtn").classList.remove("on");
  $("#micBtn b").textContent = "میکروفون";
  $(".voice-members").innerHTML = "";
}

function createPeer(id, initiator) {
  const peer = new RTCPeerConnection({
    iceServers: ICE
  });

  peers.set(id, peer);

  if (localStream) {
    localStream.getTracks().forEach(track => {
      peer.addTrack(track, localStream);
    });
  }

  peer.onicecandidate = event => {
    if (event.candidate) {
      emit("rtc:signal", {
        to: id,
        candidate: event.candidate
      });
    }
  };

  peer.ontrack = event => {
    let audio = remoteAudio.get(id);

    if (!audio) {
      audio = new Audio();
      audio.autoplay = true;
      remoteAudio.set(id, audio);
    }

    audio.srcObject = event.streams[0];
    applyAudio(id);
    audio.play().catch(() => {});
  };

  peer.onconnectionstatechange = () => {
    if (["failed", "closed"].includes(peer.connectionState)) {
      closePeer(id);
    }
  };

  if (initiator) {
    peer.createOffer()
      .then(offer => peer.setLocalDescription(offer))
      .then(() => {
        emit("rtc:signal", {
          to: id,
          description: peer.localDescription
        });
      })
      .catch(() => closePeer(id));
  }

  return peer;
}

async function handleSignal({ from, description, candidate }) {
  if (!voiceOn) return;

  let peer = peers.get(from);

  try {
    if (description?.type === "offer") {
      if (peer) closePeer(from);

      peer = createPeer(from, false);

      await peer.setRemoteDescription(description);

      const answer = await peer.createAnswer();
      await peer.setLocalDescription(answer);

      emit("rtc:signal", {
        to: from,
        description: peer.localDescription
      });
    } else if (description?.type === "answer" && peer) {
      await peer.setRemoteDescription(description);
    }

    if (candidate && peer) {
      await peer.addIceCandidate(candidate);
    }
  } catch (error) {
    console.warn("WebRTC signal error:", error);
  }
}

function leaveLocal() {
  stopVoice();

  room = null;
  myToken = null;
  myMemberId = null;

  localStorage.removeItem("babin_token");

  history.replaceState({}, "", location.pathname);

  $("#roomCodeLabel").textContent = "—";
  showHome();
}

async function copyInvite() {
  if (!room) {
    toast("اول وارد اتاق شو");
    return;
  }

  const link = location.origin + location.pathname + "?room=" + room.code;

  try {
    await navigator.clipboard.writeText(link);
    toast("لینک دعوت کپی شد");
  } catch {
    prompt("لینک دعوت اتاق", link);
  }
}

/* Parallax effect */

function initParallax() {
  const scene = $("#parallaxScene");

  if (!scene) return;

  const reducedMotion = window.matchMedia(
    "(prefers-reduced-motion: reduce)"
  ).matches;

  if (reducedMotion) return;

  let targetX = 0;
  let targetY = 0;
  let currentX = 0;
  let currentY = 0;

  document.addEventListener("pointermove", event => {
    if (event.pointerType === "touch") return;

    targetX = (event.clientX / window.innerWidth - 0.5) * 2;
    targetY = (event.clientY / window.innerHeight - 0.5) * 2;
  });

  function animate() {
    currentX += (targetX - currentX) * 0.045;
    currentY += (targetY - currentY) * 0.045;

    scene.style.setProperty("--mouse-x", currentX.toFixed(3));
    scene.style.setProperty("--mouse-y", currentY.toFixed(3));

    requestAnimationFrame(animate);
  }

  animate();

  window.addEventListener("scroll", () => {
    const scroll = Math.min(window.scrollY, 900);
    scene.style.setProperty("--scr
