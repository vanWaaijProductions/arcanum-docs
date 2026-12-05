# 09 — Modules

`arcanum/core/module` declares the contract every framework feature — the always-on `arcanum/modules/auth`
(base models + auth), and every future addon (email, payments, captcha, cms) — implements to
contribute models, tables, views, routes, jobs, migrations, messages and public config to a
running app. The root package `arcanum` (`New`/`Use`/`Boot`/`Serve`) is the runtime that
activates a set of modules against one app-owned registry, ORM session, database, `views.Set`
and scheduler. This is decision #11's "own the core models for now, AND grow a module system",
made concrete in P6 (docs/migration/01-MASTER-PLAN.md, docs/migration/05-GRILL-FINDINGS.md
G-4/G-15/G-17/G-18/G-19/G-20/G-33/G-36, docs/migration/00-DECISIONS.md #109-121).

This doc is written after the fact, at P6 close-out, rather than before implementation as the
master plan's P6 section originally asked ("design doc `docs/09-modules.md` first, then: ...").
P6's own three implementation steps put the design rationale directly in `module/module.go`'s
and the root package's `doc.go` doc comments instead — the same choice P5 made for
`middlewares`/`server` — and `docs/migration/phases/P6-notes.md` recorded that choice explicitly.
This document does not replace those doc comments (they remain the first place to look when
reading the code); it exists because a design doc that a reader can open without cloning the
repo, cross-referencing the master plan, the grill findings and three decision-log sections by
hand, is worth having in its own right — and because the master plan asked for one. Treat the Go
doc comments as the source of truth if this document and the code ever disagree.

## Why a module system, and why it waited for P6

Decision #11 (Thijs): "some modules should be on import only. As we should make a module system.
So own them for now." Framework features — email, payments, captcha, CMS, scheduled jobs — are
modules an app explicitly activates, not framework code an app gets by merely importing the
package. Importing a module package makes it *available*; activation is *explicit*
(`app.Use(email.Module(cfg))`), never an `init()` side effect (R25's documented risk: a silent
registry overwrite).

The master plan's v1 sketch put this at P2, immediately after the registry. Two grill findings
(G-15, G-18) showed that placement could not work: the `Module` interface as sketched referenced
`registry.Registration`, `views.ResourceConfig` and `database.TableSpec` — none of which existed
yet at P2 — and putting `Module` in the root package while "the core is wired as the always-on
first module" is an import cycle the moment any framework route package (auth, admin CRUD, files)
implements the interface (G-17). Decision #18 moved the module system out to P6, after
views (P4), echo/server (P5) and the base models (P3) all exist to be referenced, and decision
#24 restated the corrected ordering: "module system (P6) follows HTTP (P5)". That reordering is
why the module contract can be a small, boring leaf package today rather than a placeholder full
of forward references.

## The `Module` interface

Declared in the leaf package `arcanum/core/module` (`module/module.go`):

```go
type Module interface {
    Name() string
    Models() []registry.Registration
    Tables() []database.TableSpec
    Views() []views.ResourceConfig
    Routes() []RouteSpec
    Jobs() []Job
    Messages() Messages
    Migrations() []database.Migration
    PublicConfig() map[string]any
}
```

Every method but `Name` is optional in practice: a module embeds `module.Base` (every method
except `Name` defaulted to an empty slice/nil map) and overrides only what it uses. `Name` has no
safe default on purpose — an unnamed module is a bug the compiler should not hide behind an
embedded zero value — so `Base` alone does not satisfy `Module`.

`Name()` is not cosmetic: it is the migration ledger's namespace (below) and the key Boot uses to
detect a duplicate module. `Models()` returns `[]registry.Registration` — not
`[]registry.ModelInfo`, which is what the master plan's original P2-era sketch (predating
`Registration`'s own design) and G-18's fix text both still say — because that is what P2 actually
built (`registry.Registration` is the registration entry point every model owner in this codebase
uses, including `arcanum/core/models.Registrations()`, whose own doc comment names this exact method as
its P6 consumer) and what lets `Preloads` be derived by `registry.DerivePreloads` with zero
codegen for a module that declares none explicitly (G-19). `Tables()` exists only for the
exception — a join table with no Go model, or a table a module manages by hand — since
`orm.TableSpecs(reg)` already derives a `TableSpec` for every registered model. `PublicConfig()`
is G-36's fix: the mechanism by which a module (a captcha module's Turnstile site key is the
motivating case) contributes keys to `GET /api/config`, merged by `server.AddPublicConfig`, one
call per module, with a duplicate key across any two contributors a **boot error**, never
silent last-write-wins.

### Import ceiling (G-17)

`module` imports `echo`, `registry`, `views`, `scheduler`, `database` and one addition beyond the
master plan's original five-package list: **`models`**, for exactly one narrow reason —
`AuthMode`'s `Admin` mode needs R6's one predicate, `models.Role.AdminAccess`, and
`module.AdminPredicate(role models.Role) bool` defines it once here (delegating to
`Role.HasAdminAccess`, mirroring `middlewares.RequireAdmin`'s own delegation) rather than leaving
every future route-mounting layer to reimplement "what does Admin mean" independently.

`module` never imports `orm` (the session-bound generics below take an `*orm.Session` explicitly,
so nothing here needs a live database handle to be constructed or inspected), never imports
`middlewares` (`AuthMode` is a declarative enum a route-mounting layer interprets — see below), and
— the one import the whole split exists to prevent — never imports the root `arcanum` package.
`module/dependency_test.go`'s `TestDependencies` enforces this via `go/build.ImportDir` against an
explicit allowlist, over this package's own **production** source only (test files are exempt,
since a test fixture proving an isolation property may need imports the shipped package must not
carry). `enforcement_test.go`'s `TestNoFrameworkPackageImportsRootArcanum` enforces the general
form repo-wide (below).

### Why the root package activates modules, and `module` only declares them

