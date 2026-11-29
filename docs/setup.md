# Self-hosting: installation and your own database

The step-by-step start (GitHub App, Slack, Telegram, config repo) is in the
[README](../README.md#self-hosting). This page is for whoever runs the infrastructure and the
database: what an installation consists of, what it needs from Postgres, how to use your own
database instead of the bundled one, how to set Callog up without the browser, and how to run it
on [Kubernetes](#10-kubernetes-helm).

## 1. What an installation consists of

| Component | What it is                                                                       | State                       |
| --------- | -------------------------------------------------------------------------------- | --------------------------- |
| `app`     | One Docker image: API, web UI, queue worker, Slack Socket Mode, Telegram polling | stateless                   |
| Postgres  | All data, including the job queue (graphile-worker)                              | **the only** stateful piece |

There are no other services: no Redis, no message broker. Backing up an installation means
backing up Postgres and `.env` (with the GitHub App private key, or the `.pem` if you mount one).
Keep `ENCRYPTION_KEY` with the database backups: the Slack and Telegram tokens in the database
are encrypted with it and cannot be read without it.

Run **one** `app` process with the worker (`ROLE=all` or `ROLE=worker`): Telegram long polling
allows a single poller per bot. API-only processes (`ROLE=api`) can be scaled freely; the
[Helm chart](#10-kubernetes-helm) runs it that way.

## 2. Bundled Postgres or your own

**Bundled** (`docker-compose.yml`, profile `db`) — for trying it out and small installations:

```bash
docker compose --profile db --profile app up -d
```

Backups are up to you, for example `pg_dump` from cron:

```bash
docker compose exec -T postgres pg_dump -U notify -Fc notify > notify-$(date +%F).dump
```

**Your own** (managed RDS / Cloud SQL / Supabase / Neon, or your DBA's Postgres) — recommended
for production: backups, upgrades and monitoring stay in your infrastructure. Leave the `db`
profile off and set the database URL in `.env`:

```bash
DATABASE_URL=postgres://notify:<password>@db.internal:5432/notify?sslmode=require
docker compose --profile app up -d
```

## 3. Database requirements

- **PostgreSQL 14 or newer.** Other databases are not supported.
- **A dedicated database owned by a dedicated role:**

  ```sql
  CREATE ROLE notify LOGIN PASSWORD '…';
  CREATE DATABASE notify OWNER notify;
  ```

  A server running as the database owner applies all migrations itself — the simplest setup.
  No superuser and no extensions are needed (`gen_random_uuid()` is built in). If the server's
  role must not have DDL rights, see [Migrations](#5-migrations).

- **Connections:** one process holds up to ~20 (application pool plus queue worker). Multiply by
  the number of `app` replicas.
- **TLS:** add `?sslmode=require` to `DATABASE_URL`. If the server certificate is signed by an
  internal CA, pass it: `DATABASE_SSL_CA_PATH=/run/secrets/db-ca.pem` (mount the file) or the PEM
  itself in `DATABASE_SSL_CA`. With a CA the certificate is always verified.

## 4. Connection poolers (PgBouncer, RDS Proxy, Supabase/Neon pooler)

The queue (graphile-worker) learns about new jobs through `LISTEN/NOTIFY`, which needs a real
session. A pooler in **transaction** mode does not provide one: the worker keeps running but only
sees jobs when it polls every couple of seconds, and delivery becomes noticeably slower.

Give the worker a direct address:

```bash
DATABASE_URL=postgres://notify:…@pooler.internal:6432/notify          # API — through the pooler
DATABASE_URL_DIRECT=postgres://notify:…@db.internal:5432/notify       # worker — direct
```

If `DATABASE_URL` looks like a pooler (port 6432, `pooler`/`pgbouncer` in the host name,
`pgbouncer=true`) and `DATABASE_URL_DIRECT` is not set, the server logs a warning at start.

## 5. Migrations

**By default** the server applies migrations itself at start (`MIGRATE_ON_START=true`).
Migrations only go forward and stay compatible with the previous release, so rolling the image
back by one version does not require rolling the database back.

**When a DBA applies migrations** (the server's role has no DDL rights — a common enterprise
requirement), there are two roles: the owner of the application schema (the DBA's) and the role
the server runs as.

One thing to know about the queue: graphile-worker enables row-level security on its tables, so
**only their owner** can use them. The `graphile_worker` schema therefore belongs to the server's
role. The server creates it on its first start, which needs the right to create **schemas** (not
tables in `public`).

Once, at installation:

```sql
-- owner of the database and of the application schema
CREATE ROLE notify_owner LOGIN PASSWORD '…';
CREATE DATABASE notify OWNER notify_owner;
-- the role the server runs as
CREATE ROLE notify_app LOGIN PASSWORD '…';
\c notify
REVOKE CREATE ON SCHEMA public FROM PUBLIC;           -- PG 14 allows it to everyone by default
GRANT CREATE ON DATABASE notify TO notify_app;        -- new schemas only: the queue
```

Before every release (and at installation):

1. The DBA applies the application schema migrations as the owner, skipping the queue schema:
   - `docker compose run --rm -e DATABASE_URL=postgres://notify_owner:…@db/notify app node dist/db/migrate.cli.js --app-only`;
   - or the SQL files from `migrations-vX.Y.Z.tar.gz` in the GitHub Release (`drizzle/`, in
     order). The `drizzle.__drizzle_migrations` bookkeeping is then up to you as well, so
     `migrate.cli.js` is preferred.
2. Grants the server's role access to the data (new tables arrive with migrations — repeat after
   each one):

   ```sql
   GRANT USAGE ON SCHEMA public, drizzle TO notify_app;
   GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO notify_app;
   GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO notify_app;
   GRANT SELECT ON ALL TABLES IN SCHEMA drizzle TO notify_app;   -- the start-up check reads it
   ```

   To avoid repeating it: `ALTER DEFAULT PRIVILEGES FOR ROLE notify_owner IN SCHEMA public GRANT
SELECT, INSERT, UPDATE, DELETE ON TABLES TO notify_app;`.

3. The server starts as `notify_app` with `MIGRATE_ON_START=false` and migrates the queue schema
   itself. If application migrations are missing, it refuses to start and says how many.

## 6. Start-up check

Before the application starts, the server checks the database and, on a problem, exits with
**one line** in the log instead of a stack trace:

| Check                                            | Message                                                             |
| ------------------------------------------------ | ------------------------------------------------------------------- |
| Postgres ≥ 14                                    | `PostgreSQL N is not supported`                                     |
| The queue schema belongs to another role         | `The queue schema "graphile_worker" is owned by "…"`                |
| No queue yet and the role cannot create schemas  | `Role "…" cannot create the queue schema on first start`            |
| Pending migrations with `MIGRATE_ON_START=false` | `N database migration(s) are pending and MIGRATE_ON_START=false`    |
| Pending migrations and the role lacks `CREATE`   | `N database migration(s) are pending, but role "…" cannot run them` |

DDL rights in `public` are only checked when there is something to apply: on a migrated database
a role without DDL works with `MIGRATE_ON_START=true` too. Every message includes the command to
fix it.

Logs: `docker compose logs app`.

## 7. Database environment variables

| Variable               | Default | Purpose                                                          |
| ---------------------- | ------- | ---------------------------------------------------------------- |
| `DATABASE_URL`         | —       | Main connection                                                  |
| `DATABASE_URL_DIRECT`  | —       | Direct connection for the queue worker (behind a pooler)         |
| `DATABASE_SSL_CA`      | —       | PEM of an internal CA                                            |
| `DATABASE_SSL_CA_PATH` | —       | The same, as a file path                                         |
| `MIGRATE_ON_START`     | `true`  | `false` — an operator applies migrations, the server only checks |

Upgrading: [upgrade.md](upgrade.md).

## 8. Registering the GitHub App by hand

The setup page creates the App with GitHub's manifest flow. If you cannot use it (no owner
rights for the browser session, or the App is managed by another team), register it yourself:
organization → Settings → Developer settings → GitHub Apps → New GitHub App.

- Homepage URL: `$PUBLIC_URL`.
- Callback URL: `$PUBLIC_URL/oauth/github/callback` (sign-in and `/notify link github`).
- Webhook: active, a public address of `/webhooks/github` (usually `$PUBLIC_URL/webhooks/github`,
  see [§10](#10-kubernetes-helm) for a separate host), a secret of your choice.
- Repository permissions: _Contents: read_, _Metadata: read_. Organization permission:
  _Members: read_. Events: _Push_, _Organization_.
- Where it can be installed: only this account.

The server compares the installation with this list and names what is missing: in its log at
startup and, for an admin, on the Overview and Integrations pages. After adding a permission to
an existing App, an organization owner has to accept it (GitHub emails them a request).

Then generate a private key and a client secret, install the App on the organization and fill
in `.env`:

| Variable                                           | Where                                                                    |
| -------------------------------------------------- | ------------------------------------------------------------------------ |
| `GITHUB_APP_ID`                                    | The App's page → _App ID_                                                |
| `GITHUB_WEBHOOK_SECRET`                            | The secret you set for the webhook                                       |
| `GITHUB_APP_CLIENT_ID`, `GITHUB_APP_CLIENT_SECRET` | _Client ID_ / _Generate a new client secret_                             |
| `GITHUB_APP_PRIVATE_KEY_FILE`                      | Host path of the downloaded `.pem`; compose mounts it into the container |

Instead of a file, the key can go into `GITHUB_APP_PRIVATE_KEY`, either as one line with `\n`
between its lines or as base64 of the `.pem` (`base64 < key.pem`); the setup page prints both.
Secrets managers (Vault, Kubernetes Secrets) work the same way: the server only reads these
variables at start.

## 9. Setting up without the browser

Admins do all of this in the browser: Integrations connects Slack and Telegram, Config loads
the config repo, Settings creates API keys and runs maintenance. For scripts the same actions
are an HTTP API protected by `ADMIN_TOKEN` (`openssl rand -hex 24`; `/admin/*` answers 404
while it is not set). The tenant ID is in Settings → General, or in the log when the App
installation is picked up
(`docker compose logs app | grep "Tenant "`).

```bash
H="Authorization: Bearer $ADMIN_TOKEN"

# Slack: bot token and the app-level token (connections:write) for /notify
curl -X PUT $PUBLIC_URL/admin/tenants/$TENANT_ID/slack -H "$H" -H "Content-Type: application/json" \
  -d '{"botToken":"xoxb-…","appToken":"xapp-…"}'

# Telegram (optional)
curl -X PUT $PUBLIC_URL/admin/tenants/$TENANT_ID/telegram -H "$H" -H "Content-Type: application/json" \
  -d '{"botToken":"123456:…"}'

# The active config, and loading the config repo now
curl $PUBLIC_URL/admin/tenants/$TENANT_ID/config -H "$H"
curl -X POST $PUBLIC_URL/admin/tenants/$TENANT_ID/config/reload -H "$H"

# An API key for a service; the response contains the key once
curl -X POST $PUBLIC_URL/admin/tenants/$TENANT_ID/api-keys -H "$H" -H "Content-Type: application/json" \
  -d '{"name":"ci"}'
```

The Slack App is created from [setup/slack-app-manifest.yaml](setup/slack-app-manifest.yaml)
(api.slack.com/apps → Create New App → From an app manifest).

## 10. Kubernetes (Helm)

A Helm chart is published with every release as `oci://ghcr.io/callog-dev/charts/callog`
(`--version X.Y.Z`); install, secrets, the first start and network examples are in the
[chart's README](../charts/callog/README.md). It runs the api and exactly one worker as in
[§1](#1-what-an-installation-consists-of), needs a Postgres as in
[§3](#3-database-requirements), and with `migrations.enabled=false` leaves migrations to your
DBA as in [§5](#5-migrations).

To keep the UI internal, give webhooks their own public host. `GITHUB_WEBHOOK_URL` sets that
address for an App the setup page creates; the chart's `webhookIngress` sets it for you. For an
existing App, change its Webhook URL in the App's settings on GitHub.

## 11. Places, hooks and alert sources

**Places.** `places.yaml` in the config repo gives rooms a name:

```yaml
places:
  deploys: { slack: "#deploys" }
  alerts: { slack: "#alerts" }
```

A route delivers to `place: deploys`, a sender adds `place:deploys` to `recipients`, and a
route without destinations names a `default_place` — where a notification is posted when it
reaches nobody else. Moving a place to another channel, or another messenger, is a change to
this one file. The bot posts to public Slack channels without being invited; invite it to any
private channel a place or a team uses, and add the Telegram bot to the groups behind
Telegram places.

A Slack place is a channel name or a channel ID (`slack: "C0123ABCDEF"`, from the channel's
details in Slack). A name is looked up among the channels the bot is a member of, then among
all public channels of the workspace. In a workspace with thousands of channels the second
lookup takes many requests against Slack's rate limit, so the first notification to a channel
the bot is not in can take a while: invite the bot to the channel, or use the ID.

A config repo created from the template starts with one place, `updates`, whose channel is the
placeholder `<channel ID or #name>`. A config with the placeholder does not pass validation —
`notify validate` and the server report `places.updates.slack: set a channel` — so the first
test is never posted to a channel nobody picked. Replace it with the channel ID or name.

The names are looked up when a config is loaded. A place whose channel was not found is listed
on the Config page and in Settings → Places; after fixing it in Slack (inviting the bot,
unarchiving the channel) or in the config, press **Load now** to check again.

**Hooks.** A system that sends its own webhooks cannot build Callog's request, and often cannot
hold an API key. In Settings → Hooks an admin creates a hook for one route and gets its URL,
shown once. Whatever JSON object is posted there becomes the notification's `data`; the route
says what to do with it:

```yaml
recipients: ["{{ data.commonLabels.callog_notify }}"] # people, teams and places, from the data
group: { key: "{{ data.alertname }}", window: 15m } # repeats with the same key edit one message
```

The key decides what counts as a repeat. Everything with the same key within the window
edits the first message, and an edit notifies nobody — so for alerts the key has to tell one
incident from the next. The Grafana preset below does.

A hook takes its token in either of two ways:

| The sender              | Posts to            | Token                           |
| ----------------------- | ------------------- | ------------------------------- |
| can set a header        | `/v1/hooks`         | `Authorization: Bearer <token>` |
| can only be given a URL | `/v1/hooks/<token>` | part of the URL                 |

Prefer the header: a URL is kept in the sender's settings as plain text, and proxies write
URLs to their logs. Callog itself never logs a request's path.

**Grafana Alerting.**

1. Copy [templates/presets/grafana-alerts.yaml](../templates/presets/grafana-alerts.yaml) to
   `routes/grafana-alerts.yaml` in the config repo and set its `default_place` to a place of
   yours. `notify validate` renders it on the example payload it comes with.
2. In Callog, Settings → Hooks: create a hook for the route `grafana-alerts`. Copy the token —
   the `hk_…` part at the end of the URL.
3. In Grafana, Alerting → Contact points: add a contact point of type **Webhook** with the URL
   `<Callog>/v1/hooks`, where `<Callog>` is an address Grafana can reach — not necessarily the
   one you open in the browser. In its optional settings, set the authorization header: scheme
   `Bearer`, credentials — the token.
4. Press **Test** on the contact point: the alert shows up in the default place, and on
   Callog's Deliveries page with everything that happened to it.

To notify people as well, give an alert rule the label `callog_notify`, for example
`team:sre` or `github:octocat place:oncall`. A group of alerts that keeps firing edits one
message, and the same message turns to "resolved"; when the group fires again, that is a new
message.

**Reaching Callog.** Senders call the API under `/v1/`. On Kubernetes, senders in the cluster
use the api Service, and senders outside it need the chart's `sendersIngress`; both are in the
[chart's README](../charts/callog/README.md#senders).

## 12. Linking GitHub accounts

People come from Slack, anchored by their work email. Every hour Callog links the GitHub
accounts of the org members to them: through verified domain emails (GitHub Enterprise Cloud
with a verified domain) and through commits. A commit links its author when GitHub attributed
it to the account and its email is someone's work email. At least 3 such commits in the last
90 days make the link usable for mentions; fewer, or only older commits (up to a year back),
make it a suggestion that an admin confirms in **People**. Commits are read from the
repositories the GitHub App is installed on, the default branch only.

**Members without work emails in commits.** For the rest Callog only suggests a link, when
their GitHub data points to exactly one person:

- the name on the GitHub profile or in commits matches the person's name: the same words,
  ignoring case, accents and order, or one name adding a middle name to the other;
- the login, without trailing parts such as `-acme` or `-dev` and without digits, spells the
  part of the person's work email before the `@` (`john-smith-acme`, `johnsmith42` →
  `john.smith@…`);
- a personal email the member commits with has the same part before the `@`
  (`johnsmith@gmail.com` → `john.smith@…`).

A one-word name or email (`Omar`, `omar@…`) never suggests a link on its own; it only backs up
other evidence for the same person. When a name fits several people, or several members fit one
person, nothing is suggested. **People → Suggested links** shows why each link was guessed.
Rejecting a guess is final: the next syncs do not make it again. To link that account later,
use **Link** on the person's page.

**Several email domains.** When people commit as `alice@acme.com` but their Slack email is
`alice@acme.io`, list the organization's domains in `config.yaml`:

```yaml
email_domains: [acme.io, acme.com]
```

When Callog links GitHub accounts, the listed domains are synonyms: the same name before the
`@` on any of them is one person, and such a commit or verified domain email counts as much as
the Slack email itself. Recipients such as `email:alice@acme.com` still match the exact email. List at least two domains.
Public mail providers (`gmail.com`, `outlook.com`, GitHub's `noreply` addresses, …) are
rejected: a name there belongs to a different person on each domain.
