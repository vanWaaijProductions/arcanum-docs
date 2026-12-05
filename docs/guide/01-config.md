# 01 — Config

## Loading semantics (ported from orakel `config.LoadFromEnv`)

1. `godotenv.Load()` — `.env` in the working directory; if that fails, try `.env` next to the
   executable (`filepath.Dir(os.Executable())`). A missing file is silently ignored.
2. `env.Parse(cfg)` (caarlos0/env/v11) fills the struct from environment variables using
   `env:"NAME"` / `envDefault:"..."` / `envSeparator:","` tags.
3. `Validate()` enforces invariants (below).

**Removed jank:** orakel's `LoadFromEnv` both returned an error *and* called `log.Fatalf` on
validation failure. Arcanum's `Load[T]() (*T, error)` only returns errors; the caller decides to
exit. There is also no framework-level global (`config.AppConfig` stays app-side if wanted).

## Extension pattern

The framework owns `config.Base`. An app embeds it:

```go
type AppCfg struct {
    config.Base
    SMTPHost string `env:"SMTP_HOST"`
    // ...
}
func (c *AppCfg) Validate() error { /* app rules */ }

cfg, err := config.Load[AppCfg]()
```

`Load[T]` runs `env.Parse` on the whole struct (env/v11 handles non-pointer embedded structs),
then `Base.Validate()`, then `T.Validate()` if `T` implements `config.Validator`.

## Framework env vars (`config.Base`)

| Var | Type | Default | Notes |
|---|---|---|---|
| `PORT` | string | `8080` | |
| `PUBLIC_ADDRESS` | string | (empty) | derived from Port by app when empty |
| `APP_ENV` | string | `development` | `development` / `staging` / `production`; production triggers strict validation |
| `LOG_LEVEL` | string | `info` | |
| `TIMEZONE` | string | `Europe/Amsterdam` | IANA name; validated via `time.LoadLocation`, cached |
| `CORS_ORIGINS` | []string | `http://localhost:3000,http://127.0.0.1:3000` | comma-separated (`envSeparator:","`) |
| `SECRET_KEY` | string | (empty) | HMAC signing key |
| `MAX_UPLOAD_SIZE_MB` | int64 | `10` | |
| `ADMIN_PAGE_SIZE` | int | `50` | app-wide admin list page size, exposed to frontend |
| `SCHEDULER_ENABLED` | bool | `false` | read by the framework only via config.json `app.scheduler_enabled` (default ON there) or a hand-wired `Config.DisableScheduler: !cfg.SchedulerEnabled`; see below |
| `DB_PATH` | string | `app.db` | local file path or `:memory:` (orakel default was `orakel.db` — set explicitly there) |
| `DB_PRIMARY_URL` | string | (empty) | `libsql://...` — remote Turso / embedded-replica primary (new) |
| `DB_AUTH_TOKEN` | string | (empty) | Turso auth token (new) |
| `DB_SYNC_INTERVAL` | duration | `0` | embedded-replica sync interval (new) |

## config.json — the config path (`arcanum build` sites)

