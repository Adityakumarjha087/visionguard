# How VisionGuard works

This document describes how the pieces of VisionGuard fit together: what each service does,
how a video frame turns into an alert on the dashboard, where data is stored, and how the
project is built, tested and deployed. For a feature list and screenshots see the
[README](README.md); design trade-offs are in [`docs/DECISIONS.md`](docs/DECISIONS.md) and the
REST contract in [`docs/API.md`](docs/API.md).

## Architecture overview

VisionGuard is three services plus two data stores:

| Part | Folder | Stack | Role |
|---|---|---|---|
| Dashboard | `frontend/` | Next.js 15 (App Router), React 19, Tailwind v4 | Login, live camera view with canvas overlay, zone/rule editor, incidents, analytics, models, users |
| API | `backend/` | Go, Gin, pgx, go-redis, gorilla/websocket | REST + JWT/RBAC, WebSocket hub, event ingest, desired-state publisher, MJPEG/snapshot proxy |
| Inference service | `ml/` | Python 3.12, OpenCV, ONNX Runtime / Ultralytics, FastAPI | Reads camera sources, detects, tracks, evaluates rules, writes snapshots/clips, asks a vision LLM for a description |
| Database | `backend/internal/db/migrations` | PostgreSQL + TimescaleDB | Users, cameras, zones, rules, incidents, time-series counts and tracks |
| Bus | — | Redis 7 Streams | `vg:config` (desired state), `vg:frames` (live tracks), `vg:events` (alerts and updates) |

The browser only talks to the API. The API and the inference service never call each other for
events; they exchange everything through Redis, so either side can restart without losing work.
The only direct HTTP link is the API proxying MJPEG streams and snapshots from the inference
service (`VG_INFERENCE_URL`).

In the hosted demo the inference service is replaced by an in-process simulator inside the API
(`backend/internal/sim`, enabled by `VG_SIMULATOR=true`) and Redis by an embedded in-memory
implementation (`VG_REDIS_URL=memory://`). The simulator reads the same `vg:config` document and
writes the same `vg:frames` / `vg:events` messages, so the rest of the API is unchanged.

## Request and data flow

```mermaid
flowchart LR
  subgraph Browser
    UI["Next.js dashboard<br/>(React, canvas overlay)"]
  end

  subgraph API["Go API (Gin)"]
    REST["REST handlers<br/>JWT + RBAC + rate limit"]
    WS["WebSocket hub"]
    ING["ingest.Processor<br/>(consumer group on vg:events)"]
    SYNC["ingest.Syncer<br/>(desired-state publisher)"]
    PROXY["MJPEG / snapshot proxy"]
    SIM["sim (demo only)"]
  end

  subgraph INF["Inference service (Python)"]
    SRC["Sources<br/>file / RTSP / webcam"] --> DET["Detector"] --> TRK["ByteTrack"] --> RULES["Rule engine"]
    RULES --> MEDIA["Face blur, snapshot, clip"] --> LLM["Vision LLM description"]
  end

  DB[("PostgreSQL + TimescaleDB")]
  R[("Redis Streams")]

  UI -- "HTTPS JSON (Bearer token)" --> REST
  UI <-- "wss:// alerts, frames, status" --> WS
  UI -- "img src (MJPEG)" --> PROXY --> INF
  REST --> DB
  REST -- "rule / zone edits" --> SYNC
  SYNC -- "vg:config" --> R
  R -- "poll vg:config" --> INF
  INF -- "vg:frames, vg:events" --> R
  SIM -. "same streams" .-> R
  R -- "vg:events" --> ING --> DB
  ING --> WS
  R -- "vg:frames (tail)" --> WS
```

Step by step, for one alert:

1. An operator draws a zone and a rule in the dashboard. The API stores them in Postgres and
   `ingest.Syncer` publishes a new, versioned desired-state document to `vg:config`.
2. The inference service polls `vg:config` and hot-reloads cameras, zones, rules and the active
   model without restarting capture.
