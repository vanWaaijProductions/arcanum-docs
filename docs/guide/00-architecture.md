# 00 — Architecture

Arcanum is the standalone framework extracted from the orakel-theater backend. This doc set is the
complete reference for the migration: everything the old code did is captured here, so the orakel
source never needs to be consulted again.

## Package map

```
arcanum/
  arcanum.go               the public root: a pure alias file over core/ — consumers import the bare
                           module path and read arcanum.New/arcanum.Assemble; nothing lives here
  core/                    the kernel: the runtime (package core — app/boot/use/serve/routes/assemble,
                           formerly the repo root) plus every framework package it is built from:
    config/            leaf — env-based config loading (caarlos0/env/v11 + godotenv)
    registry/          leaf — model metadata types, tag grammar parser, runtime builder, test override
    models/            near-leaf — framework-owned base models (User/Role/Session/File/LoginFailure) + injected file store
    database/          leaf — libsql connection, pragmas, transactions, migrations, scan primitives, errors
    database/dbtest/   test-only — shared in-memory DB opener for tests outside `database` itself
    orm/               top  — CRUD, query building, filters, preload, serializer, cascade, computes
    orm/filter/        leaf — filter DSL (SQL text building + in-memory evaluation; no db import)
    views/             mid  — resource/view config types, builder DSL, Set, mass-assignment/filter policy
    middlewares/       mid  — Echo middlewares: Origin allowlist (CSRF layer 2), security headers,
                              per-IP rate limiting, the RequireAuth/RequireRole/RequireAdmin gates
    server/            top  — echo.Echo + the load-bearing middleware chain, health/public-config, mountable registrars
    module/            leaf — the Module contract (Name/Models/Tables/Views/Routes/Jobs/Messages/
                              Migrations/PublicConfig), RouteSpec + AuthMode, Job, Messages
    compose/           leaf — contract v2 (P14): Manifest, SetupFunc, Entry, Context
    erasure/           leaf — the GDPR erasure registry (extracted from email in P14)
    changes/           leaf — the change bus: Change/Batch notes of rows a committed transaction wrote,
                              one queue and goroutine per subscriber, drop-and-count on overflow (stdlib only)
    scheduler/         mid  — cron job runner
    workflows/         leaf — workflow/action wire types
  modules/                 every composable module (one folder = one module = one manifest):
    auth/              top  — session mint/validate/revoke, login lockout, the four Echo handlers,
                              cookie config, first-administrator seeding (EnsureAdmin — the former
                              seed package), and the always-on module.Module wrapper over the base
                              models (the former core module; ledger namespace "auth")
    admin/             top  — the generic admin CRUD module: List/Get/Create/Update/Delete/Reorder +
                              the action dispatcher + the resource-config payload, over whatever resource
                              configs an app's OTHER modules declared (P7)
    admin/actions/     leaf — the executable half of the action double gate: an app's row-action handlers
                              and the create/update/delete hooks (imports echo only)
    files/             top  — the uploads module: an Admin-gated upload (decode → crop → re-encode →
                              store → File row) and a serve route with the hardcoded Content-Type,
                              nosniff, immutable Cache-Control and RFC 2231 Content-Disposition (P7)
    cms/               top  — the generalized page-builder module (P9)
    email/             top  — SMTP sender (CRLF/NUL sanitisation, RFC 2047 encoding), the Email model
                              (open Type), Mailer (send/retry/resend folded into one backoff-and-
                              allowlist path), Renderer (overlay-able templates), GDPR retention/
                              erasure, and Module (the module.Module wrapper, incl. the optional
                              mailing-list sub-feature — decision #21) (P8)
    captcha/           top  — the Turnstile-style captcha verifier module
    payments/          top  — PaymentProvider interface + the Mollie driver (no DefaultClient
                              global), SDK-free domain types, the generic webhook plumbing
                              (verification, HTTP-status policy, Callbacks{Resolve,Apply}), and
                              Module (the SimulatePayment dev affordance, R4's ExemptPaths note) (P8)
  utils/                   dependency-light helper packages:
    crypto/            leaf — password hashing + random tokens
    qr/                leaf — QR/EAN rendering
    validation/        leaf — email/string validation helpers
  cmd/arcanum/             the CLI: build/vet/new/module list/gen (P14)
  internal/                CLI/build internals: codegen (the arcanum-gen absorption), sitecfg,
                           resolve, emit, modvet; internal/strcase — the one CamelCase→snake_case
                           implementation, shared by registry and orm/filter
  frontend/                the npm surface, one folder, three children:
    package/                 @arcanum/frontend, the npm library (file:-consumed)
    starter/                 the copy-paste Next.js template for a new app
    smoke/                   the in-repo CI proof that a real app can consume package/ (P10 S4)
  docs/                    this documentation
```

