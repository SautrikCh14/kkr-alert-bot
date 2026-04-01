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

// ─── KKR Data ─────────────────────────────────────────────────────────────────
const KKR_MATCH_DATES = [
  { date: '2026-03-29', type: 'evening',   opponent: 'Mumbai Indians',             venue: 'Wankhede Stadium, Mumbai' },
  { date: '2026-04-02', type: 'evening',   opponent: 'Sunrisers Hyderabad',        venue: 'Eden Gardens, Kolkata' },
  { date: '2026-04-06', type: 'evening',   opponent: 'Punjab Kings',               venue: 'Eden Gardens, Kolkata' },
  { date: '2026-04-09', type: 'evening',   opponent: 'Lucknow Super Giants',       venue: 'Eden Gardens, Kolkata' },
  { date: '2026-04-14', type: 'evening',   opponent: 'Chennai Super Kings',        venue: 'MA Chidambaram Stadium, Chennai' },
  { date: '2026-04-17', type: 'evening',   opponent: 'Gujarat Titans',             venue: 'Narendra Modi Stadium, Ahmedabad' },
  { date: '2026-04-19', type: 'afternoon', opponent: 'Rajasthan Royals',           venue: 'Eden Gardens, Kolkata' },
  { date: '2026-04-26', type: 'evening',   opponent: 'Lucknow Super Giants',       venue: 'BRSABV Ekana Stadium, Lucknow' },
  { date: '2026-05-03', type: 'afternoon', opponent: 'Sunrisers Hyderabad',        venue: 'Rajiv Gandhi Intl Stadium, Hyderabad' },
  { date: '2026-05-08', type: 'evening',   opponent: 'Delhi Capitals',             venue: 'Arun Jaitley Stadium, Delhi' },
  { date: '2026-05-13', type: 'evening',   opponent: 'Royal Challengers Bengaluru',venue: 'Shaheed Veer Narayan Singh Stadium, Raipur' },
  { date: '2026-05-16', type: 'evening',   opponent: 'Gujarat Titans',             venue: 'Eden Gardens, Kolkata' },
  { date: '2026-05-20', type: 'evening',   opponent: 'Mumbai Indians',             venue: 'Eden Gardens, Kolkata' },
  { date: '2026-05-24', type: 'evening',   opponent: 'Delhi Capitals',             venue: 'Eden Gardens, Kolkata' },
];

const KKR_SQUAD = {
  batting:    ['Ajinkya Rahane (c)', 'Rinku Singh', 'Manish Pandey', 'Rahul Tripathi', 'Angkrish Raghuvanshi', 'Rachin Ravindra', 'Rovman Powell', 'Cameron Green'],
  bowling:    ['Varun Chakravarthy', 'Sunil Narine', 'Matheesha Pathirana', 'Harshit Rana', 'Akash Deep', 'Kartik Tyagi', 'Umran Malik', 'Prashant Solanki'],
  allrounder: ['Ramandeep Singh', 'Anukul Roy', 'Tejasvi Singh'],
  keeper:     ['Tim Seifert (wk)', 'Finn Allen'],
};

const CHANTS = [
  'Korbo Lorbo Jeetbo Re! 💜🏏',
  'KKR Hai Taiyaar 💜',
  'KKR forever, purple pride! 💜',
  'Eden roars, KKR scores! 🏏',
  'Shah Rukh ka team, cricket ka dream! ⭐💜',
  'KKR KKR KKR! 💜🔥',
];

// ─── In-memory state ──────────────────────────────────────────────────────────
let lastScore      = null;
let lastScoreTime  = null;
const sentAlerts   = new Set();
const inningsState = {};
const reminders    = {}; // chatId -> timeoutId

// ─── Subscribers ──────────────────────────────────────────────────────────────
const SUBS_FILE = path.join(__dirname, 'subscribers.json');
function loadSubscribers() {
  try { if (fs.existsSync(SUBS_FILE)) return JSON.parse(fs.readFileSync(SUBS_FILE, 'utf8')); } catch {}
  return [];
}
function saveSubscribers(subs) { fs.writeFileSync(SUBS_FILE, JSON.stringify(subs, null, 2)); }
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
  saveSubscribers(loadSubscribers().filter(s => s.chatId !== chatId));
  console.log(`❌  Unsubscribed: ${chatId}`);
}

