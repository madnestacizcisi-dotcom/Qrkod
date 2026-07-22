const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const { Client, LocalAuth } = require('whatsapp-web.js');
const qrcode = require('qrcode');
const fs = require('fs-extra');
const path = require('path');
const { execSync } = require('child_process');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

const PORT = process.env.PORT || 3000;
const DATA_FILE = path.join(__dirname, 'bot_data.json');
const LOG_FILE = path.join(__dirname, 'bot_logs.txt');

// ─── Railway/Cloud için Chromium yolu bul ─────────────────────────────────────
function findChromium() {
  const candidates = [
    process.env.PUPPETEER_EXECUTABLE_PATH,
    process.env.CHROME_PATH,
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/snap/bin/chromium',
    '/nix/store',
  ];
  for (const p of candidates) {
    if (!p) continue;
    if (p === '/nix/store') {
      try {
        const found = execSync('find /nix/store -name "chromium" -type f 2>/dev/null | head -1').toString().trim();
        if (found) return found;
      } catch {}
      continue;
    }
    if (fs.existsSync(p)) return p;
  }
  // Try which command
  try { return execSync('which chromium || which chromium-browser || which google-chrome').toString().trim(); } catch {}
  return null;
}

// ─── Kalıcı Veri ────────────────────────────────────────────────────────────
function loadData() {
  if (fs.existsSync(DATA_FILE)) {
    try { return JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')); } catch {}
  }
  return {
    messages: [],
    settings: {
      prefix: '!',
      sendDelay: 1000,
      typingDelay: 2000,
      loopEnabled: false,
      loopInterval: 5000,
      autoReply: false,
      autoReplyText: 'Merhaba! Bot aktif.'
    },
    messageQueue: [],
    prefixRules: [],
    logs: []
  };
}

function saveData(data) {
  try { fs.writeFileSync(DATA_FILE, JSON.stringify(data, null, 2)); } catch {}
}

let botData = loadData();
let loopTimer = null;

// ─── Log ────────────────────────────────────────────────────────────────────
function log(msg, type = 'INFO') {
  const ts = new Date().toLocaleString('tr-TR');
  const line = `[${ts}] [${type}] ${msg}`;
  console.log(line);
  try { fs.appendFileSync(LOG_FILE, line + '\n'); } catch {}
  botData.logs.unshift({ ts, type, msg });
  if (botData.logs.length > 500) botData.logs = botData.logs.slice(0, 500);
  saveData(botData);
  io.emit('log', { ts, type, msg });
}

// ─── WhatsApp Client ─────────────────────────────────────────────────────────
const chromiumPath = findChromium();
log(`Chromium yolu: ${chromiumPath || 'otomatik algılanacak'}`, 'INFO');

const puppeteerArgs = [
  '--no-sandbox',
  '--disable-setuid-sandbox',
  '--disable-dev-shm-usage',
  '--disable-gpu',
  '--disable-software-rasterizer',
  '--disable-extensions',
  '--no-first-run',
  '--no-zygote',
  '--single-process',
  '--disable-background-timer-throttling',
  '--disable-backgrounding-occluded-windows',
  '--disable-renderer-backgrounding',
  '--disable-features=TranslateUI',
  '--disable-ipc-flooding-protection',
  '--window-size=1280,720'
];

const clientOptions = {
  authStrategy: new LocalAuth({ dataPath: path.join(__dirname, '.wwebjs_auth') }),
  puppeteer: {
    headless: true,
    args: puppeteerArgs,
    ...(chromiumPath ? { executablePath: chromiumPath } : {})
  }
};

const client = new Client(clientOptions);

let clientReady = false;
let currentQR = null;

client.on('qr', async (qr) => {
  currentQR = qr;
  log('QR kodu üretildi. Tarama bekleniyor...', 'QR');
  try {
    const qrDataURL = await qrcode.toDataURL(qr);
    io.emit('qr', { qr: qrDataURL });
  } catch (e) { log('QR üretme hatası: ' + e.message, 'ERROR'); }
});

client.on('ready', async () => {
  clientReady = true;
  currentQR = null;
  log('WhatsApp bağlantısı hazır!', 'SUCCESS');
  io.emit('status', { connected: true, phone: client.info?.pushname || 'Bilinmiyor' });
  await refreshChats();
});

client.on('authenticated', () => {
  log('Oturum doğrulandı, kalıcı oturum kaydedildi.', 'AUTH');
  io.emit('status', { connected: true, authenticated: true });
});

client.on('auth_failure', (msg) => {
  clientReady = false;
  log('Oturum hatası: ' + msg, 'ERROR');
  io.emit('status', { connected: false, error: msg });
});

client.on('disconnected', (reason) => {
  clientReady = false;
  log('Bağlantı kesildi: ' + reason, 'WARN');
  io.emit('status', { connected: false, reason });
  setTimeout(() => {
    log('Yeniden bağlanmaya çalışılıyor...', 'INFO');
    client.initialize().catch(e => log('Yeniden başlatma hatası: ' + e.message, 'ERROR'));
  }, 5000);
});

client.on('message', async (msg) => {
  try {
    const contact = await msg.getContact();
    const chat = await msg.getChat();
    const entry = {
      id: msg.id._serialized,
      from: contact.name || contact.pushname || msg.from,
      fromId: msg.from,
      chatName: chat.name || contact.name || msg.from,
      isGroup: chat.isGroup,
      body: msg.body,
      ts: new Date(msg.timestamp * 1000).toLocaleString('tr-TR'),
      type: msg.type,
      direction: 'in'
    };
    botData.messages.unshift(entry);
    if (botData.messages.length > 1000) botData.messages = botData.messages.slice(0, 1000);
    saveData(botData);
    log(`📥 ${entry.chatName}: ${entry.body}`, 'MSG');
    io.emit('message', entry);

    // Prefix kuralları
    const pfx = botData.settings.prefix;
    if (msg.body.startsWith(pfx)) {
      const cmd = msg.body.slice(pfx.length).trim().toLowerCase().split(' ')[0];
      const args = msg.body.slice(pfx.length).trim().split(' ').slice(1).join(' ');
      const rule = botData.prefixRules.find(r => r.command.toLowerCase() === cmd && r.enabled);
      if (rule) {
        log(`⚙️ Prefix kuralı tetiklendi: ${pfx}${cmd}`, 'RULE');
        await chat.sendStateTyping();
        await sleep(botData.settings.typingDelay);
        const replyText = rule.response.replace('{args}', args).replace('{from}', contact.name || msg.from);
        await msg.reply(replyText);
        log(`📤 Yanıt gönderildi: ${replyText}`, 'REPLY');
      }
    }

    // Auto reply
    if (botData.settings.autoReply && !msg.fromMe && !msg.body.startsWith(botData.settings.prefix)) {
      await chat.sendStateTyping();
      await sleep(botData.settings.typingDelay);
      await msg.reply(botData.settings.autoReplyText);
    }
  } catch (e) { log('Mesaj işleme hatası: ' + e.message, 'ERROR'); }
});

// ─── Yardımcılar ─────────────────────────────────────────────────────────────
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

async function refreshChats() {
  if (!clientReady) return;
  try {
    const chats = await client.getChats();
    const chatList = chats.slice(0, 100).map(c => ({
      id: c.id._serialized,
      name: c.name || c.id.user,
      isGroup: c.isGroup,
      unread: c.unreadCount,
      lastMsg: c.lastMessage?.body?.slice(0, 60) || ''
    }));
    io.emit('chats', chatList);
    log(`${chatList.length} sohbet yüklendi.`, 'INFO');
    return chatList;
  } catch (e) { log('Sohbet yükleme hatası: ' + e.message, 'ERROR'); }
}

async function sendWithTyping(chatId, text) {
  if (!clientReady) throw new Error('WhatsApp bağlı değil');
  const chat = await client.getChatById(chatId);
  await chat.sendStateTyping();
  await sleep(botData.settings.typingDelay);
  const msg = await client.sendMessage(chatId, text);
  await chat.clearState();
  const entry = {
    id: msg.id._serialized,
    from: 'Ben',
    fromId: 'me',
    chatName: chat.name || chatId,
    isGroup: chat.isGroup,
    body: text,
    ts: new Date().toLocaleString('tr-TR'),
    type: 'chat',
    direction: 'out'
  };
  botData.messages.unshift(entry);
  if (botData.messages.length > 1000) botData.messages = botData.messages.slice(0, 1000);
  saveData(botData);
  io.emit('message', entry);
  log(`📤 Gönderildi → ${chat.name || chatId}: ${text}`, 'SEND');
  return entry;
}

// ─── Sonsuz Döngü ────────────────────────────────────────────────────────────
function startLoop() {
  if (loopTimer) clearInterval(loopTimer);
  if (!botData.messageQueue.length) return;
  let idx = 0;
  loopTimer = setInterval(async () => {
    if (!clientReady || !botData.settings.loopEnabled) return;
    const item = botData.messageQueue[idx % botData.messageQueue.length];
    idx++;
    try {
      await sendWithTyping(item.chatId, item.text);
      await sleep(botData.settings.sendDelay);
    } catch (e) { log('Döngü gönderme hatası: ' + e.message, 'ERROR'); }
  }, botData.settings.loopInterval);
  log('Sonsuz döngü başlatıldı.', 'LOOP');
}

function stopLoop() {
  if (loopTimer) { clearInterval(loopTimer); loopTimer = null; }
  log('Sonsuz döngü durduruldu.', 'LOOP');
}

// ─── API ─────────────────────────────────────────────────────────────────────
app.use(express.json());

app.get('/api/status', (req, res) => {
  res.json({ connected: clientReady, phone: client.info?.pushname || null, chromium: chromiumPath || 'auto' });
});
app.get('/api/chats', async (req, res) => { res.json((await refreshChats()) || []); });
app.get('/api/messages', (req, res) => res.json(botData.messages.slice(0, 200)));
app.get('/api/logs', (req, res) => res.json(botData.logs.slice(0, 200)));
app.get('/api/settings', (req, res) => res.json(botData.settings));
app.post('/api/settings', (req, res) => {
  botData.settings = { ...botData.settings, ...req.body };
  saveData(botData);
  if (botData.settings.loopEnabled) startLoop(); else stopLoop();
  log('Ayarlar güncellendi.', 'CONFIG');
  res.json({ ok: true, settings: botData.settings });
});
app.post('/api/send', async (req, res) => {
  const { chatId, text } = req.body;
  if (!chatId || !text) return res.status(400).json({ error: 'chatId ve text gerekli' });
  try { res.json({ ok: true, entry: await sendWithTyping(chatId, text) }); await sleep(botData.settings.sendDelay); }
  catch (e) { log('Gönderme hatası: ' + e.message, 'ERROR'); res.status(500).json({ error: e.message }); }
});
app.post('/api/send-bulk', async (req, res) => {
  const { chatIds, text } = req.body;
  if (!chatIds?.length || !text) return res.status(400).json({ error: 'chatIds ve text gerekli' });
  res.json({ ok: true, total: chatIds.length });
  for (const chatId of chatIds) {
    try { await sendWithTyping(chatId, text); await sleep(botData.settings.sendDelay); }
    catch (e) { log('Toplu gönderme hatası ' + chatId + ': ' + e.message, 'ERROR'); }
  }
});
app.get('/api/queue', (req, res) => res.json(botData.messageQueue));
app.post('/api/queue', (req, res) => {
  const { chatId, chatName, text } = req.body;
  if (!chatId || !text) return res.status(400).json({ error: 'chatId ve text gerekli' });
  const item = { id: Date.now(), chatId, chatName: chatName || chatId, text };
  botData.messageQueue.push(item);
  saveData(botData);
  log(`Kuyruğa eklendi: ${chatName} → ${text}`, 'QUEUE');
  res.json({ ok: true, item });
});
app.delete('/api/queue/:id', (req, res) => {
  botData.messageQueue = botData.messageQueue.filter(i => i.id != req.params.id);
  saveData(botData);
  res.json({ ok: true });
});
app.get('/api/prefix-rules', (req, res) => res.json(botData.prefixRules));
app.post('/api/prefix-rules', (req, res) => {
  const { command, response } = req.body;
  if (!command || !response) return res.status(400).json({ error: 'command ve response gerekli' });
  const rule = { id: Date.now(), command, response, enabled: true };
  botData.prefixRules.push(rule);
  saveData(botData);
  res.json({ ok: true, rule });
});
app.delete('/api/prefix-rules/:id', (req, res) => {
  botData.prefixRules = botData.prefixRules.filter(r => r.id != req.params.id);
  saveData(botData);
  res.json({ ok: true });
});
app.patch('/api/prefix-rules/:id/toggle', (req, res) => {
  const rule = botData.prefixRules.find(r => r.id == req.params.id);
  if (!rule) return res.status(404).json({ error: 'Kural bulunamadı' });
  rule.enabled = !rule.enabled;
  saveData(botData);
  res.json({ ok: true, rule });
});
app.post('/api/loop/start', (req, res) => { botData.settings.loopEnabled = true; saveData(botData); startLoop(); res.json({ ok: true }); });
app.post('/api/loop/stop', (req, res) => { botData.settings.loopEnabled = false; saveData(botData); stopLoop(); res.json({ ok: true }); });
app.post('/api/refresh-chats', async (req, res) => res.json((await refreshChats()) || []));

// ─── HTML Arayüzü ─────────────────────────────────────────────────────────────
app.get('/', (req, res) => {
  res.send(`<!DOCTYPE html>
<html lang="tr">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>WhatsApp Bot Panel</title>
<script src="/socket.io/socket.io.js"></script>
<style>
  :root {
    --bg: #0d1117; --bg2: #161b22; --bg3: #21262d;
    --border: #30363d; --green: #25d366; --green2: #128c7e;
    --text: #e6edf3; --muted: #8b949e; --red: #f85149;
    --blue: #58a6ff; --yellow: #e3b341; --purple: #bc8cff;
  }
  * { margin:0; padding:0; box-sizing:border-box; }
  body { background:var(--bg); color:var(--text); font-family:'Segoe UI',sans-serif; font-size:14px; height:100vh; overflow:hidden; }
  .layout { display:grid; grid-template-columns:260px 1fr 300px; grid-template-rows:50px 1fr; height:100vh; }
  .header { grid-column:1/-1; background:var(--bg2); border-bottom:1px solid var(--border); display:flex; align-items:center; gap:12px; padding:0 16px; }
  .header .logo { color:var(--green); font-weight:700; font-size:16px; }
  .status-badge { padding:3px 10px; border-radius:20px; font-size:12px; font-weight:600; }
  .status-badge.connected { background:#1a3a2a; color:var(--green); }
  .status-badge.disconnected { background:#3a1a1a; color:var(--red); }
  .header-right { margin-left:auto; display:flex; gap:8px; align-items:center; }
  .sidebar { background:var(--bg2); border-right:1px solid var(--border); display:flex; flex-direction:column; overflow:hidden; }
  .sidebar-tabs { display:flex; border-bottom:1px solid var(--border); }
  .stab { flex:1; padding:8px 4px; text-align:center; cursor:pointer; font-size:12px; color:var(--muted); border-bottom:2px solid transparent; }
  .stab.active { color:var(--green); border-color:var(--green); }
  .sidebar-panel { display:none; flex-direction:column; flex:1; overflow:hidden; }
  .sidebar-panel.active { display:flex; }
  .search-box { padding:8px; }
  .search-box input { width:100%; background:var(--bg3); border:1px solid var(--border); border-radius:6px; padding:6px 10px; color:var(--text); font-size:12px; }
  .chat-list { flex:1; overflow-y:auto; }
  .chat-item { display:flex; align-items:center; gap:10px; padding:10px 12px; cursor:pointer; border-bottom:1px solid var(--border); transition:.15s; }
  .chat-item:hover,.chat-item.selected { background:var(--bg3); }
  .chat-avatar { width:36px; height:36px; border-radius:50%; display:flex; align-items:center; justify-content:center; font-weight:700; font-size:14px; flex-shrink:0; }
  .chat-avatar.group { background:#1a2a3a; color:var(--blue); }
  .chat-avatar.dm { background:#1a3a2a; color:var(--green); }
  .chat-info { flex:1; min-width:0; }
  .chat-name { font-weight:600; font-size:13px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
  .chat-last { font-size:11px; color:var(--muted); white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
  .chat-badge { background:var(--green); color:#000; font-size:10px; font-weight:700; border-radius:50%; width:18px; height:18px; display:flex; align-items:center; justify-content:center; }
  .main { display:flex; flex-direction:column; overflow:hidden; }
  .tabs { display:flex; background:var(--bg2); border-bottom:1px solid var(--border); }
  .tab { padding:10px 16px; cursor:pointer; font-size:13px; color:var(--muted); border-bottom:2px solid transparent; }
  .tab.active { color:var(--green); border-color:var(--green); }
  .panel { display:none; flex:1; flex-direction:column; overflow:hidden; }
  .panel.active { display:flex; }
  .msg-table-wrap { flex:1; overflow-y:auto; }
  table { width:100%; border-collapse:collapse; }
  th { background:var(--bg3); padding:8px 12px; text-align:left; font-size:12px; color:var(--muted); font-weight:600; border-bottom:1px solid var(--border); position:sticky; top:0; z-index:1; }
  td { padding:8px 12px; border-bottom:1px solid var(--border); font-size:13px; vertical-align:top; }
  tr:hover td { background:var(--bg3); }
  .dir-in { color:var(--green); font-size:11px; }
  .dir-out { color:var(--blue); font-size:11px; }
  .typing-text { display:inline; }
  .typing-cursor { display:inline-block; width:2px; height:14px; background:var(--text); margin-left:2px; animation:blink .7s infinite; vertical-align:middle; }
  @keyframes blink { 0%,100%{opacity:1} 50%{opacity:0} }
  .send-panel { padding:12px; border-top:1px solid var(--border); background:var(--bg2); }
  .btn { background:var(--green); color:#000; border:none; border-radius:6px; padding:6px 14px; cursor:pointer; font-weight:600; font-size:13px; transition:.15s; }
  .btn:hover { background:var(--green2); color:#fff; }
  .btn.red { background:var(--red); color:#fff; }
  .btn.blue { background:var(--blue); color:#000; }
  .btn.gray { background:var(--bg3); color:var(--text); border:1px solid var(--border); }
  .btn.gray:hover { background:var(--border); }
  .qr-panel { display:flex; flex-direction:column; align-items:center; justify-content:center; flex:1; gap:16px; }
  .qr-panel img { border-radius:12px; border:4px solid var(--green); }
  .log-wrap { flex:1; overflow-y:auto; padding:8px; font-family:monospace; font-size:12px; }
  .log-entry { padding:3px 6px; border-radius:4px; margin-bottom:2px; }
  .log-entry.INFO { color:var(--text); }
  .log-entry.SUCCESS { color:var(--green); }
  .log-entry.ERROR { color:var(--red); }
  .log-entry.WARN { color:var(--yellow); }
  .log-entry.MSG { color:var(--blue); }
  .log-entry.SEND { color:var(--purple); }
  .log-entry.RULE,.log-entry.QR,.log-entry.AUTH { color:var(--yellow); }
  .log-entry.QUEUE,.log-entry.LOOP { color:var(--purple); }
  .rpanel { background:var(--bg2); border-left:1px solid var(--border); display:flex; flex-direction:column; overflow:hidden; }
  .rpanel-tabs { display:flex; border-bottom:1px solid var(--border); }
  .rtab { flex:1; padding:8px 4px; text-align:center; cursor:pointer; font-size:11px; color:var(--muted); border-bottom:2px solid transparent; }
  .rtab.active { color:var(--green); border-color:var(--green); }
  .rpanel-panel { display:none; flex-direction:column; flex:1; overflow-y:auto; padding:12px; gap:10px; }
  .rpanel-panel.active { display:flex; }
  .field { display:flex; flex-direction:column; gap:4px; }
  .field label { font-size:11px; color:var(--muted); }
  .field input, .field select, .field textarea { background:var(--bg3); border:1px solid var(--border); border-radius:6px; padding:6px 10px; color:var(--text); font-size:13px; width:100%; }
  .toggle-row { display:flex; align-items:center; justify-content:space-between; }
  .toggle { position:relative; width:40px; height:20px; }
  .toggle input { opacity:0; width:0; height:0; }
  .slider { position:absolute; inset:0; background:var(--bg3); border-radius:20px; cursor:pointer; transition:.3s; border:1px solid var(--border); }
  .slider:before { content:''; position:absolute; width:16px; height:16px; left:2px; bottom:2px; background:var(--muted); border-radius:50%; transition:.3s; }
  input:checked+.slider { background:var(--green); }
  input:checked+.slider:before { transform:translateX(20px); background:#fff; }
  .queue-item,.rule-item { background:var(--bg3); border:1px solid var(--border); border-radius:6px; padding:8px 10px; margin-bottom:6px; }
  .q-name,.r-cmd { font-size:12px; font-weight:600; color:var(--blue); }
  .r-cmd { color:var(--yellow); }
  .q-text,.r-res { font-size:12px; color:var(--muted); margin-top:2px; }
  .q-del { font-size:11px; color:var(--red); cursor:pointer; float:right; }
  .r-actions { display:flex; gap:6px; margin-top:6px; }
  .chip { padding:2px 8px; border-radius:12px; font-size:11px; font-weight:600; cursor:pointer; }
  .chip.on { background:#1a3a2a; color:var(--green); }
  .chip.off { background:#3a1a1a; color:var(--red); }
  .sep { border-top:1px solid var(--border); }
  .range-val { color:var(--green); font-weight:600; }
  .loop-status { padding:6px 10px; border-radius:6px; font-size:12px; text-align:center; }
  .loop-status.on { background:#1a3a2a; color:var(--green); }
  .loop-status.off { background:var(--bg3); color:var(--muted); }
  .empty { color:var(--muted); text-align:center; padding:24px; font-size:13px; }
  ::-webkit-scrollbar { width:5px; } ::-webkit-scrollbar-track { background:var(--bg2); } ::-webkit-scrollbar-thumb { background:var(--border); border-radius:5px; }
</style>
</head>
<body>
<div class="layout">

<div class="header">
  <div class="logo">🟢 WhatsApp Bot</div>
  <div id="statusBadge" class="status-badge disconnected">Bağlı Değil</div>
  <span id="phoneName" style="color:var(--muted);font-size:12px;"></span>
  <div class="header-right">
    <button class="btn gray" onclick="refreshChats()">🔄 Sohbetler</button>
    <button class="btn gray" onclick="document.getElementById('msgTableBody').innerHTML=''">🗑 Temizle</button>
  </div>
</div>

<div class="sidebar">
  <div class="sidebar-tabs">
    <div class="stab active" onclick="showSidebar('All',this)">💬 Hepsi</div>
    <div class="stab" onclick="showSidebar('Groups',this)">👥 Gruplar</div>
    <div class="stab" onclick="showSidebar('DMs',this)">🧑 DM</div>
  </div>
  <div id="sidebarAll" class="sidebar-panel active">
    <div class="search-box"><input id="searchAll" placeholder="Ara..." oninput="renderChats()"></div>
    <div id="chatListAll" class="chat-list"></div>
  </div>
  <div id="sidebarGroups" class="sidebar-panel">
    <div class="search-box"><input id="searchGroups" placeholder="Grup ara..." oninput="renderChats()"></div>
    <div id="chatListGroups" class="chat-list"></div>
  </div>
  <div id="sidebarDMs" class="sidebar-panel">
    <div class="search-box"><input id="searchDMs" placeholder="Kişi ara..." oninput="renderChats()"></div>
    <div id="chatListDMs" class="chat-list"></div>
  </div>
</div>

<div class="main">
  <div class="tabs">
    <div class="tab active" onclick="showTab('messages',this)">📨 Mesajlar</div>
    <div class="tab" onclick="showTab('send',this)">✉️ Gönder</div>
    <div class="tab" onclick="showTab('qr',this)">📱 QR</div>
    <div class="tab" onclick="showTab('logs',this)">📋 Log</div>
  </div>

  <div id="tab-messages" class="panel active">
    <div class="msg-table-wrap">
      <table>
        <thead><tr><th style="width:80px">Yön</th><th style="width:120px">Sohbet</th><th style="width:100px">Gönderen</th><th>Mesaj</th><th style="width:110px">Zaman</th></tr></thead>
        <tbody id="msgTableBody"></tbody>
      </table>
    </div>
  </div>

  <div id="tab-send" class="panel">
    <div style="padding:12px;flex:1;display:flex;flex-direction:column;gap:12px;overflow-y:auto;">
      <div class="field">
        <label>Hedef Sohbet</label>
        <select id="sendTarget" style="width:100%"><option value="">-- Sohbet seçin --</option></select>
      </div>
      <div class="field">
        <label>Mesaj</label>
        <textarea id="sendText" rows="4" placeholder="Mesajınızı yazın..."></textarea>
      </div>
      <div style="display:flex;gap:8px;">
        <button class="btn" onclick="sendNow()">📤 Gönder</button>
        <button class="btn blue" onclick="addToQueue()">📋 Kuyruğa Ekle</button>
      </div>
      <div class="sep"></div>
      <b style="font-size:13px;">📢 Toplu Gönderim</b>
      <div class="field"><label>Mesaj</label><textarea id="bulkText" rows="3" placeholder="Toplu mesaj..."></textarea></div>
      <div id="bulkTargets" style="display:flex;flex-wrap:wrap;gap:6px;max-height:100px;overflow-y:auto;"></div>
      <div style="display:flex;gap:8px;">
        <button class="btn" onclick="sendBulk()">📢 Toplu Gönder</button>
        <button class="btn gray" onclick="bulkTargets.clear();renderBulkTargets();renderChats();">✖ Temizle</button>
      </div>
    </div>
  </div>

  <div id="tab-qr" class="panel">
    <div class="qr-panel">
      <div id="qrContainer"><div class="empty">QR kodu bekleniyor...<br><small>WhatsApp istemcisi başlatılıyor.</small></div></div>
      <div style="color:var(--muted);font-size:13px;text-align:center;max-width:280px;">
        WhatsApp → Bağlı Cihazlar → Cihaz Ekle → QR tara
      </div>
    </div>
  </div>

  <div id="tab-logs" class="panel">
    <div style="display:flex;align-items:center;gap:8px;padding:8px 12px;border-bottom:1px solid var(--border);background:var(--bg2);">
      <button class="btn gray" onclick="document.getElementById('logWrap').innerHTML=''" style="padding:4px 10px;font-size:12px;">🗑 Temizle</button>
      <label style="display:flex;align-items:center;gap:6px;font-size:12px;cursor:pointer;"><input type="checkbox" id="autoScrollLogs" checked> Otomatik Kaydır</label>
    </div>
    <div id="logWrap" class="log-wrap"></div>
  </div>
</div>

<div class="rpanel">
  <div class="rpanel-tabs">
    <div class="rtab active" onclick="showRTab('settings',this)">⚙️ Ayarlar</div>
    <div class="rtab" onclick="showRTab('queue',this)">📋 Kuyruk</div>
    <div class="rtab" onclick="showRTab('rules',this)">🏷 Prefix</div>
  </div>
  <div id="rtab-settings" class="rpanel-panel active">
    <div class="field"><label>Prefix Etiket</label><input id="cfgPrefix" type="text" maxlength="5" placeholder="!"></div>
    <div class="field"><label>Gönderme Gecikmesi: <span class="range-val" id="delayVal">1000</span>ms</label><input type="range" id="cfgSendDelay" min="500" max="10000" step="100" oninput="document.getElementById('delayVal').textContent=this.value"></div>
    <div class="field"><label>Typing Süresi: <span class="range-val" id="typingVal">2000</span>ms</label><input type="range" id="cfgTypingDelay" min="500" max="8000" step="100" oninput="document.getElementById('typingVal').textContent=this.value"></div>
    <div class="field"><label>Döngü Aralığı: <span class="range-val" id="loopVal">5000</span>ms</label><input type="range" id="cfgLoopInterval" min="1000" max="60000" step="500" oninput="document.getElementById('loopVal').textContent=this.value"></div>
    <div class="toggle-row"><span style="font-size:13px;">🔁 Sonsuz Döngü</span><label class="toggle"><input type="checkbox" id="cfgLoop"><span class="slider"></span></label></div>
    <div id="loopStatusDiv" class="loop-status off">Döngü Durduruldu</div>
    <div class="toggle-row"><span style="font-size:13px;">🤖 Otomatik Yanıt</span><label class="toggle"><input type="checkbox" id="cfgAutoReply"><span class="slider"></span></label></div>
    <div class="field"><label>Otomatik Yanıt Metni</label><textarea id="cfgAutoReplyText" rows="2"></textarea></div>
    <button class="btn" onclick="saveSettings()" style="width:100%;">💾 Kaydet</button>
    <div class="sep"></div>
    <div style="font-size:11px;color:var(--muted);">Oturum, ayarlar ve mesajlar kalıcı olarak saklanır.</div>
  </div>
  <div id="rtab-queue" class="rpanel-panel">
    <div id="loopStatusDiv2" class="loop-status off" style="margin-bottom:8px;">Döngü Durduruldu</div>
    <div style="display:flex;gap:6px;margin-bottom:8px;">
      <button class="btn" onclick="startLoop()" style="flex:1;">▶ Başlat</button>
      <button class="btn red" onclick="stopLoop()" style="flex:1;">⏹ Durdur</button>
    </div>
    <div id="queueList"></div>
    <div class="empty" id="queueEmpty">Kuyruk boş</div>
  </div>
  <div id="rtab-rules" class="rpanel-panel">
    <div class="field"><label>Komut (prefix hariç)</label><input id="newCmd" placeholder="merhaba"></div>
    <div class="field"><label>Yanıt ({args} ve {from} kullanılabilir)</label><textarea id="newResponse" rows="2" placeholder="Merhaba {from}!"></textarea></div>
    <button class="btn" onclick="addRule()" style="width:100%;">➕ Kural Ekle</button>
    <div class="sep"></div>
    <div id="ruleList"></div>
    <div class="empty" id="rulesEmpty">Kural yok</div>
  </div>
</div>
</div>

<script>
const socket = io();
let allChats = [], bulkTargets = new Set(), queueCache = [], rulesCache = [];
let typingQueue = [], isTyping = false;

socket.on('qr', d => {
  document.getElementById('qrContainer').innerHTML = \`<img src="\${d.qr}" width="240" height="240">\`;
  document.querySelectorAll('.tab')[2].click();
});
socket.on('status', d => {
  const badge = document.getElementById('statusBadge');
  if (d.connected) {
    badge.textContent = '✅ Bağlı'; badge.className = 'status-badge connected';
    document.getElementById('phoneName').textContent = d.phone || '';
    document.getElementById('qrContainer').innerHTML = '<div style="color:var(--green);font-size:48px;text-align:center;">✅<br><small style=\'font-size:14px;\'>Bağlandı!</small></div>';
  } else { badge.textContent = '❌ Bağlı Değil'; badge.className = 'status-badge disconnected'; }
});
socket.on('message', msg => addMessageRow(msg, true));
socket.on('chats', chats => { allChats = chats; renderChats(); populateSendTarget(); });
socket.on('log', e => addLog(e));

async function init() {
  const [msgs, logs, settings, , queue, rules] = await Promise.all([
    fetch('/api/messages').then(r=>r.json()),
    fetch('/api/logs').then(r=>r.json()),
    fetch('/api/settings').then(r=>r.json()),
    fetch('/api/chats').then(r=>r.json()).then(c=>{allChats=c;renderChats();populateSendTarget();}),
    fetch('/api/queue').then(r=>r.json()),
    fetch('/api/prefix-rules').then(r=>r.json())
  ]);
  msgs.reverse().forEach(m=>addMessageRow(m,false));
  logs.reverse().forEach(l=>addLog(l,false));
  applySettings(settings); renderQueue(queue); renderRules(rules);
  const s = await fetch('/api/status').then(r=>r.json());
  document.getElementById('statusBadge').textContent = s.connected ? '✅ Bağlı' : '❌ Bağlı Değil';
  document.getElementById('statusBadge').className = 'status-badge ' + (s.connected?'connected':'disconnected');
  if (s.phone) document.getElementById('phoneName').textContent = s.phone;
}

function showTab(id, el) {
  document.querySelectorAll('.tab').forEach(t=>t.classList.remove('active'));
  document.querySelectorAll('.panel').forEach(p=>p.classList.remove('active'));
  el.classList.add('active'); document.getElementById('tab-'+id).classList.add('active');
}
function showSidebar(id, el) {
  document.querySelectorAll('.stab').forEach(t=>t.classList.remove('active'));
  document.querySelectorAll('.sidebar-panel').forEach(p=>p.classList.remove('active'));
  el.classList.add('active'); document.getElementById('sidebar'+id).classList.add('active');
}
function showRTab(id, el) {
  document.querySelectorAll('.rtab').forEach(t=>t.classList.remove('active'));
  document.querySelectorAll('.rpanel-panel').forEach(p=>p.classList.remove('active'));
  el.classList.add('active'); document.getElementById('rtab-'+id).classList.add('active');
}

function renderChats() {
  const q1=(document.getElementById('searchAll').value||'').toLowerCase();
  const q2=(document.getElementById('searchGroups').value||'').toLowerCase();
  const q3=(document.getElementById('searchDMs').value||'').toLowerCase();
  document.getElementById('chatListAll').innerHTML = allChats.filter(c=>c.name.toLowerCase().includes(q1)).map(chatHTML).join('')||'<div class="empty">Sohbet yok</div>';
  document.getElementById('chatListGroups').innerHTML = allChats.filter(c=>c.isGroup&&c.name.toLowerCase().includes(q2)).map(chatHTML).join('')||'<div class="empty">Grup yok</div>';
  document.getElementById('chatListDMs').innerHTML = allChats.filter(c=>!c.isGroup&&c.name.toLowerCase().includes(q3)).map(chatHTML).join('')||'<div class="empty">DM yok</div>';
}
function chatHTML(c) {
  const av = c.isGroup ? '👥' : c.name.charAt(0).toUpperCase();
  const cls = c.isGroup ? 'group' : 'dm';
  const badge = c.unread>0 ? \`<div class="chat-badge">\${c.unread}</div>\` : '';
  const bulk = bulkTargets.has(c.id) ? '✓ ' : '';
  return \`<div class="chat-item" onclick="selectChat('\${c.id}','\${c.name.replace(/'/g,"\\\\'")}')">
    <div class="chat-avatar \${cls}">\${av}</div>
    <div class="chat-info"><div class="chat-name">\${bulk}\${esc(c.name)}</div><div class="chat-last">\${esc(c.lastMsg)}</div></div>
    \${badge}</div>\`;
}
function selectChat(id, name) {
  document.getElementById('sendTarget').value = id;
  if (bulkTargets.has(id)) bulkTargets.delete(id); else bulkTargets.add(id);
  renderBulkTargets(); renderChats();
}
function populateSendTarget() {
  const sel = document.getElementById('sendTarget'), cur = sel.value;
  sel.innerHTML = '<option value="">-- Sohbet seçin --</option>' + allChats.map(c=>\`<option value="\${c.id}">\${c.isGroup?'👥':'🧑'} \${esc(c.name)}</option>\`).join('');
  if (cur) sel.value = cur;
}
async function refreshChats() { await fetch('/api/refresh-chats', {method:'POST'}); }
function renderBulkTargets() {
  document.getElementById('bulkTargets').innerHTML = [...bulkTargets].map(id=>{
    const c=allChats.find(x=>x.id===id);
    return c?\`<span style="background:var(--bg3);border:1px solid var(--border);border-radius:12px;padding:2px 8px;font-size:12px;cursor:pointer;" onclick="bulkTargets.delete('\${id}');renderBulkTargets();renderChats();">✖ \${esc(c.name)}</span>\`:'';
  }).join('');
}
async function sendBulk() {
  const text=document.getElementById('bulkText').value.trim();
  if (!text||!bulkTargets.size) return alert('Mesaj ve hedef seçin!');
  if (!confirm(\`\${bulkTargets.size} kişiye gönderilecek. Onaylıyor musunuz?\`)) return;
  await fetch('/api/send-bulk',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({chatIds:[...bulkTargets],text})});
  document.getElementById('bulkText').value='';
}

function addMessageRow(msg, animate) {
  const tbody=document.getElementById('msgTableBody'), tr=document.createElement('tr');
  const dirLabel=msg.direction==='out'?'<span class="dir-out">📤 Gönderildi</span>':'<span class="dir-in">📥 Alındı</span>';
  const msgId='msg_'+Date.now()+'_'+Math.random().toString(36).slice(2);
  tr.innerHTML=\`<td>\${dirLabel}</td><td>\${esc(msg.chatName)}</td><td>\${esc(msg.from)}</td>
    <td><span class="typing-text" id="\${msgId}"></span><span class="typing-cursor" id="cur_\${msgId}"></span></td>
    <td style="color:var(--muted);font-size:12px;">\${msg.ts}</td>\`;
  tbody.insertBefore(tr,tbody.firstChild);
  if (animate) typeText(msgId,msg.body);
  else { document.getElementById(msgId).textContent=msg.body; const c=document.getElementById('cur_'+msgId); if(c) c.style.display='none'; }
}
function typeText(elId,text) { typingQueue.push({elId,text}); if(!isTyping) processTypingQueue(); }
function processTypingQueue() {
  if (!typingQueue.length) { isTyping=false; return; }
  isTyping=true; const {elId,text}=typingQueue.shift();
  const el=document.getElementById(elId), cur=document.getElementById('cur_'+elId);
  if (!el) { processTypingQueue(); return; }
  let i=0; const speed=Math.max(10,Math.min(40,800/text.length));
  const t=setInterval(()=>{ el.textContent=text.slice(0,++i); if(i>=text.length){clearInterval(t);if(cur)cur.style.display='none';setTimeout(processTypingQueue,50);}},speed);
}

async function sendNow() {
  const chatId=document.getElementById('sendTarget').value, text=document.getElementById('sendText').value.trim();
  if (!chatId||!text) return alert('Sohbet ve mesaj seçin!');
  const btn=event.target; btn.textContent='⏳...'; btn.disabled=true;
  try {
    const r=await fetch('/api/send',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({chatId,text})});
    if(r.ok) document.getElementById('sendText').value='';
    else { const e=await r.json(); alert('Hata: '+e.error); }
  } finally { btn.textContent='📤 Gönder'; btn.disabled=false; }
}
async function addToQueue() {
  const chatId=document.getElementById('sendTarget').value, text=document.getElementById('sendText').value.trim();
  if (!chatId||!text) return alert('Sohbet ve mesaj seçin!');
  const chat=allChats.find(c=>c.id===chatId);
  const r=await fetch('/api/queue',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({chatId,chatName:chat?.name||chatId,text})});
  const d=await r.json();
  if(d.ok){queueCache=[...queueCache,d.item];renderQueue(queueCache);document.getElementById('sendText').value='';}
}

function applySettings(s) {
  document.getElementById('cfgPrefix').value=s.prefix||'!';
  document.getElementById('cfgSendDelay').value=s.sendDelay||1000;
  document.getElementById('cfgTypingDelay').value=s.typingDelay||2000;
  document.getElementById('cfgLoopInterval').value=s.loopInterval||5000;
  document.getElementById('cfgLoop').checked=s.loopEnabled||false;
  document.getElementById('cfgAutoReply').checked=s.autoReply||false;
  document.getElementById('cfgAutoReplyText').value=s.autoReplyText||'';
  document.getElementById('delayVal').textContent=s.sendDelay||1000;
  document.getElementById('typingVal').textContent=s.typingDelay||2000;
  document.getElementById('loopVal').textContent=s.loopInterval||5000;
  updateLoopStatus(s.loopEnabled);
}
function updateLoopStatus(on) {
  ['loopStatusDiv','loopStatusDiv2'].forEach(id=>{
    const el=document.getElementById(id);
    if(el){el.textContent=on?'🔁 Döngü Aktif':'Döngü Durduruldu';el.className='loop-status '+(on?'on':'off');}
  });
}
async function saveSettings() {
  const s={
    prefix:document.getElementById('cfgPrefix').value||'!',
    sendDelay:parseInt(document.getElementById('cfgSendDelay').value),
    typingDelay:parseInt(document.getElementById('cfgTypingDelay').value),
    loopInterval:parseInt(document.getElementById('cfgLoopInterval').value),
    loopEnabled:document.getElementById('cfgLoop').checked,
    autoReply:document.getElementById('cfgAutoReply').checked,
    autoReplyText:document.getElementById('cfgAutoReplyText').value
  };
  const r=await fetch('/api/settings',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(s)});
  if(r.ok){updateLoopStatus(s.loopEnabled);addLog({ts:new Date().toLocaleString('tr-TR'),type:'SUCCESS',msg:'Ayarlar kaydedildi.'});}
}

function renderQueue(items) {
  queueCache=items;
  const el=document.getElementById('queueList'), empty=document.getElementById('queueEmpty');
  empty.style.display=items.length?'none':'';
  el.innerHTML=items.map(i=>\`<div class="queue-item"><span class="q-del" onclick="deleteQueue(\${i.id})">✖</span><div class="q-name">🧑 \${esc(i.chatName)}</div><div class="q-text">\${esc(i.text)}</div></div>\`).join('');
}
async function deleteQueue(id) {
  await fetch('/api/queue/'+id,{method:'DELETE'});
  renderQueue(await fetch('/api/queue').then(r=>r.json()));
}
async function startLoop(){await fetch('/api/loop/start',{method:'POST'});updateLoopStatus(true);document.getElementById('cfgLoop').checked=true;}
async function stopLoop(){await fetch('/api/loop/stop',{method:'POST'});updateLoopStatus(false);document.getElementById('cfgLoop').checked=false;}

function renderRules(rules) {
  rulesCache=rules;
  const el=document.getElementById('ruleList'), empty=document.getElementById('rulesEmpty');
  empty.style.display=rules.length?'none':'';
  const prefix=document.getElementById('cfgPrefix')?.value||'!';
  el.innerHTML=rules.map(r=>\`<div class="rule-item">
    <div class="r-cmd">\${prefix}\${esc(r.command)}</div><div class="r-res">\${esc(r.response)}</div>
    <div class="r-actions">
      <span class="chip \${r.enabled?'on':'off'}" onclick="toggleRule(\${r.id})">\${r.enabled?'Aktif':'Pasif'}</span>
      <span class="chip" style="background:var(--bg3);color:var(--red);" onclick="deleteRule(\${r.id})">Sil</span>
    </div></div>\`).join('');
}
async function addRule() {
  const command=document.getElementById('newCmd').value.trim(), response=document.getElementById('newResponse').value.trim();
  if (!command||!response) return alert('Komut ve yanıt gerekli!');
  const r=await fetch('/api/prefix-rules',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({command,response})});
  const d=await r.json();
  if(d.ok){rulesCache=[...rulesCache,d.rule];renderRules(rulesCache);document.getElementById('newCmd').value='';document.getElementById('newResponse').value='';}
}
async function deleteRule(id){await fetch('/api/prefix-rules/'+id,{method:'DELETE'});rulesCache=rulesCache.filter(r=>r.id!==id);renderRules(rulesCache);}
async function toggleRule(id){const r=await fetch('/api/prefix-rules/'+id+'/toggle',{method:'PATCH'});const d=await r.json();if(d.ok){const i=rulesCache.findIndex(r=>r.id===id);if(i>=0)rulesCache[i]=d.rule;renderRules(rulesCache);}}

function addLog(entry, scroll=true) {
  const wrap=document.getElementById('logWrap'), div=document.createElement('div');
  div.className='log-entry '+(entry.type||'INFO');
  div.textContent=\`[\${entry.ts}] [\${entry.type}] \${entry.msg}\`;
  wrap.appendChild(div);
  if(scroll&&document.getElementById('autoScrollLogs').checked) wrap.scrollTop=wrap.scrollHeight;
}
function esc(s){return String(s||'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');}

init();
</script>
</body>
</html>`);
});

// ─── Socket.IO ───────────────────────────────────────────────────────────────
io.on('connection', (socket) => {
  log('Web arayüzüne bağlanıldı.', 'INFO');
  if (currentQR) {
    qrcode.toDataURL(currentQR).then(url => socket.emit('qr', { qr: url })).catch(() => {});
  }
  if (clientReady) {
    socket.emit('status', { connected: true, phone: client.info?.pushname || 'Bilinmiyor' });
  }
});

// ─── Start ───────────────────────────────────────────────────────────────────
server.listen(PORT, () => {
  log(`Sunucu başlatıldı: http://localhost:${PORT}`, 'SUCCESS');
  log('WhatsApp istemcisi başlatılıyor...', 'INFO');
  client.initialize().catch(e => log('Başlatma hatası: ' + e.message, 'ERROR'));
  if (botData.settings.loopEnabled && botData.messageQueue.length) startLoop();
});
