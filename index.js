require('dotenv').config();
const express = require('express');
const cors    = require('cors');
const fs      = require('fs');
const path    = require('path');

const app = express();
app.use(cors({ origin: '*' }));
app.use(express.json());

const BOT_TOKEN       = process.env.BOT_TOKEN;
const CHAT_ID         = process.env.CHAT_ID;
const CRICKET_API_KEY = process.env.CRICKET_API_KEY;

if (!BOT_TOKEN || !CRICKET_API_KEY) {
  console.error('❌  Missing BOT_TOKEN or CRICKET_API_KEY in .env');
  process.exit(1);
}

// ─── Subscribers file ─────────────────────────────────────────────────────────
const SUBS_FILE = path.join(__dirname, 'subscribers.json');

function loadSubscribers() {
  try {
    if (fs.existsSync(SUBS_FILE)) return JSON.parse(fs.readFileSync(SUBS_FILE, 'utf8'));
  } catch {}
  return [];
}

function saveSubscribers(subs) {
  fs.writeFileSync(SUBS_FILE, JSON.stringify(subs, null, 2));
}

function addSubscriber(chatId, name) {
  const subs = loadSubscribers();
  if (!subs.find(s => s.chatId === chatId)) {
    subs.push({ chatId, name, joinedAt: new Date().toISOString() });
    saveSubscribers(subs);
    console.log(`✅  New subscriber: ${name} (${chatId})`);
    return true;
  }
  return false;
}

function removeSubscriber(chatId) {
  const subs = loadSubscribers().filter(s => s.chatId !== chatId);
  saveSubscribers(subs);
  console.log(`❌  Unsubscribed: ${chatId}`);
}

// ─── Telegram ─────────────────────────────────────────────────────────────────
async function sendToChat(chatId, text) {
  try {
    const res  = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text, parse_mode: 'HTML' }),
    });
    const data = await res.json();
    return data.ok;
  } catch { return false; }
}

async function broadcast(text) {
  const subs     = loadSubscribers();
  const ownerSub = CHAT_ID ? [{ chatId: CHAT_ID }] : [];
  const allSubs  = [...ownerSub, ...subs];
  const unique   = [...new Map(allSubs.map(s => [s.chatId, s])).values()];
  console.log(`📢  Broadcasting to ${unique.length} subscriber(s)...`);
  for (const sub of unique) {
    const ok = await sendToChat(sub.chatId, text);
    if (!ok) console.log(`⚠️  Failed to send to ${sub.chatId}`);
  }
}

// ─── Webhook (handles /start /stop /status) ───────────────────────────────────
app.post('/webhook', async (req, res) => {
  const body    = req.body;
  const message = body.message || body.channel_post;
  if (!message) return res.sendStatus(200);

  const chatId   = String(message.chat.id);
  const chatName = message.chat.title || message.chat.first_name || 'Unknown';
  const text     = (message.text || '').trim().toLowerCase();

  if (text === '/start' || text.startsWith('/start@')) {
    const isNew = addSubscriber(chatId, chatName);
    if (isNew) {
      await sendToChat(chatId,
        `💜 <b>Welcome to KKR Alert Bot!</b>\n\n` +
        `You are now subscribed to KKR match alerts!\n\n` +
        `You will receive:\n` +
        `🪙 Toss alerts\n` +
        `📋 Playing 11 announcements\n` +
        `📊 Live score updates every 5 mins\n` +
        `🚨 Match start notifications\n` +
        `📋 Innings summaries\n\n` +
        `Send /stop anytime to unsubscribe.\n\n` +
        `<i>Korbo Lorbo Jeetbo Re! 🏏💜</i>`
      );
    } else {
      await sendToChat(chatId, `✅ Already subscribed! Send /stop to unsubscribe.`);
    }
  }

  if (text === '/stop' || text.startsWith('/stop@')) {
    removeSubscriber(chatId);
    await sendToChat(chatId, `👋 Unsubscribed from KKR alerts. Send /start to subscribe again.`);
  }

  if (text === '/status' || text.startsWith('/status@')) {
    const subs = loadSubscribers();
    await sendToChat(chatId, `📊 <b>KKR Alert Bot</b>\n\nSubscribers: <b>${subs.length}</b>\nBot is active and monitoring! 🏏`);
  }

  res.sendStatus(200);
});

async function setWebhook(url) {
  const res  = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/setWebhook`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: `${url}/webhook` }),
  });
  const data = await res.json();
  if (data.ok) console.log(`✅  Webhook set to ${url}/webhook`);
  else console.error('❌  Webhook error:', data.description);
}

// ─── Cricket API ──────────────────────────────────────────────────────────────
async function fetchCurrentMatches() {
  try {
    const res  = await fetch(`https://api.cricapi.com/v1/currentMatches?apikey=${CRICKET_API_KEY}&offset=0`);
    const data = await res.json();
    if (data.status !== 'success') { console.log('⚠️  Cricket API:', data.status); return []; }
    return data.data || [];
  } catch (err) { console.error('❌  Cricket API error:', err.message); return []; }
}

function isKKRMatch(match) {
  const name  = (match.name  || '').toLowerCase();
  const teams = (match.teams || []).map(t => t.toLowerCase());
  return name.includes('kolkata') || name.includes('kkr') ||
         teams.some(t => t.includes('kolkata') || t.includes('kkr'));
}

const sentAlerts   = new Set();
const inningsState = {};

