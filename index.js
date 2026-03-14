require('dotenv').config();
const express = require('express');
const cors = require('cors');

const app = express();
app.use(cors({ origin: '*' }));
app.use(express.json());

const BOT_TOKEN       = process.env.BOT_TOKEN;
const CHAT_ID         = process.env.CHAT_ID;
const CRICKET_API_KEY = process.env.CRICKET_API_KEY;

if (!BOT_TOKEN || !CHAT_ID || !CRICKET_API_KEY) {
  console.error('❌  Missing BOT_TOKEN, CHAT_ID or CRICKET_API_KEY in .env');
  process.exit(1);
}

// Track what alerts have already been sent (so we don't send duplicates)
const sentAlerts = new Set();

// ─── Telegram ────────────────────────────────────────────────────────────────
async function sendTelegram(text) {
  try {
    const res = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: CHAT_ID, text, parse_mode: 'HTML' }),
    });
    const data = await res.json();
    if (data.ok) console.log('✅  Telegram sent:', text.slice(0, 60));
    else console.error('❌  Telegram error:', data.description);
    return data.ok;
  } catch (err) {
    console.error('❌  Telegram fetch error:', err.message);
    return false;
  }
}

// ─── Cricket API ─────────────────────────────────────────────────────────────
async function fetchCurrentMatches() {
  try {
    const res  = await fetch(`https://api.cricapi.com/v1/currentMatches?apikey=${CRICKET_API_KEY}&offset=0`);
    const data = await res.json();
    if (data.status !== 'success') {
      console.log('⚠️  Cricket API:', data.status);
      return [];
    }
    return data.data || [];
  } catch (err) {
    console.error('❌  Cricket API error:', err.message);
    return [];
  }
}

// ─── Check if a match involves KKR ───────────────────────────────────────────
function isKKRMatch(match) {
  const name = (match.name || '').toLowerCase();
  const teams = (match.teams || []).map(t => t.toLowerCase());
  return name.includes('kolkata') || name.includes('kkr') ||
         teams.some(t => t.includes('kolkata') || t.includes('kkr'));
}

// ─── Track innings state for summary detection ────────────────────────────────
const inningsState = {}; // matchId -> { lastInnings, lastScore }

// ─── Main polling logic ───────────────────────────────────────────────────────
async function checkKKRMatches() {
  console.log(`🔍  Polling cricket API... [${new Date().toLocaleTimeString()}]`);
  const matches = await fetchCurrentMatches();
  if (!matches.length) return;

  for (const match of matches) {
    if (!isKKRMatch(match)) continue;

    const matchId    = match.id;
    const matchName  = match.name || 'KKR Match';
    const venue      = match.venue || 'TBA';
    const status     = (match.status || '').toLowerCase();
    const tossWinner = match.tossWinner || '';
    const tossChoice = match.tossChoice || '';
    const score      = match.score || [];

    console.log(`🏏  Found KKR match: ${matchName} | Status: ${status}`);

    // 1. Toss alert
    if (tossWinner && !sentAlerts.has(`${matchId}-toss`)) {
      sentAlerts.add(`${matchId}-toss`);
      const choice = tossChoice ? ` and elected to <b>${tossChoice.toUpperCase()}</b>` : '';
      await sendTelegram(
        `🪙 <b>TOSS — ${matchName}</b>\n\n<b>${tossWinner}</b> won the toss${choice}!\n📍 ${venue}`
      );
    }

    // 2. Playing 11 alert
    const squad = match.players || match.squads || null;
    if (squad && !sentAlerts.has(`${matchId}-lineup`)) {
      sentAlerts.add(`${matchId}-lineup`);
      let kkrPlayers = [];
      if (Array.isArray(squad)) {
        const kkrSquad = squad.find(s => {
          const name = (s.name || s.team || '').toLowerCase();
          return name.includes('kolkata') || name.includes('kkr');
        });
        if (kkrSquad) kkrPlayers = kkrSquad.players || kkrSquad.squad || [];
      }
      const lineupText = kkrPlayers.length
        ? kkrPlayers.slice(0, 11).map((p, i) => `${i + 1}. ${p.name || p}`).join('\n')
        : 'Lineup not yet available';
      await sendTelegram(
        `📋 <b>KKR PLAYING 11 — ${matchName}</b>\n\n${lineupText}\n\n📍 ${venue}`
      );
    }

    // 3. Match started alert
    const isLive = status.includes('live') || status.includes('progress') || status.includes('in progress');
    if (isLive && !sentAlerts.has(`${matchId}-started`)) {
      sentAlerts.add(`${matchId}-started`);
      await sendTelegram(
        `🚨 <b>MATCH LIVE — ${matchName}</b>\n\nKKR are playing RIGHT NOW!\n📍 ${venue}\n\n<i>Korbo Lorbo Jeetbo Re! 🏏💜</i>`
      );
    }

    // 4. Live score update every poll
    if (isLive && score.length) {
      const scoreLines = score.map(s =>
        `🏏 <b>${s.inning}</b>\n${s.r}/${s.w} (${s.o} overs)`
      ).join('\n\n');
      await sendTelegram(
        `📊 <b>LIVE SCORE — ${matchName}</b>\n\n${scoreLines}\n\n📍 ${venue}`
      );
    }

    // 5. Innings summary — detect when innings changes
    if (!inningsState[matchId]) inningsState[matchId] = { lastInningsCount: 0 };
    const currentInningsCount = score.length;
    const prevInningsCount    = inningsState[matchId].lastInningsCount;

    if (currentInningsCount > prevInningsCount && prevInningsCount > 0) {
      // An innings just ended — summarise the completed innings
      const completedInnings = score[prevInningsCount - 1];
      if (completedInnings) {
        await sendTelegram(
          `📋 <b>INNINGS SUMMARY</b>\n\n<b>${completedInnings.inning}</b>\n` +
          `Runs: <b>${completedInnings.r}</b>\n` +
          `Wickets: <b>${completedInnings.w}</b>\n` +
          `Overs: <b>${completedInnings.o}</b>\n\n` +
          `📍 ${venue}`
        );
      }
    }
    inningsState[matchId].lastInningsCount = currentInningsCount;
  }
}