## Dependency rules (hard)

```
config    → (nothing internal)
registry  → internal/strcase only
filter    → internal/strcase only
database  → (nothing internal)          ← knows NOTHING about models/registry
models    → registry only               ← never orm/database/config; AfterDelete is satisfied structurally
orm       → registry, database, filter
views     → registry, filter, workflows, models  ← models only for ValidateSet's framework-owned-model
                                                    guard (docs/10-views.md); registry never imports views
middlewares → models + echo          ← no orm, no config, no auth: models only for the ONE admin
                                        predicate the role gates ask (R6); identity arrives as a
                                        UserResolver func, which is what keeps auth's import one-way
auth      → models, orm, database, filter, registry, crypto, middlewares, server + echo
                                     ← the last two only for auth.Routes (below); server never imports auth
seed      → models, orm, filter, registry, crypto      ← no echo: seeding is CLI/boot-time, not a request
server    → middlewares, orm + echo         ← orm only for Deps.ORM's type; server never reads or writes
                                               through it itself, and it does not import auth (see below)
module    → registry, views, scheduler, database, models + echo   ← never the root arcanum package
                                               (G-17): every module-implementing package (core, and
                                               every future addon) imports module only, never <root>
core      → auth, seed, models, middlewares, module, registry, views + echo   ← never <root>; two-phase
                                               construction (New then Init) because auth.New needs base
                                               models already registered by TYPE (G-16), which is only
                                               true once <root>'s Boot has run its first step
admin     → module, views, orm, filter, registry, database, admin/actions + echo   ← never <root>,
                                               never auth: the admin gate arrives as
                                               module.RouteSpec.Auth, which only <root>'s Boot turns
                                               into middleware (G-4), and the ORM session + the merged
                                               views.Set arrive through the Initializer/ViewsConsumer
                                               optional interfaces. HandleUserSensitiveFieldChange is
                                               reached the same way — through an app-supplied hook, not
                                               an import of auth
admin/actions → echo only            ← an app's action and hook files must be cheap to write; every
                                               dependency a handler needs is captured by the closure the
                                               app builds it from
files     → module, models, orm, filter, registry + echo   ← never <root>, never auth, never admin:
                                               the upload gate arrives as module.RouteSpec.Auth and the
                                               serve gate as files.Options.ServeAuth, both turned into
                                               middleware only by <root>'s Boot (G-4). models is the one
                                               unusual entry — files.Storer EXTENDS models.FileStore so
                                               ONE value serves both the model's URL/AfterDelete and the
                                               handlers' Save/Open (decision #148)
email     → module, registry, orm, orm/filter, crypto, middlewares, validation + echo   ← two-phase
                                               construction (New then Init) mirroring core's own
                                               shape; middlewares is the mailing list's own
                                               RateLimitPerIP on subscribe; no config import —
                                               Config/ModuleConfig are this package's own plain
                                               structs, matching every other module leaf's "take
                                               your own Config, never config.Base" rule
payments  → module, orm + echo               ← never <root>, never auth, never models: Init's
                                               *orm.Session parameter is unused (nothing here touches
                                               the database directly — every state change flows
                                               through the app-supplied Callbacks.Apply instead); the
                                               Mollie SDK is imported ONLY by mollie.go, never by any
                                               other file in the package
<root>    → module, registry, orm, database, views, scheduler, server, middlewares, models + every
                                               activated module package (core, admin, files, email and
                                               payments today) — the ONE package allowed to
                                               import both module and its implementations; enforced by
                                               module/dependency_test.go (module's own ceiling) and
                                               <root>'s TestNoFrameworkPackageImportsRootArcanum (nothing
                                               else may import <root> back)
app       → all of the above + its own models + generated registry data
```

