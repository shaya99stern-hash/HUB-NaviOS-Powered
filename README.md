# Hub Powered by NaviOS

Manage a Windows desktop from your phone: live system health, security auditing,
backups, hardware automation, and two-way file sync — on free-tier services only.

Three parts:

| Part | What it is | Where |
| --- | --- | --- |
| **PWA** | Installable web app. Runs on an iPhone home screen. | `apps/web` |
| **Control plane** | Supabase Postgres, Realtime, and Storage. | `supabase/` |
| **Agent** | Node.js daemon on the desktop that runs PowerShell jobs. | `apps/agent` |

The phone never talks to the desktop directly. It writes a row; the desktop is
subscribed and picks it up. Nothing is exposed to the internet, no ports are
forwarded, and the machine stays reachable from anywhere with a network
connection.

## Cost

Zero, by design. Supabase's free tier (500 MB Postgres, 1 GB Storage, 2 GB
egress), Windows PowerShell 5.1 which ships with Windows, and open-source npm
packages. `npm audit` reports no vulnerabilities. There is no paid dependency
and no trial that expires — see [free-tier headroom](docs/ARCHITECTURE.md#free-tier-headroom)
for how retention is tuned to stay inside those limits indefinitely.

## Quick start

```bash
npm install
npm run build

# 1. Create a Supabase project, run supabase/migrations/*.sql in order
# 2. Copy .env.example to .env and fill it in
# 3. Copy apps/agent/hub.config.example.json to apps/agent/hub.config.json
#    and list the directories the agent may touch

npm run dev:web      # PWA on http://localhost:3000
npm run dev:agent    # agent, from an Administrator shell
```

Full walkthrough: [docs/SETUP.md](docs/SETUP.md).

## What it does

**Diagnostics** — CPU load and per-process usage, memory, disk capacity and SMART
health, battery design-versus-actual capacity and wear, ACPI thermal zones with
proximity to trip points, and a throttling heuristic.

**Security auditing** — autorun locations, scheduled tasks, auto-start services
including unquoted-path weaknesses, listening sockets with the owning process and
its signature status, Defender configuration and signature age, and recently
installed software. Results are ranked findings for a human to review.

**Backups** — robocopy-based copies between configured roots, with a
hash-sampling verifier, because a backup that has never been read back is a
guess.

**Hardware automation** — PnP inventory, device rescan, and USB bus
re-enumeration for a port that has stopped responding without rebooting.

**File mirroring** — two-way sync between desktop folders and the phone, with
conflict detection.

Full reference: [docs/JOBS.md](docs/JOBS.md).

## Two things worth knowing before you build on this

**There is no "run this command" job.** Every action the cloud can request is an
entry in a catalog (`packages/shared/src/jobs.ts`) with a schema for its
parameters, and the agent re-validates against its own compiled-in copy before
executing. A remote-shell design would have been less code, but a leaked key or a
compromised database row would then mean arbitrary code execution on the desktop.
Adding a capability requires changing code on the machine, not inserting a row.
The reasoning is in [docs/SECURITY.md](docs/SECURITY.md).

**An iPhone cannot report its own battery health, temperature, or CPU to a web
app.** Safari exposes no Battery Status API — Apple removed it as a
fingerprinting vector — and never shipped a thermal or CPU one. No permission or
polyfill recovers them. The app names these as unavailable rather than showing an
estimate. Real iPhone battery health lives in Settings → Battery → Battery
Health. The substantive telemetry in this project is the Windows side, where the
sensors are genuinely readable.

More at [docs/ARCHITECTURE.md#what-this-cannot-do](docs/ARCHITECTURE.md#what-this-cannot-do).

## Layout

```
apps/web        Next.js PWA
apps/agent      Windows agent (TypeScript) + PowerShell scripts
packages/shared Job catalog, telemetry schemas, sync logic — imported by both
supabase        SQL migrations: schema, RLS, functions, storage
docs            Setup, architecture, security, job reference
```

## Development

```bash
npm run build       # all workspaces
npm run typecheck   # all workspaces
npm test            # 48 tests: path traversal, catalog, sync conflicts
```

Tests concentrate on the parts where a bug is a security bug: path-escape
attempts, catalog validation, and mirror conflict resolution.

## Documentation

- [Setup](docs/SETUP.md) — Supabase project, migrations, agent config, installing the PWA
- [Architecture](docs/ARCHITECTURE.md) — how a job flows, why the pieces are shaped this way, and the real limits
- [Security](docs/SECURITY.md) — threat model, what an attacker gets at each level of compromise
- [Jobs](docs/JOBS.md) — generated catalog reference

## License

MIT