// ─── Smart polling ────────────────────────────────────────────────────────────
// KKR IPL 2026 match dates with type: 'evening' or 'afternoon'
const KKR_MATCH_DATES = [
  { date: '2026-03-29', type: 'evening'   },  // KKR vs MI
  { date: '2026-04-02', type: 'evening'   },  // KKR vs SRH
  { date: '2026-04-06', type: 'evening'   },  // KKR vs PBKS
  { date: '2026-04-09', type: 'evening'   },  // KKR vs LSG
  // Add Phase 2 matches here once announced, e.g:
  // { date: '2026-04-20', type: 'afternoon' },
];

// IST hour (0-23) from UTC
function getISTHour() {
  const now = new Date();
  return (now.getUTCHours() + 5.5) % 24;
}

function getTodayMatch() {
  const today = new Date().toISOString().slice(0, 10);
  return KKR_MATCH_DATES.find(m => m.date === today) || null;
}

function isActivePollingWindow(matchType) {
  const hour = getISTHour();
  if (matchType === 'evening') {
    // Poll 6:30 PM (18.5) to 12:30 AM (24.5 → wraps, so check < 0.5 too)
    return hour >= 18.5 || hour < 0.5;
  }
  if (matchType === 'afternoon') {
    // Poll 2:30 PM (14.5) to 8:00 PM (20)
    return hour >= 14.5 && hour < 20;
  }
  return false;
}

function scheduleNextPoll() {
  const todayMatch = getTodayMatch();
  let interval, label;

  if (todayMatch && isActivePollingWindow(todayMatch.type)) {
    // Active match window — poll every 5 mins
    // Evening:   6:30 PM–12:30 AM = 6 hrs = 72 calls max
    // Afternoon: 2:30 PM–8:00 PM  = 5.5 hrs = 66 calls max
    interval = 5 * 60 * 1000;
    label    = `5 minutes (${todayMatch.type} match window active 🏏)`;
  } else if (todayMatch) {
    // Match day but outside the active window — poll every hour
    interval = 60 * 60 * 1000;
    label    = '60 minutes (match day, outside active window)';
  } else {
    // No match today — poll every 6 hours
    interval = 6 * 60 * 60 * 1000;
    label    = '6 hours (no match today)';
  }

  console.log(`⏱️  Next poll in ${label}`);
  setTimeout(async () => {
    await checkKKRMatches();
    scheduleNextPoll();
  }, interval);
}

checkKKRMatches().then(scheduleNextPoll);

// ─── Routes ───────────────────────────────────────────────────────────────────
app.get('/status', (req, res) => {
  res.json({ ok: true, message: 'KKR Alert server is running 🏏', alertsSent: [...sentAlerts] });
});

app.post('/send-alert', async (req, res) => {
  const { type, matchName, venue } = req.body;
  const messages = {
    toss:   `🪙 <b>TOSS ALERT — ${matchName}</b>\n\nKKR won the toss and elected to BAT!\n📍 ${venue}`,
    lineup: `📋 <b>KKR PLAYING 11 — ${matchName}</b>\n\nLineup will appear here when announced.\n📍 ${venue}`,
    match:  `🚨 <b>MATCH STARTED — ${matchName}</b>\n\nKKR are LIVE now!\n📍 ${venue}\n\n<i>Korbo Lorbo Jeetbo Re! 🏏💜</i>`,
  };
  const text = messages[type];
  if (!text) return res.status(400).json({ ok: false, error: 'Unknown alert type' });
  const ok = await sendTelegram(text);
  res.json({ ok });
});

const PORT = process.env.PORT || 3001;
app.listen(PORT, () => {
  console.log(`🚀  KKR Alert server running on http://localhost:${PORT}`);
  console.log(`📡  Auto-polling cricket API every 60 seconds for KKR matches`);
});
