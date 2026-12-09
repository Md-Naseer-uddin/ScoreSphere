# ScoreSphere

Mobile-first, offline-capable scoring for 12 sports: Cricket, Badminton, Tennis, Chess, Kabaddi, Volleyball, Basketball, Wrestling, Football, Kho-Kho, Field Hockey and Carrom. It serves individuals and organizations (schools, colleges, clubs, academies) and ships as a web PWA and a sideloaded Android APK.

- **Build plan and decisions:** [plan.md](plan.md)
- **Architecture decision records:** [docs/adr/](docs/adr/)
- **Original specification pack:** [docs/spec/](docs/spec/)
- **Progress:** [docs/progress.md](docs/progress.md)
- **Release readiness:** [MVP acceptance criteria](docs/acceptance.md), [security review and release checklist](docs/security-review.md), [runbooks](docs/runbooks/)

## Development

**Prerequisites:** Node 24 (`nvm use` reads `.nvmrc`), pnpm via corepack, and Docker Desktop.

**One command** starts the database, the API and the web app, on macOS or Windows:

| | |
|---|---|
| macOS / Linux | `./start.sh` |
| Windows | `start.cmd` (or double-click it) |
| Either | `pnpm start:local` |

It checks each prerequisite and says how to fix anything missing. It also:

- starts Docker Desktop if it is closed;
- creates `apps/api/.env` with a random `JWT_SECRET` the first time;
- installs dependencies when the lockfile changes;
- applies database migrations;
- waits until both servers answer, then prints their addresses.

Ctrl+C stops everything, including the database container if the script started it. `--help` lists the options:

- `--no-docker` uses your own Postgres;
- `--skip-install` skips the dependency check;
- `--keep-db` leaves the database running when you stop.

**By hand**, the same steps:

```sh
corepack enable pnpm
pnpm install
docker compose -f infra/docker-compose.yml up -d   # Postgres on localhost:55432
cp apps/api/.env.example apps/api/.env              # then set a random JWT_SECRET
pnpm --filter @scoresphere/api db:migrate           # create or update the tables
pnpm dev                                           # API on :3300, web app on :5173
```

| Service | URL |
|---|---|
| Web app (dev) | http://localhost:5173 |
| API | http://localhost:3300/api/v1 |
| API docs (non-production) | http://localhost:3300/api/docs |
| Postgres | `postgres://scoresphere:scoresphere@localhost:55432/scoresphere` |

**Checks** (CI runs all of them): `pnpm format:check`, `pnpm lint`, `pnpm typecheck`, `pnpm test`, `pnpm build`.

### Android APK

CI builds a debug APK on every push to `main`. To get it, open the repo's **Actions** tab, pick the latest **CI** run and download the `scoresphere-debug-apk` artifact. You don't need the Android SDK locally (ADR 0027).

### Repository layout

See [CLAUDE.md](CLAUDE.md#repository-layout).