If `Module` lived in the root `arcanum` package (the master plan's original P2 sketch), every
package implementing it — `auth`, `arcanum/modules/auth`, every future email/payments/captcha/cms module,
an app's own feature set — would have to import the root package to reference the interface it
implements. The root package, in turn, has to import all of them to activate them (`Use(mods ...module.Module) error` needs concrete values to call methods on). That is an import cycle the
moment the first real module lands (G-17).

Splitting the contract into its own leaf package breaks the cycle: every module-implementing
package imports `arcanum/core/module` only, and the root package is the single place both halves
meet — it imports both `module` and every concrete module package (`modules/auth` today). This is why the
root package sits at the top of the whole dependency graph (`docs/00-architecture.md`'s
dependency table), and why `TestNoFrameworkPackageImportsRootArcanum` — a repo-wide AST/`go/build`
walk, not a grep, so a doc comment merely *mentioning* `orm.Default()` or the root import path
never trips it — exists as a standing regression test rather than a one-time check.

## `RouteSpec` and `AuthMode` — auth is never optional (G-4)

```go
type RouteSpec struct {
    Method, Path string
    Auth         AuthMode
    Handler      echo.HandlerFunc
    WhyPublic    string
    Middleware   []RouteMiddleware // F8/FR-13: named, applied outside the gate
}
```

G-4 named the underlying hazard directly: "the module system hands every module unrestricted
route-mount authority with no auth default and no boot inventory, and lets modules feed the same
`views.Set` that is the H3 resource allowlist — so the always-on auth module owning
User/Session/Role/File can put them back inside generic CRUD, with `role_id` mass-assignment as
the payoff." The fix has two parts, and both are enforced by the type system and by Boot, not by
convention.

**Part one: `Auth` is not optional, and its zero value is invalid.** `AuthMode` is a small closed
struct enum — `Public`, `Authenticated`, `Admin`, or the one escape hatch `CustomAuth(gate)` — with
an unexported `kind` field whose zero value (`authUnset`) makes `Valid()` return false. A
`RouteSpec` built without setting `Auth` therefore fails `Validate()` instead of silently mounting
as an unauthenticated route by omission. `CustomAuth(nil)` is deliberately *also* invalid, so a
module author who means "public" cannot spell it that way by accident. Because `AuthMode` carries
a func field (the `CustomAuth` gate) it is not a comparable Go type — `==`/`!=` on two `AuthMode`
values is a compile error — so callers ask `IsPublic()`/`IsAuthenticated()`/`IsAdmin()`/
`IsCustom()`/`Gate()`/`String()` rather than compare against `module.Public` directly.

**Part two: a Public route whose method mutates must say why.** `WhyPublic string` is empty by
default; `Validate()` refuses a `Public` `RouteSpec` whose `Method` is `POST`/`PUT`/`PATCH`/
`DELETE` unless `WhyPublic` is non-empty. A public `GET`/`HEAD` needs nothing (reading is not the
hazard G-4 names), and `WhyPublic` is ignored — never required, never an error to set — on any
non-`Public` route, since `Authenticated`/`Admin`/`CustomAuth` are already deliberate, gated acts
by construction. This closes the gap between "the module author forgot to gate this" and "this
route is public on purpose, and here is why" — two states that must never look the same in a boot
report.

`(RouteSpec).Validate() error` checks Method/Path/Handler non-empty, `Auth.Valid()`, and the
`WhyPublic` rule; `ValidateRoutes([]RouteSpec) []error` runs it over a whole table and returns
*every* violation, matching `views.ValidateSet`'s and `registry.ValidatePreloads`'s established
"collect them all, don't stop at the first" shape. `module.RouteSpec`'s own doc comment states the
resulting rule in one sentence: **module handlers never self-gate.** A module that built its own
`RequireAuth`/`RequireAdmin` call into its `Handler` would make `Auth` a lie the boot route dump
prints but nothing enforces — so `Handler` is mounted as-is, and only the route-mounting layer
(the root package's `Boot`, specifically `boot.go`'s `mountModuleRoutes`) ever wraps it in an
authorization gate. This is the one place `AuthMode` is turned into a real `echo.MiddlewareFunc` —
`Authenticated`/`Admin` become `middlewares.RequireAuth`/`middlewares.RequireRole` calls over the
one activated module's resolved identity (below); `CustomAuth`'s gate is applied verbatim, supplied
by the module itself for the one case the three named modes cannot express (a captcha check, a
webhook signature).

A rate limit is not an authorization gate, and composing one directly into a module's own handler
is not a violation of "never self-gate" — `arcanum/modules/auth`'s register/login routes throttle through
`middlewares.RateLimitPerIP` composed straight into the returned `echo.HandlerFunc`, exactly the
way `auth.Routes` (P5) already did, because a rate limit throttles rather than authorizes.

## Boot order

`(*App).Use(mods ...module.Module) error` registers each module's `Models()` into the app's own
registry and `Views()` into the app's own `views.Set` **immediately** — so a duplicate
identifier/type/name fails at the `Use` call that caused it, not three steps later at `Boot` — and
records the module itself for `Boot` to migrate, validate, mount and schedule. A module's `Name()`
must be non-empty and unique across every module `Use` has activated on this `App`; both are boot
errors, never silently ignored, matching every other registry in this codebase (duplicate-key
errors, never last-write-wins — R25). `Use` must not be called after `Boot` has run.

`(*App).Boot() error` then runs, over every module `Use` registered, in this **fixed** order —
documented here, and in `doc.go`, because getting this order wrong silently reopens exactly the
gaps G-4/G-19/G-20/G-27/G-36 closed one at a time across P2-P5:

1. **Init every module implementing `Initializer`.** Every module's `Models()` is already
   registered (step happened inside `Use`, before `Boot` even started) — now, with every model
   from every activated module present in the registry, `Boot` calls `Init(session *orm.Session) error` on every module implementing the package-local `Initializer` interface. This is the seam
   a module that needs a live `*orm.Session` to finish constructing itself uses: `arcanum/modules/auth`
   needs one to build its `*auth.Auth`, which resolves `User`/`Role`/`Session`/`LoginFailure` **by
   type** from the registry (G-16) — resolution that can only succeed once every module's models,
   this one's included, are registered. A module with nothing DB-shaped to build (most of them)
   simply does not implement `Initializer` at all; `Init` must not touch the database itself — no
   table exists yet at this point in `Boot`. The same step hands the app's complete, merged
   `views.Set` to every module implementing `ViewsConsumer` (P7, decision #126) — `UseViews(set *views.Set) error`, called BEFORE `Init` on a module implementing both, by pointer rather than as
   a snapshot so activation order cannot hide a later module's resources from an earlier consumer.
   `arcanum/modules/admin` is the motivating implementor: the resource configs its generic CRUD handlers
   serve, and enforce as an allowlist, are by definition other modules'. It is also where the
   admin module runs the actions cross-validation (P7): the declarative half of the action double
   gate lives in that `views.Set`, the executable half in the app-supplied `actions.Set`, so
   `UseViews` is the first moment both are in hand — a declared action with no registered handler
   fails the whole boot there (R25), which is what replaces the ported original's "discovered at
   click time".
2. **Per-namespace migrations** (decision #17/#26). One `database.Migrator` per namespace: the
   app's own directly-registered schema (`Config.Models`/`Migrations`/`Tables` — never wrapped in a
   `Module`) runs first, under the fixed namespace `"app"`; then every activated module's own
   `Migrations()` runs under a namespace equal to that module's `Name()`, in `Use`-registration
   order. Each `Migrator` is handed **only its own** `database.TableSpec`s (looked up by the
   registered model's table name) — `AutoMigrate` operates per `TableSpec` and never drops a table
   absent from the list it is given, so no namespace's migration run can see, let alone alter,
   another namespace's tables. This is what "a module contributes migrations" (decision #11) and
   the per-namespace `schema_migrations(namespace, version)` ledger (decision #17, amended #26 for
   the ledger's own bootstrap shape-upgrade) actually give a module: an independently-advancing
   schema-version sequence, isolated from every other module's and the app's own.
3. **Validate — strictly after every `Use` call, and therefore after steps 1-2 too** (decision
   #27). `views.ValidateSet(app's Set, the registry, Config.ValidateOptions...)` runs first, then
   `registry.ValidatePreloads()`. Both collect and return every violation rather than stopping at
   the first; `Boot` fails on the first one either function found, since a partially-validated
   boot — some modules checked, others not — is not a state an app should ever run in.
4. **Mount every module's `Routes()`**, in `Use`-registration order, with the `Auth` gate applied
   by the framework (above). Every route table is run through `module.ValidateRoutes` first;
   `Boot` refuses to mount *anything* if one violation exists anywhere in the whole combined route
   table, rather than mounting the valid routes and skipping the bad ones silently.
   `Authenticated`/`Admin` resolve against the **one** activated module implementing the
   package-local `AuthProvider` interface (`CurrentUser(echo.Context) *models.User` —
   `(*auth.Auth).CurrentUser`'s exact shape, and `middlewares.UserResolver`'s exact shape too);
   `Boot` fails if zero modules implement it and a route needs `Authenticated`/`Admin`, and equally
   fails if **two or more** do — which one's identity resolution gates every other module's routes
   is not a decision this package makes silently by picking "the first one".
5. **Merge every module's `PublicConfig()`** via one `server.AddPublicConfig` call per module —
   `Config.PublicConfig` (the app's own top-level keys) first, so an app-level collision surfaces
   exactly as loudly as a module-vs-module one — using `server.AddPublicConfig`'s pre-existing
   duplicate-key-is-a-boot-error mechanism (decision #98), never silent last-write-wins (G-36).
6. **Register every module's `Jobs()`** into the app's own `*scheduler.Scheduler` — registered, not
   yet started. `Serve` (or an app driving the scheduler without HTTP) starts it separately.

`Boot` then logs the mounted route table via `slog` — one structured record per route (`method`,
`path`, `auth`, `module`, and `why_public` when set) — and the same data is available
programmatically via `(*App).Routes() []RouteEntry`, both filled from the identical data `Boot`
built while mounting, not recomputed afterward. `Boot` must run exactly once; calling it a second
time, or calling `Use` after it has already run, is an error.

## Session-bound ORM generics (G-20)

The module system multiplies how many `*orm.Session`s can exist in one process — every `arcanum.App`
builds its own — which makes the pre-P6 generic CRUD API (`orm.GetAll[T]`, `orm.Create[T]`, …,
all hardwired to a package-level `orm.Default()` session) unusable for framework or module code:
two `App`s sharing one process would collide on the one global session the instant either called
it. `orm/session_generics.go` and `orm/session_tx.go` add the session-bound counterparts —
`SessionGetAll[T](s *orm.Session, f filter.Filter)`, `SessionGetByID`, `SessionCreate`,
`SessionUpdate`, `SessionDelete`, `SessionCount`, and their `…Tx` counterparts taking an explicit
`*sql.Tx` from a caller's own `database.WithTransaction` — so a framework or module package does
typed CRUD without ever calling `orm.Init`/`orm.Default()`. `Deps.ORM *orm.Session` (P5) is what a
mounted route's handler receives to use these against; a module's own `Init(session *orm.Session)`
(above) is the same session for anything a module needs to build before routes mount.

`TestNoFrameworkOrModulePackageCallsOrmDefault` (`enforcement_test.go`, repo-wide, excluding
`examples/`/`cmd/`/`deploy/` — apps and build tooling, not framework/module surface) enforces this
as a standing AST-based test, not a one-time audit: a genuine `orm.Default`/`orm.Init` call
expression anywhere in framework or module code fails the build, through whatever local import
alias the offending file gave the `orm` package. `examples/` is the one place `orm.Default()`/
`orm.Init()` **is** the documented, correct pattern (an app's own top-level convenience over its
own database, never something a framework or module package reaches for) — `enforcement_test.go`'s
own doc comment says so, and `examples/demo/main.go` uses it exactly that way once `Boot` succeeds.

The transaction-participating half exists for a reason beyond the module system itself: it is what
closed decision #67's login-rotation atomicity gap (flagged-not-fixed in P3, closed for real in
P6's first step) — `arcanum/modules/auth`'s `MintSession` and `RevokeAllSessionsForUser` now run their
whole read-revoke-insert sequence inside one `database.WithTransaction` block via
`liveSessionsForUserTx` (built on the new `orm.GetAllBaseTx`), rather than reading live sessions
*before* opening the transaction the way the pre-fix code had to, for lack of any transaction-bound
read API. `TestLoginRotationIsAtomicUnderConcurrentLogins` (`auth/sessions_test.go`) proves it: 8
goroutines minting a session for the same account concurrently, exactly one survives live — verified
failing 13 of 15 runs against a deliberately reintroduced pre-fix copy, passing 15 of 15 under
`-race` against the fix. See "Decision #67, closed" below.

`orm/query.go`'s `queryer` interface (`Query`/`QueryRow`, satisfied identically by `*sql.DB` and
`*sql.Tx`) is what lets one `*Q`-suffixed core (`queryAllQ`, `querySingleQ`, `countQ`, and
`orm/preload.go`'s `preloadQ` family) serve both the non-transaction and transaction-bound entry
points without a second layer of near-duplicate wrapper functions.

## Two apps, one process (G-20 isolation)

`arcanum.New(cfg Config) (*App, error)` builds its **own** `*registry.Registry` (`registry.New()`,
never `registry.Default`), its own `*orm.Session` bound to that registry and its own
`*database.DB`, its own `*views.Set`, and its own `*scheduler.Scheduler`. Nothing in an `App`'s
boot path reads or writes any package-level global. Two `arcanum.New` calls in the same process
therefore share nothing: registering a model identifier in one app's registry has no effect on the
other's, even if both apps register a model under the identical identifier string, and a database
write through one app's ORM session is invisible through the other's.

`isolation_test.go` proves this at three, deliberately increasing strengths:

- `TestTwoApps_HaveDisjointRegistries` — the same model identifier, registered independently on two
  `App`s, does not collide (no panic, no cross-registration) and each app's `Registry()` only knows
  its own.
- `TestTwoApps_WritesDoNotCrossTalk` — a row written through one app's `ORM()` is invisible through
  the other's, at the database level.
- `TestTwoApps_DisjointModuleSets_NoCrossTalk` — the strongest form, added at P6's third step: two
  **genuinely different** `module.Module` values (different name, different model identifier,
  different route path, different `PublicConfig` key — not the same identifier registered twice) are
  each activated on a separate `App`; after `Boot`, each app's registry cannot look up the *other*
  app's model at all, `Routes()` on each carries only its own module's route, and a real `GET /api/config` request against each app's own mounted server answers with only that app's own key,
  never the other's. This is the gap the first two tests leave open ("no collision" is a narrower
  claim than "no visibility") and the one the master plan's P6 exit-criterion text names explicitly
  ("boot two `arcanum.New` apps with disjoint module sets... models registered in app A invisible in
  app B; routes disjoint; public config disjoint").

## The auth-gating contract, precisely

"Module handlers never self-gate" (`RouteSpec`'s own doc comment) has one precise meaning: **only
an authorization decision is forbidden from living inside a module's own `Handler`.** Concretely:

- A module **declares** intent via `RouteSpec.Auth` (`Public`/`Authenticated`/`Admin`/
  `CustomAuth(gate)`) and nothing more — it never calls `middlewares.RequireAuth`/`RequireRole`/
  `RequireAdmin` itself, and never inspects the session or role inside its own handler to decide
  whether to proceed (a handler *reading* the already-resolved user via
  `middlewares.UserFrom(c)` — as `extramod`'s route does, and as `arcanum/modules/auth`'s handlers implicitly
  rely on `auth.Auth` having already validated the session — is not gating; the gate already ran).
- The **framework, and only the framework**, turns `Auth` into enforcement — `boot.go`'s
  `mountModuleRoutes`, the one place in the whole codebase `AuthMode` becomes a real
  `echo.MiddlewareFunc`. A module cannot express "gate this myself" through the interface at all;
  the closest it can get is `CustomAuth(gate)`, which still has the framework apply the gate the
  module *supplies*, still declaratively, still visible in the boot route dump as `auth=Custom`.
- **Rate limiting is not authorization**, and composing one directly into a returned
  `echo.HandlerFunc` is explicitly *not* a violation — a rate limit throttles; it does not decide
  who is allowed to act. `arcanum/modules/auth`'s register/login routes are the worked example: both are
  `Public` (with `WhyPublic` set, since both mutate), and both are separately wrapped in
  `middlewares.RateLimitPerIP` inside the auth module's own `buildRoutes`, composed the identical way
  `auth.Routes` (P5) already did it.
- `Admin` resolves to exactly one predicate, `module.AdminPredicate` — R6's
  `models.Role.HasAdminAccess()` — defined once in `module/routes.go` and delegated to by both
  `middlewares.RequireAdmin` (P5) and `boot.go`'s `mountModuleRoutes` (P6), so "what does Admin
  mean" cannot drift into a second definition the way it did before P5 unified three ported gate
  copies over two predicates. A role merely *named* "admin" without the flag never passes.

This is G-4's fix stated as an invariant, not just a one-time port: a module system that hands
every module unrestricted route-mount authority stays safe only as long as *mounting* — not
*declaring* — is where the authorization decision is made, and only the framework mounts.

### Per-route middleware (F8/FR-13, decision #345)

`RouteSpec.Middleware []module.RouteMiddleware{Name, Func}` attaches a rate limiter, a tighter body
limit or similar to ONE route. Boot (`mountModuleRoutes`) applies it **outside** the auth gate, in
declared order: `Middleware[0]` runs first, then the rest, then the gate, then `Handler` — so a
limiter answers (429) before the gate's session lookup, and the gate still applies after it. Every
entry is named (`RouteSpec.Validate` refuses a nil `Func` and an empty name or one with commas or
whitespace) and the names appear in the route table: `RouteEntry.Middleware` (`App.Routes()`) and
the boot dump line `arcanum: route ... middleware=ratelimit:door-scan,bodylimit:2MB`.

```go
{Method: http.MethodPost, Path: "/door-check/scan", Auth: module.CustomAuth(doorGate),
 Middleware: []module.RouteMiddleware{{Name: "ratelimit:door-scan", Func: scanLimiter}},
 Handler: h.Scan}
```

Composing a limiter into `Handler` (orakel's B2b workaround) keeps working; it is just invisible
in the route table. Route middleware is not authorization: a middleware that decides who may act
is a `CustomAuth` gate. There is no `arcanum routes` subcommand: the route table is what every
boot logs (`./site` self-check, `-http`) and `App.Routes()` returns. `arcanum vet` is static over
manifests and does not see Go route tables. Test: `core/f8_fr13_route_middleware_test.go`.

### Public fallback on an Admin route (F9/FR-17, decision #347)

`RouteSpec.PublicFallback *module.PublicFallback{Name, Applies, Handler}` lets an **Admin** route
serve some requests the gate would refuse through a second handler. Boot applies it, never the
handler (G-4): `Applies(c)` false → the unchanged Admin gate, then `Handler`; `Applies(c)` true and
the caller passes `AdminPredicate` → the gate, then `Handler`; `Applies(c)` true otherwise (no
session, a stale one, a non-admin session) → `PublicFallback.Handler`, with no gate. The fallback
handler is reached by the public, so it must be statically scoped to what the public may see (G-3).
`Validate` refuses it on a non-Admin route, without `Applies`/`Handler`, with an empty name or one
containing commas/whitespace, and on a mutating method without `WhyPublic`. `Applies` runs before
any gate and must decide from routing alone (a path parameter). `RouteEntry.PublicFallback` and the
boot dump (`public_fallback=<name>`) name it. Its one user is the admin module's read pair
(docs/12 "Public reads on the admin paths"). Test: `core/module/publicfallback_f9_test.go`.

### Reading the acting user (F8/FR-14, decision #344)

On every `Authenticated` and `Admin` route the framework gate has already resolved the session
and stored the core user (`*models.User`, `Role` loaded) on the echo context. Site code reads it
with `arcanum/modules/auth`:

| Helper | Returns |
|---|---|
| `auth.UserFrom(c)` | the gated user, nil when no gate ran |
| `auth.RoleFrom(c)` | its role, nil when none (never nil behind `Admin`) |
| `auth.IsAdmin(c)` | `Role.HasAdminAccess()` — the one admin predicate; false when no gate ran |

They re-export `core/middlewares.UserFrom/RoleFrom/IsAdmin`. They work in route handlers and in
anything handed the route's `echo.Context`: admin action handlers and create/update/delete hooks
(every admin route is `Admin`). `IsAdmin` is a read for branching, not a gate — restrict a route
with `module.Admin`. **On a `Public` route no gate runs**, so `UserFrom` is nil even for a
signed-in caller; "optional auth" there is `(*auth.Module).CurrentUser(c)` (one session read),
reachable from a site module's Setup through `ctx.Module("auth")`. A `CustomAuth` gate does not
store a user. Test: `core/f8_fr14_user_test.go`.

## Migration namespacing (decision #17, amended #26)

Every module's schema lives in the same physical `schema_migrations` table, but each module (and
the app itself, under the fixed namespace `"app"`) owns its own row, keyed by
`(namespace, version)`. `database.Migrator.Namespace` is set to a module's `Name()` by `Boot`'s
`runNamespaceMigrations`; a module's `Migrations() []database.Migration` runs against that row and
nowhere else. Because `Migrator.Run` is handed only the `TableSpec`s belonging to its own
namespace's registered models (plus that module's `Tables()` extras), `AutoMigrate`'s "never drop
a table absent from the list" invariant means one namespace's migration run is structurally unable
to see, let alone alter, another namespace's tables — isolation enforced by what data reaches the
function, not by convention.

Two consequences worth stating explicitly: first, a module's migration sequence advances
*independently* of the app's and of every other module's — activating a new module for the first
time on an app with years of its own migration history does not require that module's migrations
to be numbered "after" anything the app has already run. Second, the ledger's own bootstrap
shape-upgrade (detecting and converting a pre-namespace single-row ledger, amended in decision #26)
is bootstrap code inside `Migrator.Run` itself, not a `Migration` value — it has to run before the
namespace column can even be queried, which a `Migration` running *through* that same column
mechanism cannot express.

## Public config flow (G-36)

`GET /api/config` (P5) serves an open `map[string]any`, built by `server.AddPublicConfig` options
merged at `server.New` time. Before P6, nothing in the framework said who was allowed to add keys
to it. `Module.PublicConfig() map[string]any` is that contribution point: `Boot`'s `buildServer`
calls `server.AddPublicConfig` once for `Config.PublicConfig` (the app's own top-level keys, added
first) and once more per activated module whose `PublicConfig()` returns a non-empty map, in
`Use`-registration order. `server.AddPublicConfig`'s existing mechanism (decision #98) refuses a
key contributed by two different callers — app-vs-module or module-vs-module — as a **boot
error**, never silent last-write-wins, which is the specific failure mode G-36 named ("nothing
defines who fills its payload"). `extramod`'s one `PublicConfig()` key
(`extramod_enabled`) and `TestTwoApps_DisjointModuleSets_NoCrossTalk`'s real `GET /api/config`
assertions are both direct, runnable proof of the mechanism, not just the boot-time merge logic in
isolation.

## Account kinds: `models.User.Kind` (F12/A4, design FR-22b)

- `User.Kind` is `"internal"` or `"portal"`, tagged `hidden:"true"`: never serialized (login/status
  bodies unchanged) and never written by the generic UPDATE; INSERT writes it. One additive
  `ALTER TABLE user ADD COLUMN kind TEXT` for every consumer; existing rows are NULL.
- `""` (NULL, and every app that never sets it — cuetone's `User{}` fixtures) reads as internal
  (`authorization.IsInternalKind`, `(*User).IsInternal`). Any other stored value is not internal.
- The internal resolver fails closed on every non-internal kind: `ValidateToken` (and so
  `CurrentSession`, `CurrentUser`, every `Authenticated`/`Admin` route, `/auth/status`, the
  login short-circuit) treats such a session as no session; `LoginStatus` reports invalid.
- `Login` refuses a non-internal account with the generic 401 after exactly one comparison against
  the dummy hash (never the row's own hash), records the failure for lockout, mints nothing.
- Writers: `Register`, `EnsureAdmin` and `EnsureNonAdmin` store `"internal"`. Both seeders refuse an
  address held by a non-internal account with `ErrAccountIsPortal` (also when the spec address
  differs from the stored, normalized one only by case/whitespace); promoting a buyer to staff is
  never a side effect of seeding.
- `ProvisionPortalUser` (A5, below) is the one framework writer of `"portal"`.

## The portal audience: `auth.portal`, `module.Portal` (F13/A5, design FR-23, decision #390)

Opt-in (`auth.Config.Portal` / config.json `auth.portal.enabled`, default off). Separation is by
construction (design §4.10; the eight §6.3 cases are tests):

| | internal audience | portal audience |
|---|---|---|
| table | `session` | `portal_session` (`models.PortalSession`, registered by the auth module ONLY when enabled) |
| stored hash | `HashToken(token)` | `HashToken("arcanum.portal-session.v1:" + token)` |
| presented as | cookie `auth.cookie_name`, Bearer fallback | cookie `auth.portal.cookie_name` (default `portal_session`) ONLY; no Bearer |
| rotation | `MintSession` revokes internal sessions | `MintPortalSession` revokes portal sessions only |
| account kinds | internal only (A4); `MintSession` now refuses others too (`ErrAccountNotInternal`, decision #392) | any kind (a staff member may see their own tickets) |
| principal | `authorization.Internal(id, admin, grants)` (A8) | `authorization.Portal(id, normalized e-mail)`: never admin, never grants |
| route mode | `Authenticated`, `Admin` | `module.Portal` (route table label `Portal`) |

- API on `*auth.Auth`: `PortalEnabled`, `MintPortalSession`, `ValidatePortalToken`,
  `RevokePortalSession` (logout; unknown/empty/re-revoke are silent no-ops, the row is kept),
  `RevokeAllPortalSessionsForUser`, `PortalTokenFromRequest`, `CurrentPortalPrincipal`,
  `NewPortalSessionCookie`/`ClearedPortalSessionCookie` (the internal cookie's
  Secure/HttpOnly/SameSite, the portal name and path), `ProvisionPortalUser`,
  `ErasePortalAccounts`, `RegisterPortalErasure`. With the audience off every one answers
  `ErrPortalDisabled` (or "no session"). `HandleUserSensitiveFieldChange` revokes BOTH audiences.
- `ProvisionPortalUser(normalizedEmail)`: the input must be `validation.NormalizeEmail` output
  (`ErrEmailNotNormalized`). In one transaction: exact `email = ?` (any kind) → that account; else
  `ieq` (strict path, decision #391) → exactly one row, more → `ErrAmbiguousAccount` (logged,
  nothing written); else insert `{Email, Kind:"portal"}` with no name, no password, NULL role.
  Idempotent. Known limit: SQLite `LOWER` folds ASCII only.
- Erasure: strategy `user(portal)` (`auth.PortalErasureModel`): every PORTAL account matching the
  address case-insensitively is deleted with all its sessions; internal (and unknown) kinds are
  kept. Registered by the module's `PostBoot` when composed through `Setup`; a hand-wired app calls
  `RegisterPortalErasure`.
- Mounting: the kernel's optional `PortalAuthProvider` (`PortalResolver()`, nil when disabled).
  `module.Portal` mounts `middlewares.RequirePortal`: 401 with one JSON document otherwise, publishes
  the principal (`middlewares.PrincipalFrom`), never an internal user (`UserFrom` stays nil). A
  Portal route with no enabled portal audience is a boot error, and so are two enabled providers.
- Not in A5: orakel's magic-link flow (nonce, async send, legacy-cookie grace): orakel step O.3.

## Every route mode publishes a principal (F15/A8, design FR-25, decisions #406–#408)

A handler reads who it acts for with `middlewares.PrincipalFrom(c)` and binds its ORM calls to it
(`session.As(middlewares.PrincipalFrom(c))`). With nothing published the answer is `Anonymous()`.

| mode | principal the handler holds |
|---|---|
| `Public` | `Anonymous()`, always: `middlewares.PublishAnonymous` is mounted innermost, so neither a session cookie nor a route middleware can change it |
| `Authenticated` | `Internal(user.ID, Role.HasAdminAccess(), grants)`; a non-internal account kind is a 401 |
| `Admin` | the same, admin true (the gate ran `AdminPredicate`) |
| `Portal` | `Portal(userID, e-mail)` (A5) |
| `CustomAuth(gate)` | `Anonymous()` unless the gate calls `middlewares.SetPrincipal` (e.g. `Capability("door.showtime", id)` after a valid PIN) |

- Grants are always empty for now: the opt-in grants (A9) are not built yet.
- A refusing gate never calls the handler. A handler that refuses by itself and then falls through
  (the `6d37f1b`/`0372042` bug class) still holds the route's principal, so on a policy model the
  ORM returns only what that principal may read and refuses the write. The fall-through simulation
  in `core/principal_a8_test.go` reproduces both shipped bugs. It does NOT stop a buggy handler
  from appending a second (empty) JSON document after its refusal, and it does not protect
  policy-less models: those stay readable by every principal, as before.



## Core module ships zero admin views by default (G-4, second consequence)

`arcanum/modules/auth` — the always-on module wrapping `models.Registrations()` (User/Role/Session/File/
LoginFailure) plus `arcanum/modules/auth`'s four HTTP handlers plus `arcanum/modules/auth`'s `EnsureAdmin` — returns
`nil` from `Views()`, an explicit override over `module.Base`'s already-nil default (kept explicit
purely so the "why" has somewhere to be written down in the auth module's own source, not because the
behavior would differ otherwise). The module system hands every module unrestricted route-mount
*and* view-registration authority, and every module's `Views()` feeds the same `views.Set` P4's
`ValidateSet` treats as the mass-assignment allowlist (H3) — so the always-on module that owns
`User`/`Role`/`Session`/`File` shipping an admin `FormView` for any of them by default would put
`role_id` back inside generic CRUD, one missed `ReadOnly` tag away from the exact hazard G-4 names.

`examples/demo` is the worked example of exactly that opt-in: P7 gives it a `user` resource with
`role_id` `ReadOnly` and `password` `WriteOnly`, and a `file` resource with `DisableCreate` and
`storage_name`/`filename` `ReadOnly` (uploads are minted by `arcanum/modules/files`, not by generic CRUD —
a row created with a hand-picked `storage_name` would point at another row's blob, whose deletion
would then remove an image still in use). `main.go` passes
`views.AllowFrameworkOwnedExposure(demomod.UserResource, demomod.FileResource)` — one greppable line
saying "yes, this app puts accounts and uploads on the generic admin surface, deliberately".

An app that genuinely wants generic admin CRUD over a framework-owned model registers its **own**
`views.ResourceConfig` for it — through its own module's `Views()`, or through
`arcanum.Config.Views` directly — and marks `role_id` (and any other identity-bearing field)
`ReadOnly` there. `views.ValidateSet`'s `AllowFrameworkOwnedExposure(identifiers...)` option (P4)
still gates the registration itself: a resource config over `User`/`Role`/`Session`/`File`
(detected by comparing the resource's registered Go type against `reflect.TypeOf(models.User{})`
etc. — type identity, not identifier string, so renaming the identifier does not evade the check)
fails `ValidateSet` unless the app passes that option for the specific identifier. What
`ValidateSet` proves is that the exposure was **deliberate and visible** at boot — it cannot, by
itself, prove `role_id` was actually marked `ReadOnly`; that half stays the app author's
responsibility, stated explicitly in `core/core.go`'s own package doc comment so it is not an
implied guarantee the mechanism does not provide.

## A concrete example: `examples/demo/extramod`

The master plan's P6 exit criterion needs a **second** module beyond `arcanum/modules/auth` to prove "core
+ two modules" (the always-on module now named auth) — one built purely to exercise the interface, with no dependency on anything a later
phase would add. `examples/demo/extramod` is that module, and reading it start to finish is the
fastest way to see every piece above land in one place:

```go
// One model, one table, no relations.
type Widget struct {
    ID   uint `db:"primaryKey"`
    Name string
}

type Module struct{ module.Base }

func New() *Module { return &Module{} }

func (*Module) Name() string { return "extramod" }

func (*Module) Models() []registry.Registration {
    return []registry.Registration{
        {Identifier: WidgetIdentifier, Model: Widget{}, TableName: WidgetTable,
         DefaultSort: []string{"name"}, Preloads: []string{}},
    }
}

// One Authenticated (not Admin) route: any signed-in account may list widgets.
func (*Module) Routes() []module.RouteSpec {
    return []module.RouteSpec{{
        Method: http.MethodGet,
        Path:   "/extramod/widgets",
        Auth:   module.Authenticated,
        Handler: func(c echo.Context) error {
            user := middlewares.UserFrom(c) // reads the gate's result — not a self-gate
            return c.JSON(http.StatusOK, map[string]any{"widgets": []string{}, "requested_by": user.Email})
        },
    }}
}

// One job.
func (*Module) Jobs() []module.Job {
    return []module.Job{{Name: "extramod-heartbeat", Schedule: "@every 1h",
        Job: scheduler.JobFunc(func(ctx context.Context) error { return nil })}}
}

// One PublicConfig key.
func (*Module) PublicConfig() map[string]any { return map[string]any{PublicConfigKey: true} }
```

Notice what `extramod` does *not* implement: no `Initializer` (its route reads only the user
`middlewares.RequireAuth` already resolved — nothing here needs a live `*orm.Session` to finish
construction), no `Views()` (it contributes no admin resource config), no `Migrations()` beyond
what `AutoMigrate` derives from `Widget`'s own tags. `module.Base`, embedded, supplies every
unimplemented method's safe empty default — this is the whole point of `Base`: a minimal module
declares only what it uses.

`examples/demo/extramod/extramod_test.go`'s `TestApp_CoreAndExtramod_Boot` builds a real
`arcanum.App`, activates `auth.NewModule(...)` and `extramod.New()` together — the literal "core + two
modules" the exit criterion names (the always-on module is named auth since the repo
reorganization) — and asserts the whole chain end to end: `Boot` migrates
`extramod_widget` under the `"extramod"` migration namespace (independent of `"auth"`'s and
`"app"`'s), mounts `GET /extramod/widgets` behind the auth module's real `*Auth` (401 anonymously,
200 once signed in as the seeded administrator), and merges `extramod_enabled` into `GET /api/config`
alongside the auth module's own contribution. See "P6 exit criteria, verified" below for the actual run.

`examples/demo/demomod` (P6's third step) is the same pattern applied to a real app's own existing
routes/views/models rather than a from-scratch fixture — `module.Base` again, `Init(session)` again
(this time to capture the `*orm.Session` its one `Admin`-gated route's handler needs, since a
module route's `Handler` receives no `server.Deps` at mount time), the same shape `arcanum/modules/auth`
established. Two modules is enough to prove the interface; three (`auth` + `extramod` + `demomod`,
the demo app's actual composition since P6's third step) is what proves it against something
resembling a real app rather than only synthetic fixtures — see
`examples/demo/routes_test.go`'s `TestComposedDemoApp_RouteDumpAndMutatingRouteAuth`.

## Decision #67, closed

P3 flagged, but did not fix, a rotation-atomicity gap in `arcanum/modules/auth`'s `MintSession`: the read
of a user's live sessions happened *before* the revoke-then-insert transaction opened, so two
logins racing for the same account could both survive rotation (decision #67). The fix needed a
transaction-bound read API that did not exist yet — session-bound ORM generics were still two
phases away. P6's first step built exactly that (`orm/session_tx.go`, `orm.GetAllBaseTx`, above)
and used it to close the gap for real: `MintSession` and `RevokeAllSessionsForUser` now run their
entire read-revoke-insert sequence inside one `database.WithTransaction` block via
`liveSessionsForUserTx`, restoring the single-`UPDATE` original's exact guarantee.
`TestLoginRotationIsAtomicUnderConcurrentLogins` (`auth/sessions_test.go`) is the regression test
decision #67 asked for, and it was verified both ways — failing 13 of 15 runs against a
deliberately reintroduced pre-fix copy of the code, passing 15 of 15 under `-race` against the fix
— before being trusted. No caller-visible API changed. This closes decision #67; see decision #122
in `docs/migration/00-DECISIONS.md` for the close-out record.

## P6 exit criteria, verified

The master plan states P6's exit as one sentence: "demo app boots as core + two modules; route dump
+ auth assertion green; isolation test green." Re-run independently at close-out (this session, on
the committed tree, not merely re-cited from the implementation steps' own notes):

| Criterion | Command | Result |
|---|---|---|
| Demo boots as core + two modules; route dump green; auth assertion green | `go test ./examples/demo/extramod/... -run TestApp_CoreAndExtramod_Boot -v` | **PASS.** Logged route table shows 5 routes (4 from `auth`, 1 from `extramod`); `GET /api/extramod/widgets` returns 401 before login and 200 after, over the real mounted server. |
| Isolation test green | `go test . -run TestTwoApps_ -v` | **PASS** — all three: `TestTwoApps_HaveDisjointRegistries`, `TestTwoApps_WritesDoNotCrossTalk`, `TestTwoApps_DisjointModuleSets_NoCrossTalk`. |
| Route dump + G-4 mutating-route invariant, re-proven against the real composed demo app | `go test ./examples/demo/... -run TestComposedDemoApp_RouteDumpAndMutatingRouteAuth -v` | **PASS.** 8 routes logged across `auth`+`extramod`+`demomod`; every mutating route is either gated or carries a non-empty `WhyPublic`. |
| Framework test: every mounted mutating route is gated or explicitly public | `go test . -run TestApp_EveryMountedMutatingRouteIsGatedOrExplicitlyPublic -v` | **PASS**, over a synthetic fixture covering all four `AuthMode` variants (`Public`+`WhyPublic`, `Authenticated`, `Admin`, `CustomAuth`). |
| `module` package dependency ceiling (G-17) | `go test ./module/... -run TestDependencies -v` | **PASS.** |
| No framework/module package calls `orm.Default()`/`orm.Init()` (G-20) | `go test . -run TestNoFrameworkOrModulePackageCallsOrmDefault -v` | **PASS**, repo-wide. |
| No framework package imports the root `arcanum` package (G-17) | `go test . -run TestNoFrameworkPackageImportsRootArcanum -v` | **PASS**, repo-wide. |

Full-repo `go build ./...`, `go vet ./...`, `go test ./...` and `gofmt -l .` all green on the same
tree these were run against (see `docs/migration/phases/P6-notes.md`'s close-out section for the
combined run).

## Package map

```
module/
  module.go          the Module interface, Base, the import-ceiling doc comment
  routes.go          RouteSpec, AuthMode (Public/Authenticated/Admin/CustomAuth), Validate,
                     ValidateRoutes, AdminPredicate
  jobs.go            Job (embeds scheduler.Job, bundles Name+Schedule)
  messages.go        Messages (decision #15's per-package label bag) + Merge
  dependency_test.go TestDependencies — the import-ceiling enforcement test
  module_test.go     RouteSpec.Validate/AuthMode unit tests, incl. the WhyPublic cases

<root>/ (github.com/vanwaaijproductions/arcanum)
  arcanum.go         the pure alias file over core/ — type/func aliases only, so consumers
                     keep importing the bare module path

core/ (package core — the kernel; the former repo-root runtime)
  doc.go             package doc: the full seven-step boot order, G-20 isolation rationale,
                     the import-cycle rationale
  app.go             Config, App, New — opens the database, builds the app's own
                     registry/session/views.Set/scheduler, registers Config.Models/Views
                     under the fixed "app" namespace
  use.go             (*App).Use, the optional interfaces (Initializer, AuthProvider, Seeder,
                     ViewsConsumer, BodyLimiter, PostBooter, AppMigrator),
                     (*App).SeedAll
  boot.go            (*App).Boot and its private steps
  serve.go           (*App).Serve — boot-if-needed, start the scheduler, graceful shutdown
  routes.go          RouteEntry, (*App).Routes()
  assemble.go        Assemble/LoadSiteConfig — the P14 config-driven entry
  enforcement_test.go the two enforcement-grep Go tests (AST/go-build based)
  isolation_test.go  the three TestTwoApps_* tests

modules/auth/
  module.go          ModuleConfig, Module, NewModule/Init/CurrentUser/Auth/Routes/Seed — the
                     always-on module wrapping the base models, the auth handlers and the
                     admin seed (the former core module + auth + seed packages, merged)

examples/demo/extramod/
  extramod.go        the P6 exit-criterion module: one model+table, one Authenticated route,
                     one job, one PublicConfig key
  extramod_test.go   TestApp_CoreAndExtramod_Boot — proves the exit criterion end to end

examples/demo/demomod/
  demomod.go, views.go   this app's own models/views/routes as a proper module.Module
                     (P6's third step)
```

## Carry-forward

P7's own scope inherits three specific gaps from here, all named in
`docs/migration/phases/P6-notes.md`'s own carry-forward ledger and repeated here for a reader who
opens this file without that one: `App`'s six-step `Boot` sequence has no seventh step for
actions/resources yet — **answered for resources by P7's first step: no seventh step, `Boot` step 1
hands the merged `views.Set` to any module implementing the fourth optional interface,
`ViewsConsumer` (decision #126), which is how `arcanum/modules/admin` gets the configs it serves. **Actions
are answered by P7's second step the same way**: no seventh `Boot` step either — an app hands its
`actions.Set` to `admin.New`, and the admin module cross-validates it against the merged `views.Set`
inside `UseViews`. **`HandleUserSensitiveFieldChange` (P3) now has its caller**: the admin update
path's `AfterWrite` hook, wired app-side (`examples/demo/demoactions.go`), closing the live TODO
orakel's `routes/auth/sessions.go:172` carried. And `demomod.Module.Views()`'s hand-stated field default is a standing reminder
that `Module.Views()` takes no registry parameter, so it cannot call `views.ApplyModelDefaults` the
way a live app can — worth reconsidering only if P7's real resource-CRUD work finds the pattern
recurring across more than one module.

P7's third step (files) adds one more pattern worth naming here, because it is the first module that
depends on something an app installs OUTSIDE the module system: `arcanum/modules/files` writes and reads
blobs through a `files.Storer` that extends `models.FileStore`, the injected store `models.File`'s
own URL compute and post-commit `AfterDelete` resolve against (decision #57). The module does NOT
install that global itself — a process-global write from framework code is exactly what G-20's
two-apps-in-one-process isolation keeps out — so `Init` VERIFIES it instead and refuses to boot when
the app installed a different store (decision #148). The same step also shows what a module does when
it needs transport configuration it cannot attach: `(*files.Module).BodyLimits()` states the
`server.BodyLimits.PerPath` entry its upload route needs and the app merges it (decision #154), and
`files.Options.ServeAuth` shows an app-chosen `AuthMode` on ONE route, with the Public default
carrying a framework-authored `WhyPublic` so G-4's "forgotten vs deliberate" distinction survives
(decision #149).

## Contract v2: config-driven composition (P14)

P14 (docs/16-cli.md, decisions #301-#319) added a second, GENERATED way to compose an app —
without changing anything above. `module.Module` stays frozen; `Use`/`Boot` keep their
semantics (Boot grew step 7, PostBoot, and the BodyLimiter merge in step 4 — see doc 16);
hand-wiring stays first-class (`examples/demo` is its standing proof). The additions:

- **`compose`** (new leaf): `Manifest` (arcanum-module.json), `SetupFunc`
  (`func(*compose.Context) (module.Module, error)` — the ONE uniform entry point a
  composable module exports), `Entry`, `Context` (strict `DecodeConfig`, depends-gated
  `Module(name)`, the framework-owned `Actions()`/`Erasure()`/`Changes()`, `App()`, `Logger()`).
- **Root**: `UseVersioned(m, version)` (feeds the semver migrator, doc 03),
  `Assemble(cfg, entries)` + `LoadSiteConfig`, the `BodyLimiter`/`PostBooter` optional
  interfaces, and `App.Module(name)` (the config path holds no constructor results in
  variables).
- **Every Setup-capable built-in** carries a checked-in `arcanum-module.json` and a
  `setup.go` adapter over its ordinary constructor. `payments` was hand-wire-only until
  F4 (decision #331): its `Callbacks` are app functions, so a dependent site module sets them
  through `(*payments.Module).SetCallbacks` from its own Setup.

Boot order is now SEVEN steps: the six above plus PostBoot (after jobs, before the route
dump) — the sanctioned home for post-migration work like erasure registration. Read
docs/16-cli.md for the CLI, config.json, manifests and the generated-code contract.

### Module-contributed commands (decision #326)

A module may contribute subcommands to the generated site binary (`./site createsuperuser`) by implementing the optional `command.Provider` interface
(`Commands() []command.Command`, package `core/command` — a leaf over `core/orm`, so
neither `core/module` nor `core/compose` raised its import ceiling) AND declaring the
same commands in its manifest's `commands` array. The manifest half lets `arcanum module list`, `arcanum vet` and the generated `--help` see commands without running Setup; the
AST vet checks the Go method and literal names; `Compose` checks the full set (names and
`NoDB`) and refuses a name contributed twice, naming both modules. `Assemble` is now
`Compose` (Setup only — no database) followed by `AssembleComposed` (New + UseVersioned
+ Boot), unchanged for callers; the generated main calls the halves separately so a
`no_db` command never opens the database. The framework contributes `recompute` to every
site. Details and a worked example: docs/16-cli.md, "The site binary's commands".

### App-namespace migrations from a module (decision #327)

A module may implement the optional `core.AppMigrator` interface (`AppMigrations() []database.Migration`, aliased `arcanum.AppMigrator`) to contribute steps to the **`app`**
namespace instead of its own. It is the config path's replacement for `Config.Migrations`
(which `Assemble` cannot set) and the home for **pre-framework steps**: Boot step 2 runs
the `app` namespace before every module namespace, so app Pre steps (then app Post steps)
run before ANY module's AutoMigrate — auth's included — regardless of where the module
sits in Use order. Steps merge with `Config.Migrations`, sort by semver, share the `app`
ledger row; a duplicate version (naming both contributors), an invalid version, or a step
with neither Pre nor Post refuses Boot. Typical use: drop or repair a legacy table a
framework model cannot migrate, or de-duplicate rows before a framework UNIQUE index.
Ordering and the legacy-ledger interaction: docs/03-migrations.md.

### Scheduler gate (F2, decision #329)

`Config.DisableScheduler` (zero value: scheduler ON, unchanged) makes `Serve` skip the
scheduler's Start/Stop and log `scheduler disabled by configuration`; jobs are still
registered at Boot step 6. config.json's `app.scheduler_enabled` feeds it on the
`Assemble` path (docs/01-config.md).

### A built-in module depending on another built-in (decision #429)

`modules/portal` (docs/17-portal.md) is the first BUILT-IN module to declare `depends` on other
built-ins (`["auth", "email"]`) rather than only on an app's own site modules — every prior addon
(`captcha`, `email`, `payments`) is only ever the DEPENDED-UPON side. Its `Setup` resolves both
through `ctx.Module(...)`, exactly the pattern `payments.SetCallbacks`'s doc comment already
describes for a dependent SITE module, now used between two framework modules:

```go
func Setup(ctx *compose.Context) (module.Module, error) {
    authMod, err := ctx.Module("auth")     // gated to this manifest's declared Depends
    emailMod, err := ctx.Module("email")
    a := authMod.(*auth.Module)            // the already-constructed instance; its own Init
    e := emailMod.(*email.Module)          // has not run yet — resolve live state lazily, in Init
    return New(cfg, a, e), nil
}
```

Portal's own `Init` then reads `a.Auth()`/`e.Mailer()`/`e.Renderer()` — never at `Setup` time,
since `Setup` only guarantees the dependency was CONSTRUCTED, not yet initialized (Boot's
Initializer step runs strictly after every module's `Setup` has already completed, in
Use-registration order — the same ordering `payments` relies on for `SetCallbacks` to be safe
before `Init` freezes it). A hand-wired app gets the equivalent guarantee by passing the
dependency's `*Module` value straight into the dependent module's own constructor
(`portal.New(cfg, authModule, emailModule)`) and activating both, in that order, via one
`(*arcanum.App).Use(...)` call before `Boot`.

The REVERSE direction — a host reaching INTO portal to register its own `Eligibility` rule via
`ctx.Module("portal")` — is the same mechanism read the other way: see docs/17-portal.md
("Eligibility: the one thing a host plugs in") for the worked example.
