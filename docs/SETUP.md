# Setup

About 20 minutes. Everything below is free.

**You need:** a Windows 10/11 desktop, Node.js 20+ on it, a free Supabase
account, and an iPhone (or any phone — nothing is iOS-specific except the
install instructions).

---

## 1. Supabase project

1. Sign up at [supabase.com](https://supabase.com) and create a project. Any
   region; pick the one nearest you. Save the database password somewhere — you
   will not need it for this project, but Supabase will not show it again.
2. Wait for provisioning (~2 minutes).
3. **Project Settings → API**, copy:
   - **Project URL** — `https://xxxxx.supabase.co`
   - **anon / public key** — the long JWT

> Ignore the `service_role` key. It bypasses row-level security for the whole
> project and is not used anywhere here. Do not put it in `.env`.

## 2. Run the migrations

**SQL Editor → New query.** Paste and run each file **in order**, one at a time:

| # | File | Creates |
| --- | --- | --- |
| 1 | `supabase/migrations/0001_core_schema.sql` | Tables, enums, indexes, triggers |
| 2 | `supabase/migrations/0002_rls_policies.sql` | Row-level security |
| 3 | `supabase/migrations/0003_functions.sql` | Job claiming, heartbeat, retention |
| 4 | `supabase/migrations/0004_realtime_storage.sql` | Realtime, storage bucket |

Each should report success. If one fails partway, fix the cause and re-run that
file — they are not written to be idempotent, so on a messy failure it is
cleanest to reset the database (**Settings → General → Reset database**) and
start from file 1.

Verify: **Table Editor** should list `devices`, `device_roots`, `jobs`,
`telemetry`, `mirror_entries`, `events`, each marked *RLS enabled*.

## 3. Create your account

**Authentication → Users → Add user**, with an email and a password of at least
8 characters. Tick *Auto Confirm User* so you can sign in immediately.

Both the PWA and the agent sign in as this user. The agent has no special
privileges — it operates under exactly the same row-level security policies as
the browser.

## 4. Configure

From the repo root:

```bash
cp .env.example .env
```

Fill in all four values — the agent reads the unprefixed pair, Next.js requires
the `NEXT_PUBLIC_` prefix to expose them to the browser:

```dotenv
SUPABASE_URL=https://xxxxx.supabase.co
SUPABASE_ANON_KEY=eyJhbGci...
HUB_EMAIL=you@example.com
HUB_PASSWORD=your-password

NEXT_PUBLIC_SUPABASE_URL=https://xxxxx.supabase.co
NEXT_PUBLIC_SUPABASE_ANON_KEY=eyJhbGci...
```

## 5. Choose what the agent may touch

```bash
cp apps/agent/hub.config.example.json apps/agent/hub.config.json
```

**This file is the security boundary for every filesystem operation.** The cloud
can name a root but never a path, so the directories listed here are the only
ones this agent will ever read or write — see
[SECURITY.md](SECURITY.md#paths).

```json
{
  "deviceName": "workstation",
  "telemetryIntervalSeconds": 60,
  "roots": [
    {
      "id": "documents",
      "path": "C:\\Users\\YOUR_USER\\Documents",
      "label": "Documents",
      "mirror": true,
      "readOnly": false
    },
    {
      "id": "backup",
      "path": "D:\\Backups\\Hub",
      "label": "Backup drive",
      "mirror": false,
      "readOnly": false
    }
  ]
}
```

| Field | Meaning |
| --- | --- |
| `id` | Lowercase slug the cloud uses to name this root |
| `path` | Absolute Windows path. Escape backslashes in JSON. |
| `mirror` | Watch for changes and two-way sync with the phone |
| `readOnly` | Refuse any job that would write here |

Start narrow — one folder you would not mind a job operating on. Widen later.
Mirroring your entire user profile will exhaust the 1 GB storage tier quickly and
watch a great many files you do not need on a phone.

## 6. Build and run

```bash
npm install
npm run build
```

Two terminals:

```bash
npm run dev:web      # http://localhost:3000
```

```bash
npm run dev:agent
```

Run the agent from an **Administrator** PowerShell if you want security audits
and hardware jobs. Unelevated is fine and supported — those jobs fail with a
clear message and everything else works.

Expected agent output:

```
{"level":"info","msg":"starting agent","ctx":{"version":"0.1.0","roots":2}}
{"level":"info","msg":"signed in"}
{"level":"info","msg":"enrolled new device"}
{"level":"info","msg":"host capabilities","ctx":{"elevated":true}}
{"level":"info","msg":"agent ready"}
```

Open `http://localhost:3000`, sign in, and the desktop should appear within
seconds. Telemetry follows on the next interval.

## 7. Install on the iPhone

The PWA needs to be reachable from the phone over **HTTPS** — iOS will not
install a service worker from plain HTTP except on `localhost`.

Easiest free option is Vercel (its free tier covers this):

```bash
npx vercel --cwd apps/web
```

Add `NEXT_PUBLIC_SUPABASE_URL` and `NEXT_PUBLIC_SUPABASE_ANON_KEY` in the Vercel
project's environment variables, then redeploy. Any static host that serves
Next.js over HTTPS works equally well; nothing here is Vercel-specific.

Then on the iPhone, **in Safari** (Chrome and Firefox on iOS cannot install
PWAs):

1. Open the deployed URL
2. Share → **Add to Home Screen**
3. Open it from the home screen — it launches without browser chrome

## 8. Try it

**Health** tab → wait for a telemetry snapshot.
**Jobs** tab → run *Snapshot*, then *Audit* if elevated.
**Files** tab → save a file into a mirrored folder; it appears within a few
seconds.

---

## Keeping it running

`npm run dev:agent` stops when the terminal closes. For an always-on agent,
build once and register a scheduled task that runs at startup:

```powershell
npm run build

$action  = New-ScheduledTaskAction -Execute "node.exe" `
    -Argument "dist\index.js" -WorkingDirectory "C:\path\to\HUB-NaviOS-Powered\apps\agent"
$trigger = New-ScheduledTaskTrigger -AtStartup

# RunLevel Highest is only needed for security and hardware jobs.
Register-ScheduledTask -TaskName "HubNaviOSAgent" -Action $action -Trigger $trigger `
    -RunLevel Highest -User "SYSTEM"
```

Supabase pauses free projects after a week with no activity. An agent
heartbeating every 60 seconds keeps yours awake.

---

## Troubleshooting

**`Environment is not configured correctly`** — `.env` is missing or incomplete.
The message names the specific variables.

**`Supabase sign-in failed`** — check `HUB_EMAIL` and `HUB_PASSWORD`, and that
the user is confirmed in **Authentication → Users**.

**Device never appears** — confirm the agent logged `enrolled new device`. If it
signed in but enrolment failed, migration 2 probably did not run; check that
`devices` shows *RLS enabled*.

**Jobs stay `queued`** — the agent is not running, or lost its realtime
subscription. It also polls every 30 seconds, so a job that never starts means
the process is down rather than the socket.

**Job fails with `requires an elevated agent`** — restart the agent from an
Administrator shell.

**Telemetry shows "unavailable"** — usually correct. Desktops have no battery,
most boards expose no readable thermal zone, and SMART is commonly hidden behind
a USB bridge. Expand *collection warnings* on the Health tab for the specific
reason. This is a real reading, not a failure to collect.

**`Supabase is not configured` in the browser** — the `NEXT_PUBLIC_` variables
are missing. They are read at build time, so set them and rebuild.

**iPhone will not offer Add to Home Screen** — must be Safari, and the site must
be HTTPS.
