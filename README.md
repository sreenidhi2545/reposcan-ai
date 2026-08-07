# RepoScan AI

Multi-agent GitHub repository analyzer. A FastAPI backend fetches real repository content through the GitHub REST API, runs five LLM agents over it via Groq, normalizes the results into a single health score, and a React/Vite dashboard renders the report. It can also open an automated fix pull request against the analyzed repository.

- Backend: FastAPI · Uvicorn · Requests · Groq SDK (`llama-3.3-70b-versatile`, `llama-3.1-8b-instant`)
- Frontend: React 19 · Vite · Framer Motion · Recharts · React Three Fiber
- Runtime: Python 3.10+ · Node.js 18+
- Deployment: Docker / Railway

---

## Table of Contents

- [System Architecture](#system-architecture)
- [End-to-End Analysis Flow](#end-to-end-analysis-flow)
- [Agent Pipeline](#agent-pipeline)
- [Scoring and Fallback Logic](#scoring-and-fallback-logic)
- [Auto-Fix PR Flow](#auto-fix-pr-flow)
- [Data Provenance: Live vs. Placeholder](#data-provenance-live-vs-placeholder)
- [API Reference](#api-reference)
- [Environment Variables](#environment-variables)
- [Local Development](#local-development)
- [Deployment](#deployment)
- [Project Structure](#project-structure)
- [Troubleshooting](#troubleshooting)
- [Known Gaps](#known-gaps)

---

## System Architecture

```mermaid
flowchart LR
    subgraph Browser["Browser — React SPA (Vite, port 5173)"]
        HP["HomePage.jsx<br/>repo URL input"]
        LA["LoadingAnimation.jsx"]
        DB["Dashboard.jsx<br/>scores · charts · chat · PR"]
    end

    subgraph Backend["FastAPI — main.py (port 8000)"]
        EP0["GET /analyze/stream (SSE)"]
        EP1["POST /analyze"]
        EP2["POST /chat"]
        EP3["POST /generate-fix-pr"]
        EP4["GET /health"]
        NORM["Normalizers +<br/>heuristic fallbacks"]
    end

    subgraph Agents["agents/ — BaseAgent subclasses"]
        SA["SecurityAgent.deep_scan"]
        CR["CodeReviewAgent.review"]
        CQ["CodeQualityAgent.analyze"]
        DA["DocsAgent.check"]
        LG["LearningAgent.learn"]
    end

    subgraph External["External Services"]
        GH["GitHub REST API<br/>api.github.com"]
        GQ["Groq LLM API"]
    end

    HP -->|"EventSource GET /analyze/stream"| EP0
    HP -.->|"axios POST /analyze (fallback)"| EP1
    EP0 -->|"live step events"| LA
    HP --> LA
    LA --> DB
    DB -->|"POST /chat"| EP2
    DB -->|"POST /generate-fix-pr"| EP3

    EP0 --> NORM
    EP1 --> GH
    EP1 --> Agents
    Agents --> GQ
    Agents --> NORM
    NORM --> EP1
    EP2 --> GQ
    EP3 --> GQ
    EP3 --> GH
```

Vite proxies `/analyze`, `/health`, and `/repo-health` to `http://127.0.0.1:8000` during local development (`vite.config.js`), so the SPA and API appear same-origin. The `/analyze` proxy rule covers `/analyze/stream` by prefix.

### Progress reporting

`GET /analyze/stream` runs the identical pipeline as `POST /analyze` but yields a server-sent event before and after every real unit of work. The loading screen renders those events directly — the step list, its labels, and the percentage all come from the backend, so a stalled agent visibly stalls and a failed agent turns red with the actual error string. If the stream cannot be opened (no `EventSource`, or a proxy that buffers SSE), the client falls back to the blocking POST and the loading screen states that progress is unavailable rather than animating a fake sequence.

Event types: `plan` (step list), `step` (`{id, status: running|complete|failed, detail}`), `result` (full analysis payload), `error` (`{status, detail}`).

---

## End-to-End Analysis Flow

```mermaid
sequenceDiagram
    autonumber
    actor User
    participant UI as React SPA
    participant API as FastAPI /analyze
    participant GH as GitHub API
    participant AG as Agent Pipeline
    participant GQ as Groq LLM

    User->>UI: Paste https://github.com/owner/repo
    UI->>API: EventSource GET /analyze/stream?repo_url=…
    API-->>UI: event plan — 9 real pipeline steps

    API->>API: _parse_repo_url() — regex validate, strip .git
    API-->>UI: step fetch · running
    API->>GH: GET /repos/{owner}/{repo}
    GH-->>API: metadata + default_branch
    API->>GH: GET /git/trees/{branch}?recursive=1
    GH-->>API: full file tree
    API->>API: Filter — text extensions only, skip vendor dirs,<br/>drop files > 120 KB, cap at 6 files
    loop each selected file
        API->>GH: GET /contents/{path}
        GH-->>API: base64 blob
        API->>API: decode, truncate to 500 chars,<br/>stop at 2500 chars total
    end
    API-->>UI: step fetch · complete — "5 files selected (2398 chars)"

    loop 5 agents, sequential, 2s spacing
        API-->>UI: step {agent} · running
        API->>AG: run agent method (20s timeout, own thread)
        AG->>GQ: chat.completions — JSON-only system prompt
        GQ-->>AG: JSON verdict
        AG->>AG: parse JSON → fenced JSON → regex object →<br/>ast.literal_eval → normalized quotes
        AG-->>API: dict (or {"error": ...})
        API-->>UI: step {agent} · complete (elapsed s) or failed (error text)
    end

    API->>GQ: dependency audit over manifest snippets
    API-->>UI: step dependencies · complete — N risks flagged
    API->>GH: GET /contributors?per_page=5
    API-->>UI: step reputation · complete — N contributors resolved
    API->>API: Heuristic fallback for any agent scoring 0
    API->>API: health_score = mean(non-zero category scores)
    API-->>UI: step scoring · complete + event result (full JSON)
    UI->>UI: navigate("/dashboard", { state: { data, repoUrl } })
    UI-->>User: Dashboard renders live data
```

### Content budget

The analyzer intentionally reads a small slice of each repository so a scan stays fast and inside Groq token limits (`main.py:34-37`):

| Constant | Value | Meaning |
| --- | --- | --- |
| `MAX_FILES` | 6 | Text files selected from the tree |
| `MAX_FILE_BYTES` | 120,000 | Per-file size ceiling before selection |
| `MAX_CHARS_PER_FILE` | 500 | Characters kept per file |
| `MAX_TOTAL_CHARS` | 2,500 | Total prompt payload across all files |
| `AGENT_TIMEOUT_SECONDS` | 35 | Per-agent wall clock limit |
| `REQUEST_TIMEOUT` | 8 | GitHub HTTP timeout |

Files are taken in tree order, so the first six qualifying text files win — not the most important ones.

---

## Agent Pipeline

Every agent extends `BaseAgent` (`agents/base_agent.py`), which owns the Groq client, model failover, and defensive JSON parsing.

```mermaid
flowchart TD
    START["repo_content<br/>(≤2500 chars)"] --> S["SecurityAgent.deep_scan<br/>OWASP-tagged vulnerabilities"]
    S --> R["CodeReviewAgent.review<br/>SOLID / DRY issues"]
    R --> Q["CodeQualityAgent.analyze<br/>bug + reliability risks"]
    Q --> D["DocsAgent.check<br/>docstring coverage"]
    D --> L["LearningAgent.learn<br/>cross-repo patterns"]
    L --> DEP["_fetch_dependencies_analysis<br/>manifest audit via BaseAgent"]
    DEP --> REP["_fetch_reputation_analysis<br/>GitHub contributors, deterministic score"]
    REP --> AGG["Aggregate + normalize"]

    S -.->|error / timeout| FB["Heuristic fallback"]
    D -.->|error / timeout| FB
    L -.->|error / timeout| FB
    FB --> AGG

    AGG --> OUT["health_score + category blocks + agent_execution_status"]
```

**Model failover.** `BaseAgent._create_chat_completion` walks `GROQ_MODEL_CANDIDATES` (default `llama-3.1-8b-instant,llama-3.3-70b-versatile`) and moves to the next model on `RateLimitError` or any exception. `main.py` uses `llama-3.3-70b-versatile` directly for `/chat` and fix generation.

**JSON recovery ladder.** LLMs return imperfect JSON, so `BaseAgent.analyze` tries, in order: direct `json.loads` → fenced ` ```json ` block → first `{...}` region → `ast.literal_eval` → Python-to-JSON literal rewrite (`True`→`true`, `'`→`"`). If all fail, it returns `{"raw": <text>}`, and `/analyze` regex-scrapes a `"score": N` out of the raw text for the docs agent.

**Isolation.** Each agent call runs in its own `ThreadPoolExecutor` and is abandoned after 20 seconds; a failure degrades one category instead of the request. A `time.sleep(2)` between agents throttles Groq's free-tier rate limit, which is why a scan takes roughly 15–40 seconds even when everything succeeds.

---

## Scoring and Fallback Logic

```mermaid
flowchart TD
    A["Agent result"] --> B{"score > 0?"}
    B -->|Yes| C["_clamp_score → 0..100"]
    B -->|No| D{"Which category?"}

    D -->|security| E["_heuristic_security_fallback<br/>regex: hardcoded secrets, eval/exec,<br/>shell=True, verify=False<br/>score = max(15, 85 − 12·hits)"]
    D -->|documentation| F["_heuristic_docs_fallback<br/>docstring+comment ÷ def/class ratio<br/>score = 35 + 70·ratio, clamped 20..95"]
    D -->|learning| G["_heuristic_learning_fallback<br/>regex: TODO/FIXME, magic numbers,<br/>except:pass, print()<br/>score = max(30, 85 − 8·hits)"]
    D -->|code_review| H["fall back to quality score, floor 35"]
    D -->|code_quality| I["fall back to review score, floor 35"]

    C --> J["Collect non-zero scores"]
    E --> J
    F --> J
    G --> J
    H --> J
    I --> J
    J --> K["health_score = round(mean(scores))"]
    K --> L["Grade A ≥90 · B ≥80 · C ≥70 · D ≥60 · F <60"]
```

The fallbacks are deterministic regex heuristics computed over the fetched source — not canned numbers. Their summary strings say so explicitly (`"Heuristic fallback score used due upstream model/parsing issue."`), and `agent_execution_status` reports `failed` for the corresponding agent, so a report built without a working LLM is always self-identifying.

---

## Auto-Fix PR Flow

```mermaid
flowchart TD
    A["POST /generate-fix-pr<br/>{ repo_url, github_token, issues }"] --> B["Take top 3 issues"]
    B --> C["GET repo → permissions + default_branch"]
    C --> C2{"permissions.push?"}
    C2 -->|No| C3["403 — token cannot push to this repo.<br/>Fix PRs need a repo you own or a fork"]
    C2 -->|Yes| D["Delete existing 'reposcan-fixes' branch if present"]
    D --> E["Create 'reposcan-fixes' from base SHA"]
    E --> F{"Resolve target file<br/>from issue payload"}

    F -->|"unknown / README.md"| G["Groq: markdown fix suggestion"]
    F -->|"real path"| H["GET file contents + sha"]
    H -->|fetch fails| G
    H --> I["Groq: rewrite whole file<br/>(max 1400 tokens)"]
    I --> J{"Content changed?"}
    J -->|No| G
    J -->|Yes| K["PUT /contents — commit to fix branch"]

    G --> L["Append section to REPOSCAN_FIXES.md"]
    K --> M["Record change line"]
    L --> M
    M --> N["POST /pulls — create PR<br/>(reuse open PR on 422 'already exists')"]
    N --> O["Return pr_url"]
```

The user's own GitHub token is supplied per request from the dashboard and is never persisted server-side. Note that the flow **force-recreates** the `reposcan-fixes` branch on every run, discarding whatever was there.

**Access requirements.** The branch is created on the repository being scanned — there is no fork step — so this only works on repositories you can push to. A fine-grained token needs `Contents: Read and write` **and** `Pull requests: Read and write`, with the target repository included in its repository access; a classic token needs the `repo` scope. A read-only token returns `Resource not accessible by personal access token`. Scanning works fine with a read-only token; only fix PRs need write.

---

## Data Provenance: Live vs. Placeholder

Verified by running `POST /analyze` against a real repository. This section is deliberately explicit so nobody mistakes a demo panel for a measurement.

### Live — fetched from a real API

| Field | Source |
| --- | --- |
| `repo_name`, `branch`, `analysis_timestamp` | GitHub `/repos/{owner}/{repo}` |
| `analyzed_file_paths`, `files_analyzed` | GitHub git-trees + contents API |
| `security`, `code_smells`, `documentation`, `learning_insights` | Groq LLM agents, or regex heuristics over the real fetched source when the LLM is unavailable |
| `dependencies` | Groq audit of manifest snippets found in fetched content |
| `developer_reputation.contributors` / `.metrics` / `.score` | GitHub `/contributors` — real logins, commit counts, avatars |
| `health_score`, all category scores | Computed from the above |
| `/chat` replies | Live Groq call, grounded in the analysis summary |
| `/generate-fix-pr` output | Live GitHub writes — real branch, commits, and PR |
| Loading screen steps, labels, detail lines, percentage | `GET /analyze/stream` SSE events — emitted only after the corresponding work completes |
| Dashboard agent status pills (`COMPLETE` / `FALLBACK`) | `agent_execution_status` — a failed agent shows a red `FALLBACK` pill, since its score came from a heuristic |

Sample response fragment from a real scan:

```json
"developer_reputation": {
  "score": 77,
  "contributors": [
    { "login": "sreenidhi2545", "contributions": 15 },
    { "login": "YashasviVelagapudi", "contributions": 3 }
  ],
  "summary": "3 active contributors with 20 total commits."
}
```

### Placeholder — hardcoded in the frontend

| Location | What it is | When it shows |
| --- | --- | --- |
| `Dashboard.jsx:138` `getFallbackData()` | Full demo report — `facebook/react`, alice-dev/bob-codes contributors, express/axios/moment dependency rows, health score 74 | Dashboard opened with no router state (direct URL, refresh) **and** the `/repo-health` request fails |
| `Dashboard.jsx:594` `collaborationFlow` | Three scripted agent-handoff messages | Backend never returns `agent_collaboration_flow`, so this is **always** the demo script |
| `Dashboard.jsx:600` `executionTimeline` | Seven timeline rows with fixed `12:01`–`12:07` timestamps | Backend never returns `agent_execution_timeline`, so this is **always** static |
| `Dashboard.jsx:578` `reviewTimeSaved` | `'5.2 hrs'` | Backend never returns `review_time_saved` — always static |
| `Dashboard.jsx:191` `compliance.checks` | Five pass/fail policy rows | Backend has no compliance analyzer |
| `Dashboard.jsx` expanded tables | Per-cell defaults: `src/config.js`, `OWASP A02`, CVSS `8.8`/`6.4`, confidence `90 − 8·idx` | Only when a real finding omits that field |

Previously fake, now removed: the loading screen's nine timer-driven steps (which claimed cloning, SAST, and CVE lookups that the backend never performed) and `HomePage.generateMockData()` dead code.

### The `/repo-health` mismatch

`Dashboard.jsx:529` fetches `/repo-health?repo_url=...`, and `vite.config.js:21` proxies that path — but `main.py` defines no such route. The request always 404s. It only matters on a cold dashboard load, where the failure drops the page into `getFallbackData()` and shows a demo report for `facebook/react` behind the banner *"Unable to load analysis endpoints. Showing fallback intelligence snapshot."*

The normal path (HomePage → analyze → `navigate` with state) never touches it, which is why the happy path always shows real data.

### Verified behavior without `GROQ_API_KEY`

```
"agent_execution_status": { "security": "failed", "code_review": "failed", ... }
"agent_results": { "security": { "error": "GROQ_API_KEY not found in .env file" }, ... }
```

GitHub-sourced fields stayed real; every LLM category dropped to its heuristic fallback; `POST /chat` returned `{"detail":"GROQ_API_KEY is not configured."}` with HTTP 500. In short: **the API layer is genuinely wired end to end. The frontend's supporting chrome — timeline, collaboration feed, compliance, time-saved — is decorative.**

---

## API Reference

Base URL: `http://127.0.0.1:8000` locally. Interactive docs at `/docs`.

### `GET /health`

```json
{ "status": "ok" }
```

### `POST /analyze`

```json
{ "repo_url": "https://github.com/owner/repo" }
```

Response (abridged):

```json
{
  "repo_name": "owner/repo",
  "branch": "main",
  "analysis_timestamp": "2026-08-07T18:11:21Z",
  "files_analyzed": 5,
  "analyzed_file_paths": ["Dockerfile", "README.md", "..."],
  "health_score": 57,
  "security": { "score": 85, "issues": [], "summary": "...", "risk_level": "low" },
  "code_smells": { "score": 35, "issues": [], "bugs_detected": [] },
  "documentation": { "score": 45, "issues": [], "summary": "..." },
  "learning_insights": ["..."],
  "dependencies": { "score": 85, "risks": [], "summary": "..." },
  "developer_reputation": { "score": 77, "contributors": [], "metrics": {} },
  "agent_execution_status": { "security": "complete", "...": "..." },
  "agent_order": ["security", "code_review", "code_quality", "documentation", "learning"],
  "agent_results": {},
  "fallback_categories": ["security", "code_review"]
}
```

`fallback_categories` lists every agent whose score came from a regex heuristic instead of the model — an empty array means the whole report is model-generated.

Errors: `400` invalid URL · `404` repo missing or private · `422` no readable text files · `429` GitHub rate limit · `502` upstream failure.

### `GET /analyze/stream?repo_url=...`

Same pipeline, streamed as `text/event-stream`. Each line is `data: {json}`:

```text
data: {"type":"plan","steps":[{"id":"fetch","label":"Repository Fetch","task":"..."}, ...]}
data: {"type":"step","id":"fetch","status":"running","detail":"Fetching owner/repo"}
data: {"type":"step","id":"fetch","status":"complete","detail":"5 files selected (2398 chars)","files":[...]}
data: {"type":"step","id":"security","status":"failed","detail":"Security Agent failed (GROQ_API_KEY not found in .env file) — heuristic fallback used"}
data: {"type":"step","id":"scoring","status":"complete","detail":"Health score 57 — 5 of 5 categories from heuristic fallback"}
data: {"type":"result","payload":{ ...same object as POST /analyze... }}
```

Errors arrive as `{"type":"error","status":400,"detail":"Invalid GitHub repository URL."}` rather than an HTTP status, since the response has already started.

Inspect it directly:

```bash
curl -N "http://127.0.0.1:8000/analyze/stream?repo_url=https://github.com/owner/repo"
```

### `POST /chat`

```json
{
  "repo_url": "https://github.com/owner/repo",
  "message": "What are the top critical risks?",
  "analysis": {}
}
```

Returns `{ "reply": "..." }`. Pass the `/analyze` response as `analysis` to ground the answer; the server compresses it via `_build_analysis_summary` before prompting.

### `POST /generate-fix-pr`

```json
{
  "repo_url": "https://github.com/owner/repo",
  "github_token": "ghp_...",
  "issues": [{ "title": "...", "file": "src/app.py", "severity": "HIGH" }]
}
```

Returns `{ "pr_url": "https://github.com/owner/repo/pull/N" }`. The token needs `repo` scope and write access. Only the first three issues are processed.

---

## Environment Variables

Create `.env` in the project root:

```env
GROQ_API_KEY=your_groq_key
GITHUB_TOKEN=your_github_token
GROQ_MODEL_CANDIDATES=llama-3.1-8b-instant,llama-3.3-70b-versatile
GROQ_MAX_TOKENS=700
```

| Variable | Required | Effect if missing |
| --- | --- | --- |
| `GROQ_API_KEY` | Yes for AI output | All five agents fail; heuristic fallbacks are used; `/chat` and `/generate-fix-pr` return 500 |
| `GITHUB_TOKEN` | Recommended | Unauthenticated GitHub rate limit of 60 requests/hour — roughly two scans |
| `GROQ_MODEL_CANDIDATES` | No | Defaults to `llama-3.1-8b-instant,llama-3.3-70b-versatile` |
| `GROQ_MAX_TOKENS` | No | Defaults to 700 per agent call |

Frontend (read by Vite):

| Variable | Default | Purpose |
| --- | --- | --- |
| `VITE_ANALYZE_ENDPOINT` | `/analyze` | Analyze URL; relative by default so the dev proxy handles it |
| `VITE_ANALYZE_STREAM_ENDPOINT` | `<analyze>/stream` | SSE progress URL |
| `VITE_API_BASE_URL` | `""` (same origin) | Prefix for `/chat` and `/generate-fix-pr`; set when the API is on another host |
| `VITE_API_TARGET` | `http://127.0.0.1:8000` | Dev-proxy target — set when the API runs on a non-default port |

`.env` is gitignored. Rotate any key that reaches a commit.

---

## Local Development

```bash
pip install -r requirements.txt
npm install --legacy-peer-deps
npm run dev
```

`--legacy-peer-deps` is required today: `package.json` pins `vite@^8`, while `@tailwindcss/vite@4.2.1` declares a peer range of `^5.2.0 || ^6 || ^7`. A plain `npm install` fails with `ERESOLVE`.

`npm run dev` uses `concurrently` to start Uvicorn on `127.0.0.1:8000` and Vite on `5173`. Run them separately with `npm run dev:api` and `npm run dev:web`.

| Surface | URL |
| --- | --- |
| Dashboard | http://localhost:5173 |
| API | http://127.0.0.1:8000 |
| Swagger UI | http://127.0.0.1:8000/docs |

Smoke test:

```bash
curl http://127.0.0.1:8000/health
curl -X POST http://127.0.0.1:8000/analyze \
  -H "Content-Type: application/json" \
  -d '{"repo_url":"https://github.com/owner/repo"}'
```

Check `agent_execution_status` in the response — all `complete` means the LLM path is live; any `failed` means that category came from a heuristic.

---

## Deployment

The included `Dockerfile` serves the API only:

```bash
uvicorn main:app --host 0.0.0.0 --port ${PORT:-8000}
```

Set `GROQ_API_KEY` and `GITHUB_TOKEN` in the platform's environment settings, then verify `GET /health` and `GET /docs`. `GET /` returns `{"detail":"Not Found"}` — no root route is defined.

For the frontend, `npm run build` emits `dist/`; deploy it to any static host. If the API lives on a different origin, set `VITE_ANALYZE_ENDPOINT` to its absolute `/analyze` URL and `VITE_API_BASE_URL` to its origin so chat and fix-PR requests resolve. Served from one domain, the defaults need no changes.

---

## Project Structure

```text
.
├─ main.py                     FastAPI app — routes, GitHub client, normalizers, fallbacks
├─ requirements.txt
├─ Dockerfile / .dockerignore
├─ package.json / vite.config.js
├─ agents/
│  ├─ base_agent.py            Groq client, model failover, JSON recovery ladder
│  ├─ security_agent.py        deep_scan  — OWASP-tagged findings
│  ├─ code_review_agent.py     review     — SOLID / DRY issues
│  ├─ code_quality_agent.py    analyze    — bug and reliability risks
│  ├─ docs_agent.py            check      — documentation coverage
│  ├─ learning_agent.py        learn      — cross-repo patterns
│  ├─ auto_fix_agent.py        fix generation helpers
│  ├─ github_auth.py           GitHub auth helpers
│  └─ test_agents.py
├─ security/                   standalone security/dependency agent variants
└─ src/
   ├─ App.jsx                  routes: / and /dashboard
   ├─ components/
   │  ├─ HomePage.jsx          repo input, POST /analyze, error handling
   │  ├─ LoadingAnimation.jsx  scan progress animation
   │  ├─ Dashboard.jsx         report, charts, chat, PR generation
   │  ├─ MetricCards.jsx · HealthScore.jsx · Charts.jsx
   │  ├─ DeveloperReputation.jsx
   │  └─ ParticleBackground.jsx · SectionRobot.jsx
   └─ index.css
```

---

## Troubleshooting

| Symptom | Cause | Fix |
| --- | --- | --- |
| `GitHub API rate limit exceeded` | No `GITHUB_TOKEN`: 60 requests/hour, and a scan costs ~9 | Add `GITHUB_TOKEN` to `.env` (5000/hour), or wait for the hourly reset. Check with `curl https://api.github.com/rate_limit` |
| Every agent red / `FALLBACK` pills everywhere | `GROQ_API_KEY` missing or invalid, or the model name in `GROQ_MODEL_CANDIDATES` does not exist | Set a valid key; check `agent_results` in the response for the exact error string |
| One agent times out while others pass | Groq latency spike; individual calls have run 3–18s | Raise `AGENT_TIMEOUT_SECONDS` in `main.py` |
| `Resource not accessible by personal access token` on fix PR | Read-only token, or the target repo is not one you can push to | Grant `Contents` + `Pull requests` write on a fine-grained token, and run it against your own repository |
| Chat or Generate Fix PR does nothing | API not reachable at the origin the page is served from | Set `VITE_API_BASE_URL`, or run the API behind the dev proxy |
| Dashboard shows `facebook/react` demo data | Opened `/dashboard` directly with no analysis in router state; `/repo-health` does not exist so the fallback kicks in | Start from the home page and run a scan |
| `Port 8000 is in use` on `npm run dev` | Another process holds the port | Free it, or run the API elsewhere and pass `VITE_API_TARGET=http://127.0.0.1:<port>` to Vite |
| `npm install` fails with `ERESOLVE` | `vite@^8` vs `@tailwindcss/vite` peer range | `npm install --legacy-peer-deps` |
| `GET /` returns `{"detail":"Not Found"}` | No root route is defined | Use `/health` or `/docs` |

## Known Gaps

1. `/repo-health` is called by the dashboard and proxied by Vite but does not exist in `main.py` — a cold dashboard load falls back to demo data.
2. On the **dashboard**, the agent timeline, collaboration feed, compliance checks, and "review time saved" are still static UI fixtures with no backend source. (The **loading screen** and the agent status pills no longer are.)
4. Only the first 6 text files and 2,500 characters of a repository are analyzed — findings are a sample, not full coverage.
5. CORS is `allow_origins=["*"]`.
6. `/generate-fix-pr` force-deletes and recreates the `reposcan-fixes` branch on every run, and has no fork step — it cannot open PRs against repositories you lack push access to.
7. SSE needs an unbuffered path to the client. The `X-Accel-Buffering: no` header covers nginx; a platform that buffers anyway will silently push the client onto the blocking fallback.
8. `npm install` requires `--legacy-peer-deps` until the `vite` / `@tailwindcss/vite` peer conflict is resolved.
