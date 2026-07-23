/* ============================================================
   🤖 بوت واتساب شخصي — كل حاجة في ملف واحد
   ------------------------------------------------------------
   التشغيل:
     npm init -y
     npm i @whiskeysockets/baileys qrcode node-cron
     node bot.js
   بعدين افتح المتصفح على:  http://localhost:3000
   ============================================================ */

const fs = require('fs');
const path = require('path');
const http = require('http');
const QRCode = require('qrcode');
const cron = require('node-cron');
const baileys = require('@whiskeysockets/baileys');

const {
  default: makeWASocket,
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
  DisconnectReason,
} = baileys;

/* ============================================================
   ١) الإعدادات — عدّل هنا أو من لوحة التحكم في المتصفح
   ============================================================ */

const DEFAULTS = {
  // مفتاح Claude من console.anthropic.com — سيبه فاضي والبوت هيرد بالقواعد بس
  apiKey: process.env.ANTHROPIC_API_KEY || '',
  model: 'claude-sonnet-5',

  port: 3000,
  timezone: 'Africa/Cairo',

  // وضع الأمان: يرد بس على الشاتات اللي في allowedChats
  safeMode: true,

  minDelayMs: 2500,
  maxDelayMs: 8000,
  maxRepliesPerHour: 15,

  persona:
    'أنا شاب مصري بتكلم بالعامية المصرية، بختصر في الكلام، ودود وبهزر شوية، مش بستعمل كلام رسمي ولا إيموجي كتير.',

  allowedChats: [],   // مثال: ['201000000000@s.whatsapp.net', '120363xxx@g.us']
  blockedChats: [],

  replyInPrivate: true,
  replyInGroups: true,
  onlyWhenMentioned: true,          // في الجروبات: يرد بس لما تتمنشن
  triggerWords: ['بوت'],

  neverReplyTo: ['صباح الخير', 'تصبحوا على خير'],

  quickRules: [
    { match: ['السلام عليكم'], reply: 'وعليكم السلام ورحمة الله 🌸' },
    { match: ['بكام', 'السعر كام'], reply: 'الأسعار مبعوتة في الرسالة المثبتة فوق 👍' },
  ],

  jobs: [
    {
      name: 'بوست الصبح',
      cron: '0 9 * * *',
      enabled: false,
      chats: [],
      mediaDir: 'media/morning',
      mode: 'sequential',            // أو 'random'
      caption: 'صباح الخير يا جماعة ☀️',
    },
  ],
};

const CONFIG_FILE = path.join(__dirname, 'bot-config.json');
const DATA_FILE = path.join(__dirname, 'bot-data.json');
const AUTH_DIR = path.join(__dirname, 'auth');

