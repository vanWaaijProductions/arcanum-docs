# 17 — Portal module

`arcanum/modules/portal` is a built-in module giving a non-staff audience (cast and crew, ticket
buyers — any account that is not an internal/admin user) passwordless login: an e-mailed,
single-use link that mints the `auth` module's PORTAL session (`docs/09-modules.md`'s "The
portal audience"). It depends on `auth` (its portal audience must be enabled), `email`
(delivery through its shared brand/templates) and `captcha` (the gate on the link request), and it
knows nothing about tickets, productions, or any other host domain at all — a host plugs in exactly
one interface, `Eligibility`, through the documented cross-module registration pattern (below).
Introduced in decision #429; decision #432 added the counted limits, the captcha gate, the
production boot refusals and the single eligibility interface.

This document does not replace the package's own doc comments (`portal/module.go`'s package
comment is the primary source); it exists so "what does this module need configured, how does a
host plug in, and what is its security posture" is answerable in one place, the way
`docs/13-addons.md` and `docs/14-cms.md` are for their own modules.

## Package map

```
portal/
  arcanum-module.json  manifest: depends ["auth","email","captcha"], the fifteen config keys, the command
  module.go            Module, New/Name/Models/Init/Routes/Jobs/Commands/WaitForMail
  config.go            Config, every default, validate (the every-environment refusals)
  setup.go             Setup (contract v2): resolves auth/email/captcha through ctx.Module, decodes config
  eligibility.go        Eligibility (alias of service.Eligibility), SetEligibility, the freeze
  models/
    link_token.go       LinkToken, table portal_link_token (TokenHash, Email both hidden:"true"), a deny-all Policy
  service/
    token.go             Tokens: Issue/Redeem/Purge — hashed, single-use, one transaction
    limits.go             Limits + the three counted limits, the capped warning
    login.go              Login: Request (background send), IsEligible
  mail/
    mail.go               NewRenderer (EN/NL templates on their OWN Renderer), Sender (full body + redacted copy)
    templates/            login.en.html, login.en.subject.txt, login.nl.html, login.nl.subject.txt
  routes/
    routes.go             the four RouteSpecs + handlers (login, verify, logout, session)
  jobs/
    cleanup.go             the hourly link-token purge job
  command/
    portallink.go          the portal-link development command
```

## The token: hashed, single use, one transaction

