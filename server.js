require("dotenv").config();
const http = require("http");
const path = require("path");
const express = require("express");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const { Pool } = require("pg");
const { GoogleGenAI } = require("@google/genai");

const PORT = process.env.PORT || 3000;
const DATABASE_URL = process.env.DATABASE_URL;
const JWT_SECRET = process.env.JWT_SECRET || "dev-secret-change-me";
const GEMINI_API_KEY = process.env.GEMINI_API_KEY || "";

if (!DATABASE_URL) {
  console.error("Missing DATABASE_URL environment variable.");
  process.exit(1);
}

const pool = new Pool({
  connectionString: DATABASE_URL,
  ssl:
    process.env.NODE_ENV === "production" || DATABASE_URL.includes("neon.tech") || DATABASE_URL.includes("sslmode=require")
      ? { rejectUnauthorized: false }
      : false,
});

const ai = GEMINI_API_KEY ? new GoogleGenAI({ apiKey: GEMINI_API_KEY }) : null;

const app = express();
const server = http.createServer(app);

app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

const inningsSummaries = new Map();
const sseClientsByMatch = new Map();

function broadcast(matchId, payload) {
  const clients = sseClientsByMatch.get(matchId);
  if (!clients || clients.size === 0) return;
  const data = `data: ${JSON.stringify(payload)}\n\n`;
  for (const res of clients) {
    try {
      res.write(data);
    } catch {
      clients.delete(res);
    }
  }
}