A site composed by `arcanum build` does not use `config.Base`: its `config.json` is parsed by
`internal/sitecfg` (strict — an unknown key refuses), `${VAR}` placeholders resolve from the
environment at boot (`LoadSiteConfig`), and `Assemble` maps the app section onto `core.Config`.
Module blocks are typed by each module's `arcanum-module.json` (docs/16-cli.md). Every key below is
optional unless marked; an absent key is the framework default, and a config.json with none of
the F2 keys builds exactly the pre-F2 configuration (decision #329).

### App section (`"app"`)

| Key | Type | Default | Maps to / notes |
|---|---|---|---|
| `name` | string | — | app name (logs, `compose.AppInfo`) |
| `environment` | string | **required** | `"production"` / anything else; drives captcha mode, email allowlist, `dev_mode: "auto"` |
| `db.path` | string | **required** | SQLite/libsql file |
| `db.canonical_time` | switch | false | F11/FR-20: `database.Options.CanonicalTime` — every `time.Time` argument binds as UTC text in `database.CanonicalTimeLayout` (`2006-01-02 15:04:05.000000000+00:00`, fixed width), every scanned `time.Time` comes back in UTC. Off = go-libsql's RFC3339Nano in the value's own zone, as before. Turn it on together with a `database.NormalizeTimestampsMigration` step (docs/03), or old rows and new parameters are in different layouts (decision #355) |
| `db.synchronous` | string | none | F11/FR-22: `database.Options.Synchronous` — `OFF`, `NORMAL`, `FULL` or `EXTRA` for `PRAGMA synchronous` on every connection; absent = go-libsql's default **FULL** (the mattn binary ran NORMAL). Other values refuse (decision #357) |
| `public_address` | string | — | `compose.AppInfo.PublicAddress` |
| `cors_origins` | []string | — | CORS + `Origin.Allowed`; an entry may be a comma-separated `${VAR}` |
| `default_role_name` | string | — | `models.SetDefaultRoleName` |
| `shutdown_timeout_seconds` | int | 10 | `Config.ShutdownTimeout` |
| `public_config` | object | — | merged into `GET /api/config` |
| `scheduler_enabled` | switch | **true** | false → `Config.DisableScheduler`: `Serve` does not start the scheduler and logs `scheduler disabled by configuration`; jobs are still registered. `"${SCHEDULER_ENABLED}"` works; an unset variable keeps ON (F2) |
| `server.redact_path_prefixes` | []string | none | `server.Config.RedactPathPrefixes`: a logged path starting with one becomes `<prefix>REDACTED` (QR tokens, voucher codes) |
| `server.redact_query_params` | []string | none | **appended** to `server.DefaultRedactedQueryParams` (token, code, key, secret, password, access_token, id_token, refresh_token); config cannot drop the defaults |
| `server.origin_exempt_paths` | []string | none | `Origin.ExemptPaths`: exact path or Echo route pattern skipping the Origin allowlist (a signed payment webhook). Each entry is a CSRF-layer hole |
| `server.trusted_proxies` | []string | none | `server.Config.TrustedProxies`: the reverse proxies whose forwarding header is believed. CIDR ranges (`203.0.113.0/24`) or the words `loopback`, `private`, `link-local`; one `"${VAR}"` entry may carry a comma-separated list. Only what is listed is trusted. None = the address of the connection, no header read (see "Behind a reverse proxy" below). A bad entry refuses the load, naming the key |
| `server.client_ip_header` | string | `x-forwarded-for` | `server.Config.ClientIPHeader`: the header the trusted proxy carries the client address in, `x-forwarded-for` or `x-real-ip` (any letter case). Does nothing until `trusted_proxies` is set. Any other value refuses the load |
| `server.security_headers.dev_mode` | switch | false | `SecurityConfig.DevMode` (suppresses HSTS only). `true`, `false`, `"auto"` (= on unless `environment` is `production`), or `"${VAR}"` |
| `server.security_headers.hsts_max_age_seconds` | int | 0 | 0 = one year; -1 = no HSTS header; other negatives refuse |
| `server.security_headers.hsts_exclude_subdomains` | bool | false | drops `includeSubDomains` |
| `server.security_headers.hsts_preload` | bool | false | adds `preload` (validated: needs subdomains + ≥1 year) |
| `server.security_headers.content_security_policy` | string | none | emitted as `Content-Security-Policy` |
| `server.security_headers.csp_report_only` | bool | false | emit as `…-Report-Only` |
| `atomic_migrations` | switch | false | F7: `Config.AtomicMigrations` — the legacy-ledger conversion and every pending migration of every namespace run in ONE transaction (`database.RunAtomic`); a failed boot leaves the database unchanged. Inside it FKs are checked once before COMMIT (ON DELETE actions do not fire in a step) and a step must use only the `*sql.DB` it is handed (decision #335) |
| `acknowledge_ledger_conversion` | switch | false | F7 (R9): allows the ONE-WAY conversion of a legacy INTEGER `schema_migrations` ledger on a database that holds data; without it such a database refuses to boot (`database.ErrLedgerConversionNotAcknowledged`) before writing anything. Typically `"${ARCANUM_ACK_LEDGER_CONVERSION:-false}"`, set once, after a file backup. Empty databases and semver ledgers never need it |
| `retain_undeclared_columns` | switch | false | F12/A1 (design FR-20): AutoMigrate never DROPs a live column its model does not declare; one WARN line per table names the retained columns; `MigrationPlanWithOptions` reports `RETAIN_COLUMN` instead of `DROP_COLUMN`; an FK on a retained column is not drift, and a rebuild for a declared column carries the retained columns (type, UNIQUE, NOT NULL, DEFAULT), their FKs and explicit indexes. Turn it on BEFORE shipping a release that adds a column (e.g. `user.kind`), so a binary rollback keeps the column and its data. Off = the historical drop behaviour (`core.Config.RetainUndeclaredColumns`, `database.Migrator.RetainUndeclaredColumns`) |
| `orm.unbound_principal` | string | `deny` | F14/A6 (design FR-24a): what the app's unbound root ORM session (the one every module `Init` receives) does on a model that declares a `Policy`: `deny` answers `orm.ErrNoPrincipal`; `warn` logs one WARN line per model, operation and caller file:line and proceeds as System (the migration aid while call sites move to `session.As(principal)`). Absent or `""` = `deny`; any other value refuses. Placeholder-capable. Models without a `Policy` are unaffected (`core.Config.UnboundPrincipal`, `orm.Options.UnboundPrincipal`) |
| `require_policies` | switch | false | F16/A10 (design O.8): boot step 3 refuses every registered model without an `authorization.Policy`, naming them all, so "a model nobody thought about" cannot ship. The auth module's identity tables (`user`, `role`, `session`, `portal_session`, `login_failure`, `role_grant`, `file`) are exempt by Go type; every other model needs a policy or a `policy_exempt` entry. Off = nothing is checked (`core.Config.RequirePolicies`) |
| `policy_exempt` | object (identifier → reason) | — | F16/A10: models `require_policies` does not demand a policy of, each with a non-empty reason (logged at boot). An entry with an empty reason, naming an unregistered model, or naming a model that HAS a policy refuses boot, on or off (`core.Config.PolicyExempt`) |

**Recommended production setting (F16, decision #413).** A NEW site starts with
`"orm": {"unbound_principal": "deny"}` (the default; write it out) and `"require_policies": true`, so every
model it adds needs a policy before it boots and nothing reaches a policy model without a principal.
An EXISTING site (orakel, cuetone) migrates in stages and changes nothing until it chooses to:
1. `retain_undeclared_columns: true` first (rollback safety);
2. declare policies model by model with `orm.unbound_principal: "warn"`; run the full test/B0 suite and
   read the WARN lines (`orm: unbound session on a policy model …`, one per call site);
3. convert each listed call site to `session.As(principal)` (request principal, or `authorization.System("reason")`
   for jobs/webhooks) until a full run logs zero such lines;
4. flip to `deny`, then turn on `require_policies` (exempting with reasons only what is genuinely public
   reference data); boot names every model still missing a policy;
5. only then, owner-triggered: `auth.grants.enabled` and `admin.gate: "internal"`.
cuetone today: none of these keys is set, so it runs exactly as before (verified in F16: identical route
table and model list, suite green).

A **switch** is a JSON bool or a string: a `strconv.ParseBool` spelling, a whole-string
`"${VAR}"`, or `"auto"` where the key documents it. Absent, `null`, `""` and an unset variable
all mean "default".

**Placeholder defaults (F7, decision #336).** Every app-section string and list entry also accepts
`"${VAR:-default}"`: the literal default applies when the variable is unset OR empty. It is how a
site states a default that differs from the key's own, e.g. orakel's jobs-off-unless-enabled:
`"scheduler_enabled": "${SCHEDULER_ENABLED:-false}"` (an absent key or plain `"${SCHEDULER_ENABLED}"`
still means ON). Since F9 (FR-18, decision #350) module blocks take the form too (below).

### Module keys added in F2

| Module.key | Type | Default | Notes |
|---|---|---|---|
| `auth.insecure_cookie` | bool (switch since F7) | false | true drops the session cookie's Secure flag (local dev over http). Never in production. F7 adds `"auto"` (below) |
| `auth.dummy_hash_cost` | int | 0 (= cost 11) | bcrypt cost of the unknown-user timing hash; set it to your stored hashes' cost (10 for orakel's legacy hashes) |
| `email.allowlist` | []string | none (allow all) | outside development only; an entry may be a comma-separated `${EMAIL_ALLOWLIST}` |
| `email.retention_days` | int | 0 (no job) | positive adds the daily `email-retention` job anonymizing delivery-log rows older than N days |

### F10: module keys

Both are opt-in; absent, every answer and URL is byte-for-byte what it was (cuetone sets neither).

| Module.key | Type | Default | Notes |
|---|---|---|---|
| `files.store.normalize_base_url` | bool | false | FR-20 (decision #352): normalise the EFFECTIVE base (`store.base_url`, else `app.public_address`) like `config.Base.GetBasePath`: `":8080"` → `http://127.0.0.1:8080`, `"host:8080"` → `http://host:8080`; trailing slashes are dropped, so a file URL never carries `//api/uploads/`. Empty, `"/"` or a rooted `"/prefix"` stays root-relative. A base that cannot become an absolute http(s) URL (another scheme, surrounding whitespace, a query or fragment, no host) refuses the boot. Without it a bare `":8080"` yields the broken `":8080/api/uploads/…"`. Orakel: `"files": { "store": { "normalize_base_url": true } }` |
| `payments.texts.record_lookup_failed` | string | `record lookup failed` | FR-21 (decision #353): the webhook's 500 text when the site's `Resolve` callback errors (a database error). Orakel's was `ticket lookup failed`. The error itself is logged, never sent. Hand-wired: `ModuleConfig.Texts.RecordLookupFailed`; a bare `payments.WebhookHandler` keeps the default |

F10 also restores the swag `// @name workflows.*` pins on `core/workflows` (decision #354, no key).

### Module key added in G11: the files upload grant

Opt-in; absent or empty, the upload route is `Admin` exactly as before.

| Module.key | Type | Default | Notes |
|---|---|---|---|
| `files.upload_grant` | string | — (Admin only) | a grant name: the upload route becomes `Internal` and admits administrators and internal accounts holding this grant (403 for other internal accounts, 401 for portal and anonymous). The files module declares the grant, so `auth.grants.enabled` loads it; a malformed name refuses boot. Size limit and image handling unchanged. Details: docs/12-admin.md, "Uploads for grant holders" |

### F9: module keys and `${VAR:-default}` in module blocks

**Placeholder defaults in module blocks (FR-18, decision #350).** A non-secret module key accepts
`"${VAR:-default}"` like the app section: the default applies when the variable is unset OR empty,
is typed by the key's schema exactly like an environment value (`"${MAX_UPLOAD_SIZE_MB:-10}"` on
the int `files.max_mb` is the integer 10), and wins over the manifest's own default. It is
type-checked at `arcanum build` time too. A **secret** key refuses the form (the default would be
secret material in `config.json`, decision #305); an object key cannot be a placeholder at all.
Plain `"${VAR}"` is unchanged. Orakel: `"files": { "max_mb": "${MAX_UPLOAD_SIZE_MB:-10}" }` keeps
10 decimal MB when the variable is unset (not the module's 10 MiB).

| Module.key | Type | Default | Notes |
|---|---|---|---|
| `payments.allow_unconfigured` | bool | false | FR-16 (decision #349): an empty `api_key` boots the not-configured mode instead of refusing the boot. No Mollie client is built and nothing contacts Mollie; the webhook answers per `unconfigured_webhook`; a site's purchase answers 503 `texts.not_configured` through `(*payments.Module).RequireConfigured()` / `NotConfiguredResponse` |
| `payments.unconfigured_webhook` | string `not_configured`\|`ok` | `not_configured` | the not-configured webhook's answer: 503 `{"error": texts.not_configured}`, or `ok` = 200 `{"status":"ok"}` (orakel's, which also stops Mollie retrying) |
| `payments.texts.not_configured` | string | `payments not configured` | the 503 text (orakel's exact text is the default); unknown `texts` keys refuse the boot |

FR-17 (`views.ResourceConfig.PublicReadOnAdminRoutes`, docs/12) and FR-19 (docs/16) add no config
keys; FR-15 changes no key: SecurityHeaders now precedes the body limit, so a 413 carries the
security headers (`core/server/doc.go`, decision #348).

### F8 adds no config keys

F8's opt-ins (FR-11..FR-14) are all Go-side: `views.ResourceConfig.NestedWrites` /
`RejectUnknownNested` (docs/12), `module.RouteSpec.Middleware` (docs/09) and
`auth.UserFrom/RoleFrom/IsAdmin` (docs/09). No `config.json` key, no manifest key and no
generated-file change, so a site does not regenerate for F8.

### Module keys added in F7

| Module.key | Type | Default | Notes |
|---|---|---|---|
| `auth.insecure_cookie` | switch | false | now also `"auto"`: drops Secure only when `app.environment` is `development` AND `app.public_address` starts with `http://` (orakel's local-dev rule). `true`/`false`/`"${VAR}"` unchanged (decision #339) |
| `files.max_mb` | int | 0 (= `max_bytes`/default) | upload cap in DECIMAL megabytes (1 = 1 000 000 bytes, orakel's `MAX_UPLOAD_SIZE_MB` unit); usually `"${MAX_UPLOAD_SIZE_MB}"`. Exclusive with `max_bytes` (decision #341) |
| `files.exact_body_limit` | bool | false | true caps the WHOLE upload request body (multipart framing included) at exactly the limit: a file of exactly N MB is 413, as in orakel. Default adds 64 KiB headroom |

### Module keys added in F4–F6

| Module.key | Type | Default | Notes |
|---|---|---|---|
| `payments.api_key` | string (secret) | — (required) | Mollie API key; empty refuses the boot (unless F9 `allow_unconfigured`). Outside `app.environment` "production" a key that does not start with `test_` refuses the boot. Composing payments also needs a site module that calls `SetCallbacks` (decision #331) |
| `payments.base_url` | string | Mollie's API | test stand-in URL, including `/v2` |
| `payments.webhook_path` | string | `/api/payments/webhook` | full path under `/api/`; orakel: `/api/tickets/webhook`. Add it to `app.server.origin_exempt_paths` |
| `payments.metadata_key` | string | `reference_id` | payment-metadata member the webhook verifies; orakel: `ticket_id` |
| `payments.simulate_payment` | bool | false | development only, refused elsewhere |
| `payments.http_timeout_seconds` | int | 0 (= 10 s) | Mollie client timeout |
| `auth.rehash_cost` | int | 0 (off) | rehash-on-login: a stored bcrypt hash below this cost is rewritten at it after a successful login (orakel: 11). With `dummy_hash_cost` absent the unknown-user dummy follows it |
| `auth.portal.enabled` | bool | false | F13/A5: the portal audience (non-staff accounts, e.g. ticket buyers): a `portal_session` table (only when on), its own cookie, hash domain and rotation, no Bearer fallback, `module.Portal` routes, the `user(portal)` erasure strategy. Off: no table, and a `module.Portal` route refuses to boot (decision #390) |
| `auth.portal.cookie_name` | string | `portal_session` | must differ from `auth.cookie_name` (boot refuses) |
| `auth.portal.cookie_path` | string | `/` | narrow it to the portal API prefix (orakel: `/api/portal`) once the frontend is checked |
| `auth.portal.session_ttl` | string (Go duration) | `168h` | portal session lifetime; a non-positive or unparsable value refuses boot |
| `auth.grants.enabled` | bool | false | F16/A9 (design FR-26): named grants on roles in a `role_grant(role_id, grant)` table (registered only when on), loaded into every internal principal (`Authenticated`, `Admin`, `Internal` routes) restricted to the names an activated module declares (`arcanum.GrantDeclarer`); a grant-read failure is a 500, never "no grants". Login/status gain `can_use_admin` (internal and (admin or any declared grant)). Off: no table, no grants, no `can_use_admin` |
| `admin.gate` | string | `admin` | F16/A9: `admin` mounts every non-public admin route `module.Admin` (unchanged). `internal` mounts them `module.Internal`: any internal account, the model policies decide; a non-admin then sees only resources whose model has a `Policy` (404 and absent from `/resources` otherwise), gets `read_only` on fields it can never write, and never runs row actions, write hooks or policy-less nested children (403). Any other value refuses boot. Use it with `auth.grants` |
| `email.mailing_list.texts.*` | string | English | named overrides for every mailing-list page/message (`subscribe_success`, `confirm_*_{title,body}`, `unsubscribe_*`, `lang`, `opt_in_subject`, …; full list in the email manifest). Unknown keys refuse boot |
| `email.mailing_list.captcha.mode` | string | `off` | `off` / `optional` (an EMPTY token passes; WARN outside development) / `required` (needs `secret`) |
| `email.mailing_list.captcha.secret` | string (secret) | — | siteverify secret; set under `off` refuses boot |
| `email.mailing_list.captcha.expected_hostname` | string | — | refuse tokens solicited on another hostname |

Example:

```json
{
  "app": {
    "environment": "${APP_ENV}", "db": { "path": "${DB_PATH}" },
    "cors_origins": ["${CORS_ORIGINS}"],
    "scheduler_enabled": "${SCHEDULER_ENABLED}",
    "server": {
      "redact_path_prefixes": ["/api/qr/", "/api/tickets/voucher/"],
      "origin_exempt_paths": ["/api/payments/webhook"],
      "security_headers": { "dev_mode": "auto" }
    }
  },
  "modules": {
    "auth":  { "cookie_name": "orakel-session", "insecure_cookie": "${INSECURE_COOKIE}", "dummy_hash_cost": 10 },
    "email": { "allowlist": ["${EMAIL_ALLOWLIST}"], "retention_days": 365 }
  }
}
```

### Behind a reverse proxy: the client address

The server decides the address of each client once, and everything that names a client uses that
answer: the per-IP rate limits (login, register, the mailing list, any route a site limits), the
`ip` stored on a session at login, and the address a captcha check sends to its provider.

**Default (no `trusted_proxies`): the address of the connection.** `X-Forwarded-For` and
`X-Real-IP` are not read at all. A client can write any header it likes, so a header is only safe
to believe when the connection came from a proxy the site runs. This is secure, and it is what
echo v4.16.3 and later do on their own. The price: behind a reverse proxy every visitor looks like
the proxy and shares one rate-limit bucket until the site names the proxy.

**With `trusted_proxies`:**

- A header is believed only for a connection that came from a listed proxy. A request from anyone
  else is taken at its connection address, whatever its headers say.
- For `x-forwarded-for` the client is the **right-most address that is not itself a trusted
  proxy**. A visitor who writes `X-Forwarded-For: 192.0.2.1` gets that value pushed to the left by
  the address the proxy appends, and it is ignored.
- For `x-real-ip` the single address in the header is used.
- Only what is listed is trusted. A CIDR range does not also trust loopback or private addresses;
  say `loopback` or `private` as well if the proxy is there.
- A header that holds something that is not an address is not believed; the connection address is
  used.

Refused when the configuration loads (never turned into a wider trust): text that is not a CIDR
range, a bare address (write `203.0.113.7/32`), an empty entry, a range that matches every address
(`0.0.0.0/0`, `::/0`) and a header other than the two above.

A proxy on the same host (it connects from `127.0.0.1` or `::1`):

```json
"server": { "trusted_proxies": ["loopback"] }
```

A proxy on a private network. The narrowest range that holds the proxy is best, because every
host in the range is believed; the word `private` stands for `10.0.0.0/8`, `172.16.0.0/12`,
`192.168.0.0/16` and `fc00::/7`:

```json
"server": { "trusted_proxies": ["10.0.0.5/32"] }
```

From the environment, with `TRUSTED_PROXIES=loopback,10.0.0.0/8` set on the host:

```json
"server": {
  "trusted_proxies": ["${TRUSTED_PROXIES}"],
  "client_ip_header": "${CLIENT_IP_HEADER:-x-forwarded-for}"
}
```

**What must be true of the proxy.** It must put the address it saw on the connection into the
header the site is configured for: by *appending* to `X-Forwarded-For`, or by overwriting
`X-Real-IP`; never by passing the client's own value through unchanged. If it passes the header
through, the visitor's value is the right-most entry and is believed. The server cannot check
this. Test it once after the change: log in through the proxy while sending
`X-Forwarded-For: 192.0.2.1`, and look at the `ip` of the new `session` row; it must be your own
address, not `192.0.2.1`. The server should also not be reachable except through the proxy,
because a trusted range is believed from every host in it.

### Module keys added in G11: e-mail brand and templates

Both are opt-in. Absent or empty, every e-mail and mailing-list page is byte-for-byte what it
was (pinned by `modules/email/testdata/golden/`). Overlay rules and the data each built-in
template receives: docs/13-addons.md, "Brand and templates from config".

| Module.key | Type | Default | Notes |
|---|---|---|---|
| `email.brand.org_name` | string | — | e-mail `<title>`, logo alt text, " — Org" in the mailing-list page titles |
| `email.brand.logo_url` | string | — | absolute `http`/`https` URL with a host; anything else refuses boot |
| `email.brand.primary_color` | string | — (neutral `#2b2b2b`) | `#rrggbb` or `#rgb` (stored lowercase `#rrggbb`); anything else refuses boot |
| `email.brand.footer_text` | string | — (no footer) | plain text, HTML-escaped, newlines become `<br>`; overlay `layout.html` for markup |
| `email.brand.lang` | string | `en` | language tag of the e-mails (and the pages, unless `mailing_list.texts.lang`); a malformed tag refuses boot |
| `email.templates_dir` | string | — (built-in only) | directory of template files that replace the built-in ones by file name; relative to the working directory. A missing directory, or a `*.html`/`*.txt` file in it that does not parse, refuses boot |
| `email.redacted_placeholder` | string | `[hidden]` | text the redacted copy of a mail prints in place of every value a template passes through `secret`; HTML-escaped |

```json
"email": {
  "brand": { "org_name": "Acme", "logo_url": "https://cdn.example.com/acme.png",
             "primary_color": "#0a7f5a", "footer_text": "Acme Ltd, 1 Main Street", "lang": "nl" },
  "templates_dir": "${EMAIL_TEMPLATES_DIR}",
  "redacted_placeholder": "[verborgen]"
}
```

### Module keys: the portal module

Decision #429. The `portal` module (docs/17-portal.md): e-mailed-link login for a non-staff
("external") audience, depending on `auth` (its portal audience must be enabled,
`auth.portal.enabled`), `email` and `captcha`.

| Module.key | Type | Default | Notes |
|---|---|---|---|
| `portal.route_prefix` | string | `/portal` | roots the four portal routes inside `/api`; must start with `/`, no trailing `/` |
| `portal.link_base_url` | string | `app.public_address` | base the login link is built on: `<link_base_url><verify_path>?token=<token>`; must be an absolute http(s) URL, https in production |
| `portal.verify_path` | string | `/portal/verify` | the frontend verify page, appended to `link_base_url`; must start with `/` |
| `portal.link_ttl` | duration | `15m` | how long an issued login link stays redeemable, `5m`..`60m` |
| `portal.per_address` | int | 3 | login links one address may receive within one `link_ttl`; counted in the database |
| `portal.per_address_daily` | int | 10 | login links one address may receive per 24 h; counted in the database |
| `portal.daily_cap` | int | 1000 | login links the whole site may send per 24 h; counted in the database, warns once an hour when reached (naming no address) |
| `portal.request_per_minute` | int | 10 | per-client rate limit on `POST <route_prefix>/login` |
| `portal.request_burst` | int | 10 | burst allowance for `request_per_minute` |
| `portal.redeem_per_minute` | int | 30 | per-client rate limit on `POST <route_prefix>/verify` |
| `portal.redeem_burst` | int | 10 | burst allowance for `redeem_per_minute` |
| `portal.captcha` | string | `""` | `""` follows the captcha module's own resolved mode (required in production); `"off"` is an explicit opt-out that warns at every boot in production |
| `portal.account_idle_days` | int | 365 | days an external account may go without a portal session before the aging job erases it; `0` = no aging. Internal accounts are never touched. The aging job itself is not built yet, so this key is inert today |
| `portal.mail_language` | string | `en` | `en` or `nl`; anything else refuses boot |
| `portal.dev_link_command` | bool | false | enables the `portal-link` development command (prints a login link to stdout instead of sending mail); refused at boot when true and `app.environment` is `production` |

Every limit refuses boot at zero or below, and `account_idle_days` refuses a negative value.

```json
"portal": {
  "link_base_url": "${PORTAL_BASE_URL}",
  "verify_path": "/members/verify",
  "link_ttl": "15m",
  "mail_language": "nl",
  "dev_link_command": "${PORTAL_DEV_LINK_COMMAND}"
}
```

## Orakel-specific vars (stay in orakel's extension struct)

`FRONTEND_URL`, `SWAGGER_ENABLED` (default true), `REGISTRATION_ENABLED` (default false),
`SMTP_HOST`, `SMTP_PORT` (587), `SMTP_USER`, `SMTP_PASSWORD`, `SMTP_FROM_NAME`, `SMTP_FROM_EMAIL`,
`EMAIL_ALLOWLIST` (comma-separated), `EMAIL_RETENTION_DAYS` (365), `MOLLIE_API_KEY`,
`MOLLIE_BASE_URL`, `TURNSTILE_SECRET`, `TURNSTILE_SITE_KEY`, and `ENABLE_SIMULATE_PAYMENT`
(orakel reads this one directly via `os.Getenv` in `SimulatePaymentEnabled()` — deliberate opt-in,
gated strictly on the literal value `"1"`).

Orakel helper methods to re-create app-side: `SMTPConfigured()` (host+user+password+from all set),
`MollieConfigured()` (API key set), `EmailAllowed(addr)` (case-insensitive allowlist; empty list
allows all), `GetFrontendURL()` (FrontendURL if set, else GetBasePath), `SimulatePaymentEnabled()`,
`DisplayLocation()` (global AppConfig location or UTC).

## Validation rules (`Base.Validate`)

1. **SECRET_KEY**: required when `APP_ENV=production`; when set (any env), must be ≥ **32 bytes**
   (`minSecretKeyLength = 32`, the HMAC-key entropy floor).
2. **TIMEZONE**: must load via `time.LoadLocation`; the `*time.Location` is cached on the struct.
3. **CORS_ORIGINS** in production: must be non-empty, and no entry (after TrimSpace) may equal a
   dev default (`http://localhost:3000`, `http://127.0.0.1:3000`).
4. Orakel had a **disabled** production check for `TURNSTILE_SECRET` (commented out pending deploy
   pipeline plumbing — "AUDIT-2026-21-008"). While off, captcha verification silently passes when
   the secret is missing. This is orakel's concern; note it when the app extension is written.

Orakel also logged the final CORS allowlist at startup for auditability ("M9") — keep that in the
app's boot code, not the framework.

## Helpers (ported to `Base`)

- `Location() *time.Location` — cached zone; **UTC fallback** when config is nil/unvalidated
  (tests that bypass Load).
- `GetBasePath() string` — `":8080"` → `http://127.0.0.1:8080`; no `http` prefix → prepend
  `http://`; otherwise returned as-is.
- `IsLocalDev() bool` — true when `GetBasePath()` starts with `http://` (no public HTTPS address).
- `IsProduction() bool` — `AppEnv == "production"` (new convenience).

## Test cases

1. Empty env → all defaults applied (Port 8080, Timezone Europe/Amsterdam, dev CORS defaults,
   AdminPageSize 50, DBPath app.db).
2. SECRET_KEY 31 bytes → error; 32 bytes → ok; empty + production → error; empty + development → ok.
3. Production + empty CORS → error; production + list containing `http://localhost:3000` → error;
   production + real origin only → ok.
4. Invalid TIMEZONE → error; valid → `Location()` non-UTC; nil / unvalidated → `Location()` == UTC.
5. `Load[AppCfg]` with embedded Base: both Base vars and extension vars parsed; extension
   `Validate()` invoked and its error propagated.
6. Validation failure → `Load` returns error (process does not exit).
7. CORS comma splitting; `GetBasePath` for `:8080` / `example.com` / `https://x`; `IsLocalDev`.