3. For each frame it runs the detector, updates ByteTrack and evaluates every rule for that
   camera (anchored at each object's feet). It publishes the frame's tracks to `vg:frames`.
4. When a rule fires it saves a privacy-blurred snapshot, emits an `alert` on `vg:events`,
   records a clip from a pre-event ring buffer, and asks the vision LLM for a description in the
   background. The clip and description arrive later as `incident_update` events.
5. `ingest.Processor` reads `vg:events` through a consumer group (at least once; writes are
   idempotent), stores the incident and analytics rows, sends optional email/Telegram
   notifications, and pushes the event to connected browsers through the WebSocket hub.
6. The dashboard shows the alert in the live feed and as a toast; live frames from `vg:frames`
   are drawn as boxes on a canvas over the MJPEG image.

## Main components

### Frontend (`frontend/src`)

* `app/` — routes: `/login`, `/register`, and the authenticated group `(app)/` with
  `/dashboard`, `/cameras`, `/cameras/[id]`, `/incidents`, `/analytics`, `/models`, `/users`.
* `components/auth/` — `AuthProvider` (session, login/logout, role checks), login form,
  role gate.
* `components/realtime-provider.tsx` + `lib/ws-client.ts` — one WebSocket per session with
  reconnect/backoff; components subscribe with `useWsEvent`.
* `components/cameras/` — live stream, canvas overlay, zone editor, rule form.
* `components/layout/` — app shell, sidebar, header (connection indicator, theme toggle, user
  menu) and the alert toaster.
* `lib/api.ts` — typed REST client; refreshes the access token on 401 using the rotating refresh
  token. `lib/token-store.ts` keeps tokens in `localStorage`.
* Theming — `next-themes` with the `class` strategy; colours are CSS variables in
  `app/globals.css` (`:root` for light, `.dark` for dark).

### API (`backend/`)

* `cmd/api` — entry point with `serve`, `migrate` and `seed` commands; runs migrations on start.
* `internal/httpapi` — router, middleware (request ID, logging, CORS, rate limits, auth, RBAC),
  handlers for auth, users, cameras, zones, rules, incidents, analytics and models, and the
  OpenAPI spec served at `/api/docs`. Health: `/healthz` (process) and `/readyz` (database and
  Redis).
* `internal/auth` — JWT access tokens, rotating refresh tokens with reuse detection, bcrypt.
* `internal/store` — all SQL (pgx): cameras, incidents (full-text search), analytics queries.
* `internal/ingest` — event processor and desired-state syncer.
* `internal/bus` — Redis Streams wrapper (also the embedded `memory://` mode).
* `internal/ws` — WebSocket hub with per-client buffers; slow clients are dropped.
* `internal/notify` — SMTP and Telegram notifications.
* `internal/seed` — demo users, two sample cameras, zones, rules and six hours of history.
* `internal/sim` — synthetic frames, tracks and incidents for the hosted demo.

### Inference service (`ml/src/visionguard_ml`)

* `sources.py`, `samples.py` — file, RTSP and webcam sources; generated sample videos.
* `detectors/` — colour model for the synthetic scenes, MOG2 motion, YOLO11n via ONNX Runtime or
  Ultralytics.
* `tracking/bytetrack.py` — own ByteTrack implementation.
* `rules/engine.py` — zone intrusion, dwell time, missing helmet, crowd size, line crossing.
* `privacy.py`, `media.py` — face/head blurring, snapshots, event clips.
* `describe/` — vision LLM providers: a deterministic `fake` provider plus hosted and local (Ollama) providers, selected with `VG_VISION_PROVIDER`.
* `pipeline.py`, `manager.py`, `bus.py` — per-camera pipelines and the Redis contract.
* `app.py` — FastAPI app: `/health`, `/metrics`, `/pipelines`, `/models`, `/snapshot/{id}`,
  `/stream/{id}`.

## Data model

Defined in `backend/internal/db/migrations/001_init.sql`:

| Table | Contents |
|---|---|
| `users` | email, name, bcrypt hash, role (`admin`, `operator`, `viewer`) |
| `refresh_tokens` | hashed refresh tokens with expiry and revocation time (rotation and reuse detection) |
| `cameras` | source type (`rtsp`, `webcam`, `file`) and URI, enabled flag, privacy mode, target FPS |
| `zones` | polygons and counting lines per camera |
| `rules` | rule type, optional zone, JSON parameters, severity, enabled flag, email/Telegram flags |
| `incidents` | rule, severity, status, message, track IDs, snapshot/clip paths, AI description; generated `tsvector` with a GIN index for search |
| `detection_counts` | per-camera object counts over time (hypertable) |
| `track_points` | track positions for the heatmap (hypertable) |
| `line_crossings` | in/out crossings per line (hypertable) |
| `models` | detector catalogue with benchmark results |
| `settings` | JSON key/value settings, e.g. the active detection model |

On TimescaleDB the time-series tables are hypertables with retention policies and a
`detection_counts_1m` continuous aggregate. On plain Postgres (the hosted demo uses Neon) the
migration skips the community-only features and falls back to a plain view.

Media files (snapshots, clips, uploaded videos) live on a shared volume (`VG_DATA_DIR`), not in
the database.

## External services

* **PostgreSQL / TimescaleDB** — primary store (Neon Postgres in the hosted demo).
* **Redis** — event bus (embedded in-memory mode in the hosted demo).
* **Vision LLM** (optional) — a hosted provider or a local Ollama, chosen with
  `VG_VISION_PROVIDER`; the default `fake` provider needs no network.
* **SMTP / Telegram** (optional) — alert notifications, disabled while unset.
* **Prometheus / Grafana** — metrics and dashboards in the Docker Compose stack.

## Local setup

Full stack with Docker (CPU):

```bash
cp .env.example .env
docker compose up -d --build --wait
./scripts/smoke.sh
```

Dashboard on http://localhost:20900, API and Swagger on http://localhost:20901/api/docs.
Seeded logins are listed in the README under "Demo account".

Running pieces individually:

```bash
# API (needs Postgres; Redis can be embedded)
cd backend
VG_DATABASE_URL=postgres://... VG_REDIS_URL=memory:// VG_SIMULATOR=true VG_AUTO_SEED=true go run ./cmd/api serve

# Frontend
cd frontend && npm ci && npm run dev        # http://localhost:20900

# Inference service
cd ml && uv sync && VG_PORT=20902 uv run visionguard-inference
```

## Tests

| Suite | Command | Notes |
|---|---|---|
| Frontend unit/component | `cd frontend && npm test` | Vitest + Testing Library |
| Frontend lint and types | `npm run lint && npm run typecheck` | |
| Frontend e2e | `npx playwright test` | needs the running stack (`E2E_BASE_URL`) |
| API | `cd backend && ./scripts/test.sh` | database tests need TimescaleDB via `VG_TEST_DATABASE_URL`; they are skipped without it |
| Inference | `cd ml && uv run pytest --cov` | fakeredis, no network |
| Live smoke | `./scripts/smoke.sh` | exercises every feature against Docker Compose |

`make test` runs the three unit suites; `make lint` runs ruff, mypy, golangci-lint, ESLint and
`tsc`. GitHub Actions (`.github/workflows/ci.yml`) runs all of them, then builds the Docker images
and runs the smoke test and Playwright against the live stack.

## Deployment

* **Frontend — Vercel**, project `visionguard`, root directory `frontend/`. Pushes to `main`
  deploy to production. `NEXT_PUBLIC_API_URL` is set in the Vercel project and baked into the
  bundle at build time.
* **API — Render** web service `visionguard-api` (Docker, `deploy/api.Dockerfile`, build context:
  repo root), auto-deployed from `main`. Health check: `/healthz`. It runs the simulator and the
  embedded Redis because the free instance cannot run the vision pipeline. Free instances sleep
  when idle; the first request can take about a minute.
* **Database — Neon Postgres**, connected through `VG_DATABASE_URL`.
* **Self-hosted** — `docker-compose.yml` runs TimescaleDB, Redis, the inference service (CPU, or
  the `gpu` profile), the API, the frontend, Prometheus and Grafana. See the README's deployment
  guide for production notes.

## Environment variables

Names only; see `.env.example` for defaults and descriptions. Never commit real values.

**API:** `VG_ENV`, `VG_PORT` (or `PORT`), `VG_DATABASE_URL`, `VG_REDIS_URL`, `VG_INFERENCE_URL`,
`VG_DATA_DIR`, `VG_JWT_SECRET`, `VG_JWT_ISSUER`, `VG_ACCESS_TTL`, `VG_REFRESH_TTL`,
`VG_CORS_ORIGINS`, `VG_PUBLIC_URL`, `VG_RATE_LIMIT_RPS`, `VG_RATE_LIMIT_BURST`,
`VG_AUTH_RATE_LIMIT_PER_MIN`, `VG_MAX_UPLOAD_MB`, `VG_LOG_LEVEL`, `VG_CONFIG_RESYNC`,
`VG_CONSUMER_NAME`, `VG_DEFAULT_MODEL`, `VG_SIMULATOR`, `VG_AUTO_SEED`, `VG_BENCHMARKS_FILE`,
`VG_SMTP_HOST`, `VG_SMTP_PORT`, `VG_SMTP_USERNAME`, `VG_SMTP_PASSWORD`, `VG_SMTP_FROM`,
`VG_SMTP_TO`, `VG_TELEGRAM_BOT_TOKEN`, `VG_TELEGRAM_CHAT_ID`, `VG_TELEGRAM_API_URL`.
Tests: `VG_TEST_DATABASE_URL`.

**Inference service** (`VG_` prefix): `VG_REDIS_URL`, `VG_HOST`, `VG_PORT`, `VG_LOG_LEVEL`,
`VG_DATA_DIR`, `VG_MODELS_DIR`, `VG_BENCHMARKS_FILE`, `VG_DEFAULT_MODEL`, `VG_VISION_PROVIDER`,
`VG_VISION_MODEL`, the per-provider `VG_*_API_KEY` keys, `VG_OPENAI_BASE_URL`,
`VG_OLLAMA_BASE_URL` and tuning values in `ml/src/visionguard_ml/config.py`.

**Frontend:** `NEXT_PUBLIC_API_URL` (build time), `E2E_BASE_URL` (Playwright).

**Docker Compose:** `POSTGRES_PASSWORD`, `GRAFANA_ADMIN_PASSWORD`.