async function initDb() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id SERIAL PRIMARY KEY,
      email TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      name TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'fan',
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS matches (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      team_a TEXT NOT NULL,
      team_b TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'live',
      innings INTEGER NOT NULL DEFAULT 1,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS balls (
      id SERIAL PRIMARY KEY,
      match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
      seq INTEGER NOT NULL,
      innings INTEGER NOT NULL DEFAULT 1,
      over_num INTEGER NOT NULL,
      ball_in_over INTEGER NOT NULL,
      batsman TEXT NOT NULL,
      bowler TEXT NOT NULL,
      runs INTEGER NOT NULL DEFAULT 0,
      extras INTEGER NOT NULL DEFAULT 0,
      is_wide BOOLEAN NOT NULL DEFAULT FALSE,
      is_no_ball BOOLEAN NOT NULL DEFAULT FALSE,
      is_wicket BOOLEAN NOT NULL DEFAULT FALSE,
      event_type TEXT NOT NULL DEFAULT 'dot',
      commentary TEXT,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      UNIQUE(match_id, seq)
    );
    CREATE TABLE IF NOT EXISTS predictions (
      id SERIAL PRIMARY KEY,
      match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      innings INTEGER NOT NULL,
      over_num INTEGER NOT NULL,
      bucket TEXT NOT NULL CHECK (bucket IN ('0-5', '6-10', '11+')),
      points INTEGER,
      scored BOOLEAN NOT NULL DEFAULT FALSE,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      UNIQUE(match_id, user_id, innings, over_num)
    );
    CREATE TABLE IF NOT EXISTS chat_messages (
      id SERIAL PRIMARY KEY,
      match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      user_name TEXT NOT NULL,
      text TEXT NOT NULL,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
  `);

  await pool.query(`
    INSERT INTO matches (id, title, team_a, team_b, status, innings)
    VALUES ('demo', 'Krikbuzz Live T20: India XI vs Australia XI', 'India XI', 'Australia XI', 'live', 1)
    ON CONFLICT (id) DO UPDATE
      SET title = EXCLUDED.title,
          team_a = EXCLUDED.team_a,
          team_b = EXCLUDED.team_b;
  `);
}

function authRequired(req, res, next) {
  const header = req.headers.authorization || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : "";
  if (!token) return res.status(401).json({ error: "Please log in to continue." });
  try {
    req.user = jwt.verify(token, JWT_SECRET);
    next();
  } catch {
    return res.status(401).json({ error: "Invalid or expired token. Please log in again." });
  }
}

function adminOnly(req, res, next) {
  if (req.user?.role !== "admin") return res.status(403).json({ error: "Admin role required" });
  next();
}

function computeScorecard(balls, innings = 1) {
  const innBalls = balls.filter((b) => Number(b.innings || 1) === Number(innings));
  let runs = 0, wickets = 0, legalBalls = 0;
  const batters = {};
  for (const b of innBalls) {
    if (wickets >= 10 || legalBalls >= 120) break;
    runs += Number(b.runs || 0) + Number(b.extras || 0);
    if (b.is_wicket) wickets += 1;
    if (!b.is_wide && !b.is_no_ball) legalBalls += 1;
    if (!batters[b.batsman]) batters[b.batsman] = { name: b.batsman, runs: 0, balls: 0 };
    batters[b.batsman].runs += Number(b.runs || 0);
    if (!b.is_wide) batters[b.batsman].balls += 1;
  }
  const overs = `${Math.floor(legalBalls / 6)}.${legalBalls % 6}`;
  const runRate = legalBalls > 0 ? Number(((runs / legalBalls) * 6).toFixed(2)) : 0;
  const topScorer = Object.values(batters).sort((a, b) => b.runs - a.runs)[0] || null;
  const lastSeq = innBalls.length ? innBalls[innBalls.length - 1].seq : 0;
  const inningsEnded = wickets >= 10 || legalBalls >= 120;
  return { innings, runs, wickets, legalBalls, overs, runRate, topScorer, lastSeq, inningsEnded };
}

function bucketForRuns(total) {
  if (total <= 5) return "0-5";
  if (total <= 10) return "6-10";
  return "11+";
}

function scoreBucket(predBucket, actualBucket) {
  if (predBucket === actualBucket) return 10;
  const order = ["0-5", "6-10", "11+"];
  return Math.abs(order.indexOf(predBucket) - order.indexOf(actualBucket)) === 1 ? 3 : 0;
}

async function generateBallCommentary(ball) {
  const fallback = `${ball.over_num}.${ball.ball_in_over} ${ball.bowler} to ${ball.batsman}: ${ball.event_type.toUpperCase()} (${ball.runs + ball.extras} runs).`;
  if (!ai) return fallback;
  try {
    const resp = await ai.models.generateContent({
      model: "gemini-2.5-flash",
      contents: `Write ONE short cricket commentary line using ONLY these facts: over ${ball.over_num}.${ball.ball_in_over}, bowler ${ball.bowler}, batter ${ball.batsman}, runs ${ball.runs}, extras ${ball.extras}, wicket ${ball.is_wicket}, event ${ball.event_type}. Never invent stats.`,
    });
    return (resp.text || fallback).trim().split("\n")[0].slice(0, 220);
  } catch {
    return fallback;
  }
}

async function generateInningsSummary(matchId, innings, sc) {
  const key = `${matchId}:${innings}`;
  if (inningsSummaries.has(key)) return inningsSummaries.get(key);
  const fallback = {
    summary: `Innings ${innings} finished at ${sc.runs}/${sc.wickets} in ${sc.overs} overs (RR ${sc.runRate}).`,
    highlights: [
      `Top scorer: ${sc.topScorer ? `${sc.topScorer.name} (${sc.topScorer.runs})` : "N/A"}`,
      `Wickets lost: ${sc.wickets}`,
      `Run rate: ${sc.runRate}`,
    ],
  };
  if (!ai) {
    inningsSummaries.set(key, fallback);
    return fallback;
  }
  try {
    const resp = await ai.models.generateContent({
      model: "gemini-2.5-flash",
      contents: `Using ONLY this JSON, return valid JSON {"summary":"...","highlights":["...","...","..."]} with 3 short highlights: ${JSON.stringify(sc)}`,
    });
    const clean = (resp.text || "").replace(/```json|```/g, "").trim();
    const parsed = JSON.parse(clean);
    const out = {
      summary: String(parsed.summary || fallback.summary),
      highlights: Array.isArray(parsed.highlights) ? parsed.highlights.slice(0, 3) : fallback.highlights,
    };
    inningsSummaries.set(key, out);
    return out;
  } catch {
    inningsSummaries.set(key, fallback);
    return fallback;
  }
}

async function moderateChat(text) {
  const bad = ["idiot", "stupid", "moron", "trash", "kill", "hate you", "shut up"];
  if (bad.some((w) => text.toLowerCase().includes(w))) return false;
  if (!ai) return true;
  try {
    const resp = await ai.models.generateContent({
      model: "gemini-2.5-flash",
      contents: `Is this fan chat abusive, hateful, or harassing? Reply ONLY YES or NO.\nMessage: "${text}"`,
    });
    return !(resp.text || "").trim().toUpperCase().startsWith("YES");
  } catch {
    return true;
  }
}

async function scoreCompletedOvers(matchId, balls) {
  const byOver = new Map();
  for (const b of balls) {
    const key = `${b.innings}:${b.over_num}`;
    if (!byOver.has(key)) byOver.set(key, { innings: b.innings, over_num: b.over_num, runs: 0, legal: 0 });
    const entry = byOver.get(key);
    entry.runs += Number(b.runs || 0) + Number(b.extras || 0);
    if (!b.is_wide && !b.is_no_ball) entry.legal += 1;
  }
  for (const entry of byOver.values()) {
    if (entry.legal >= 6) {
      const actualBucket = bucketForRuns(entry.runs);
      const preds = await pool.query(
        `SELECT id, bucket FROM predictions WHERE match_id = $1 AND innings = $2 AND over_num = $3 AND scored = FALSE`,
        [matchId, entry.innings, entry.over_num]
      );
      for (const p of preds.rows) {
        await pool.query(`UPDATE predictions SET points = $1, scored = TRUE WHERE id = $2`, [scoreBucket(p.bucket, actualBucket), p.id]);
      }
    }
  }
}

async function resetInningsState(matchId, nextInnings) {
  await pool.query(`DELETE FROM balls WHERE match_id = $1`, [matchId]);
  await pool.query(`UPDATE matches SET innings = $1 WHERE id = $2`, [nextInnings, matchId]);
  const emptyCard = computeScorecard([], nextInnings);
  broadcast(matchId, { type: "innings_reset", innings: nextInnings, scorecard: emptyCard });
}

async function recordBall(matchId, rawBall) {
  const currentBalls = (await pool.query(`SELECT * FROM balls WHERE match_id = $1 ORDER BY seq ASC`, [matchId])).rows;
  const currentCard = computeScorecard(currentBalls, rawBall.innings ?? 1);
  if (currentCard.inningsEnded) {
    const summary = await generateInningsSummary(matchId, rawBall.innings ?? 1, currentCard);
    broadcast(matchId, { type: "innings_summary", innings: rawBall.innings ?? 1, ...summary });
    const nextInn = (rawBall.innings ?? 1) === 1 ? 2 : 1;
    await resetInningsState(matchId, nextInn);
    return null;
  }

  const seqRes = await pool.query(`SELECT COALESCE(MAX(seq), 0) + 1 AS next_seq FROM balls WHERE match_id = $1`, [matchId]);
  const seq = Number(seqRes.rows[0].next_seq);

  const insertRes = await pool.query(
    `INSERT INTO balls (match_id, seq, innings, over_num, ball_in_over, batsman, bowler, runs, extras, is_wide, is_no_ball, is_wicket, event_type, commentary)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING *`,
    [
      matchId, seq, rawBall.innings ?? 1, rawBall.over_num ?? 0, rawBall.ball_in_over ?? 1,
      rawBall.batsman || "Kohli", rawBall.bowler || "Starc", rawBall.runs ?? 0, rawBall.extras ?? 0,
      Boolean(rawBall.is_wide), Boolean(rawBall.is_no_ball), Boolean(rawBall.is_wicket),
      rawBall.event_type || "dot", "Generating AI commentary...",
    ]
  );

  const ball = insertRes.rows[0];
  const allBalls = (await pool.query(`SELECT * FROM balls WHERE match_id = $1 ORDER BY seq ASC`, [matchId])).rows;
  const scorecard = computeScorecard(allBalls, ball.innings);
  await scoreCompletedOvers(matchId, allBalls);

  broadcast(matchId, { type: "ball", seq: ball.seq, ball, scorecard });

  if (scorecard.inningsEnded) {
    const summary = await generateInningsSummary(matchId, ball.innings, scorecard);
    broadcast(matchId, { type: "innings_summary", innings: ball.innings, ...summary });
    const nextInn = ball.innings === 1 ? 2 : 1;
    await resetInningsState(matchId, nextInn);
  }

  generateBallCommentary(ball).then(async (commentary) => {
    await pool.query(`UPDATE balls SET commentary = $1 WHERE id = $2`, [commentary, ball.id]);
    broadcast(matchId, { type: "commentary", seq: ball.seq, commentary });
  });

  return ball;
}

app.get("/api/health", (_req, res) => res.json({ status: "ok" }));

app.get("/api/matches/:id/stream", async (req, res) => {
  const matchId = req.params.id;
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.flushHeaders?.();

  if (!sseClientsByMatch.has(matchId)) sseClientsByMatch.set(matchId, new Set());
  const clients = sseClientsByMatch.get(matchId);
  clients.add(res);

  res.write(`data: ${JSON.stringify({ type: "connected", matchId })}\n\n`);

  const keepAlive = setInterval(() => {
    try {
      res.write(": ping\n\n");
    } catch {
      clearInterval(keepAlive);
    }
  }, 25000);

  req.on("close", () => {
    clearInterval(keepAlive);
    clients.delete(res);
  });
});

app.post("/api/auth/signup", async (req, res) => {
  const { email, password, name } = req.body || {};
  if (!email || !password || !name) return res.status(400).json({ error: "email, password, name required" });
  try {
    const hash = await bcrypt.hash(password, 10);
    const role = email.toLowerCase().startsWith("admin@") ? "admin" : "fan";
    const r = await pool.query(
      `INSERT INTO users (email, password_hash, name, role) VALUES ($1,$2,$3,$4) RETURNING id, email, name, role`,
      [email.toLowerCase(), hash, name, role]
    );
    const user = r.rows[0];
    const token = jwt.sign(user, JWT_SECRET, { expiresIn: "7d" });
    res.status(201).json({ token, user });
  } catch (e) {
    if (e.code === "23505") return res.status(409).json({ error: "Email already exists" });
    res.status(500).json({ error: "Signup failed" });
  }
});

app.post("/api/auth/login", async (req, res) => {
  const { email, password } = req.body || {};
  const r = await pool.query(`SELECT * FROM users WHERE email = $1`, [String(email || "").toLowerCase()]);
  const user = r.rows[0];
  if (!user || !(await bcrypt.compare(password || "", user.password_hash))) {
    return res.status(401).json({ error: "Invalid credentials" });
  }
  const safeUser = { id: user.id, email: user.email, name: user.name, role: user.role };
  const token = jwt.sign(safeUser, JWT_SECRET, { expiresIn: "7d" });
  res.json({ token, user: safeUser });
});

app.get("/api/matches", async (_req, res) => {
  const r = await pool.query(`SELECT * FROM matches ORDER BY created_at DESC`);
  const matches = [];
  for (const m of r.rows) {
    const balls = (await pool.query(`SELECT * FROM balls WHERE match_id = $1 ORDER BY seq ASC`, [m.id])).rows;
    const prevInn = m.innings === 1 ? 2 : 1;
    const summary = inningsSummaries.get(`${m.id}:${m.innings}`) || inningsSummaries.get(`${m.id}:${prevInn}`) || null;
    matches.push({ ...m, scorecard: computeScorecard(balls, m.innings), innings_summary: summary });
  }
  res.json({ matches });
});

app.get("/api/matches/:id/balls", async (req, res) => {
  const since = Number(req.query.since || 0);
  const r = await pool.query(`SELECT * FROM balls WHERE match_id = $1 AND seq > $2 ORDER BY seq ASC`, [req.params.id, since]);
  res.json({ balls: r.rows });
});

app.post("/api/matches/:id/predictions", authRequired, async (req, res) => {
  const { innings = 1, over, bucket } = req.body || {};
  if (!["0-5", "6-10", "11+"].includes(bucket)) return res.status(400).json({ error: "Invalid bucket" });
  const balls = (await pool.query(`SELECT * FROM balls WHERE match_id = $1 ORDER BY seq ASC`, [req.params.id])).rows;
  const sc = computeScorecard(balls, Number(innings));
  const currentOver = Math.floor(sc.legalBalls / 6);
  if (Number(over) <= currentOver) return res.status(409).json({ error: "Predictions for this over are locked" });
  try {
    const r = await pool.query(
      `INSERT INTO predictions (match_id, user_id, innings, over_num, bucket) VALUES ($1,$2,$3,$4,$5) RETURNING *`,
      [req.params.id, req.user.id, Number(innings), Number(over), bucket]
    );
    res.status(201).json({ prediction: r.rows[0] });
  } catch (e) {
    if (e.code === "23505") return res.status(409).json({ error: "Already predicted for this over" });
    res.status(500).json({ error: "Prediction failed" });
  }
});

app.get("/api/matches/:id/leaderboard", async (req, res) => {
  const r = await pool.query(
    `SELECT u.id AS user_id, u.name, COALESCE(SUM(p.points), 0)::int AS points, COUNT(p.id)::int AS predictions
     FROM predictions p JOIN users u ON u.id = p.user_id
     WHERE p.match_id = $1 GROUP BY u.id, u.name ORDER BY points DESC, predictions DESC`,
    [req.params.id]
  );
  res.json({ leaderboard: r.rows });
});

const chatBuckets = new Map();
function checkChatRateLimit(userId) {
  const now = Date.now();
  const list = (chatBuckets.get(userId) || []).filter((t) => now - t < 10000);
  if (list.length >= 5) return false;
  list.push(now);
  chatBuckets.set(userId, list);
  return true;
}

app.get("/api/matches/:id/chat", async (req, res) => {
  const r = await pool.query(
    `SELECT id, user_id, user_name, text, created_at FROM chat_messages WHERE match_id = $1 ORDER BY id DESC LIMIT 50`,
    [req.params.id]
  );
  res.json({ messages: r.rows.reverse() });
});

app.post("/api/matches/:id/chat", authRequired, async (req, res) => {
  const text = String(req.body?.text || "").trim();
  if (!text) return res.status(400).json({ error: "text required" });
  if (!checkChatRateLimit(req.user.id)) return res.status(422).json({ error: "Rate limit: max 5 messages per 10 seconds" });
  if (!(await moderateChat(text))) return res.status(422).json({ error: "Message blocked by AI moderation" });
  const r = await pool.query(
    `INSERT INTO chat_messages (match_id, user_id, user_name, text) VALUES ($1,$2,$3,$4) RETURNING *`,
    [req.params.id, req.user.id, req.user.name, text]
  );
  broadcast(req.params.id, { type: "chat", message: r.rows[0] });
  res.status(201).json({ message: r.rows[0] });
});

app.post("/api/matches/:id/ask", async (req, res) => {
  const question = String(req.body?.question || "").trim();
  if (!question) return res.status(400).json({ error: "question required" });
  const mRow = (await pool.query(`SELECT title, team_a, team_b, innings FROM matches WHERE id = $1`, [req.params.id])).rows[0];
  const balls = (await pool.query(`SELECT * FROM balls WHERE match_id = $1 ORDER BY seq ASC`, [req.params.id])).rows;
  const sc = computeScorecard(balls, mRow?.innings || 1);
  const facts = {
    title: mRow?.title || "Krikbuzz Live T20: India XI vs Australia XI",
    team_a: mRow?.team_a || "India XI",
    team_b: mRow?.team_b || "Australia XI",
    innings: mRow?.innings || 1,
    runs: sc.runs,
    wickets: sc.wickets,
    overs: sc.overs,
    run_rate: sc.runRate,
    top_scorer: sc.topScorer,
  };
  const fallback = `${facts.title} — Inn ${facts.innings}: ${facts.runs}/${facts.wickets} in ${facts.overs} overs (RR ${facts.run_rate}).`;
  if (!ai) return res.json({ answer: fallback });
  try {
    const resp = await ai.models.generateContent({
      model: "gemini-2.5-flash",
      contents: `Answer using ONLY this JSON. Always mention the teams (team_a and team_b) when asked about the match or live score. If a stat is missing, say "I don't have that data in this match." Never invent numbers.\nData: ${JSON.stringify(facts)}\nQuestion: ${question}`,
    });
    res.json({ answer: (resp.text || fallback).trim() });
  } catch {
    res.json({ answer: fallback });
  }
});

app.post("/api/matches/:id/simulate", authRequired, adminOnly, async (req, res) => {
  const ball = await simulateNextBall(req.params.id);
  res.status(201).json({ ball });
});

const batters = ["Kohli", "Sharma", "Gill", "Iyer", "Pant"];
const bowlers = ["Starc", "Hazlewood", "Cummins", "Zampa"];
const outcomes = [
  { event_type: "dot", runs: 0, extras: 0, is_wicket: false },
  { event_type: "single", runs: 1, extras: 0, is_wicket: false },
  { event_type: "two", runs: 2, extras: 0, is_wicket: false },
  { event_type: "four", runs: 4, extras: 0, is_wicket: false },
  { event_type: "six", runs: 6, extras: 0, is_wicket: false },
  { event_type: "wide", runs: 0, extras: 1, is_wide: true, is_wicket: false },
  { event_type: "wicket", runs: 0, extras: 0, is_wicket: true },
];

let simBusy = false;
async function simulateNextBall(matchId) {
  if (simBusy) return null;
  simBusy = true;
  try {
    const mRow = (await pool.query(`SELECT innings FROM matches WHERE id = $1`, [matchId])).rows[0];
    const innings = mRow?.innings || 1;
    const balls = (await pool.query(`SELECT * FROM balls WHERE match_id = $1 ORDER BY seq ASC`, [matchId])).rows;
    const sc = computeScorecard(balls, innings);
    if (sc.inningsEnded) {
      const summary = await generateInningsSummary(matchId, innings, sc);
      broadcast(matchId, { type: "innings_summary", innings, ...summary });
      const nextInn = innings === 1 ? 2 : 1;
      await resetInningsState(matchId, nextInn);
      return null;
    }
    const legalInOver = sc.legalBalls % 6;
    const overNum = Math.floor(sc.legalBalls / 6);
    const pick = outcomes[Math.floor(Math.random() * outcomes.length)];
    return recordBall(matchId, {
      innings,
      over_num: overNum,
      ball_in_over: pick.is_wide ? legalInOver : legalInOver + 1,
      batsman: batters[Math.floor(Math.random() * batters.length)],
      bowler: bowlers[Math.floor(Math.random() * bowlers.length)],
      ...pick,
    });
  } finally {
    simBusy = false;
  }
}

app.use((_req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

async function start() {
  try {
    await initDb();
    server.listen(PORT, () => {
      console.log(`Krikbuzz Live listening on port ${PORT}`);
    });
  } catch (err) {
    console.error("Failed to start server:", err);
    process.exit(1);
  }
}

start();