// ─── Telegram helpers ─────────────────────────────────────────────────────────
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

async function sendPoll(chatId, question, options) {
  try {
    const res  = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendPoll`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, question, options, is_anonymous: false, open_period: 86400 }),
    });
    const data = await res.json();
    return data.ok;
  } catch { return false; }
}

async function broadcast(text) {
  const subs    = loadSubscribers();
  const owner   = CHAT_ID ? [{ chatId: CHAT_ID }] : [];
  const unique  = [...new Map([...owner, ...subs].map(s => [s.chatId, s])).values()];
  console.log(`📢  Broadcasting to ${unique.length} subscriber(s)...`);
  for (const sub of unique) {
    const ok = await sendToChat(sub.chatId, text);
    if (!ok) console.log(`⚠️  Failed to send to ${sub.chatId}`);
  }
}

// ─── Helper: get next match ───────────────────────────────────────────────────
function getNextMatch() {
  const today = new Date().toISOString().slice(0, 10);
  return KKR_MATCH_DATES.find(m => m.date >= today) || null;
}

function getTodayMatch() {
  const today = new Date().toISOString().slice(0, 10);
  return KKR_MATCH_DATES.find(m => m.date === today) || null;
}

function daysUntil(dateStr) {
  const diff = new Date(dateStr) - new Date(new Date().toISOString().slice(0, 10));
  return Math.ceil(diff / (1000 * 60 * 60 * 24));
}

// ─── Set reminder ─────────────────────────────────────────────────────────────
function scheduleReminder(chatId, match) {
  // Fire 1 hour before match (evening = 6:30 PM IST, afternoon = 2:30 PM IST)
  const matchHour    = match.type === 'evening' ? 18.5 : 14.5; // IST
  const matchUTCHour = matchHour - 5.5;
  const matchDate    = new Date(`${match.date}T${String(Math.floor(matchUTCHour)).padStart(2,'0')}:${matchUTCHour % 1 === 0.5 ? '30' : '00'}:00Z`);
  const reminderTime = new Date(matchDate.getTime() - 60 * 60 * 1000); // 1 hour before
  const msUntil      = reminderTime - Date.now();

  if (msUntil <= 0) return false; // already passed

  if (reminders[chatId]) clearTimeout(reminders[chatId]);
  reminders[chatId] = setTimeout(async () => {
    await sendToChat(chatId,
      `⏰ <b>MATCH REMINDER!</b>\n\nKKR vs ${match.opponent} starts in <b>1 hour!</b>\n🏟 ${match.venue}\n\n<i>Korbo Lorbo Jeetbo Re! 💜🏏</i>`
    );
  }, msUntil);
  return true;
}

// ─── Webhook ──────────────────────────────────────────────────────────────────
app.post('/webhook', async (req, res) => {
  const body    = req.body;
  const message = body.message || body.channel_post;
  if (!message) return res.sendStatus(200);

  const chatId   = String(message.chat.id);
  const chatName = message.chat.title || message.chat.first_name || 'Unknown';
  const text     = (message.text || '').trim().toLowerCase().split('@')[0];

  // /start
  if (text === '/start') {
    const isNew = addSubscriber(chatId, chatName);
    if (isNew) {
      await sendToChat(chatId,
        `💜 <b>Welcome to KKR Alert Bot!</b>\n\n` +
        `You are now subscribed!\n\n` +
        `📋 <b>Commands:</b>\n` +
        `/score — live score\n` +
        `/next — next KKR match\n` +
        `/squad — KKR 2026 squad\n` +
        `/predict — vote who wins\n` +
        `/chant — random KKR chant\n` +
        `/results — last match result\n` +
        `/points — IPL points table\n` +
        `/remind — reminder 1hr before match\n` +
        `/stats — KKR 2026 stats\n` +
        `/status — bot subscriber count\n` +
        `/stop — unsubscribe\n\n` +
        `<i>Korbo Lorbo Jeetbo Re! 💜🏏</i>`
      );
    } else {
      await sendToChat(chatId, `✅ Already subscribed!\n\nSend /stop to unsubscribe.`);
    }
  }

  // /stop
  else if (text === '/stop') {
    removeSubscriber(chatId);
    await sendToChat(chatId, `👋 Unsubscribed! Send /start to subscribe again.`);
  }

  // /status
  else if (text === '/status') {
    const subs = loadSubscribers();
    await sendToChat(chatId, `📊 <b>KKR Alert Bot</b>\n\nTotal subscribers: <b>${subs.length}</b>\n✅ Bot is active and monitoring KKR matches! 🏏`);
  }

  // /score
  else if (text === '/score') {
    if (lastScore && lastScoreTime) {
      await sendToChat(chatId, `📊 <b>Last Score Update</b>\n\n${lastScore}\n\n🕐 Updated: ${lastScoreTime}`);
    } else {
      const next = getNextMatch();
      const msg  = next
        ? `No live KKR match right now!\n\n📅 Next match: KKR vs ${next.opponent}\n⏰ ${next.date} | 7:30 PM IST`
        : `No live KKR match right now!`;
      await sendToChat(chatId, msg);
    }
  }

  // /next
  else if (text === '/next') {
    const next = getNextMatch();
    if (next) {
      const days = daysUntil(next.date);
      const when = days === 0 ? 'Today! 🔥' : days === 1 ? 'Tomorrow! 🔥' : `${days} days to go!`;
      await sendToChat(chatId,
        `📅 <b>Next KKR Match</b>\n\n` +
        `⚔️ KKR vs ${next.opponent}\n` +
        `🏟 ${next.venue}\n` +
        `📅 ${next.date}\n` +
        `⏰ ${next.type === 'evening' ? '7:30 PM IST' : '3:30 PM IST'}\n\n` +
        `${when} 💜`
      );
    } else {
      await sendToChat(chatId, `No upcoming KKR matches scheduled yet. Check back soon! 🏏`);
    }
  }

  // /squad
  else if (text === '/squad') {
    await sendToChat(chatId,
      `👥 <b>KKR IPL 2026 Squad</b>\n\n` +
      `🏏 <b>Batting</b>\n${KKR_SQUAD.batting.join(', ')}\n\n` +
      `🎳 <b>Bowling</b>\n${KKR_SQUAD.bowling.join(', ')}\n\n` +
      `⚡ <b>All-rounders</b>\n${KKR_SQUAD.allrounder.join(', ')}\n\n` +
      `🧤 <b>Wicketkeepers</b>\n${KKR_SQUAD.keeper.join(', ')}\n\n` +
      `<i>Korbo Lorbo Jeetbo Re! 💜🏏</i>`
    );
  }

  // /predict
  else if (text === '/predict') {
    const today = getTodayMatch();
    const next  = getNextMatch();
    const match = today || next;
    if (match) {
      await sendPoll(chatId,
        `🗳 Who will win — KKR vs ${match.opponent}?`,
        [`💜 Kolkata Knight Riders`, `${match.opponent}`]
      );
    } else {
      await sendToChat(chatId, `No upcoming match found to predict! Check back closer to match day. 🏏`);
    }
  }

  // /chant
  else if (text === '/chant') {
    const chant = CHANTS[Math.floor(Math.random() * CHANTS.length)];
    await sendToChat(chatId, chant);
  }

  // /results
  else if (text === '/results') {
    const data = loadMatchData();
    await sendToChat(chatId, `📊 <b>Last Match Result</b>\n\n${data.results || 'No results yet! Check back after the next match. 🏏'}`);
  }

  // /points
  else if (text === '/points') {
    const data = loadMatchData();
    await sendToChat(chatId, `🏆 <b>IPL 2026 Points Table</b>\n\n${data.points || 'Points table not updated yet! Check back soon. 🏏'}`);
  }

  // /remind
  else if (text === '/remind') {
    const next = getNextMatch();
    if (next) {
      const set = scheduleReminder(chatId, next);
      if (set) {
        await sendToChat(chatId,
          `⏰ <b>Reminder Set!</b>\n\nI'll ping you <b>1 hour before</b> KKR vs ${next.opponent} on ${next.date}!\n\n<i>Don't miss it! 💜🏏</i>`
        );
      } else {
        await sendToChat(chatId, `⚠️ Match time has already passed! Check /next for upcoming matches.`);
      }
    } else {
      await sendToChat(chatId, `No upcoming match to set a reminder for! Check back soon. 🏏`);
    }
  }

  // /stats
  else if (text === '/stats') {
    const data = loadMatchData();
    await sendToChat(chatId, `📈 <b>KKR IPL 2026 Stats</b>\n\n${data.stats || 'Stats not updated yet! Check back soon. 🏏💜'}`);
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
      await broadcast(`🚨 <b>MATCH LIVE — ${matchName}</b>\n\nKKR are playing RIGHT NOW!\n📍 ${venue}\n\n<i>Korbo Lorbo Jeetbo Re! 💜🏏</i>`);
    }

    // 4. Live score — store + broadcast
    if (isLive && score.length) {
      const scoreLines = score.map(s => `🏏 <b>${s.inning}</b>\n${s.r}/${s.w} (${s.o} overs)`).join('\n\n');
      lastScore     = `${matchName}\n\n${scoreLines}`;
      lastScoreTime = new Date().toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Kolkata' }) + ' IST';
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
function getISTHour() { return (new Date().getUTCHours() + 5.5) % 24; }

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

// ─── Match data storage ───────────────────────────────────────────────────────
const DATA_FILE = path.join(__dirname, 'matchdata.json');
function loadMatchData() {
  try { if (fs.existsSync(DATA_FILE)) return JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')); } catch {}
  return { results: '', points: '', stats: '' };
}
function saveMatchData(data) { fs.writeFileSync(DATA_FILE, JSON.stringify(data, null, 2)); }

app.post('/admin/update', (req, res) => {
  const { type, text, password } = req.body;
  const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'kkr2026admin';
  if (password !== ADMIN_PASSWORD) return res.status(401).json({ ok: false, error: 'Unauthorized' });
  if (!['results', 'points', 'stats'].includes(type)) return res.status(400).json({ ok: false, error: 'Invalid type' });
  const data = loadMatchData();
  data[type] = text;
  saveMatchData(data);
  console.log(`✅  Match data updated: ${type}`);
  res.json({ ok: true });
});

app.get('/admin/data', (req, res) => {
  const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'kkr2026admin';
  if (req.query.password !== ADMIN_PASSWORD) return res.status(401).json({ ok: false, error: 'Unauthorized' });
  res.json({ ok: true, ...loadMatchData() });
});

// ─── Routes ───────────────────────────────────────────────────────────────────
app.get('/status', (req, res) => {
  res.json({ ok: true, message: 'KKR Alert Bot running 🏏', subscribers: loadSubscribers().length });
});

app.get('/admin', (req, res) => {
  res.sendFile(path.join(__dirname, 'kkr-admin-panel.html'));
});

// ─── Admin broadcast ──────────────────────────────────────────────────────────
app.post('/admin/broadcast', async (req, res) => {
  const { text, password } = req.body;
  const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'kkr2026admin';
  if (password !== ADMIN_PASSWORD) return res.status(401).json({ ok: false, error: 'Unauthorized' });
  if (!text) return res.status(400).json({ ok: false, error: 'No message' });
  const subs   = loadSubscribers();
  const owner  = CHAT_ID ? [{ chatId: CHAT_ID }] : [];
  const unique = [...new Map([...owner, ...subs].map(s => [s.chatId, s])).values()];
  let count = 0;
  for (const sub of unique) {
    const ok = await sendToChat(sub.chatId, text);
    if (ok) count++;
  }
  console.log(`📢  Admin broadcast sent to ${count} subscriber(s)`);
  res.json({ ok: true, count });
});

// ─── Start ────────────────────────────────────────────────────────────────────
const PORT = process.env.PORT || 3001;
app.listen(PORT, async () => {
  console.log(`🚀  KKR Alert Bot running on port ${PORT}`);
  const railwayUrl = process.env.RAILWAY_PUBLIC_DOMAIN
    ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}` : null;
  if (railwayUrl) await setWebhook(railwayUrl);
  else console.log('⚠️  RAILWAY_PUBLIC_DOMAIN not set.');
  checkKKRMatches().then(scheduleNextPoll);
});
