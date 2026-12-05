# 16 — The arcanum CLI, manifests & config-driven composition (P14)

How an arcanum SITE is composed without a hand-written `main.go` — the "generic arcanum
executable" realized as a **builder** (decisions #301-#319; the grill that replaced the
original ".dll/.so plugin" idea is decision #301). Nothing is loaded at runtime: modules are
Go SOURCE, `arcanum build` generates composition code calling the ordinary public API
(`New`/`UseVersioned`/`Boot` via `Assemble`) and compiles one per-site binary. Hand-wiring
stays a first-class path forever — `examples/demo` is its standing proof.

## Vocabulary (decision #301-#304)

- **module** — a folder of Go source carrying an `arcanum-module.json` manifest. Never
  "plugin": nothing is dynamically loaded.
- **built-in module** — shipped in the arcanum tree under `arcanum/modules/` (auth, cms,
  admin, files, email, captcha, payments), versioned by the site's submodule pin.
- **site** — a consumer repo (cuetone-website): `config.json`, a `modules/` folder, the
  arcanum submodule, the committed generated files.
- **installed/used** — ONE state: named in config.json (directly or via `depends` closure)
  ⇒ compiled in ⇒ activated at boot.

## The site layout

```
<site>/
  arcanum/                 <- submodule; go.mod's `replace` points here
  config.json              <- module list (NO versions) + app/module config blocks
  modules/<name>/          <- site-local modules (manifest + Go package)
  arcanum_config_gen.go    <- generated, COMMITTED: config.json embedded verbatim
  arcanum_modules_gen.go   <- generated, COMMITTED: topo-ordered []compose.Entry
  arcanum_main_gen.go      <- generated, COMMITTED: the main package (-http/-seed)
  go.mod                   <- require arcanum (+godotenv) + replace => ./arcanum
```