`auth` is the first package to import Echo (decision #9) and the first to sit on top of both
`models` and `orm`. It reads no configuration global: everything the ported original hardcoded or
took from `config.AppConfig` is a field on `auth.Config`, and the `*orm.Session` is injected, so
nothing in the package touches `orm.Default()` (the property P6's module system requires of every
framework package — and now enforces, repo-wide, via a Go test: `TestNoFrameworkOrModulePackageCallsOrmDefault`).

`module` and the root `arcanum` package (P6, docs/09-modules.md) split "declares the contract" from "activates it" for
exactly the reason the table above states: if the root package declared `Module` itself, every
package implementing it (`modules/auth`, and every other module under `modules/`) would have to
import the root package to reference the interface — and the root package imports all of THEM to
activate them. `module` therefore knows nothing about the root package, `orm`, or `middlewares`
(`AuthMode` is a declarative enum; turning it into a real `echo.MiddlewareFunc` happens in exactly
one place, the root package's `boot.go`), and the root package is the single place both halves meet.

First-administrator seeding (`EnsureAdmin`) lives in `modules/auth` but stays a plain library
function beside the handlers rather than a method on `Auth`: creating the first administrator is
boot- and CLI-time work with no request and no cookie, so it must not require constructing an
`auth.Auth` — which needs a cookie name it has no use for. It injects its `*orm.Session` for the
same reason the handlers do. (It was a standalone `seed` package until the repo reorganization
folded it into the auth module.)

`views` (docs/10-views.md) owns resource/view config: types + builder DSL + `Set` + the
mass-assignment/filter security-policy functions, ported from orakel's `backend/resources/`
(decision #10). It sits below `modules/auth` in the dependency graph — no echo, no orm, no HTTP — but
above `registry`/`orm/filter`/`workflows`, and it also imports `models` for one specific reason:
`ValidateSet`'s boot-time check refuses `PublicRead`/Create/Edit exposure on arcanum's own
framework-owned base models (`User`/`Role`/`Session`/`File`), detected by comparing a resource's
registered Go type against those — never by identifier string, since an app is free to rename the
identifier a model is registered under. `registry` never imports `views` (the reverse would be the
layering violation orakel's own `ModelInfo.ResourceConfig *resources.ResourceConfig` embedding was —
see the table below).

`middlewares` (P5) holds the Echo middlewares that are the framework's business rather than any one
app's: `OriginAllowlist` (layer 2 of the three-layer, tokenless CSRF defence — see R3) and
`SecurityHeaders`, ported from orakel's `backend/middleware/origin_check.go` and the misfiled
`backend/cmd/security_headers.go`; `RateLimitPerIP(perMinute, burst)`, the one replacement for the
five near-identical per-IP limiters scattered across orakel's route packages (its store is
in-memory and PER PROCESS — R28, documented on the package); and `RequireAuth`/`RequireRole`/
`RequireAdmin`, the one replacement for three admin-gate copies over two different predicates (R6).
The ceiling rose from "echo only" to `models` exactly as foreseen, and no further: the gates need
`models.Role` because `Role.AdminAccess` is THE admin predicate and a gate that took the answer
from each app is how the original ended up with two of them. Identity itself arrives as a
`UserResolver func(echo.Context) *models.User` — `(*auth.Auth).CurrentUser` fits it exactly — so
`auth` imports `middlewares` and never the reverse. Both middleware configs are plain structs whose
ZERO VALUE is the safe one — an unconfigured `OriginConfig` rejects every browser-originated mutation, an
unconfigured `SecurityConfig` emits the ported production header set — and each carries a
`Validate() error` that P5's `server.New` calls at boot, because an `echo.MiddlewareFunc`
constructor has nowhere to return an error to.

`server` (P5, second step) is arcanum's HTTP entry point: `server.New(Config, ...Option)` builds an
`*echo.Echo` carrying the load-bearing middleware chain — request logger → Recover → BodyLimit →
`middlewares.SecurityHeaders` → CORS → `middlewares.OriginAllowlist`, ported from
`backend/cmd/serve.go:47-152` with the order preserved exactly (`server/doc.go` explains why each
transition matters) — plus `GET /api/health` and `GET /api/config` (an open `map[string]any` fed by
`AddPublicConfig` options, replacing `routes/routes.go`'s one hardcoded `TurnstileSiteKey` field).
`BodyLimits{Default, PerPath}` replaces the ported original's `/api/file/upload` `Skipper`, and
removes the class of bug behind it (`serve.go:79-89`'s documented production incident), not just
the one hardcoded path. Routes beyond the two built-ins are mounted through `Registrar` —
`Mount(g *echo.Group, deps Deps)` — which replaces `routes/routes.go`'s flat, hardcoded
`InitRoutes` list of eleven package imports; `Deps{ORM *orm.Session, Logger *slog.Logger}` is sized
to exactly what `arcanum/modules/auth.New` needs, on purpose (master plan P5: "keep it minimal") — and is
what a registrar's own handlers query through (`examples/demo`'s admin route counts accounts with
it). `server` does not import `auth`: mounting the four auth handlers is `auth.Routes(RouteConfig) (server.Registrar, error)`, which lives in `auth` because an implementation of an interface must
name the parameter types the interface declares, so the import runs auth → server and must stay
one-way. `server` imports `orm` only for `Deps.ORM`'s type; nothing in the package issues a query,
and per-route policy (rate limits, role gates) is middleware a `Registrar` applies, never part of
the chain every request pays for.
`server.New` returns `(*Server, error)`: `middlewares.OriginConfig.Validate` and
`SecurityConfig.Validate` both exist because their own constructors have nowhere to return an error
to, and `server.New` is the caller their doc comments always named.

`admin`, `admin/actions` and `files` (P7, **docs/12-admin.md**) are the framework's generic CRUD
surface and its uploads module — both `module.Module`s in P6's sense, both contributing routes and no
models. `admin` is where a `views.ResourceConfig` stops being presentation metadata and becomes access
control: which resources exist at all (H3), which fields a body may write (R1, decision #16's
deny-by-default), which fields a filter or an ORDER BY may name (H12, R2), and which resources an
unauthenticated caller may read (`PublicRead`, served from a separate route pair statically wired to
`orm.ScopePublic` — G-3). `admin/actions` is deliberately a leaf importing echo only: it holds the app's
handlers and hooks, so the double gate's executable half cannot pull the admin package into an app's
own action file. `files` owns the upload/serve pair and nothing else — deleting an upload is
`admin`'s generic DELETE plus `models.File.AfterDelete` — and shares ONE store value with `models.File`
(`files.Storer` extends `models.FileStore`), verified at boot.

`compose`, `erasure`, the root package's `Assemble` and the `cmd/arcanum` CLI (P14,
**docs/16-cli.md**) are the config-driven composition layer: manifests, config.json, the
generated per-site main, and semver-keyed module migrations.

`changes` (**docs/18-change-events.md**) is the "a row was written" bus. The ORM notes each row it
writes, publishes one batch per committed transaction, and a module subscribes in `Setup` through
`compose.Context.Changes()`; `App.Close` drains it before the database closes.

`email`, `payments` and `captcha` (P8, **docs/13-addons.md**) are the framework's optional service
addons — three more `module.Module`s, none required, none importing another (an app wires the
three together itself, e.g. `captcha`'s `Middleware()` into `email`'s `MailingListConfig. CaptchaGate`). Each repeats the same R5/G-7 shape decision #161 established for `email.NewMailer`:
a constructor that refuses to build at all — `email.NewMailer`, `payments.NewMollieProvider`/
`ModuleConfig.validate`, `captcha.NewVerifier` — rather than building something that silently
misbehaves once security-relevant configuration was left unset. `captcha` is the one addon
importing `echo` directly for `Middleware()` (an `echo.MiddlewareFunc`, consumed by another
module's route the same way `middlewares.RateLimitPerIP` already is) and the one deliberate
exception to every other P8 package's "no shared mutable process state" rule: `VerifyURL` stays a
package-level `var` (the httptest seam the master plan named), because it is not app-specific data
two `arcanum.App` instances could disagree about.

`internal/strcase` is a zero-dependency micro-leaf (stdlib `strings` only): `registry` and
`orm/filter` both depend on it so there is exactly one CamelCase→snake_case algorithm instead of two
that can silently diverge (Group 0 — they had). This does not reopen the layering the rest of this
table protects: `internal/strcase` imports nothing in the module, so it cannot carry `orm`/`database`
knowledge back down into either leaf.

Violations that existed in orakel and are fixed here:

| Orakel violation | Arcanum fix |
|---|---|
| `database` imported `resources` (default sort via `resources.IndexSortBy`) | `ModelInfo.DefaultSort []string` in registry; consumed by `orm` |
| `database` imported `models` and `orm/registry` | auto-migrate consumes neutral `database.TableSpec`; `orm.TableSpecs(reg)` converts |
| `ModelInfo.ResourceConfig *resources.ResourceConfig` embedded in metadata | removed from the registry; view **types + builder DSL** live in `arcanum/core/views`, which `registry` never imports (`views` may import `registry`, not the reverse) — apps keep their `*_resource.go` **instances** and the identifier→config map (decision #10, `00-DECISIONS.md`) |
| Two write APIs (`database.InsertItem*` and `crud.CreateBase`) + two `DB` globals | single write path through `orm.Session` |
| Dual structs: hand-written model + generated `XxxModel` + `ToModel`/`ToOriginal` | **deleted concept** — one struct; scan + JSON via registry metadata |
| `log.Fatal` inside library code (`crud_generics` unknown model, config validation, migration errors) | everything returns errors |

## Migration map (orakel file → arcanum home)

| Orakel (backend/) | Arcanum |
|---|---|
| `config/config.go` | `core/config/` (framework fields) + app extension struct (orakel-specific fields) |
| `database/database.go` (connection, DSN) | `core/database/database.go`, `core/database/dsn.go`, `core/database/connector.go` |
| `database/database.go` (auto-migrate diffing) | `core/database/automigrate.go` on `TableSpec` |
| `database/migrations.go` (versioned runner) | `core/database/migrate.go` (`Migrator`); orakel keeps its v0001–v0005 files and passes them in |
| `database/transaction.go` | `core/database/transaction.go` |
| `database/errors.go` | `core/database/errors.go` |
| `database/query.go` (scan primitives) | `core/database/scan.go` (`NullableScanner`, `AssignScanned`) |
| `database/query.go` (query building, scanRows) | `core/orm/query.go`, `core/orm/scan.go` |
| `database/mutations.go` | `core/orm/mutations.go` |
| `database/validation.go` | `core/orm/validate.go` |
| `database/conversion.go` (`ToModel`/`ToOriginal`) | **deleted** — no dual structs |
| `database/preload.go`, `preload_cache.go` | `core/orm/preload.go`, `core/orm/preload_cache.go` |
| `orm/filter/filter.go` | `core/orm/filter/filter.go` (near-verbatim) |
| `orm/registry/generated.go` (types) | `core/registry/registry.go` (restructured, see 05) |
| `orm/registry/override.go` (`SetTestOverride`) | folded into `core/registry/registry.go` — no separate file. Semantics changed: a miss against the override map fails rather than falling through to the real registry (decision #28, `00-DECISIONS.md`) |
| `orm/registry/compute.go` | `core/orm/compute.go` (phase 1 as-is; redesign in 07) |
| `orm/crud/crud.go`, `crud_generics.go`, `crud_reflect.go` | `core/orm/crud.go` (generics) + `orm.Session` methods |
| `orm/crud/children.go` | `core/orm/children.go` |
| `orm/crud/cascade.go` | `core/orm/cascade.go` |
| `orm/request.go` (`ApplyUpdate`) | `core/orm/request.go` |
| `orm/response.go` (`ToResponse`) | `core/orm/response.go` |
| `orm/codegen/` | `internal/codegen` (`arcanum gen`) (P2, see 08); dual-model output dropped |
| `models/models.go` hand registry map | app-side `[]registry.Registration` var (see 08); feeds codegen |
| `models/generated.go` | **deleted** — no generated twin structs |
| `models/user.go` (`User`, `Session`), `models/permission.go` (`Role` half) | `core/models/user.go`, `core/models/role.go` — framework-owned (see 04). `Permission` itself is **not ported** (decision #11) |
| `models/file.go` | `core/models/file.go` + `core/models/filestore.go` — the config global inside `ComputeURL` becomes an injected `FileStore` |
| `routes/auth/sessions.go`'s `CREATE TABLE IF NOT EXISTS login_failure` | `core/models/login_failure.go` — a real registered model, migrated like every other table (R24) |
| `routes/auth/auth.go`, `sessions.go` (handlers, session mint/revoke, lockout, cookies) | `modules/auth/` — every hardcoded policy becomes `auth.Config`; the raw session INSERT/UPDATE become `core/orm` writes; `InitRoutes` becomes `auth.Routes(RouteConfig) (server.Registrar, error)` and `AuthRateLimiter` becomes a call to `middlewares.RateLimitPerIP(5, 5)` inside it |
| `models/user.go`'s `RegisterRequest`/`LoginRequest`/`LoginResponse` | `modules/auth/types.go` — same JSON shapes; `LoginResponse.User` is the registry-serialized user (docs/11 §8) |
| `cmd/adminseed.go` (`EnsureAdmin`) | `modules/auth/adminseed.go` — `auth.EnsureAdmin(session, auth.Admin{…})`, spec/result structs instead of three string parameters. `grantAllPermissions` is **not** ported: `Permission` is gone (decision #11) and `Role.AdminAccess` is the whole grant. `EnsureNonAdmin` (the e2e viewer account) stays app-side |
| `cmd/createsuperuser.go`, `cmd/e2e_seed.go` | app-side: a site module command (`command.Provider`, decision #326) calling `auth.EnsureAdmin` — worked example in 16-cli.md; the framework ships no `createsuperuser` yet |
| `cmd/recomputeall.go` | the framework `recompute` built-in of every generated site binary (`./site recompute [--model X]`, decision #326; see 07) |
| `middleware/origin_check.go` | `core/middlewares/origin.go` — the two hardcoded path exemptions become `OriginConfig.ExemptPaths` (R4); nothing is exempt by default |
| Five per-IP rate limiters (`routes/auth/auth.go:336`, `tickets.go:769`, `doorcheck.go:562,575`, `mailinglist.go:435`) | one `middlewares.RateLimitPerIP(perMinute, burst)`; each copy becomes a call site (5/5, 10/10, 30/10) |
| Three admin gates over two predicates (`resources.AdminOnly`, `requireResourceAuth`/`hasAdminSession`, `mailinglist.adminOnly`, `admin_email.adminOnly`) | one `middlewares.RequireRole(resolve, pred)` with `RequireAdmin` = `Role.AdminAccess` (R6); the `Role.Name == "admin"` spelling is retired |
| `cmd/security_headers.go` | `core/middlewares/security_headers.go` — misfiled in the command package; the `production bool` becomes `SecurityConfig` (HSTS max-age/subdomains/preload, optional CSP, `DevMode`), its production values as the zero-value defaults |
| `cmd/serve.go:47-101` (middleware chain assembly) | `server.New` — same order, `BodyLimits{Default, PerPath}` in place of the `/api/file/upload` `Skipper`; the surrounding `cli.Command`'s lifecycle (flags, start, signal wait, graceful shutdown, scheduler start/stop, `database.Close`) is **not** ported here — `Server.Echo()` hands it back to the app |
| `cmd/serve.go:154-240` (`customLogger`, `redactPath`) | `core/server/logger.go` — slog instead of `fmt.Printf`; the hardcoded `/api/qr/`/voucher prefixes become `Config.RedactPathPrefixes` (empty by default); the query-param denylist becomes `Config.RedactQueryParams` (defaults to a built-in generic set) |
| `routes/routes.go` (`InitRoutes`, `PublicConfig`) | `core/server`'s built-in `GET /api/health` + `GET /api/config` (`AddPublicConfig`, an open map replacing the one hardcoded `TurnstileSiteKey` field) + `Registrar` in place of the flat hardcoded package-import list; auth mounts through `auth.Routes`, and the 9 remaining app route packages stay app-side |
| `backend/resources/` (types, DSL, `resolve.go`) + the pure-config-analysis half of `routes/resources/crud.go` (`collectFormFieldNames`, `collectReadOnlyFieldNames`, `filterableFieldSet`) | `core/views/` (see 10) — types + builder DSL + `Set` + policy functions + `ValidateSet`. The 14 `*_resource.go` instances and the identifier→config map stay app-side; the generic CRUD handler skeleton itself is `modules/admin/` (P7) |
| `routes/files/files.go`, `routes/files/routes.go` | `modules/files/` (P7) — the same two routes, with the hardcoded `uploads` dir, JPEG-only pipeline and `image/jpeg` response replaced by `files.Options{Root, Store, MaxBytes, Encode, ServeAuth}`. Every security invariant ports verbatim (uuid-only filename gate, hardcoded Content-Type, nosniff, immutable Cache-Control, RFC 2231 Content-Disposition with CR/LF stripping, `io.LimitReader`); the handler's own auth check does NOT (route auth is `module.RouteSpec.Auth`), nor does the `models.FileModel` twin-struct response (`orm.Session.MarshalMap`), nor the route-scoped `middleware.BodyLimit` (`server.BodyLimits.PerPath`, fed by `(*files.Module).BodyLimits()`). There is deliberately no delete route: an upload is removed through `admin`'s generic DELETE plus `models.File.AfterDelete` |

## Driver change: mattn/go-sqlite3 → tursodatabase/go-libsql

Both are cgo. libsql is SQLite-compatible at the file level, and adds remote Turso and embedded
replicas. Behavioral differences that shaped the database layer are catalogued in
[02-database.md](02-database.md#libsql-vs-mattn-differences).

## Phases

1. **This phase**: docs + `config` + `database` + `registry` (types/seam) + `orm`, all tested.
2. **Registry/codegen phase** (P2, landed): AST analyzer → generated `registry_gen.go` in the app (08).
3. **Compute phase**: dependency-graph recompute engine replacing the phase-1 as-is ports (07).
4. **Cut-over**: orakel deletes its `database`/`orm`/`config` packages and imports arcanum.
