# 💩 Territory Marker

A Google-Maps-style web app where you claim 5×5 metre squares of the world by
marking where you pooped (+5), urinated (+2), or vomited (+7). Most points in a
square owns it. Friends log in and compete on a shared **global leaderboard**.

## Features

- 🗺️ Map (Leaflet + OpenStreetMap — no API key) with place search
- 🔵 Live "you are here" **blue dot** that follows you, like Google Maps
- 📍 A draggable pin drops at your location — drag it (or tap the map) to set the exact spot
- 🔐 **Login / register** with username + password (hashed)
- 🏆 Shared leaderboard — rank by territory (squares) or by points
- 🚦 **Daily limits:** 💩 4 · 💧 10 · 🤮 3 per person per day (resets at midnight)
- 📷 Optional photo proof per claim

## Run locally

Needs [Node.js](https://nodejs.org) 22+. No database setup — it uses built-in SQLite locally.

```bash
npm install
npm start
# open http://localhost:3000
```

> **Why does location work on localhost but not elsewhere?** Browsers only allow
> the Geolocation API on `https://` or `localhost`. On a plain `http://` address
> (like a phone hitting your PC's IP) it's blocked. **Deploying to HTTPS fixes it
> for everyone** — that's what the steps below do.

## Deploy & share with friends (Render + free Neon Postgres)

This gives you an `https://…` link to send friends, with a leaderboard that never resets.

### 1. Create a free Postgres (Neon)
1. Go to <https://neon.tech> → sign up → **Create project**.
2. Copy the **connection string** (looks like `postgresql://user:pass@host/db?sslmode=require`).

### 2. Put the code on GitHub
```bash
git init
git add .
git commit -m "Territory Marker"
# create an empty repo on github.com, then:
git remote add origin https://github.com/<you>/territory-marker.git
git push -u origin main
```

### 3. Deploy on Render
1. Go to <https://render.com> → sign up → **New ▸ Web Service** → connect your GitHub repo.
2. Render reads `render.yaml` automatically. It sets `JWT_SECRET` for you.
3. Add the env var **`DATABASE_URL`** = the Neon connection string from step 1.
4. Click **Create Web Service**. After it builds you get a link like
   `https://territory-marker.onrender.com` — share that with your friends. 🎉

That's it. The app auto-detects `DATABASE_URL` and uses Postgres in production;
without it (locally) it uses SQLite.

> Render's free tier sleeps after ~15 min idle and wakes on the next visit (a few
> seconds). Your data lives in Neon, so nothing is ever lost.

## Project layout

```
server.js          Express API + JWT auth + game rules
db.js              DB layer (Postgres in prod / SQLite local)
public/index.html  markup (map, panels, login modal)
public/styles.css  styling (incl. the live blue dot)
public/app.js      map, live location, draggable pin, API calls
render.yaml        Render deploy blueprint
.env.example       env vars reference
```

## API

| Method | Route | Auth | Purpose |
|---|---|---|---|
| POST | `/api/register` | – | create account → sets session cookie |
| POST | `/api/login` | – | log in → sets session cookie |
| POST | `/api/logout` | – | clear session |
| GET  | `/api/me` | ✓ | current user |
| GET  | `/api/config` | – | points + daily limits |
| GET  | `/api/cells` | – | all claimed cells |
| GET  | `/api/photo/:id` | – | a deposit's photo |
| GET  | `/api/quota` | ✓ | your remaining claims today |
| GET  | `/api/leaderboard` | – | squares + points per user |
| POST | `/api/deposit` | ✓ | `{ lat, lng, type, photo }` → enforces daily limits |

## Notes

- Passwords are hashed with bcrypt; sessions are signed JWTs in an httpOnly cookie.
- Photos are base64 in the DB (simple). For scale, move them to object storage.
- Swapping the map to Google Maps later only touches `public/app.js`.
