# Security

This system lets a phone cause code to run on a desktop. That is the entire
point of it, and it is also the thing most likely to go badly. This document
sets out what protects what, and — more usefully — what an attacker actually
gets at each level of compromise.

## The central decision: an allowlist, not a shell

The straightforward way to build this is a `command` column and
`exec(row.command)` on the desktop. It is less code and infinitely flexible.

It is also a remote access trojan. Anyone who obtains the database credentials
gets arbitrary code execution as whoever runs the agent — and the anon key is,
by design, present in every browser that loads the app.

So instead: every action is an entry in a catalog
(`packages/shared/src/jobs.ts`) with a zod schema for its parameters. Both sides
import it. The agent re-validates against its own compiled-in copy before
touching PowerShell, treating the database as untrusted input rather than as a
source of instructions.

The practical consequence: **the set of things this system can do to your machine
is fixed at compile time.** Adding a capability means editing code on the
desktop and restarting the agent. No row, no key, and no amount of database
access extends it.

## Defence in depth

Five checks, each of which independently prevents the bad outcome:

| Layer | Where | What it stops |
| --- | --- | --- |
| RLS | Postgres | Reading or writing another user's rows |
| Insert policy | Postgres | Queueing a destructive job without confirmation |
| Catalog validation | Agent | Unknown job kinds, malformed parameters |
| Root resolution | Agent | Filesystem access outside configured directories |
| Argument arrays | Agent | Command and argument injection |

Deliberately redundant. The confirmation requirement is enforced in the UI, in
the RLS insert policy, *and* in the agent, so a policy that gets loosened during
some future change does not silently make destructive jobs runnable without a
prompt.

## Paths

Two gates, because either alone is insufficient.

**Gate 1 — schema** (`packages/shared/src/paths.ts`). The cloud never sends an
absolute path. A job names a `rootId`, which the agent maps to a directory from
its own local config, plus a relative path validated against parent traversal,
drive qualifiers, UNC prefixes, NT device namespace escapes (`\\?\`, `\\.\`),
percent-encoded traversal, control characters, and Windows reserved device names
(`CON`, `NUL`, `COM1`).

**Gate 2 — filesystem** (`apps/agent/src/roots.ts`). String inspection cannot
see through a symlink. A textually innocent path like `archive/notes.txt` still
lands outside its root if `archive` is an NTFS junction pointing at `D:\` — and
that is an ordinary thing for a person to set up, not an exotic attack. So every
resolution canonicalises through `realpath` and re-checks containment
afterwards. For files that do not exist yet, the nearest existing ancestor is
checked instead.

Containment comparison uses a separator boundary. Without it, `/data/roots`
would appear to contain `/data/roots-evil`. There is a test for exactly that.

## Command execution

Two rules, in `apps/agent/src/powershell.ts`:

1. **Arguments go through `execFile` as an array.** There is no command string
   to build, therefore no quoting to get wrong and nowhere for an injected
   argument to appear. `-Command` is never used; `-File` is, which takes a script
   path and parameters rather than an expression to evaluate.
2. **Script names are bare filenames from the catalog**, resolved inside the
   agent's own scripts directory with containment verified. Anything containing
   a path separator is rejected outright.

Parameter *values* still reach PowerShell's own parser, which is why the catalog
constrains them to enums, bounded integers, and regex-checked strings rather
than free text. `excludeDirs`, for instance, forbids commas and leading dashes:
PowerShell parses an argument token in argument mode, where a comma builds an
array and a leading dash reads as a parameter name. Both layers have to hold for
a value to be dangerous.

## Credentials

**The agent never holds a `service_role` key.** That key bypasses RLS for the
entire project, and an unattended desktop is not somewhere to keep one. The
agent signs in as an ordinary Supabase Auth user and operates under exactly the
same policies as the web app. A stolen agent session is scoped to that one
user's rows and is revocable by signing the session out.

**The anon key is public.** It ships in every page load. RLS is what constrains
it, not secrecy. Every table in `supabase/migrations/0001_core_schema.sql` has
RLS enabled with owner-scoped policies, and `owner_id` is derived from the parent
device by a trigger rather than trusted from the client.

The refresh token is cached in `.hub-state/session.json` with mode `0600`, re-applied
on every write because the mode argument to `writeFileSync` only applies at
creation. On Windows, NTFS inheritance governs access instead — POSIX modes do
not map onto ACLs, so **if the desktop has multiple user accounts, restrict that
directory yourself.**

## What an attacker actually gets

**Anon key alone** — nothing. It is already public. Without a valid session, RLS
denies every row.

**A user's password** — everything that user's account can do: read telemetry
and mirrored files, and queue any catalog job on their devices. This is the
worst realistic case, and it is why the account should have a strong unique
password and, if you enable it in Supabase, MFA.

**Full database write access** — can queue jobs, but only catalog jobs with
schema-valid parameters. Cannot run arbitrary commands, cannot reach files
outside configured roots, cannot learn the absolute path of any root (they are
never transmitted). Can queue a destructive job by setting `confirmed = true`
directly — which is why the roots list, not the confirmation flag, is the real
boundary. **Configure only directories you would accept a job operating on.**

**Code execution on the desktop** — total loss, and nothing here helps. The
agent's own permissions are the ceiling, which is the argument for running it
unelevated unless you need the audit and hardware jobs.

## Elevation

Security audits and hardware jobs need Administrator. That is a real privilege
increase and worth a deliberate decision.

Running unelevated is a supported configuration: those jobs fail with a clear
message and everything else works. `allowElevatedJobs: false` in
`hub.config.json` refuses them outright. If you do run elevated, note that the
agent's process token becomes the ceiling on the blast radius of any bug in it.

## Unencrypted backups

`backup.run` writes plain readable files. That is intentional and requested:
they restore with any file manager, with no key to lose and no tool to still
have working in five years.

The tradeoff is real. Anyone who can read the destination volume can read the
backup — another user on the machine, anyone who takes the external drive,
anyone who mounts it later. If the destination is removable or shared, use
BitLocker on it. `encrypt` exists in the schema and is wired through as `false`;
implementing it would mean solving key storage, which on an unattended desktop
mostly means storing the key next to the data.

## Honest limits

- **The security audit is heuristics over standard inventory.** It reads Run
  keys, Startup folders, scheduled tasks, services, listening sockets, and
  Defender state. Sysinternals Autoruns checks well over a hundred locations.
  Software that actively hides — a rootkit, anything with kernel-mode
  persistence — will not appear. A clean result is not proof of a clean system,
  and the tool says so in its own output rather than only here.
- **Signature checks report Authenticode status, not trustworthiness.** Plenty of
  legitimate software is unsigned; malware is sometimes signed with a stolen
  certificate.
- **No integrity protection on job results.** A compromised database could
  falsify a telemetry snapshot or an audit result. Detecting that would need the
  agent to sign its writes with a key the control plane cannot reach.
- **No rate limiting on job creation.** A compromised account could queue
  thousands of jobs. The agent runs them one at a time and each has a timeout,
  so this is a denial of service rather than an escalation, but it is not
  defended against.

## Reporting

Open an issue for anything that lets a job reach outside its configured roots,
run something absent from the catalog, or cross between user accounts.
