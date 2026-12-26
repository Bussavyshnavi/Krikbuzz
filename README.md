# Krikbuzz Live

Real-time cricket match centre built with Node.js, Express, `ws`, Neon PostgreSQL, vanilla HTML/JS, and Gemini API.

## Local Setup
1. Install dependencies: `npm install`
2. Copy `.env.example` to `.env` and fill in `DATABASE_URL`, `JWT_SECRET`, and `GEMINI_API_KEY`.
3. Start the server: `node server.js`
4. Open `http://localhost:3000` (health check: `GET /api/health`).

## Test Logins
- **Fan role:** Sign up with any normal email (e.g., `fan@test.com`).
- **Admin role:** Sign up with an `admin@` prefix email (e.g., `admin@test.com`) to unlock `POST /api/matches/:id/simulate`.

## Feature Status
- **Mandatory (M1–M7):** Auth & roles, sequenced live feed, WebSocket fan-out + reconnect replay, over predictions & leaderboard, fan chat (5/10s rate limit + `422` moderation), non-blocking AI commentary & grounded Q&A, responsive mobile UI with loading/empty/error states.
- **Good to Have:** `G2` AI innings summary + 3 highlights on innings end. (`G1` Redis multi-node pub/sub is not enabled in this single-node stack.)
- **Bonus:** Browser wicket notifications, offline-capable PWA scorecard (`manifest.json` + `sw.js`), and voice "Ask the match".

## AI Usage Log
- **Ball commentary:** Short one-line commentary generated asynchronously from ball facts without blocking WebSocket fan-out.
- **Chat moderation:** Checks fan chat for abuse and returns HTTP `422` when blocked.
- **Innings summary:** Generates a summary and 3 highlights when an innings ends.
- **Ask the match:** Answers using computed match facts and refuses stats not present in the match data.