let CFG = { ...DEFAULTS };
if (fs.existsSync(CONFIG_FILE)) {
  try { CFG = { ...DEFAULTS, ...JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')) }; } catch {}
}
const saveConfig = () => fs.writeFileSync(CONFIG_FILE, JSON.stringify(CFG, null, 2));

/* ============================================================
   ٢) الحالة واللوجات
   ============================================================ */

const STATE = { connected: false, qrDataUrl: null, me: null, paused: false, groups: [], logs: [] };

function log(msg, kind = 'info') {
  const time = new Date().toLocaleTimeString('ar-EG', { hour12: false });
  STATE.logs.unshift({ time, msg, kind });
  if (STATE.logs.length > 200) STATE.logs.pop();
  console.log(`[${time}] ${msg}`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rand = (a, b) => Math.floor(Math.random() * (b - a + 1)) + a;
const isGroup = (jid) => typeof jid === 'string' && jid.endsWith('@g.us');

function norm(t = '') {
  return t.replace(/[\u064B-\u0652\u0640]/g, '')
    .replace(/[أإآ]/g, 'ا').replace(/ى/g, 'ي').replace(/ة/g, 'ه')
    .replace(/\s+/g, ' ').trim().toLowerCase();
}

function getText(msg) {
  const m = msg && msg.message;
  if (!m) return '';
  return (m.conversation || (m.extendedTextMessage && m.extendedTextMessage.text) ||
    (m.imageMessage && m.imageMessage.caption) || (m.videoMessage && m.videoMessage.caption) || '').trim();
}

const buckets = new Map();
function rateOk(jid) {
  const now = Date.now();
  const list = (buckets.get(jid) || []).filter((t) => now - t < 3600000);
  if (list.length >= CFG.maxRepliesPerHour) { buckets.set(jid, list); return false; }
  list.push(now); buckets.set(jid, list); return true;
}

/* ============================================================
   ٣) تعلّم الأسلوب — بيتعلم من رسايلك إنت
   ============================================================ */

let samples = [];
let sendIndex = {};
try {
  const d = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
  samples = d.samples || []; sendIndex = d.sendIndex || {};
} catch {}

const saveData = () => fs.writeFileSync(DATA_FILE, JSON.stringify({ samples, sendIndex }, null, 2));
setInterval(saveData, 120000).unref();

function learn(text) {
  const t = (text || '').trim();
  if (t.length < 3 || t.length > 400 || t.startsWith('!') || /^https?:/i.test(t)) return;
  samples.push(t);
  if (samples.length > 400) samples = samples.slice(-400);
}

/* ============================================================
   ٤) الذكاء الاصطناعي — نداء مباشر على Claude API
   ============================================================ */

async function askClaude(system, userMsg, maxTokens = 300) {
  if (!CFG.apiKey) return null;
  try {
    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': CFG.apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: CFG.model,
        max_tokens: maxTokens,
        system,
        messages: [{ role: 'user', content: userMsg }],
      }),
    });
    if (!res.ok) { log('خطأ من الـ API: ' + res.status, 'error'); return null; }
    const data = await res.json();
    return (data.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('').trim();
  } catch (e) {
    log('فشل الاتصال بالـ AI: ' + e.message, 'error');
    return null;
  }
}

function stylePrompt() {
  const ex = samples.slice(-30);
  return [
    'إنت بتكتب ردود واتساب نيابة عن شخص. خلي الرد يطلع كإنه هو اللي كاتبه.',
    'شخصيته: ' + CFG.persona,
    ex.length
      ? 'أمثلة حقيقية من رسايله — قلّد الأسلوب مش المحتوى:\n' + ex.map((t) => '- ' + t).join('\n')
      : 'لسه مفيش أمثلة، اكتب بعامية مصرية بسيطة ومختصرة.',
    'قواعد:',
    '1. جملة أو جملتين بالكتير.',
    '2. ما تقولش أبداً إنك بوت.',
    '3. ما تخترعش معلومات (أسعار، مواعيد، وعود).',
    '4. اكتب الرد بس من غير أي شرح.',
    '5. لو الموضوع حساس (فلوس، مشكلة، خبر وحش) رد بـ __SKIP__ عشان صاحب الحساب يرد بنفسه.',
  ].join('\n');
}

/* ============================================================
   ٥) منطق الرد
   ============================================================ */

const history = new Map();
function pushHist(jid, from, text) {
  const h = history.get(jid) || [];
  h.push(from + ': ' + text);
  history.set(jid, h.slice(-6));
}

function quickRule(text) {
  const n = norm(text);
  for (const r of CFG.quickRules || [])
    for (const m of r.match) if (n.includes(norm(m))) return r.reply;
  return null;
}

function mentioned(msg, myJid) {
  const ctx = msg.message && msg.message.extendedTextMessage && msg.message.extendedTextMessage.contextInfo;
  const myNum = String(myJid || '').split(':')[0].split('@')[0];
  if (ctx && (ctx.mentionedJid || []).some((j) => j.startsWith(myNum))) return true;
  if (ctx && ctx.participant && ctx.participant.startsWith(myNum)) return true;
  const n = norm(getText(msg));
  return (CFG.triggerWords || []).some((w) => n.includes(norm(w)));
}

async function onMessage(sock, msg) {
  const jid = msg.key.remoteJid;
  if (!jid || jid === 'status@broadcast') return;
  const text = getText(msg);
  if (!text) return;
  const group = isGroup(jid);

  if (msg.key.fromMe) { learn(text); pushHist(jid, 'أنا', text); return; }

  pushHist(jid, msg.pushName || 'حد', text);

  if (STATE.paused) return;
  if ((CFG.blockedChats || []).includes(jid)) return;
  if (CFG.safeMode && !(CFG.allowedChats || []).includes(jid)) return;
  if ((CFG.neverReplyTo || []).some((p) => norm(p) === norm(text))) return;
  if (group && (!CFG.replyInGroups || (CFG.onlyWhenMentioned && !mentioned(msg, sock.user && sock.user.id)))) return;
  if (!group && !CFG.replyInPrivate) return;
  if (!rateOk(jid)) { log('وصلت للحد الأقصى للردود في الشات ده', 'warn'); return; }

  let reply = quickRule(text);

  if (!reply) {
    const ctx = (history.get(jid) || []).slice(0, -1).join('\n');
    const out = await askClaude(
      stylePrompt(),
      (ctx ? 'سياق الكلام:\n' + ctx + '\n\n' : '') +
      (msg.pushName || 'حد') + ' بعتلك: "' + text + '"\n\nاكتب رده.'
    );
    if (out && !out.includes('__SKIP__')) reply = out.replace(/^["'«»]|["'«»]$/g, '').trim();
  }

  if (!reply) return;

  await sock.sendPresenceUpdate('composing', jid).catch(() => {});
  await sleep(rand(CFG.minDelayMs, CFG.maxDelayMs));
  await sock.sendPresenceUpdate('paused', jid).catch(() => {});
  await sock.sendMessage(jid, { text: reply }, group ? { quoted: msg } : {});
  pushHist(jid, 'أنا', reply);
  log('رديت في ' + (group ? 'جروب' : 'خاص') + ' → ' + reply.slice(0, 50));
}

/* ============================================================
   ٦) البوستات اليومية بالصور
   ============================================================ */

const IMG = ['.jpg', '.jpeg', '.png', '.webp'];

function pickImage(job) {
  const dir = path.isAbsolute(job.mediaDir) ? job.mediaDir : path.join(__dirname, job.mediaDir);
  if (!fs.existsSync(dir)) return null;
  const files = fs.readdirSync(dir).filter((f) => IMG.includes(path.extname(f).toLowerCase())).sort();
  if (!files.length) return null;
  if (job.mode === 'random') return path.join(dir, files[rand(0, files.length - 1)]);
  const i = ((sendIndex[job.name] || 0)) % files.length;
  sendIndex[job.name] = i + 1;
  saveData();
  return path.join(dir, files[i]);
}

async function runJob(sock, job) {
  const img = pickImage(job);
  if (!img) { log('المهمة "' + job.name + '": مفيش صور في ' + job.mediaDir, 'warn'); return; }
  const buffer = fs.readFileSync(img);
  for (const jid of job.chats || []) {
    try {
      await sock.sendMessage(jid, { image: buffer, caption: job.caption || '' });
      log('✅ "' + job.name + '" اتبعت → ' + path.basename(img));
    } catch (e) { log('❌ فشل الإرسال: ' + e.message, 'error'); }
    await sleep(rand(15000, 45000));   // فاصل بين الجروبات — مهم ضد الباند
  }
}

let tasks = [];
function startScheduler(sock) {
  tasks.forEach((t) => t.stop());
  tasks = [];
  for (const job of CFG.jobs || []) {
    if (!job.enabled || !cron.validate(job.cron)) continue;
    tasks.push(cron.schedule(job.cron, () => runJob(sock, job), { timezone: CFG.timezone }));
    log('⏰ اتجدولت "' + job.name + '" — ' + job.cron);
  }
}

/* ============================================================
   ٧) لوحة التحكم HTML
   ============================================================ */

const PAGE = `<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>لوحة تحكم البوت</title>
<style>
*{box-sizing:border-box}
body{font-family:system-ui,'Segoe UI',Tahoma,sans-serif;background:#0e1117;color:#e6e6e6;margin:0;padding:24px;line-height:1.7}
.wrap{max-width:900px;margin:0 auto}
h1{font-size:22px;font-weight:500;margin:0 0 4px}
h2{font-size:16px;font-weight:500;margin:0 0 12px;color:#8ab4f8}
.card{background:#171b22;border:1px solid #262b34;border-radius:12px;padding:18px;margin-bottom:16px}
.row{display:flex;gap:10px;flex-wrap:wrap;align-items:center}
label{display:block;font-size:13px;color:#9aa0aa;margin:10px 0 4px}
input[type=text],input[type=number],textarea,select{width:100%;background:#0e1117;border:1px solid #2c323c;color:#e6e6e6;
padding:9px 11px;border-radius:8px;font-family:inherit;font-size:14px}
textarea{min-height:70px;resize:vertical}
button{background:#2d6cdf;border:0;color:#fff;padding:9px 18px;border-radius:8px;cursor:pointer;font-family:inherit;font-size:14px}
button.gray{background:#2c323c}button.red{background:#b3392f}
button:hover{opacity:.9}
.dot{width:9px;height:9px;border-radius:50%;display:inline-block;margin-left:7px}
.on{background:#3ddc84}.off{background:#f0554a}
.log{background:#0a0d12;border-radius:8px;padding:12px;height:230px;overflow:auto;font-size:12.5px;
font-family:ui-monospace,monospace;direction:ltr;text-align:left}
.log div{padding:2px 0;border-bottom:1px solid #171b22}
.err{color:#ff8a80}.warn{color:#ffd479}
.g{display:flex;justify-content:space-between;align-items:center;background:#0e1117;border:1px solid #262b34;
border-radius:8px;padding:9px 12px;margin-bottom:7px;font-size:13.5px}
.g code{color:#8ab4f8;font-size:11.5px;direction:ltr}
.hint{font-size:12.5px;color:#767c86;margin-top:6px}
img#qr{background:#fff;padding:10px;border-radius:10px;width:250px}
</style></head><body><div class="wrap">

<h1>🤖 لوحة تحكم البوت</h1>
<p class="hint" id="status">جاري التحميل...</p>

<div class="card" id="qrcard" style="display:none">
  <h2>امسح الكود</h2>
  <img id="qr" alt="QR">
  <p class="hint">واتساب ← الأجهزة المرتبطة ← ربط جهاز</p>
</div>

<div class="card">
  <h2>التحكم</h2>
  <div class="row">
    <button onclick="act('toggle')" id="pausebtn">إيقاف مؤقت</button>
    <button class="gray" onclick="act('groups')">تحديث الجروبات</button>
    <button class="red" onclick="act('logout')">فصل الحساب</button>
  </div>
</div>

<div class="card">
  <h2>الشخصية والردود</h2>
  <label>وصف أسلوبك (أهم حاجة لجودة الردود)</label>
  <textarea id="persona"></textarea>

  <label>مفتاح Claude API</label>
  <input type="text" id="apiKey" placeholder="sk-ant-...">

  <label>الشاتات المسموح الرد فيها — واحد في كل سطر</label>
  <textarea id="allowedChats" placeholder="120363xxx@g.us"></textarea>

  <div class="row" style="margin-top:12px">
    <label style="margin:0"><input type="checkbox" id="safeMode"> وضع الأمان</label>
    <label style="margin:0"><input type="checkbox" id="replyInPrivate"> الرد في الخاص</label>
    <label style="margin:0"><input type="checkbox" id="replyInGroups"> الرد في الجروبات</label>
    <label style="margin:0"><input type="checkbox" id="onlyWhenMentioned"> بس لما أتمنشن</label>
  </div>

  <div style="margin-top:14px"><button onclick="save()">حفظ</button>
  <span class="hint" id="saved"></span></div>
</div>

<div class="card">
  <h2>البوستات المجدولة</h2>
  <div id="jobs"></div>
  <p class="hint">حط صورك في الفولدر المكتوب، وهو هياخد كل يوم واحدة بالترتيب.</p>
</div>

<div class="card">
  <h2>جروباتك</h2>
  <div id="groups"><p class="hint">اضغط "تحديث الجروبات" بعد ما البوت يتصل</p></div>
</div>

<div class="card">
  <h2>السجل <span class="hint" id="stats"></span></h2>
  <div class="log" id="log"></div>
</div>

</div><script>
var cfg = {};
function esc(s){var d=document.createElement('div');d.textContent=s;return d.innerHTML}

function refresh(){
  fetch('/api/state').then(function(r){return r.json()}).then(function(s){
    cfg = s.cfg;
    document.getElementById('status').innerHTML =
      '<span class="dot ' + (s.connected?'on':'off') + '"></span>' +
      (s.connected ? 'متصل: ' + esc(s.me||'') : 'مش متصل') +
      (s.paused ? ' — موقوف مؤقتاً' : '');
    document.getElementById('pausebtn').textContent = s.paused ? 'تشغيل' : 'إيقاف مؤقت';
    document.getElementById('qrcard').style.display = s.qr ? 'block' : 'none';
    if (s.qr) document.getElementById('qr').src = s.qr;
    document.getElementById('stats').textContent = '— اتعلم من ' + s.samples + ' رسالة';

    document.getElementById('log').innerHTML = s.logs.map(function(l){
      return '<div class="' + (l.kind==='error'?'err':l.kind==='warn'?'warn':'') + '">' +
        l.time + '  ' + esc(l.msg) + '</div>';
    }).join('');

    document.getElementById('groups').innerHTML = s.groups.length
      ? s.groups.map(function(g){
          return '<div class="g"><span>' + esc(g.name) + '</span><code>' + esc(g.id) + '</code></div>';
        }).join('')
      : '<p class="hint">مفيش جروبات لسه</p>';

    document.getElementById('jobs').innerHTML = (cfg.jobs||[]).map(function(j,i){
      return '<div class="g"><span>' + esc(j.name) + ' — ' + esc(j.cron) + ' — ' +
        esc(j.mediaDir) + (j.enabled?' ✅':' ⏸️') + '</span>' +
        '<button class="gray" onclick="act(\\'run\\',' + i + ')">ابعت دلوقتي</button></div>';
    }).join('') || '<p class="hint">مفيش مهام</p>';
  });
}

function fill(){
  ['persona','apiKey'].forEach(function(k){ document.getElementById(k).value = cfg[k]||'' });
  document.getElementById('allowedChats').value = (cfg.allowedChats||[]).join('\\n');
  ['safeMode','replyInPrivate','replyInGroups','onlyWhenMentioned'].forEach(function(k){
    document.getElementById(k).checked = !!cfg[k];
  });
}

function save(){
  var body = {
    persona: document.getElementById('persona').value,
    apiKey: document.getElementById('apiKey').value,
    allowedChats: document.getElementById('allowedChats').value.split('\\n').map(function(s){return s.trim()}).filter(Boolean),
    safeMode: document.getElementById('safeMode').checked,
    replyInPrivate: document.getElementById('replyInPrivate').checked,
    replyInGroups: document.getElementById('replyInGroups').checked,
    onlyWhenMentioned: document.getElementById('onlyWhenMentioned').checked
  };
  fetch('/api/config',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)})
    .then(function(){ document.getElementById('saved').textContent = '✅ اتحفظ'; setTimeout(refresh,300); });
}

function act(a,i){
  fetch('/api/action',{method:'POST',headers:{'content-type':'application/json'},
    body:JSON.stringify({action:a,index:i})}).then(function(){setTimeout(refresh,500)});
}

fetch('/api/state').then(function(r){return r.json()}).then(function(s){cfg=s.cfg;fill();refresh()});
setInterval(refresh,3000);
</script></body></html>`;

/* ============================================================
   ٨) السيرفر
   ============================================================ */

let SOCK = null;

function body(req) {
  return new Promise((res) => {
    let d = '';
    req.on('data', (c) => (d += c));
    req.on('end', () => { try { res(JSON.parse(d)); } catch { res({}); } });
  });
}

http.createServer(async (req, res) => {
  const json = (o) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };

  if (req.url === '/') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    return res.end(PAGE);
  }

  if (req.url === '/api/state') {
    return json({
      connected: STATE.connected, qr: STATE.qrDataUrl, me: STATE.me, paused: STATE.paused,
      groups: STATE.groups, logs: STATE.logs.slice(0, 60), samples: samples.length,
      cfg: { ...CFG, apiKey: CFG.apiKey ? CFG.apiKey.slice(0, 12) + '…' : '' },
    });
  }

  if (req.url === '/api/config' && req.method === 'POST') {
    const b = await body(req);
    if (b.apiKey && !b.apiKey.includes('…')) CFG.apiKey = b.apiKey;
    delete b.apiKey;
    Object.assign(CFG, b);
    saveConfig();
    log('اتحدثت الإعدادات من لوحة التحكم');
    return json({ ok: true });
  }

  if (req.url === '/api/action' && req.method === 'POST') {
    const { action, index } = await body(req);
    if (action === 'toggle') { STATE.paused = !STATE.paused; log(STATE.paused ? '⏸️ اتوقف' : '▶️ اشتغل'); }
    if (action === 'groups' && SOCK) {
      const g = await SOCK.groupFetchAllParticipating();
      STATE.groups = Object.values(g).map((x) => ({ id: x.id, name: x.subject }));
      log('اتحدثت الجروبات: ' + STATE.groups.length);
    }
    if (action === 'run' && SOCK && CFG.jobs[index]) runJob(SOCK, CFG.jobs[index]);
    if (action === 'logout') { fs.rmSync(AUTH_DIR, { recursive: true, force: true }); log('اتفصل الحساب، اقفل وشغّل تاني'); }
    return json({ ok: true });
  }

  res.writeHead(404); res.end();
}).listen(CFG.port, () => log('🌐 لوحة التحكم: http://localhost:' + CFG.port));

/* ============================================================
   ٩) الاتصال بالواتساب
   ============================================================ */

async function connect() {
  fs.mkdirSync(AUTH_DIR, { recursive: true });
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  const { version } = await fetchLatestBaileysVersion();

  const sock = makeWASocket({
    version,
    auth: state,
    logger: require('pino')({ level: 'silent' }),
    browser: ['Ubuntu', 'Chrome', '22.04.4'],
    markOnlineOnConnect: false,
    syncFullHistory: false,
  });
  SOCK = sock;

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', async (u) => {
    if (u.qr) { STATE.qrDataUrl = await QRCode.toDataURL(u.qr); log('امسح الـ QR من لوحة التحكم'); }

    if (u.connection === 'open') {
      STATE.connected = true; STATE.qrDataUrl = null; STATE.me = sock.user && sock.user.id;
      log('✅ متصل بالواتساب');
      startScheduler(sock);
      try {
        const g = await sock.groupFetchAllParticipating();
        STATE.groups = Object.values(g).map((x) => ({ id: x.id, name: x.subject }));
      } catch {}
    }

    if (u.connection === 'close') {
      STATE.connected = false;
      const code = u.lastDisconnect && u.lastDisconnect.error &&
        u.lastDisconnect.error.output && u.lastDisconnect.error.output.statusCode;
      if (code === DisconnectReason.loggedOut) { log('اتعمل تسجيل خروج — امسح فولدر auth', 'error'); return; }
      log('الاتصال قطع، بحاول أرجع...', 'warn');
      setTimeout(connect, 5000);
    }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return;
    for (const m of messages) {
      try { await onMessage(sock, m); } catch (e) { log('خطأ: ' + e.message, 'error'); }
    }
  });
}



['SIGINT', 'SIGTERM'].forEach((s) => process.on(s, () => { saveData(); process.exit(0); }));
process.on('unhandledRejection', (e) => log('خطأ غير متوقع: ' + (e && e.message), 'error'));

connect();