async function checkKKRMatches() {
  console.log(`🔍  Polling cricket API... [${new Date().toLocaleTimeString()}]`);
  const matches = await fetchCurrentMatches();
  if (!matches.length) return;

  for (const match of matches) {
    if (!isKKRMatch(match)) continue;

    const matchId    = match.id;
    const matchName  = match.name  || 'KKR Match';
    const venue      = match.venue || 'TBA';
    const status     = (match.status || '').toLowerCase();
    const tossWinner = match.tossWinner || '';
    const tossChoice = match.tossChoice || '';
    const score      = match.score || [];

    console.log(`🏏  KKR match: ${matchName} | ${status}`);

    // 1. Toss
    if (tossWinner && !sentAlerts.has(`${matchId}-toss`)) {
      sentAlerts.add(`${matchId}-toss`);
      const choice = tossChoice ? ` and elected to <b>${tossChoice.toUpperCase()}</b>` : '';
      await broadcast(`🪙 <b>TOSS — ${matchName}</b>\n\n<b>${tossWinner}</b> won the toss${choice}!\n📍 ${venue}`);
    }

    // 2. Playing 11
    const squad = match.players || match.squads || null;
    if (squad && !sentAlerts.has(`${matchId}-lineup`)) {
      sentAlerts.add(`${matchId}-lineup`);
      let kkrPlayers = [];
      if (Array.isArray(squad)) {
        const kkrSquad = squad.find(s => {
          const n = (s.name || s.team || '').toLowerCase();
          return n.includes('kolkata') || n.includes('kkr');
        });
        if (kkrSquad) kkrPlayers = kkrSquad.players || kkrSquad.squad || [];
      }
      const lineupText = kkrPlayers.length
        ? kkrPlayers.slice(0, 11).map((p, i) => `${i + 1}. ${p.name || p}`).join('\n')
        : 'Lineup not yet available';
      await broadcast(`📋 <b>KKR PLAYING 11 — ${matchName}</b>\n\n${lineupText}\n\n📍 ${venue}`);
    }

    // 3. Match started
    const isLive = status.includes('live') || status.includes('progress');
    if (isLive && !sentAlerts.has(`${matchId}-started`)) {
      sentAlerts.add(`${matchId}-started`);
      await broadcast(`🚨 <b>MATCH LIVE — ${matchName}</b>\n\nKKR are playing RIGHT NOW!\n📍 ${venue}\n\n<i>Korbo Lorbo Jeetbo Re! 🏏💜</i>`);
    }

    // 4. Live score every poll
    if (isLive && score.length) {
      const scoreLines = score.map(s => `🏏 <b>${s.inning}</b>\n${s.r}/${s.w} (${s.o} overs)`).join('\n\n');
      await broadcast(`📊 <b>LIVE SCORE — ${matchName}</b>\n\n${scoreLines}\n\n📍 ${venue}`);
    }

    // 5. Innings summary
    if (!inningsState[matchId]) inningsState[matchId] = { lastInningsCount: 0 };
    const curr = score.length;
    const prev = inningsState[matchId].lastInningsCount;
    if (curr > prev && prev > 0) {
      const completed = score[prev - 1];
      if (completed) {
        await broadcast(
          `📋 <b>INNINGS SUMMARY</b>\n\n<b>${completed.inning}</b>\n` +
          `Runs: <b>${completed.r}</b>\nWickets: <b>${completed.w}</b>\nOvers: <b>${completed.o}</b>\n\n📍 ${venue}`
        );
      }
    }
    inningsState[matchId].lastInningsCount = curr;
  }
}

// ─── Smart polling ────────────────────────────────────────────────────────────
const KKR_MATCH_DATES = [
  { date: '2026-03-29', type: 'evening'   },
  { date: '2026-04-02', type: 'evening'   },
  { date: '2026-04-06', type: 'evening'   },
  { date: '2026-04-09', type: 'evening'   },
];

function getISTHour() { return (new Date().getUTCHours() + 5.5) % 24; }

function getTodayMatch() {
  const today = new Date().toISOString().slice(0, 10);
  return KKR_MATCH_DATES.find(m => m.date === today) || null;
}

function isActivePollingWindow(matchType) {
  const hour = getISTHour();
  if (matchType === 'evening')   return hour >= 18.5 || hour < 0.5;
  if (matchType === 'afternoon') return hour >= 14.5 && hour < 20;
  return false;
}

function scheduleNextPoll() {
  const todayMatch = getTodayMatch();
  let interval, label;
  if (todayMatch && isActivePollingWindow(todayMatch.type)) {
    interval = 5  * 60 * 1000; label = `5 minutes (${todayMatch.type} match window 🏏)`;
  } else if (todayMatch) {
    interval = 60 * 60 * 1000; label = '60 minutes (match day, outside window)';
  } else {
    interval = 6  * 60 * 60 * 1000; label = '6 hours (no match today)';
  }
  console.log(`⏱️  Next poll in ${label}`);
  setTimeout(async () => { await checkKKRMatches(); scheduleNextPoll(); }, interval);
}

// ─── Routes ───────────────────────────────────────────────────────────────────
app.get('/status', (req, res) => {
  const subs = loadSubscribers();
  res.json({ ok: true, message: 'KKR Alert Bot running 🏏', subscribers: subs.length });
});

// ─── Start ────────────────────────────────────────────────────────────────────
const PORT = process.env.PORT || 3001;
app.listen(PORT, async () => {
  console.log(`🚀  KKR Alert Bot running on port ${PORT}`);
  const railwayUrl = process.env.RAILWAY_PUBLIC_DOMAIN
    ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}` : null;
  if (railwayUrl) await setWebhook(railwayUrl);
  else console.log('⚠️  RAILWAY_PUBLIC_DOMAIN not set — add it to Railway variables.');
  checkKKRMatches().then(scheduleNextPoll);
});
