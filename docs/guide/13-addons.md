# 13 — Service addons: email, payments, captcha

`arcanum/modules/email`, `arcanum/modules/payments` and `arcanum/modules/captcha` are the three optional feature modules
migration phase P8 ports from orakel's service layer (`docs/migration/01-MASTER-PLAN.md` P8,
`02-SURFACE-MAP.md` Group 7, risks R5/R25, decisions #161-194). Each is a `module.Module` an app
activates with `arcanum.App.Use` like any other — none of the three is required, and an app that
needs none of them boots without importing any of these packages at all.

This document is written at P8 close-out, the way `docs/09-modules.md` was written at P6's and
`docs/12-admin.md` at P7's. It does not replace the packages' own doc comments (`email/module.go`,
`payments/doc.go`, `captcha/doc.go` remain the source of truth if this document and they ever
disagree); it exists so "what does this addon need configured, how do I wire it into an app, and
what is its security posture" is answerable in one place per addon, without cross-referencing four
decision-log sections and three package doc comments by hand.

**Read the individual skills for implementation depth** — `.claude/skills/arcanum-email/SKILL.md`,
`.claude/skills/arcanum-payments/SKILL.md`, `.claude/skills/arcanum-captcha/SKILL.md`. This
document is the "which addon, which config field, which security invariant" index across all
three; the skills are the "how do I change this code correctly" reference for each.

## The one theme that runs through all three: unconfigured must be a boot error

R5's own risk-register entry names the exact failure the ported originals shared: **"Captcha and
email fail OPEN by design"** — `captcha.Verify` returned `nil` (verification PASSES) when
`TURNSTILE_SECRET` was unset, and `email/{service,retry,resend}.go`'s `if config.AppConfig != nil && !EmailAllowed(...)` pattern meant an unconfigured process mailed everyone. Every P8 module's
constructor now refuses to build at all — not merely to work correctly — when a security-relevant
field was left unset in a context where that is dangerous:

| Module | Refuses to build when… | Constructor |
|---|---|---|
| `email` | `Config.Sender` is nil OR `Config.Environment` is empty | `email.NewMailer(session, cfg)` |
| `email` (mailing list) | `MailingListConfig.Enabled` and (`SigningSecret` < 32 bytes OR `BaseURL` == "") | `(*Module).Init`, via `MailingListConfig.validate()` |
| `payments` | `Config.Provider` is nil, OR `Callbacks.Resolve`/`Apply` is nil, OR `ModuleConfig.Environment` is empty, OR `SimulatePayment` is true while `Environment != payments.Development`, OR the Mollie API key does not start with `test_` while `Environment != payments.Production` | `(*Module).Init`, via `ModuleConfig.validate()`; composed from config (F4): also "no module called `SetCallbacks`" |
| `payments` (Mollie driver) | `MollieConfig.APIKey` is empty | `payments.NewMollieProvider(cfg)` |
| `captcha` | the resolved `Mode` is `ModeRequired` and `Secret` is empty | `captcha.NewVerifier(cfg)` |