`LinkToken` (`models/link_token.go`, table `portal_link_token`) stores only `crypto.HashToken("arcanum.portal-login-token.v1:" + token)` — a domain-separated hash, the same convention `models.PortalSession`'s own `TokenHash`
documents, so a row copied between tables never validates. Its `Policy` is the zero-value
`&authorization.Policy{}`: every Read/Create/Update/Delete rule is left unset, which denies every
principal but System and an internal administrator (`core/orm/policy.go`'s `bypass()`) — no host,
and no admin view, ever lists a login token directly.

`Tokens.Redeem` (`service/token.go`) reads, checks and marks-used inside ONE
`database.WithTransaction` call, bound to a System principal throughout. The transaction's own
`BEGIN IMMEDIATE` (a RESERVED lock acquired at `BEGIN`, `core/database/transaction.go`) is what
makes eight concurrent `Redeem` calls on the SAME token serialize: each transaction's `BEGIN`
blocks until the previous one commits, so exactly one observes `UsedAt == nil` and wins —
`TestRedeemConcurrentExactlyOnce` is the regression test. The same mechanism
`modules/auth`'s `MintSession` uses for its own rotation-atomicity fix (decision #67).

An hourly job (`jobs/cleanup.go`, `@hourly`) purges every row older than the 24-hour retention window — see "Limits" below for why not sooner.

## Eligibility: the one thing a host plugs in

```go
type Eligibility interface {
    MayReceiveLink(ctx context.Context, normalizedEmail string) (bool, error)
}
```

A host sets exactly ONE, through `(*portal.Module).SetEligibility`. Two call shapes,
both documented in `eligibility.go`:

- **Config-driven (compose):** a host module declares `"depends": ["portal"]` in its own
  `arcanum-module.json` and reaches the already-built `*portal.Module` from its own `Setup`:

  ```go
  func Setup(ctx *compose.Context) (module.Module, error) {
      m, err := ctx.Module("portal")
      if err != nil { return nil, err }
      if err := m.(*portal.Module).SetEligibility(myRule); err != nil { return nil, err }
      ...
  }
  ```

  This works because `Setup` runs in dependency (topological) order (`core/compose`'s own
  contract) — portal's `Setup` always runs before a module that depends on it — and because
  registration only closes at `Init` time, which happens in a LATER, separate phase (`Boot`,
  strictly after every module's `Setup` has already run).
- **Hand-wired:** call `portalModule.SetEligibility(check)` directly on the constructed value,
  any time before `(*arcanum.App).Boot` runs (order relative to `Use` does not matter — only
  "before `Boot`" does, for the same reason the config-driven path works).

`SetEligibility` returns `ErrEligibilityFrozen` once `Init` has run — mirroring
`modules/payments`'s `SetCallbacks`/`ErrCallbacksFrozen` exactly, including the reasoning:
`Init` is the one point after which "who decides" must stop moving. A SECOND call returns
`ErrEligibilityAlreadySet`: there is exactly one check, so two modules cannot each think they own
who gets a link.

**With no check set, every address qualifies** and the limits below are the only brake — this is
the default on purpose, and it reverses decision #429's earlier fail-closed default (decision
#432). A site that needs the narrower rule writes it; a site that does not gets captcha, the short
TTL and four counted limits.
A check that returns an error sends nothing (it fails closed): an implementation that cannot
reach its own data must not be read as "yes".

The interface deliberately hands out no `*orm.Session`: a host that needs database access captures
its own when it builds the implementation, so a host can never act as the address's owner through
this hook. A host's own error from it (or from mail delivery) is only logged — by type, never by
address or token — and never reaches the HTTP caller.

## Login flow: same work, same time, for any address

`POST /api/portal/login` (`module.Public`, `WhyPublic` set — there is no session yet to gate login
on) normalizes the address, kicks off `Login.Request` in a background goroutine (tracked by a
`*sync.WaitGroup`, `(*Module).WaitForMail()` for tests), and answers `200 {"ok":true}`
IMMEDIATELY — before the background work has even started, let alone finished. A well-formed
unknown address, an ineligible address, and an eligible one are therefore answered identically in
both body and timing, so the answer can never be used to find out which addresses exist; only a
genuinely undecodable JSON body is `400`.

The background work, in order: normalize → the `Eligibility` check → `Tokens.Issue`,
which counts the three limits and inserts the row in ONE write transaction → render and send the
mail → done. Any step refusing simply stops; nothing downstream runs, and nothing is ever reported
back to the HTTP caller. A reached limit is not logged as a failure (it is an expected outcome);
only the site-wide cap logs, once an hour, naming no address.

## Limits: counted in the database, three windows plus two per client

| Limit | Window | Counted over | Config |
|---|---|---|---|
| per address | `link_ttl` | `portal_link_token.issued_at` | `per_address` (3) |
| per address | 24 h | `portal_link_token.issued_at` | `per_address_daily` (10) |
| whole site | 24 h | `portal_link_token.issued_at` | `daily_cap` (1000) |
| per client | 1 min | `middlewares.RateLimitPerIP` on `POST {prefix}/login` | `request_per_minute`/`request_burst` (10/10) |
| per client | 1 min | `middlewares.RateLimitPerIP` on `POST {prefix}/verify` | `redeem_per_minute`/`redeem_burst` (30/10) |

The first three are counted in the DATABASE, inside the same write transaction as the token
insert (`service/limits.go`, `Tokens.Issue`). That is what makes them survive a restart, hold
across two processes, and refuse two parallel requests that an
in-memory check would both let through: the transaction's `BEGIN IMMEDIATE` makes the second
request count a database that already contains the first one's row.
`TestIssueTwoParallelRequestsCannotBothPass` races eight callers against a limit of one.

The in-memory sliding-window limiter this module shipped before is **gone** (`service/limiter.go`
deleted): it forgot everything on restart and gave each process its own budget.

The two per-client limits are declared as `RouteSpec.Middleware`, named
`ratelimit:portal-request` and `ratelimit:portal-redeem`, so the boot route dump reports that the
routes are limited at all — a limiter composed into the handler works but is invisible there. They
are two SEPARATE `RateLimitPerIP` values, because one call is one budget: a client that spent its
request burst must still be able to redeem the link it already has.

Known limit, unchanged: `RateLimitPerIP` keys on `c.RealIP()` and lives in one process, so it is
per process and only as trustworthy as `server.trusted_proxies`.

## The captcha gate, and the production boot refusals

`POST {prefix}/login` runs behind two declared middlewares, in this order: the per-client limit
(`ratelimit:portal-request`) and then the captcha gate (`captcha:portal-request`). The limit comes
first on purpose — a flood is answered before any captcha round trip is attempted at all. The gate
is the `captcha` module's own `Middleware()`, which reads `captcha_token` out of the JSON body,
verifies it server-side, answers `400 {"error":"captcha verification failed"}` on failure, and
restores the body so the handler's own `c.Bind` still sees `email`. The refusal does not depend on
the address, so it reveals nothing (a known and an unknown address answer byte-for-byte alike).

Only the link REQUEST is gated. `verify` and `logout` are not: a person clicking a link they were
mailed has no widget to solve, and gating the redeem would lock them out of their own account.

`portal.captcha` has two values:

- `""` (default) — follow the `captcha` module's own resolved mode. The module must be composed
  (it is in `depends`); boot refuses a nil one.
- `"off"` — an explicit opt-out. No gate, and the captcha module need not be composed at all. In
  production this logs a `WARN` at **every** boot, deliberately unthrottled: an operator may
  genuinely need one deploy without the gate (a rollback, say), but it must never go quiet.

Boot refuses, in production only (`app.environment: "production"`):

| Refusal | Why |
|---|---|
| the mail transport is a mock (`Mailer().Sender()` is `*email.MockSender`) | the email module's `auto` driver silently becomes a mock when no SMTP host is set, so the site would answer `200 {"ok":true}` to every login and deliver nothing, with no signal anywhere |
| the captcha mode is not `required` (unless `captcha: "off"`) | `disabled` is no gate, and `optional` lets a request carrying **no** token through unchecked — exactly the shape a bot uses |
| `link_base_url` is not https | every login link would be e-mailed as a plaintext URL |

Each of the three, and each every-environment refusal, has its own boot test
(`modules/portal/boot_test.go`).

`account_idle_days` is validated but inert: see "Known gaps" below.

The cleanup job (`portal-link-token-cleanup`, `@hourly`) deletes rows whose `issued_at` is older
than 24 h — **not** used or expired rows as they happen. The two daily counts are
taken over those very rows, so deleting a token the moment it is redeemed would hand its address a
free slot. A used token is already unusable; keeping the row costs nothing but the row.

## Mail: a second Renderer, the shared Mailer

Portal ships its own English and Dutch login templates, embedded, on a SEPARATE
`*email.Renderer` it builds itself (`mail.NewRenderer`) — **not** by calling `.Register` on the
shared `email` module's own Renderer. Read `modules/email/render.go` before assuming otherwise:
that Renderer's `base`/`overlay` filesystem is fixed at `email.NewRenderer`'s own construction time
to the EMAIL package's embedded templates directory; `mailinglist.go`'s `opt_in.html` only resolves
because it is physically embedded inside `modules/email/templates/` (same Go package, same
`//go:embed`). A genuinely separate module cannot inject files into that FS, so it builds its own
Renderer instead — `mail.NewRenderer` does exactly that, laid out with `BrandData` read from the
shared email module's own `Renderer().Brand()` so portal's mail stays visually consistent without
needing its own brand config.

Delivery itself goes through the shared `*email.Mailer` (`Sender.Send`), so the send is archived,
retried and allow-listed exactly like any other mail an app sends.

Both templates print the link through the renderer's `secret` function, and `Sender.Send` renders
the mail TWICE from the same `LoginData`: the full copy is delivered and persisted as
`Email.Body` (tagged `hidden:"true"` — serialized by no answer, and read back only by the retry
job), the redacted copy goes in through `email.WithRedactedBody` and lands in
`Email.BodyRedacted`, which is the only body an administrator is ever shown (email decision
#419). An earlier shape — "send, then overwrite the stored `Body`" — is NOT what this
does, for two reasons: the generic ORM UPDATE deliberately never writes `Body`, so it was a
silent no-op (its own test was red on the merge), and the retry job resends the persisted `Body`,
so a body overwritten with a placeholder would deliver an unusable mail on the first retry.

`mail_language` (`en` default, `nl`) selects which of the two templates `Sender.Send` renders; a
parity test (`mail/mail_test.go`) proves both carry the same placeholders (the link exactly once,
the TTL number) from the same data, and that neither redacted copy carries a token.

## Routes and session separation

All four paths hang off `route_prefix` (default `/portal`) inside the server's own `/api` group.

| Route | Auth mode | Notes |
|---|---|---|
| `POST /api{prefix}/login` | `Public`, `WhyPublic` | always `200 {"ok":true}`; `400` only for an undecodable body |
| `POST /api{prefix}/verify` | `Public`, `WhyPublic` | `200 {"ok":true}` + cookie; `410 {"error":"link_expired"}`; `400 {"error":"link_invalid"}`; `500 {"error":"login failed"}` |
| `POST /api{prefix}/logout` | `Public`, `WhyPublic` | revokes server-side, clears the cookie; safe with no session |
| `GET /api{prefix}/session` | `Portal` | reads the already-resolved principal; never checks login itself |

`verify` splits its refusal in two: a token that
matches no row is `400 link_invalid`; a token that exists but is used or past its expiry is
`410 link_expired`, so the frontend can offer "ask for a new link" for the second case without
guessing. Both messages are fixed strings naming neither the address nor the token. Every
server-side failure of the sign-in itself — including the ambiguous-account case described
below — answers the one `500 login failed`, so the caller cannot tell them apart.

Every handler `return`s its own `ok`/`refuse` call immediately, so a denied body is structurally
exactly one JSON document — there is no code path that writes a refusal and then falls
through to a success write.

The `Portal` route mode mounts `middlewares.RequirePortal` over the auth module's portal resolver;
a portal session gets 401 on every `Authenticated`/`Admin`/`Internal` route and an internal session
gets 401 on `GET /api/portal/session` — the two audiences never cross, proved end to end in
`core/portal_fixture_test.go` + `core/portal_security_test.go` against a real booted app (a fixture
host, a seeded administrator, and a one-route internal/admin fixture module). These tests live in
`core` because they boot a whole app, and no module package (this one included) may import the
root package or `core`; `core` itself is the package that activates modules.

## A staff address through the portal login

A staff member's own address is not refused — the portal cannot start rejecting addresses for
being staff — but it gets a PORTAL session and nothing else. `ProvisionPortalUser` returns the
existing internal account for an exact address match (it does not create a second one), and
`verify` then calls `MintPortalSession`, never `MintSession`, so the principal is
`Portal(id, email)`: never admin, no grants.

`core/portal_staff_address_test.go` holds that true, because the failure mode would be silent
and total — a staff address that got an INTERNAL session this way would hand anyone who can read
that mailbox the admin interface, with no password:

- login + verify for the seeded administrator sets exactly ONE cookie, the portal one, and the
  account count for that address stays at one;
- that cookie is 401 on both the `Authenticated` and the `Admin` fixture route — and so is the
  same token presented under the INTERNAL cookie's name, because the two hash domains do not
  cross;
- the password login still works afterwards and its session still reaches the admin route; both
  sessions are live at once, each in its own audience.

**Ambiguous accounts.** Two accounts matching the address only case-insensitively cannot be
resolved, so `ProvisionPortalUser` fails closed with `auth.ErrAmbiguousAccount` and `verify`
answers the one generic `500 {"error":"login failed"}` — no cookie, nothing naming the address or
the duplication. The token is consumed either way, so a retry is the ordinary `410 link_expired`
rather than a second 500 to probe. Known limit, from `modules/auth`: SQLite's `LOWER` folds ASCII
only, so two addresses differing only in non-ASCII case are not detected as ambiguous.

The three POSTs sit behind the framework's Origin allowlist like every other mutating route —
nothing in this module exempts itself from it.

## The `portal-link` development command

`portal-link <address>` (decision #326's `command.Provider`) prints a fresh login link for an
eligible address to stdout and nothing else — no mail, so it works in a preview with no working
SMTP. It is ALWAYS declared, in both the manifest and `Commands()` — the
module-vs-manifest command set must agree for the exact instance a site's `Setup` built
(`core/commands.go`'s `matchDeclared`), so conditionally omitting it when `dev_link_command` is
false would break boot for every ordinary site. Instead, every invocation's `Precheck` refuses
immediately unless `dev_link_command` is `true`. `dev_link_command: true` is itself refused at
`Init` when `app.environment` is `"production"` — a development/preview-only affordance that must
never be live in production regardless of who flips the flag.

## Config

Full key-by-key reference: `docs/01-config.md`'s "Module keys: the portal module" table. Summary:
`route_prefix` (default `/portal`), `link_base_url` (absolute http(s); empty falls back to
`app.public_address`, Setup-only), `verify_path` (default `/portal/verify`), `link_ttl` (`5m`..`60m`,
default `15m`), the four counted limits `per_address` (3) / `per_address_daily` (10) /
`daily_cap` (1000), the per-client limits `request_per_minute` (10) / `request_burst` (10) /
`redeem_per_minute` (30) / `redeem_burst` (10), `captcha` (`""` follows the captcha module, `"off"`
is an explicit opt-out), `account_idle_days` (365, `0` = no aging), `mail_language` (`en`/`nl`),
`dev_link_command` (bool, default false, refused with `app.environment: production`).

Every field's zero value resolves to the default listed above, with ONE deliberate exception:
`account_idle_days` reads `0` as "no aging", because silently aging accounts a hand-wired app never
asked about would delete data. The config path still defaults to 365 — the manifest declares it, so
an absent key is already 365 by the time `Setup` sees it.

Boot refuses, in every environment: a `link_ttl` that does not parse or falls outside `5m`..`60m`;
a `route_prefix` that does not start with `/` or ends with one; a `link_base_url` that is empty or
not an absolute http(s) URL; a `verify_path` that does not start with `/`; any limit at zero or
below; a negative `account_idle_days`; an unknown `captcha` or `mail_language`; the portal audience
disabled (`auth.portal.enabled`); and `dev_link_command: true` under
`app.environment: "production"`.

## Known gaps, carried forward

- **The per-client limits** exist (`middlewares.RateLimitPerIP` on both POSTs,
  declared as named `RouteSpec.Middleware`). They key on `c.RealIP()`, so they are only as
  trustworthy as the operator's `server.trusted_proxies`, and they are per process.
- **A retried login mail can carry an expired link**: a mail retried after its token has expired
  carries a dead link; the person sees "expired" and asks again. The email module retries at 2, 4,
  8 and 16 minutes, so with the default `link_ttl` of `15m` the last two attempts can land late.
  Not fixed here.
- `account_idle_days` is declared and validated, but the aging job that reads it
  (`portal-account-aging`, and the `(*auth.Auth).ErasePortalAccountsIdleBefore` it would call)
  is NOT built yet. The key is inert until it lands; nothing deletes an account today.

## Tests

`modules/portal/service/token_test.go` (hashing, single use, expiry with an injected clock,
8-way concurrent redeem, the three counted limits), `login_test.go` (background send, the
default-allow eligibility, log privacy), `modules/portal/mail/mail_test.go` (EN/NL parity, the full body plus
the redacted copy), `modules/portal/routes/routes_test.go` (route table shape, the configurable
prefix), `modules/portal/command/portallink_test.go`, and
`modules/portal/{config,module,eligibility,boot,setup}_test.go` (the config key set against the
manifest and every boot refusal), and `core/portal_{fixture,security,staff_address}_test.go` (the
full fixture-host path: login → mail captured → verify → session → logout → session 401, plus
the security rules, one named test each: identical answers for known and unknown addresses,
tokens stored hashed and used once, the two audiences never crossing, the Origin check on the
POSTs, and one JSON document per refusal).
