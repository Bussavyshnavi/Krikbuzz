# Architecture

```text
Browser (HTML/JS, PWA, WS)
   ├── HTTP/REST ──► Express API (/api/health, /api/auth, /api/matches, /chat, /ask)
   └── WebSocket ──► ws Hub (/ws?matchId=<id>&since=<seq>)
                          │
                          ▼
                 Neon PostgreSQL
   (users, matches, balls, predictions, chat_messages)
                          │
                    Gemini API (async commentary, moderation, summary, Q&A)