This is decision #161's R5/G-7 shape ("Mailer construction without an explicit allowlist/
environment decision is a boot error"), applied identically to every P8 addon that followed it —
`payments.NewMollieProvider`/`payments.ModuleConfig.validate` (decision #182/#186) and
`captcha.NewVerifier` (decision #189) are the same fix, ported forward to each addon in turn.
**None of the three "loosen this in development" escape hatches (`email.Development`,
`payments.Development`, `captcha`'s `ModeOptional`) is the default anywhere it matters** — each
requires the app to say so explicitly, by naming its own `Environment`/`Mode`, never inferred from
an absent config.

## `arcanum/modules/email` — SMTP transport, retry, templates, retention, mailing list

Full reference: `.claude/skills/arcanum-email/SKILL.md`. Ported from orakel's `backend/email/`
and `backend/routes/mailinglist/` across three P8 steps (decisions #161-181) plus this step's
`Jobs()` addition (decision #192).

### Wiring

```go
mockSender := &email.MockSender{}          // or &email.SMTPSender{...} in production
emailMod := email.New(email.ModuleConfig{
    Mailer: email.Config{
        Sender:      mockSender,
        Environment: "production",          // required — see the table above
        Allowlist:   nil,                   // nil/empty = "no restriction" (a KEPT, audited default)
        MaxRetries:  0,                      // 0 = email.DefaultMaxRetries (5)
        BackoffBase: 0,                      // 0 = email.DefaultBackoffBase (2m; 2m/4m/8m/16m/32m schedule)
    },
    RendererOptions: []email.Option{
        email.WithLayoutData(email.BrandData{OrgName: "Example Co", PrimaryColor: "#123456"}),
    },
    MailingList: email.MailingListConfig{
        Enabled:       true,                 // off by default — decision #21
        SigningSecret: signingSecret,        // required when Enabled, >= 32 bytes
        BaseURL:       "https://example.com",
        CaptchaGate:   captchaInstance.Middleware(), // optional — see the captcha section below
    },
})
if err := app.Use(emailMod); err != nil { ... }
```

`email.New` never fails; `Init(session)` (called by `Boot`) builds the real `*Mailer`/`*Renderer`
and, only when `MailingList.Enabled`, validates `MailingListConfig` and builds its routes.
`Models()` reads the enable flag as fixed at `New` — before `Init` ever runs — so `Use`'s "register
`Models()` immediately" contract still answers correctly whether or not the sub-feature is on.

### Brand and templates from config

A site composed from `config.json` sets the brand and its own templates with two opt-in keys
under `modules.email` (table: docs/01-config.md, "Module keys added in G11"). `Setup` turns them
into `RendererOptions`: `brand` becomes `WithLayoutData(BrandData{...})`, `templates_dir`
becomes `WithOverlayFS(os.DirFS(dir))`. Absent or empty keys add no option, so the output is
byte-for-byte the old one (`TestGolden_DefaultConfigRendersTodaysBytes`). A hand-wired module
still passes `RendererOptions` itself; nothing changed there.

```json
"email": {
  "brand": { "org_name": "Acme", "logo_url": "https://cdn.example.com/acme.png",
             "primary_color": "#0a7f5a", "footer_text": "Acme Ltd, 1 Main Street", "lang": "nl" },
  "templates_dir": "/srv/acme/email-templates"
}
```

**Brand.** `org_name`, `logo_url`, `primary_color` and `lang` map to the `BrandData` fields of
the same name. `footer_text` is plain text: it is HTML-escaped and its newlines become `<br>`
(it fills `BrandData.FooterHTML`). The brand reaches the e-mail layout (title, logo header, footer,
`<html lang>`), the opt-in confirm button (`OptInData.AccentColor`), and the mailing-list result
and unsubscribe pages (logo, " — Org" in the title, heading and button colour, `lang`).
`mailing_list.texts.lang`, when set, still decides the pages' `lang`; `brand.lang` decides the
e-mails'.

**Overlay rules.** A file in `templates_dir` replaces the built-in file with the same relative
name; a file it does not hold falls back to the built-in one. Each template is two files: the
body (`*.html`, html/template, values are HTML-escaped) and the subject (`*.subject.txt`,
text/template, not escaped, trimmed). Two functions are available to every file: `nl2br` (escape a
string and turn newlines into `<br>`) and `secret` (see "A redacted copy of every mail").

| File | Used for | Data it receives |
|---|---|---|
| `layout.html` | wraps every e-mail body | `LayoutData`: `.Content` (the rendered body, already safe HTML), `.Redacted`, `.Brand` (`BrandData`: `.OrgName`, `.LogoURL`, `.PrimaryColor`, `.Lang`, `.FooterHTML`, and `.Brand.AccentColor`) |
| `notification.html`, `notification.subject.txt` | template `notification` | `NotificationData`: `.Heading`, `.Message` |
| `opt_in.html`, `opt_in.subject.txt` | template `mailing_list_opt_in` (only when the mailing list is enabled) | `OptInData`: `.Name` (may be empty), `.ConfirmURL`, `.UnsubscribeURL`, `.AccentColor`, `.Redacted` |

- The opt-in template is REGISTERED as `mailing_list_opt_in` (also the `Email.Type` of its rows),
  but its FILES are `opt_in.html` and `opt_in.subject.txt`. A file named
  `mailing_list_opt_in.html` is not used.
- `mailing_list.texts.opt_in_subject`, when set, beats `opt_in.subject.txt`.
- The mailing-list result and unsubscribe pages are not template files: they take the brand and
  `mailing_list.texts`, but cannot be overlaid.
- A template a site module registers on the module's `Renderer()` (after the email module's
  `Init`) resolves through the same directory, with the same fallback.
- Relative `templates_dir` paths resolve against the process working directory.

**Boot checks** (one-line errors that name the key or the file, never a secret):
`primary_color` not `#rrggbb`/`#rgb`; `logo_url` not an absolute `http`/`https` URL with a host;
`lang` not shaped like a language tag; `templates_dir` missing or not a directory; any `*.html` or
`*.txt` file in it (at any depth, dot-files skipped, other files ignored) that does not parse.
Then `Init` renders every registered template with its sample data, so an overlay that parses but
reads a field its data does not have (`{{.FirstName}}` in `opt_in.html`) refuses boot instead of
failing on the first real send.

### A redacted copy of every mail

A one-time link, a login code, a ticket link, a confirm or unsubscribe link, a QR code: these are
bearer secrets, and anyone who could open the delivery log could use them. Staff still need to see
what a customer was sent ("I got nothing"). So every mail is rendered **twice**, from the same
templates and the same data, and both copies are stored. The full one is sent and never shown; the
redacted one keeps the text, the layout and the dates and replaces every secret with a
placeholder, and it is the only copy the admin shows.

**Writing a template.** Wrap each value that is a secret in the `secret` function, in the body, the
layout or the subject file:

```html
<p>Hello {{.Name}}, your ticket is for {{.Date}}.</p>
<p><a href="{{secret .TicketURL}}">Open your ticket</a></p>
<p>Door code: <b>{{secret .Code}}</b></p>
{{if not .Redacted}}<img src="{{.QRImage}}" alt="QR code">{{end}}
```

- `{{ secret .X }}` prints `.X` exactly as before in the full copy (a `template.URL` or
  `template.HTML` keeps its escaping), and the placeholder in the redacted copy. The placeholder is
  HTML-escaped like any text.
- `{{if not .Redacted}}…{{end}}` is the block form, for something that must vanish from the
  redacted copy entirely (an inline QR image). `.Redacted` is on the layout's data (`LayoutData`)
  and on the content data when it can carry it: a `map[string]any`, or a struct that has a bool
  field `Redacted`, most simply by embedding `email.Redaction`. A template that reads `.Redacted`
  from data that cannot carry it fails with a template error in both renders, never with an empty
  value that would let the block through.
- The renderer sets `.Redacted` on a copy of the data, to the mode of the call: a value the caller
  put there is overwritten, and the caller's own struct or map is never changed.
- `secret` cannot be replaced: `WithFuncs` with a `secret` key makes `NewRenderer` fail.
- **The redacted copy is only as good as the template.** Nothing guesses secrets by pattern: a
  value the author did not pass through `secret` (or leave out with the block form) is in the
  redacted copy too. Review each template for every link, code and token it prints.
- A subject is stored and shown as sent. Do not put a secret in a subject; if the subject
  template uses `secret`, only the value returned by `RenderRedacted` is affected, and that value
  is not stored.

**Sending both.**

```go
subject, body, err := renderer.Render("ticket", data)
_, redacted, err2 := renderer.RenderRedacted("ticket", data)
mailer.Send(to, subject, body, "ticket", "ticket", id, email.WithRedactedBody(redacted))
```

`Renderer.RenderRedacted` takes the same arguments as `Render`. `WithRedactedBody` is a
`SendOption`; a `Send` without it stores an empty redacted copy and the admin shows "no preview" for
that row, so existing callers keep working. A retry and a resend use the full body exactly as
before; the redacted copy is never sent. The double opt-in mail of the mailing list is rendered
both ways (`opt_in.html` passes both links through `secret`).

**The placeholder** is `[hidden]` by default. A site that writes its mails in another language sets
it with `email.WithRedactedPlaceholder("[verborgen]")`, or on the config path with the
`redacted_placeholder` key (docs/01-config.md). An empty value keeps the default.
`PreviewAll` renders the redacted copy of each sample too, so with `templates_dir` set a template
that cannot render redacted refuses boot.

**What is stored.** `Email.Body` is the full body and is tagged `hidden:"true"`, as is
`Email.Headers` (a `List-Unsubscribe` header holds the signed unsubscribe link). `Email.BodyRedacted`
is new: an additive column, added by the module's table migration on the next boot, empty for rows
written before. `Mailer.AnonymizeOlderThan` and the erasure of an address clear both bodies and the
headers. `Body` and `Headers` are cleared with a named-column write, because the generic update
never writes a hidden column, and before the recipient is anonymized, so a failure cannot leave a
row whose content is out of reach of later sweeps. The mailing list's unsubscribe clears the same
three columns of its related rows (see below).

**What the admin shows.** The full body never leaves the server through the admin API: a hidden
column is absent from the list, detail, create and update answers for every admin user, and it is
never a filter or sort target (docs/12-admin.md). A site's `email` resource shows the redacted copy
as a read-only HTML preview (field type `html_preview`, docs/15-frontend.md):

```go
views.Field("body_redacted", "Message", views.FieldTypeHTMLPreview, views.ReadOnly()),
```

A resource config that names `body` or `headers` as a filterable field, a sort or a search field is
refused at boot (docs/10-views.md, rule (o)). Tests: `render_redacted_test.go`,
`mailer_redacted_test.go`, `mailinglist_redacted_test.go`, and in `core`
`email_redacted_admin_test.go`, which asserts that a distinctive secret is absent, byte for byte,
from the raw list, detail, search, refused-filter and update answers.

### Mailing list: what unsubscribe clears, and how the export is written

**What unsubscribe clears.** The double opt-in mail holds the signed confirm link in its body and
the signed unsubscribe link in its `List-Unsubscribe` header, so a row of the delivery log still
identifies the person when only the recipient is blank. An unsubscribe therefore blanks the
`Recipient` of every row the entry owns (found by `RelatedModel` and `RelatedID`, not by address)
and empties its `Body`, `BodyRedacted` and `Headers`; the rows stay, so the type, subject and
status remain as an audit trail, and nobody else's rows are touched. A failure on one row does not
stop the others, and a row whose content could not be cleared keeps its recipient, so the
retention sweep and the erase of an address can still find it. The retention sweep and the erase of
an address clear the same three columns through one helper (`clearStoredContent`). Tests:
`mailinglist_unsubscribe_privacy_test.go`, `retention_headers_test.go`.

**The export is written for a spreadsheet that opens it.** `GET /mailing-list/export` writes the
confirmed entries as CSV (`email,name,confirmed_at`). A spreadsheet runs a cell that starts with
`=`, `+`, `-`, `@`, a tab or a carriage return as a formula, and a name or an address is typed by
whoever subscribed, so the export puts an apostrophe in front of such a text cell (`=1+1` is
written as `'=1+1`). The spreadsheet then keeps it as text; the apostrophe stays visible, and a
program that reads the file back sees it too. Only the first character decides, only the name and
address columns are changed, the header and the date are written as they are, and the stored entry
is not changed. Quoting of commas, quotes and line breaks is the standard library's and is not
affected. Tests: `mailinglist_export_csv_test.go`, `mailinglist_export_cell_test.go`.

### Jobs — `email-retry`, every 5 minutes

`(*Module).Jobs()` (new this step, decision #192) returns one `module.Job`: `RetryJobName`
(`"email-retry"`) on `RetryJobSchedule` (`"@every 5m"`, the ported literal from orakel's
`scheduler/jobs.go`), wrapping `Mailer.RetryDue(time.Now())`. It answers `nil` before `Init` has
run (mirrors `Routes()`'s own `m.mailingList == nil` guard) and the real job only after — an app's
`arcanum.App.Boot` registers it automatically via `Use`, no separate wiring needed.

### Security posture

- **The refuses-to-construct gate is the R5 fix** (table above). An empty `Allowlist` is
  deliberately KEPT as "no restriction" (not inverted the way filter/order allowlists were,
  decision #16) — only a genuinely unconfigured `Sender`/`Environment` is refused.
- **No recipient address in logs.** The Mailer's log lines ("send blocked by allowlist",
  "exhausted all delivery attempts") carry the e-mail record id (`email_id`) and `type`, never
  the address: an address is personal data. An operator looks the address up by id
  (`log_privacy_test.go` captures slog, the standard logger and echo's logger).
- **CRLF/NUL header/recipient injection defense** lives in `sender.go`'s `buildMessage`, unchanged
  from the ported original, covered by `sender_security_test.go`'s five ported tests (the one
  suite ground rule 2 required porting FIRST for this package).
- **Retried emails keep their headers** — `Email.Headers` (`[]string` of `"Name: Value"` lines,
  not a map — the ORM's JSON-column path forced this shape, decision #162) is persisted on the
  record, fixing a real orakel bug (`retry.go:49` called `Send`, dropping `List-Unsubscribe` on
  every retry).
- **GDPR**: `Mailer.AnonymizeOlderThan(cutoff)` (retention sweep, hash+clear) vs `ErasureRegistry`
  (cross-model erasure-on-demand) are two SEPARATE mechanisms. Neither runs automatically by
  default; an app calls `emailMod.RegisterErasure(reg)` itself (or composes via Setup, whose
  PostBoot does it). Since F2 (decision #329) `ModuleConfig.RetentionDays > 0` adds a daily
  `email-retention` job running `AnonymizeOlderThan(now − N days)`; zero (the default) adds none.
- **Mailing list**: HMAC-SHA256 confirm (48h expiry)/unsubscribe (1y expiry) tokens, no DB column;
  confirm stays a mutating GET (idempotent, non-destructive — safe for a link-scanner bot) while
  unsubscribe splits GET (render-only)/POST (the actual delete, AUDIT-2026-21-009); unsubscribe
  hard-deletes the entry, blanks (not hashes) the recipient of the related `Email` rows and empties
  their body, redacted body and headers; only subscribe is
  rate-limited (5/min, burst 5); `CaptchaGate` is the hook the captcha module's `Middleware()`
  fills — see below.

## `arcanum/modules/payments` — provider interface, Mollie driver, webhook plumbing

Full reference: `.claude/skills/arcanum-payments/SKILL.md`. Ported from `backend/mollie/` plus
~130 lines of generic, security-critical plumbing stranded inside `backend/routes/tickets/ tickets.go` (decisions #182-188).

### Wiring

```go
provider, err := payments.NewMollieProvider(payments.MollieConfig{APIKey: mollieAPIKey})
if err != nil { ... }

payMod := payments.New(payments.ModuleConfig{
    Config:      payments.Config{Provider: provider},
    Callbacks:   payments.Callbacks{Resolve: resolveOrder, Apply: applyOrder}, // app-owned
    Environment: "production",
    SimulatePayment: false, // REFUSED at Init unless Environment == payments.Development
})
if err := app.Use(payMod); err != nil { ... }
```

**An app activating this module MUST separately add `payments.WebhookPath` to
`middlewares.OriginConfig.ExemptPaths` (R4)** — a payment provider's webhook carries no browser
Origin header at all, and the Origin-allowlist exemption is a SEPARATE mechanism from the route's
own `module.Public` `AuthMode`. See `payments/doc.go`'s worked `server.Config` snippet.

### A refund the provider made

The provider keeps a refunded or charged-back payment at status `paid`, so the status alone never
tells a site's order. `payments.Payment` now carries `AmountRefunded` (an `Amount`, the zero value
when the provider gave none) and `ChargedBack` (true when the provider's charged-back sum is above
zero). A site that wants its order to follow implements the **optional** refund callback:

```go
// Callbacks form: set the new field next to Resolve and Apply.
payments.Callbacks{Resolve: resolveOrder, Apply: applyOrder, Refund: refundOrder}

// Settler form: add ApplyRefund. CallbacksFrom looks for payments.Refunder at run time.
func (m *Orders) ApplyRefund(ctx context.Context, rec payments.Record, r payments.Refund) error { ... }
```

- **When it is called.** For a payment that is `paid` and either charged back (any sum above zero)
  or refunded in full: the refunded sum is at least the payment's amount, in the same currency,
  compared as decimals (a provider may refund more than the amount for some payment methods). The
  webhook and `Reconcile` both do it, after the same `Resolve` and verification as for a paid
  report, and **instead of** `Apply`: a refunded payment is still `paid`, so calling `Apply` as
  well would repeat the paid report on an order that is already refunded.
  `ReconcileResult.Outcome` is then `payments.OutcomeRefunded`; `Status` stays `paid`.
- **A part refund is not reported.** The payment stays paid, the callback is not called and `Apply`
  runs as before. What a part refund means for an order is a decision for later.
- **Backwards compatible.** A site that sets nothing, or whose `Settler` has no `ApplyRefund`, sees
  no change: a fully refunded payment is a paid one to it, as before. `OutcomeRefunded` is never
  passed to `Apply`, so an `Apply` written before it existed never meets a value it does not know.
- **Idempotent, by the site.** The module keeps no memory, and reports the refund on every webhook
  delivery and every `Reconcile` that still finds the payment refunded. `RefundFunc` has the same
  contract as `Apply`: re-read the record's live state inside a fresh transaction and do nothing
  when it is already refunded. An order that never saw the paid report (it was missed) is reported
  as refunded all the same; the site decides what that means.
- **Unknown and failing cases answer as for any report.** A payment the site does not know is a 200
  and nothing is called (`Resolve` runs first); a payment that fails verification is a 400; an error
  from the callback is a 500, so the provider repeats the delivery.
- **How a refund arrives.** The provider calls the payment's own webhook again, with the payment
  id, when a refund reaches `processing`, `refunded` or `failed` and when a chargeback is received,
  so the existing webhook route is enough. A refund that is still `queued` or `pending` sends no
  webhook. To pull the state, call `(*Module).Reconcile(ctx, paymentID)` (from an admin action or a
  job of the site's own); there is no separate entry point and the module starts no scheduler.
- **Not covered.** The module never makes a refund (no refund API call). A chargeback the provider
  later reverses is not reported, and the order stays refunded.

### Security posture

- **`Callbacks.Apply` — not `WebhookHandler` — owns the idempotent, transaction-scoped state
  transition**, via the ORM's Tx-suffixed session generics inside one `database.WithTransaction`
  block (mirroring decision #67's `MintSession` fix). `WebhookHandler` owns only what is genuinely
  provider-and-app-neutral: the payment-ID guard, currency/amount/metadata verification (C8/M1),
  and the full HTTP-status policy (unknown → 200, transient → 502, malformed/verification-failed →
  400).
- **`ErrLateSettlement`'s webhook response is 500, matching the ported original literally** — not
  a friendlier 200 an earlier draft used. Don't "fix" this without re-reading decision #184.
- **`IsTransientError` checks TWO Mollie SDK error types**, not the ported original's one — a real
  bug found by testing against canned real Mollie response bodies (decision #187): every
  documented status code decodes into a DIFFERENT type than the one the original checked, so
  ordinary 404/422/503 responses silently fell through to "transient" before the fix.
- **`SimulatePayment` is refused outside `Development`** (R5/G-7) — the route does not exist at
  all when refused, not merely gated — and drops the ported original's second, `Resolve`-bypassing
  ticket-id-direct lookup path (one documented scope trim).
- **No `DefaultClient` global** — G-20 isolation, same as every other P8 addon.
- **A live key runs only in production.** If `Environment` is not `payments.Production`
  (`"production"`, exact case) and the Mollie API key does not start with `test_`, `Init` refuses
  the boot. A `live_` key and an `access_` token are both refused. In production any key is
  accepted, a `test_` key too. An empty key behaves as before (refused, or the not-configured mode
  with `allow_unconfigured`). The error names the environment and the rule. It never shows the key.
  Only the built-in Mollie driver is checked; a custom `PaymentProvider` is not.

## `arcanum/modules/captcha` — Turnstile/hCaptcha verification, `Mode`-gated

Full reference: `.claude/skills/arcanum-captcha/SKILL.md`. Ported from `backend/captcha/ captcha.go` this step (decisions #189-191) — the ONE P8 file with no existing tests to port
(ground rule 2's own P8 note names this exception).

### Wiring

```go
// Built EAGERLY, before app.Use — Middleware() must exist before any OTHER module
// (email's mailing list) that wants to gate a route on it is constructed.
cc, err := captcha.NewVerifier(captcha.Config{
    Secret:      turnstileSecret,
    SiteKey:     turnstileSiteKey, // contributed to GET /api/config, G-36
    Mode:        captcha.ModeRequired, // or leave unset — see effectiveMode below
    Environment: "production",
})
if err != nil { ... } // R5/AUDIT-2026-21-008: refuses to build when Mode resolves Required + Secret == ""
captchaMod := captcha.New(cc)

if err := app.Use(captchaMod /* , other modules */); err != nil { ... }
```

`Mode{Disabled, Optional, Required}`. An UNSET `Mode` resolves (`Config.effectiveMode`) to
`Required` when `Environment == captcha.Production` (`"production"`), and to `Optional`
otherwise — an explicitly-set `Mode` always wins over this derivation, in either direction. This
is how a demo/dev app forces `ModeDisabled` even while naming its own environment `"production"`
(`examples/demo` does exactly this), and how a production app's forgotten `Secret` becomes a boot
failure instead of a silently-bypassed captcha.

**`Middleware()` is the one gate usable by any public form**, mailing-list subscribe included:

```go
emailMod := email.New(email.ModuleConfig{
    MailingList: email.MailingListConfig{
        Enabled:     true,
        CaptchaGate: cc.Middleware(), // the hook point decision #179 shipped, wired for real here
        // ...
    },
})
```

It reads `captcha_token` out of the request's JSON body, verifies it, and restores the body so the
wrapped handler's own `c.Bind` still works — composed directly onto a handler (like a rate
limiter), never expressed as a `module.RouteSpec.Auth` value, because a captcha gate throttles/
verifies, it does not authorize.

### Security posture

- **`ModeRequired` + empty `Secret` refuses to build at all** (`NewVerifier`) — R5's fix, the
  single most important change this package makes over the ported original (which returned `nil`,
  i.e. passed, whenever `TURNSTILE_SECRET` was unset).
- **Replay detection, new in this port**: `error-codes[]` is parsed, and the Turnstile-specific
  code `timeout-or-duplicate` (issued when a token has already been redeemed) surfaces as the
  distinguishable `ErrTokenReplayed` sentinel rather than folding into a generic failure message.
- **`Config.ExpectedHostname`, also new**: an optional additional check that the siteverify
  response's `hostname` matches, catching a token solicited on a different site from the one
  presenting it — a site-key-theft signal the ported original had no way to detect.
- **`VerifyURL` stays a package-level `var`** — the ONE deliberate exception to every other P8
  addon's "no shared mutable process state" (G-20) discipline, because it is not app-specific data
  (it is "which HTTP endpoint do we verify against", identical for every `*Captcha` in the
  process) and the master plan explicitly asks this port to keep the httptest seam. Tests that
  swap it MUST restore the previous value on cleanup (every test in `captcha/` does).
- **`PublicConfig()` contributes `{"turnstile_site_key": ...}`** to `GET /api/config` (G-36) —
  nil when `SiteKey` was never set, so a frontend can hide the widget rather than render a broken
  one.

## Cross-addon notes

- **None of the three contributes routes to `examples/demo` unconditionally.** `payments` is
  deliberately NOT wired into `examples/demo` at all (decision #188 — its own dedicated
  `fixture_test.go`/`webhook_test.go` suite proves it at the package level); `email`'s mailing
  list stays disabled in the demo (no `MailingListEntry` routes); `captcha` contributes exactly
  one route indirectly, via `demomod`'s own `/demo/contact` composing `cc.Middleware()`.
- **`captcha` has no dependency on `email` or `payments`.** Since F5 (decision #333) `email`
  imports `captcha` for one thing: `mailing_list.captcha` builds a `captcha.NewVerifier` that the
  subscribe handler checks inline (so the refusal text is overridable). The `Middleware()` hook
  (`CaptchaGate`) is still the hand-wired alternative; setting both refuses Init.
- **Every user-facing string across all three is English by default** (decision #15). Since F5
  the mailing list's page and message texts are overridable from config (`mailing_list.texts`,
  decision #333); still English by default: the opt-in email body (a template overlay: since G11
  `email.templates_dir` from config, or `Renderer.WithOverlayFS` hand-wired), the mailing
  list's CSV headers/filename, captcha's own log messages, and every framework-owned error string
  in `payments`/`email` alike. An app overlays its own copy of the e-mail templates, or wraps the
  module's own errors (payments/captcha have no `Messages()` bag — only email's mailing list
  sub-feature does, decision #180).

## Config-driven composition (P14)

email and captcha (and every other Setup-capable module) can be composed from a site's
config.json since P14 — each carries an `arcanum-module.json` whose config schema mirrors a
`setupConfig` struct in the package (AST-checked by `internal/modvet`). Interface-valued
config resolves through closed driver vocabularies (decision #310): `email.sender.driver`
`"auto"|"smtp"|"mock"` (auto = SMTP when host set, mock otherwise — a mock fallback runs
the Mailer in development mode, the first consumer's audited behavior), and secrets
(`sender.password`, captcha's `secret`, the mailing list's `signing_secret`) must be
`${VAR}` placeholders, never literals (decision #305). email additionally implements
`PostBooter`: composed through Setup it self-registers its erasure strategy after Boot.
Since F2 (decision #329) the email block also takes `allowlist` ([]string; an entry may be a
comma-separated `${EMAIL_ALLOWLIST}`; enforced outside development only) and `retention_days`
(the opt-in retention job above); the auth block takes `insecure_cookie` (drop Secure for local
http dev) and `dummy_hash_cost` (match the unknown-user timing hash to the stored hashes' bcrypt
cost). Table: docs/01-config.md.
Since G11 the email block also takes `brand` and `templates_dir` (see "Brand and templates from
config" above); before, the brand and template overlays were hand-wire-only.
Since F5 (decision #333) `mailing_list` also takes `texts` (named overrides for every list page and
message, e.g. orakel's Dutch copy; unknown keys refuse boot) and `captcha{mode, secret, expected_hostname}` (`off` default / `optional` — an EMPTY token passes, WARN outside development /
`required`); a site module reaches the checkout hook through `ctx.Module("email")` →
`(*email.Module).Subscribe(ctx, name, address)`. Legacy duplicate addresses: report them with
`email.MailingListDuplicateCheck(version)` from an `AppMigrator` (the UNIQUE index still refuses
them; nothing merges rows). Since F6 (decision #332) the auth block takes `rehash_cost`
(rehash-on-login).
**payments is composable since F4** (decision #331; before that it was hand-wire-only,
#315b). Its Setup builds the Mollie client from `api_key` (a `${MOLLIE_API_KEY}` secret,
required) and optional `base_url` (a test stand-in; include `/v2`) / `http_timeout_seconds`.
Outside `app.environment: "production"` the key must start with `test_`, or the boot is refused.
The `Callbacks` are still app code, so they are NOT config: a site module that declares
`depends: ["payments"]` hands them over from its own Setup, and `Init` refuses a composed
payments module that nobody claimed:

```go
func Setup(ctx *compose.Context) (module.Module, error) {
    dep, err := ctx.Module("payments")
    if err != nil { return nil, err }
    pay := dep.(*payments.Module)
    m := &Tickets{pay: pay}
    // Settler = ResolvePayment + ApplyPayment; or pass payments.Callbacks{...}.
    if err := pay.SetCallbacks(payments.CallbacksFrom(m)); err != nil { return nil, err }
    return m, nil
}
// purchase: pay.Provider().CreatePayment(ctx, payments.CreatePaymentInput{
//     ..., WebhookURL: publicBase + pay.WebhookPath(), Metadata: pay.Metadata(ticketID)})
// return page: res, err := pay.Reconcile(ctx, paymentID) — same verify + Apply as the webhook
```

`webhook_path` (a full path under `/api/`, e.g. `/api/tickets/webhook`) and `metadata_key`
(e.g. `ticket_id`) keep in-flight payments of a migrating site working; both default to the
old values (`/api/payments/webhook`, `reference_id`). List the webhook path in
`app.server.origin_exempt_paths` — the module does not exempt itself. Full contract:
docs/16-cli.md.

`texts.record_lookup_failed` (F10/FR-21, decision #353; `ModuleConfig.Texts.RecordLookupFailed`
hand-wired) replaces the webhook's 500 text when `Resolve` errors — default `record lookup failed`,
orakel's `ticket lookup failed`. The Resolve error is logged, never sent. Every other webhook text is
fixed; a bare `payments.WebhookHandler` (no Module) always answers the default.