A site that still has its own `package main` at the root (a transitional binary, orakel's
`backend/main.go`) builds with `arcanum build -main-dir cmd/site`: the three generated files
are written to `<site>/cmd/site/` and `go build ./cmd/site` runs from the site root, so one
go.mod serves both binaries and site modules stay under `<site>/modules/`. The directory must
be relative and inside the site; pass the same flag to `-check` (F7/FR-3, decision #342).

## config.json (decisions #303/#305)

```json
{
  "app": {
    "name": "cuetone", "environment": "${APP_ENV}",
    "db": { "path": "${DB_PATH}" },
    "public_address": "${PUBLIC_ADDRESS}", "cors_origins": ["${CORS_ORIGINS}"],
    "default_role_name": "member", "public_config": { "app_name": "cuetone" },
    "scheduler_enabled": "${SCHEDULER_ENABLED}",
    "server": { "redact_path_prefixes": ["/api/qr/"], "security_headers": { "dev_mode": "auto" } }
  },
  "modules": {
    "auth":  { "cookie_name": "cuetone-session" },
    "email": { "sender": { "driver": "auto", "password": "${SMTP_PASSWORD}" } }
  }
}
```

- Module names carry **no versions** — the checked-out tree is the version (Odoo model,
  decision #303). The manifest version exists for migrations (doc 03) and compatibility.
- `${VAR}` placeholders must be the ENTIRE string value (`$${` escapes a literal `${`). The default
  form `${VAR:-default}` is accepted in the app section (F7) and, since F9/FR-18 (decision #350),
  in module blocks for non-secret keys: the default applies when VAR is unset or empty and is
  typed by the key's schema; a secret key refuses it.
  Placeholders survive INTO the generated file and the binary and resolve from the environment at
  boot — which is the mechanism behind the secrets rule: a manifest key marked
  `secret: true` REFUSES a literal value at build time, so committed files never carry
  secret material (decision #305/#311).
- Typing is **schema-driven**: the manifest's declared type — never the env value's
  spelling — decides whether `"false"` becomes a bool. Unset optional variables omit the
  key (Go zero value / manifest default applies); unset required ones refuse the boot.
- The app section is framework-owned (`internal/sitecfg`, strict decode — unknown keys
  refuse). Module blocks are validated against each module's own manifest schema, at build
  time (structure) and again at boot (with env).
- Since F2 (decision #329) the app section also carries `scheduler_enabled` and a `server`
  block (`redact_path_prefixes`, `redact_query_params` — additive to the default denylist —,
  `origin_exempt_paths`, `trusted_proxies`, `client_ip_header`, `security_headers{dev_mode, hsts_*, content_security_policy, csp_report_only}`). `scheduler_enabled`/`dev_mode` are *switches*: a JSON bool or a string
  (`"${VAR}"`, `"true"`/`"false"`, and `"auto"` for `dev_mode` = HSTS off outside production).
  All optional; absent = the pre-F2 configuration. Full table: docs/01-config.md.
- The authorization keys (F12–F16), all opt-in and absent from cuetone's config: app
  `retain_undeclared_columns`, `db.canonical_time`, `orm.unbound_principal` (`deny` default,
  `warn`), `require_policies` + `policy_exempt` (F16); module `auth.portal{…}`, `auth.grants{enabled}`
  and `admin.gate` (`admin` default, `internal`). A new site should write
  `"orm": {"unbound_principal": "deny"}, "require_policies": true` into its app section from the
  start; an existing site follows the staged migration note in docs/01-config.md (decision #413).
  A bad switch value refuses at `arcanum build -check` (sitecfg `Validate`); a bad `admin.gate` value
  refuses at boot (`admin.Init`).

## arcanum-module.json (decision #304)

```json
{
  "name": "demo_request", "version": "0.1.0", "kind": "module",
  "category": "site", "author": "...", "description": "...",
  "depends": ["captcha", "email"],
  "config": {
    "notify_email": { "type": "string", "default": "hello@cuetone.app" }
  },
  "generate": { "models_dir": "models" }
}
```

- `kind` is a CLOSED vocabulary v1 ships only `"module"`; `"theme"` and `"driver"` are
  reserved. `category`/`tags` are informational.
- `depends` is load-bearing: the resolver pulls dependencies in transitively, activation
  order is the dependency order, and `compose.Context.Module(name)` is GATED to direct
  entries — reaching for a module you did not declare is an error (decision #307).
- `config` is a recursive schema: `type` ∈ {string,bool,switch,int,float,[]string,object},
  `required`/`secret`/`default`/`enum`/`doc`, nested `properties` for objects. An object
  with no `properties` is a documented passthrough.
  A `switch` (F7, decision #339) is a bool with a third `"auto"` state: it accepts a JSON
  bool, a ParseBool spelling, `"auto"` or a placeholder resolving to one, and decodes into a
  Go `string` holding `"true"`/`"false"`/`"auto"` (`""` when absent); it cannot be `secret`.
- `frontend` is RESERVED (backend-only v1, decision #304): must be a JSON object if
  present, otherwise ignored. `generate.models_dir` opts into registry codegen during
  `arcanum build`.
- A module without an exported `Setup` (arcanum/modules/payments — its `Callbacks` are app
  functions, decision #315b) is **hand-wire-only**: composing it fails the build with a
  named finding.
- `commands` (decision #326) declares the subcommands the module contributes to the site
  binary: `[{ "name": "createsuperuser", "usage": "...", "no_db": false }]`. Names are
  `[a-z][a-z0-9-]*`, not `help`/`serve`/`seed`, unique within the manifest; `usage` is
  required. The Go side must implement `command.Provider` with exactly these names and
  `NoDB` flags — see "The site binary's commands" below.

## The module contract (contract v2, decision #307)

A composable module exports exactly:

```go
func Setup(ctx *compose.Context) (module.Module, error)
```

`Context` provides: `DecodeConfig(&cfg)` (strict — the struct convention is a type named
`setupConfig`, AST-checked against the manifest schema in both directions by
`internal/modvet`); `Module(name)` (declared depends only, already constructed);
`Actions()`/`Erasure()`/`Changes()` (the app's ONE `actions.Set`, ONE `erasure.Registry` and
ONE `changes.Bus`, framework-owned; `Changes()` is how a module subscribes to committed writes,
docs/18-change-events.md); `App()` (`Name`/`Environment`/`PublicAddress`); `Logger()`.

New optional interfaces beside `Initializer`/`AuthProvider`/`Seeder`/`ViewsConsumer`
(decision #308): **`BodyLimiter`** (Boot merges per-path body limits itself — app override
wins, two modules conflicting is a boot error) and **`PostBooter`** (Boot step 7, after
migrations and mounting; may touch the database — erasure registration's home).

Interface-valued config resolves through **closed per-package driver vocabularies**
(decision #310): `files.store.driver: "local"`; `email.sender.driver: "auto"|"smtp"|"mock"`
(`auto` = SMTP when host set, mock otherwise — a mock fallback runs the mailer in
development mode). A custom `Storer`/`Sender`/`cms.HTMLPolicy` is hand-wired.

## Commands

```
arcanum build  [-C dir] [-o out] [-check] [-self-check]
arcanum vet    [-C dir]
arcanum module list [-C dir]
arcanum gen    <flags>            # the absorbed arcanum-gen (models/struct/fixtures)
arcanum new    [--module-path ...] [--arcanum path] <dir>
```

`build`: load site (arcanum tree via go.mod's `replace` — NEVER go.work, so dev and Docker
behave identically) → resolve closure + topological order (cross-path name collision =
error, decision #302) → validate every config block against its manifest schema → AST vet
(`internal/modvet`) → registry codegen for `generate`-declaring modules → emit the three
files → `go build`. `-check` regenerates everything to memory and refuses on drift — the CI
freshness gate; run it in the image builder stage (cuetone-website's Dockerfile is the
worked example: `GOWORK=off go run github.com/vanwaaijproductions/arcanum/cmd/arcanum build -C . -check` — module path, not `./arcanum/...`, because a directory path outside the main
module only resolves in workspace mode).

`new` scaffolds a site (go.mod + config.json + a `<site>_site` module + .env hygiene); it
requires a reachable arcanum tree because the go version, godotenv pin and go.sum derive
from it (decision #318). The Next.js starter stays the copy-paste `frontend/starter/` pack.
Flags come BEFORE `<dir>` (Go's `flag` stops at the first positional). The default flow
— `git init && git submodule add <url> arcanum` inside `<dir>`, then `arcanum new <dir>`
— is accepted: `<dir>` may already hold `arcanum/`, `.git` and `.gitmodules`. The
scaffold's go.mod lists arcanum's own requirements as `// indirect` so it builds without
`-mod=mod` or a network-backed `go mod tidy` (decision #326, D1-D3).

`module list` prints the module table, then the site binary's command table (COMMAND,
MODULE, DB, USAGE) from the manifests alone. `vet`/`build` refuse a command name declared
by two contributors, naming both.

## The site binary's commands (decision #326)

The generated `arcanum_main_gen.go` is a fixed template; the site-specific part — each
module's manifest, including its declared commands — is embedded in
`arcanum_modules_gen.go`. The binary's command line:

```
./site                      boot self-check (opens + migrates DB_PATH), exit
./site -seed                boot, run every Seeder, exit
./site -http :8080          boot and serve
./site --help | help        flags + every command (name, usage, contributing module)
./site <command> [args...]  run a module- or framework-contributed command
```

Dispatch order (`internal/emit`):

1. `os.Args[1]` is matched against `arcanum.DeclaredCommands(entries)` — the embedded
   manifests plus the framework built-ins — BEFORE `.env`, config or the database. So
   `--help` works with no environment, and an unknown positional (`./site createsuperuserr`) prints the usage and exits **2 without creating or migrating
   `DB_PATH`** (it used to boot and migrate — defect D4). `-http`/`-seed` together with a
   command are refused (exit 2).
2. A known command: `.env` → `LoadSiteConfig` → `arcanum.Compose` (every module's Setup,
   no database). A `no_db` command runs now, with `Env.Session == nil` — no database file
   is opened or created. NOTE: config is still loaded, so `DB_PATH`/`APP_ENV` must be set
   even for a NoDB command (Setup needs the module config blocks).
   Before either, a command's optional `Precheck(env)` runs (F7/FR-8, decision #340): after
   Setup, BEFORE the database is opened, with `Env.Session == nil` and `Env.Environment` set
   to the resolved `app.environment`. An error refuses the command like a failing `Run`
   (exit 1) and `DB_PATH` is not created or migrated — the place for "never in production".
   **Precedence (F9/FR-19, decision #351):** the first refusal wins, in this order — an
   undeclared command name (exit 2, before config is read); an app-section config error; any
   module's config resolution or `Setup` error from `Compose` (e.g. captcha refusing production
   without `TURNSTILE_SECRET`); the `Precheck`; opening/migrating the database (non-NoDB); `Run`.
   `Precheck` cannot move ahead of `Compose`: it is a func on a command a module's `Setup`
   provides. None of the refusals before the database step opens, creates or migrates
   `DB_PATH`. A site that wants its Precheck's message to win in an environment must make every
   module compose there. Pinned on a real binary by `TestBuild_F9OptIns`.
3. Any other command: `arcanum.AssembleComposed` (open + migrate + Boot), `orm.Init`, then
   `Run` with `Env.Session = app.ORM()`.
4. A command error prints `FAIL: <command>: <error>` (one line, no stack) and exits 1.

Names: `[a-z][a-z0-9-]*`, unique across the whole site. `help` is a built-in; `serve` and
`seed` are reserved (today they are the `-http`/`-seed` flags; a positional alias may be
added later). Built-in commands (`command.Builtins()`, contributor `(arcanum)`):

| Command | What it does |
|---|---|
| `recompute [--model id] [--field GoField] [--batch-size n]` | `(*orm.Session).Recompute` over the booted app — the backfill after adding a stored compute or changing its logic (docs/07-computes.md). Idempotent. |

### Adding a command to a site (worked example: orakel's `createsuperuser`)

A command is contributed by a module — usually the site's own `<site>_site` module. Two
halves, which must agree (vet checks the Go method and literal names; `Compose` checks the
full set, names and `no_db`, at boot):

`modules/orakel_site/arcanum-module.json`:

```json
{
  "name": "orakel_site", "version": "0.1.0", "kind": "module", "depends": ["auth"],
  "commands": [
    { "name": "createsuperuser", "usage": "create the first administrator (--email; password from ORAKEL_ADMIN_PASSWORD)" },
    { "name": "renderemail", "usage": "render an email template to stdout", "no_db": true }
  ]
}
```

`modules/orakel_site/commands.go`:

```go
// Commands implements command.Provider.
func (m *Module) Commands() []command.Command {
    return []command.Command{
        {
            Name:  "createsuperuser",
            Usage: "create the first administrator (--email; password from ORAKEL_ADMIN_PASSWORD)",
            Run: func(env command.Env) error {
                fs := flag.NewFlagSet("createsuperuser", flag.ContinueOnError)
                fs.SetOutput(env.Stderr)
                email := fs.String("email", "", "administrator e-mail (required)")
                if err := fs.Parse(env.Args); err != nil {
                    return err
                }
                if *email == "" {
                    return errors.New("--email is required")
                }
                // env.Session is the booted, migrated app's ORM session;
                // auth.EnsureAdmin is idempotent on the e-mail.
                res, err := auth.EnsureAdmin(env.Session, auth.Admin{
                    Email: *email, PasswordEnv: "ORAKEL_ADMIN_PASSWORD",
                })
                if err != nil {
                    return err
                }
                fmt.Fprintf(env.Stdout, "createsuperuser: created=%v\n", res.UserCreated)
                return nil
            },
        },
        {
            Name: "renderemail", Usage: "render an email template to stdout", NoDB: true,
            Run: func(env command.Env) error { /* m.renderer captured in Setup */ return nil },
        },
    }
}
```

Then `arcanum build` (regenerates nothing site-specific beyond the embedded manifest) and:

```
$ ./orakel --help
...
Commands:
  help               print this help
  createsuperuser    create the first administrator (...) [orakel_site]
  recompute          backfill stored computes [--model id] [--field GoField] [--batch-size n] [(arcanum)]
  renderemail        render an email template to stdout [orakel_site, no database]
$ ./orakel createsuperuser --email admin@orakel.test
```

What `command.Env` carries, and why so little: `Context` (cancelled on SIGINT/SIGTERM),
`Session` (nil for `no_db`), `Args` (after the command name; parse them yourself),
`Stdout`/`Stderr`, `Logger`. A command needing its module's config, a dependency module or
a mailer captures it in Setup — the one place a module is handed those — and closes over
it. The worked, tested fixture is `cmd/arcanum/testdata/site/modules/sitecmd`.

Hand-wired apps (`New`/`Use`/`Boot`) do not get a command line for free; they can use
`arcanum.Compose`/`AssembleComposed` and `command.Registry` themselves, or keep their own
`main`.

## Upgrades (decisions #306/#313)

Deploy = new tree (submodule pin and/or module source) → `arcanum build` → new binary →
swap. Migrations are semver-keyed per module namespace (doc 03): pending = steps between
the ledger-recorded version and the manifest version, forward-only, refuse-on-downgrade.
Availability during the swap comes from the frontend: `@arcanum/frontend`'s
`publicCacheInit` (60s stale-while-revalidate) + catch-to-fallback on public fetches keeps
the public site rendering through the seconds-long backend restart; admin/forms briefly
error, by design. No maintenance mode, no two-process SQLite coordination.

A failed boot (a refusing migration step) leaves earlier steps applied unless the site sets
`app.atomic_migrations` (F7, decision #335): then the legacy-ledger conversion and every
namespace's steps run in ONE transaction and a failure leaves the file unchanged. Without it,
the rollback is a file backup taken before the deploy. A database still on the pre-semver
INTEGER ledger that holds data refuses to boot until `app.acknowledge_ledger_conversion` is
set (risk R9) — the conversion is one-way.

Removing a module from config.json stops compiling it in; its tables, rows and ledger row
stay untouched forever (v1 — purge tooling is a v2 candidate, decision #313).

## Where things live

| Piece | Path |
|---|---|
| Contract (Manifest/Context/ResolveConfig) | `compose/` |
| Erasure seam | `erasure/` (email keeps aliases) |
| Assembly (`Assemble` = `Compose` + `AssembleComposed`, `DeclaredCommands`, `LoadSiteConfig`, `UseVersioned`) | `core/` (re-exported by the root alias file) |
| Command contract (`Command`/`Env`/`Provider`/`Registry`, built-ins) | `core/command` (decision #326) |
| Site config parsing | `internal/sitecfg` |
| Resolution (search paths, closure, toposort) | `internal/resolve` |
| Generated-file rendering | `internal/emit` |
| AST vet | `internal/modvet` |
| Code generator (absorbed arcanum-gen) | `internal/codegen` (+ deprecated shim `cmd/arcanum-gen`) |
| The CLI | `cmd/arcanum` (fixture site: `cmd/arcanum/testdata/site`; command fixture: its `modules/sitecmd`) |
