// آدرس بک‌اند بعد از Deploy اینجا قرار می‌گیره
window.BABIN_SERVER_URL = "https://YOUR-BABIN-BACKEND.example.com";
// برای تماس صوتی گروهی، مقادیر TURN را از سرویس TURN معتبر بگیر
window.BABIN_ICE_SERVERS = [
  { urls: "stun:stun.l.google.com:19302" }
  // { urls: "turn:YOUR_TURN_HOST:3478", username: "TURN_USER", credential: "TURN_PASSWORD" }
];
