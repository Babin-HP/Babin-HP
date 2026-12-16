const $=s=>document.querySelector(s), $$=s=>[...document.querySelectorAll(s)];
const SERVER=window.BABIN_SERVER_URL||"", ICE=window.BABIN_ICE_SERVERS||[{urls:"stun:stun.l.google.com:19302"}];
let socket, room, myMemberId=null, myToken=localStorage.getItem("babin_token"), myName=localStorage.getItem("babin_name")||"مهمان";
let hls=null, applyingRemote=false, syncTimer=null, localStream=null, voiceOn=false;
const peers=new Map(), remoteAudio=new Map(), mutedPeers=new Set(), peerVolumes=new Map();
let toastTimer;
function toast(s){const t=$("#toast");if(!t)return;t.textContent=s;t.classList.add("show");clearTimeout(toastTimer);toastTimer=setTimeout(()=>t.classList.remove("show"),2600)}
function emit(event,data,cb){if(!socket?.connected){toast("اتصال به سرور برقرار نیست");return}socket.emit(event,data,r=>{if(r&&!r.ok)toast(r.error||"عملیات انجام نشد");if(cb)cb(r)})}
function esc(s){return String(s).replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]))}
function setActiveTab(tab){$$(".tab").forEach(b=>b.classList.toggle("active",b.dataset.tab===tab));if(tab==="manage")renderManage();else{$("#chatContent").className="chat-content";$(".chat-compose").style.display="flex";$(".chat-tools").style.display="flex"}}
function connect(){
 if(!SERVER||SERVER.includes("YOUR-BABIN")){toast("اول آدرس بک‌اند رو در config.js تنظیم کن");return}
 socket=io(SERVER,{transports:["websocket","polling"],auth:{token:myToken}});
 socket.on("connect",()=>{toast("به بابین وصل شدی");const code=new URLSearchParams(location.search).get("room");if(code&&!myToken)joinRoom(code);});
 socket.on("connect_error",()=>toast("اتصال به سرور ناموفق بود"));
 socket.on("auth:invalid",()=>{localStorage.removeItem("babin_token");myToken=null;toast("نشست قبلی معتبر نیست؛ دوباره وارد شو")});
 socket.on("session:identity",x=>{myMemberId=x.id});
 socket.on("room:state",s=>{room=s;renderRoom();});
 socket.on("chat:history",list=>{const c=$("#chatContent");c.className="chat-content";c.innerHTML="";list.forEach(addMessage);c.scrollTop=c.scrollHeight});
 socket.on("chat:message",addMessage);
 socket.on("system:message",m=>toast(m.text));
 socket.on("room:kicked",()=>{leaveLocal();toast("از اتاق خارج شدی")});
 socket.on("playback:state",syncPlayback);
 socket.on("reaction:new",m=>{toast(m.name+" "+m.emoji);showReaction(m.emoji)});
 socket.on("voice:members",members=>updateVoicePeers(members));
 socket.on("rtc:signal",handleSignal);
 socket.on("voice:peer-left",({id})=>closePeer(id));
}
function ensureConnected(cb){if(socket?.connected){cb();return}if(!socket)connect();if(socket?.connected)cb();else socket?.once("connect",cb)}
function createRoom(){
 if(myToken){myToken=null;localStorage.removeItem("babin_token");socket?.disconnect();socket=null;myMemberId=null}
 myName=prompt("اسمت توی بابین چیه؟",myName)||"مهمان";localStorage.setItem("babin_name",myName);
 ensureConnected(()=>emit("room:create",{name:myName,title:"اتاق بابین"},r=>{if(!r?.ok)return;saveSession(r);history.replaceState({},"","?room="+r.room.code);room=r.room;renderRoom();toast("اتاق ساخته شد؛ کد "+r.room.code)}));
}
function joinRoom(code){
 myName=prompt("اسمت توی بابین چیه؟",myName)||"مهمان";localStorage.setItem("babin_name",myName);
 ensureConnected(()=>emit("room:join",{code,name:myName,token:myToken},r=>{if(!r?.ok)return;saveSession(r);history.replaceState({},"","?room="+r.room.code);room=r.room;renderRoom();toast("به اتاق پیوستی")}));
}
function saveSession(r){myToken=r.token;localStorage.setItem("babin_token",myToken);room=r.room}
function renderRoom(){
 if(!room)return;
 $("#memberCount").textContent=room.members.filter(m=>m.online).length;
 $("#roomCodeLabel").textContent=room.code;
 $("#inviteUrlText").textContent=location.origin+location.pathname+"?room="+room.code;
 $(".room-title b").textContent=room.title||"اتاق بابین";
 $(".online").textContent=room.members.filter(m=>m.online).length+" نفر آنلاین";
 $(".people").innerHTML=room.members.map((m,i)=>`<div class="person"><div class="avatar av${i%4+1}">${esc(m.name.slice(0,1))}</div><div><b>${esc(m.name)}</b><small>${m.isHost?"میزبان اتاق":m.voiceEnabled?"متصل به ویس":"در اتاق"}</small></div>${m.isHost?'<span class="host-tag">میزبان</span>':""}</div>`).join("");
 if($(".tab.active")?.dataset.tab==="manage")renderManage();
 if(room.videoUrl&&$("#videoUrlInput").value!==room.videoUrl)loadVideo(room.videoUrl,false);if(room.playback)syncPlayback({...room.playback,videoUrl:room.videoUrl,updatedAt:room.playback.updatedAt||Date.now()});
}
function addMessage(m){
 const c=$("#chatContent");if(!c||c.classList.contains("manage-view"))return;
 const row=document.createElement("div");row.className="message"+(m.memberId===myMemberId?" mine":"");
 const av=document.createElement("div");av.className="avatar av2 tiny";av.textContent=(m.name||"?").slice(0,1);
 const wrap=document.createElement("div"),meta=document.createElement("small"),p=document.createElement("p");
 meta.textContent=(m.name||"مهمان")+" · "+new Date(m.at).toLocaleTimeString("fa-IR",{hour:"2-digit",minute:"2-digit"});p.textContent=m.text;wrap.append(meta,p);row.append(av,wrap);c.append(row);c.scrollTop=c.scrollHeight;
}
function renderManage(){
 const c=$("#chatContent");if(!room)return;
 const me=room.members.find(m=>m.id===myMemberId);if(!me?.isHost){c.className="manage-view";c.innerHTML='<p class="manage-intro">فقط میزبان می‌تونه دسترسی‌ها رو تغییر بده.</p>';$(".chat-compose").style.display="none";$(".chat-tools").style.display="none";return}
 $(".chat-compose").style.display="none";$(".chat-tools").style.display="none";c.className="manage-view";
 const labels=[["playback","پخش و توقف"],["seek","جلو و عقب بردن"],["chat","ارسال پیام"],["voice","ورود به ویس"]];
 c.innerHTML='<p class="manage-intro">دسترسی هر عضو رو جداگانه تنظیم کن.</p>'+room.members.filter(m=>!m.isHost).map(m=>`<div class="permission-card"><div class="permission-head"><b>${esc(m.name)}</b><button class="kick" data-kick="${m.id}">اخراج</button></div><div class="perm-grid">${labels.map(([k,l])=>`<label><input type="checkbox" data-member="${m.id}" data-perm="${k}" ${m.permissions[k]?"checked":""}>${l}</label>`).join("")}</div></div>`).join("");
 c.querySelectorAll("[data-member]").forEach(el=>el.addEventListener("change",()=>emit("room:permissions",{memberId:el.dataset.member,permissions:{[el.dataset.perm]:el.checked}})));
 c.querySelectorAll("[data-kick]").forEach(el=>el.addEventListener("click",()=>emit("room:kick",{memberId:el.dataset.kick})));
}
function loadVideo(url,broadcast=true){
 const video=$("#roomVideo");if(!url)return;
 try{new URL(url)}catch{return toast("لینک ویدیو معتبر نیست")}
 if(hls){hls.destroy();hls=null}
 video.pause();video.removeAttribute("src");video.load();
 video.style.display="block";$(".film-art").style.display="none";$(".big-play").style.display="none";
 if(/\.m3u8($|\?)/i.test(url)&&window.Hls&&Hls.isSupported()){hls=new Hls();hls.loadSource(url);hls.attachMedia(video)}
 else if(video.canPlayType("application/vnd.apple.mpegurl"))video.src=url;
 else video.src=url;
 $("#videoUrlInput").value=url;
 if(broadcast)emit("playback:control",{type:"seek",videoUrl:url,playing:false,currentTime:0});
}
function syncPlayback(p){
 if(!p)return;if(p.videoUrl&&$("#videoUrlInput").value!==p.videoUrl)loadVideo(p.videoUrl,false);
 const v=$("#roomVideo");if(!v.src&&!p.videoUrl)return;
 const target=p.currentTime+(p.playing?(Date.now()-p.updatedAt)/1000:0);
 applyingRemote=true;
 if(Math.abs(v.currentTime-target)>1.8){try{v.currentTime=target}catch{}}
 if(p.playing){const promise=v.play();if(promise?.catch)promise.catch(()=>toast("برای شروع پخش روی ویدیو کلیک کن"))}else v.pause();
 setTimeout(()=>applyingRemote=false,500);
}
function can(permission){const m=room?.members.find(x=>x.id===myMemberId);return !!m&&(m.isHost||m.permissions[permission])}
function broadcastPlayback(type){
 if(applyingRemote||!room||!can(type==="seek"?"seek":"playback"))return;
 const v=$("#roomVideo");emit("playback:control",{type,playing:!v.paused,currentTime:v.currentTime});
}
function showReaction(emoji){const b=$$(".reactions button").find(x=>x.textContent===emoji);if(b)b.animate([{transform:"scale(1)"},{transform:"scale(1.45)"},{transform:"scale(1)"}],{duration:420})}
function closePeer(id){const pc=peers.get(id);if(pc){pc.close();peers.delete(id)}const a=remoteAudio.get(id);if(a){a.srcObject=null;a.remove();remoteAudio.delete(id)}}
function updateVoicePeers(list){
 if(!voiceOn)return;
 const others=list.filter(p=>p.id!==myMemberId);
 for(const p of others)if(!peers.has(p.id)&&myMemberId<p.id)createPeer(p.id,true);
 for(const id of [...peers.keys()])if(!others.some(p=>p.id===id))closePeer(id);
 renderVoiceControls(list);
}
function renderVoiceControls(list){
 const panel=$(".sound-panel");const old=panel.querySelectorAll(".volume-person");old.forEach(x=>x.remove());
 list.filter(p=>p.id!==myMemberId).forEach((p,i)=>{
 const row=document.createElement("div");row.className="volume-person";
 const volume=peerVolumes.has(p.id)?peerVolumes.get(p.id):80,muted=mutedPeers.has(p.id);
 row.innerHTML=`<span class="avatar av${i%4+1} tiny">${esc(p.name.slice(0,1))}</span><b>${esc(p.name)}</b><button class="mute ${muted?"muted":""}" data-peer-mute="${p.id}">${muted?"×":"◖))"}</button><input type="range" min="0" max="100" value="${volume}" data-peer-volume="${p.id}">`;
 panel.insertBefore(row,panel.querySelector(".hint"));
 });
 panel.querySelectorAll("[data-peer-mute]").forEach(b=>b.onclick=()=>{const id=b.dataset.peerMute;if(mutedPeers.has(id))mutedPeers.delete(id);else mutedPeers.add(id);applyAudio(id);b.classList.toggle("muted");b.textContent=mutedPeers.has(id)?"×":"◖))"});
 panel.querySelectorAll("[data-peer-volume]").forEach(x=>x.oninput=()=>{peerVolumes.set(x.dataset.peerVolume,Number(x.value));applyAudio(x.dataset.peerVolume)});
}
function applyAudio(id){const a=remoteAudio.get(id);if(a){a.muted=mutedPeers.has(id);a.volume=(peerVolumes.get(id)??80)/100}}
async function startVoice(){
 if(voiceOn)return;
 try{localStream=await navigator.mediaDevices.getUserMedia({audio:{echoCancellation:true,noiseSuppression:true,autoGainControl:true},video:false})}
 catch{toast("برای ویس اجازه میکروفون لازمه");return}
 emit("voice:toggle",{enabled:true},r=>{if(!r?.ok){localStream.getTracks().forEach(t=>t.stop());localStream=null;return}voiceOn=true;$("#micBtn").classList.add("on");$("#micBtn b").textContent="قطع ویس"});
}
function stopVoice(){
 voiceOn=false;emit("voice:toggle",{enabled:false});for(const id of [...peers.keys()])closePeer(id);
 if(localStream){localStream.getTracks().forEach(t=>t.stop());localStream=null}
 $("#micBtn").classList.remove("on");$("#micBtn b").textContent="میکروفون";
}
function createPeer(id,initiator){
 const pc=new RTCPeerConnection({iceServers:ICE});peers.set(id,pc);
 if(localStream)localStream.getTracks().forEach(t=>pc.addTrack(t,localStream));
 pc.onicecandidate=e=>{if(e.candidate)emit("rtc:signal",{to:id,candidate:e.candidate})};
 pc.ontrack=e=>{let a=remoteAudio.get(id);if(!a){a=new Audio();a.autoplay=true;remoteAudio.set(id,a)}a.srcObject=e.streams[0];applyAudio(id);a.play().catch(()=>{})};
 pc.onconnectionstatechange=()=>{if(["failed","closed"].includes(pc.connectionState))closePeer(id)};
 if(initiator)pc.createOffer().then(o=>pc.setLocalDescription(o)).then(()=>emit("rtc:signal",{to:id,description:pc.localDescription})).catch(()=>closePeer(id));
 return pc;
}
async function handleSignal({from,description,candidate}){
 if(!voiceOn)return;
 let pc=peers.get(from);
 try{
  if(description?.type==="offer"){if(pc)closePeer(from);pc=createPeer(from,false);await pc.setRemoteDescription(description);const answer=await pc.createAnswer();await pc.setLocalDescription(answer);emit("rtc:signal",{to:from,description:pc.localDescription})}
  else if(description?.type==="answer"&&pc)await pc.setRemoteDescription(description);
  if(candidate&&pc)await pc.addIceCandidate(candidate);
 }catch(e){console.warn("WebRTC signal error",e)}
}
function leaveLocal(){stopVoice();room=null;myToken=null;localStorage.removeItem("babin_token");history.replaceState({},"",location.pathname);$("#roomCodeLabel").textContent="—"}
function init(){
 $("#inviteBtn").addEventListener("click",()=>{if(room){navigator.clipboard?.writeText(location.href).then(()=>toast("لینک دعوت کپی شد")).catch(()=>prompt("لینک اتاق",location.href));return}const c=confirm("اتاق جدید بسازیم؟\nبرای ورود به اتاق موجود، کد دعوت رو از لینک باز کن.");if(c)createRoom()});
 $("#copyBtn").addEventListener("click",()=>{if(room)navigator.clipboard?.writeText(location.href).then(()=>toast("لینک کپی شد"));else toast("اول یک اتاق بساز")});
 $("#sendBtn").addEventListener("click",sendChat);$("#chatInput").addEventListener("keydown",e=>{if(e.key==="Enter")sendChat()});
 function sendChat(){const input=$("#chatInput");if(!input.value.trim())return;emit("chat:send",{text:input.value},r=>{if(r?.ok)input.value=""})}
 $$(".tab").forEach(b=>b.addEventListener("click",()=>setActiveTab(b.dataset.tab)));
 $$(".reactions button").forEach(b=>b.addEventListener("click",()=>{emit("reaction:send",{emoji:b.textContent});showReaction(b.textContent)}));
 $("#micBtn").addEventListener("click",()=>voiceOn?stopVoice():startVoice());
 $("#setVideoBtn").addEventListener("click",()=>{if(!room)return toast("اول وارد اتاق شو");if(!room.members.find(m=>m.id===myMemberId)?.isHost)return toast("فقط میزبان لینک ویدیو رو عوض می‌کنه");loadVideo($("#videoUrlInput").value.trim())});
 const v=$("#roomVideo");v.addEventListener("play",()=>broadcastPlayback("playback"));v.addEventListener("pause",()=>broadcastPlayback("playback"));v.addEventListener("seeked",()=>broadcastPlayback("seek"));
 setInterval(()=>{if(room&&v&&!v.paused&&!applyingRemote)emit("playback:control",{type:"playback",playing:true,currentTime:v.currentTime})},5000);
 const code=new URLSearchParams(location.search).get("room");
 if(code&&myToken){try{const payload=JSON.parse(atob(myToken.split(".")[0].replace(/-/g,"+").replace(/_/g,"/")));if(payload.room!==code.toUpperCase()){myToken=null;localStorage.removeItem("babin_token")}}catch{myToken=null;localStorage.removeItem("babin_token")}}
 connect();
 if(myToken){/* socket reconnect restores session */}
 else if(code){setTimeout(()=>joinRoom(code),350)}
}
document.addEventListener("DOMContentLoaded",init);
