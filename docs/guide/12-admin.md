# 12 — Admin CRUD, actions and files

`arcanum/modules/admin` is one set of HTTP handlers that serves every resource an app declares as a
`views.ResourceConfig`, instead of a hand-written route per model. `arcanum/modules/admin/actions` is the
executable half an app plugs into it (row actions, create/update/delete hooks). `arcanum/modules/files` is
the upload-and-serve pair that sits beside them. All three landed in migration phase P7
(`docs/migration/01-MASTER-PLAN.md` P7, `02-SURFACE-MAP.md` Group 6, risks R1/R2/R15/R23/R25,
decisions #126-160), ported from orakel-theater's `backend/routes/resources/`, `backend/actions/`
and `backend/routes/files/`.

This document is written at P7 close-out, the way `docs/09-modules.md` was written at P6's. It does
not replace the packages' own doc comments — `admin/doc.go`, `admin/actions/actions.go` and
`files/doc.go` remain the first place to look when reading the code, and are the source of truth if
this document and they ever disagree. It exists so that "how does generic admin CRUD work, and where
is the policy" is answerable in one place, without cross-referencing the master plan, the risk
register and four decision-log sections by hand.

**Read this before changing anything in `admin/`.** The surface map calls
`backend/routes/resources/crud.go` "the single highest-value and highest-risk port" in the whole
migration, and the reason is one sentence: *the view config IS the mass-assignment allowlist* (R1).
Everything below is a consequence of that.

## Package map

```
admin/
  doc.go           why this package is security policy; the ported-invariant table
  admin.go         route paths, Config, Module (Name/Init/UseViews/Routes), route builders,
                   readMode (the G-3 mechanism), resource() (the H3 gate), response helpers
  types.go         the wire contract (P10 S1): ListParams/ListResponse[T]/ActionInvokeRequest/
                   ActionInvokeResponse/ValidationErrorResponse — arcanum-gen struct mode's own
                   -src target (docs/11-ts-contract.md §8); nothing else in this package is
  list.go          the shared list handler (L11, H12, filters, paging), using types.go's ListParams
  get.go           the shared get handler
  resources.go     GET /resources — the config payload the admin UI renders itself from (L1)
  write.go         protectedFields, isFieldAllowed (decision #16), Create/Update/Delete,
                   H2's snapshot/restore, the create-side body filter, the WriteOnly channel
  reorder.go       the reorder verb, through views.ResolveReorderField, in one transaction
  reorder_scope.go the optional one-parent scope of a reorder (ReorderScope)
  action.go        the action dispatcher (the double gate) + ValidateActions (R25's boot check),
                   answering through types.go's ActionInvokeResponse
admin/actions/
  actions.go       Handler/Action, CreateHook, CreateResponseExtras, UpdateHook, DeleteHook, Set
files/
  doc.go           the invariant table: what may not be "simplified"
  files.go         routes, Options, Module, the store-agreement boot check, BodyLimits
  upload.go        readAtMost (M10), handleUpload, parseCrop
  serve.go         handleServe (uuid gate, four headers) + buildContentDisposition (verbatim)
  store.go         Storer (extends models.FileStore), LocalStore
  encode.go        Encoder, Crop, JPEGEncoder (orakel's pipeline + a decode budget)
  storagename.go   newStorageName / validStorageName — arcanum's own canonical uuid
```

`admin/actions` is a leaf importing `echo` only, deliberately: an app's action file should not have
to import the admin package to register a handler, and the double gate's two halves should not be
able to reach each other except through the app that owns both.

Neither `admin` nor `files` contributes models, tables, views or migrations. They are handler
surfaces over what an app's *other* modules declared.

## The endpoint surface

Ten routes from `admin`, two from `files`, all relative to the server's `/api` group. `Auth` is the
`module.RouteSpec.Auth` the framework mounts (never a check inside the handler — see
`docs/09-modules.md`); `Scope` is the `orm.Scope` the handler is statically wired to.

| Method | Path | Auth | Scope | What |
|---|---|---|---|---|
| GET | `/resources` | Admin | — | every resource config, resolved + model defaults + page size (L1) |
| POST | `/resource/:model/list` | Admin | ScopeAdmin | paged, filtered list |
| GET | `/resource/:model/:id` | Admin | ScopeAdmin | one row |
| POST | `/resource/:model` | Admin | ScopeAdmin | create |
| PUT | `/resource/:model/:id` | Admin | ScopeAdmin | update |
| DELETE | `/resource/:model/:id` | Admin | ScopeAdmin | delete |
| POST | `/resource/:model/reorder` | Admin | ScopeAdmin | write the ordering column over a list of ids |
| POST | `/resources/:model/:id/actions/:action` | Admin | — | the action dispatcher |
| POST | `/public/resource/:model/list` | Public | ScopePublic | list, `PublicRead` resources only |
| GET | `/public/resource/:model/:id` | Public | ScopePublic | one row, `PublicRead` resources only |
| POST | `/file/upload` | Admin (Internal + admin-or-grant check with `upload_grant`) | — | decode → crop → re-encode → store → `File` row |
| GET | `/uploads/:filename` | *configurable*, default Public | — | stream one stored object |

Path shapes are orakel's verbatim (including the plural `/resources/…/actions/…`, `crud.go:947`), so
a generated client's paths do not have to be re-derived at the P13 cut-over. Build them with the
package's own helpers rather than by concatenation — `admin.ListRoute`, `GetRoute`,
`PublicListRoute`, `PublicGetRoute`, `CreateRoute`, `UpdateRoute`, `DeleteRoute`, `ReorderRoute`,
`ActionRoute`, `files.ObjectRoute` — so a path cannot drift from what the module mounts.

There is **no public write pair, and no flag that could create one.** A resource opts into public
*reading* through `ResourceConfig.PublicRead`; every mutating route is `module.Admin`
unconditionally.

## Scope is decided by the route, never by the request (G-3)

orakel served public and admin reads from ONE handler that branched on whether the caller happened to
have an admin session (`crud.go:191` `requireResourceAuth`, `:212` `hasAdminSession`), then redacted
fields afterwards by reflection (`:226` `redactPublicHiddenFields`). Two consequences: the decision
"is this response public?" was request-derived, and the redaction only ever reached **top-level**
fields, so a preloaded relation carrying PII was never redacted at all.

Arcanum mounts two route pairs instead. The mechanism is `readMode` (`admin.go`), a package-level
constant per pair:

```go
adminRead  = readMode{scope: orm.ScopeAdmin,  publicOnly: false}
publicRead = readMode{scope: orm.ScopePublic, publicOnly: true}
adminWrite = readMode{scope: orm.ScopeAdmin,  publicOnly: false}
```

No header, cookie, parameter or body can move a response from one scope to the other, and an
unauthenticated caller cannot reach a `ScopeAdmin` handler at all, because the framework's Admin gate
runs before the handler. Redaction itself happens at serialization time
(`orm.Session.MarshalMap` + `registry.Visibility`), which is what makes it recursive: a
`hidden:"public"` field on a preloaded relation, at any depth, is absent from a public body.

That is R15 — a breaking wire change and a genuine security improvement at once: present-but-empty
keys become **absent** keys, and nested fields that were never redacted now are. Every public
response body must be re-diffed at P11/P13 against the generated client.

`adminWrite` is a separate value from `adminRead` although the two are identical today. "Which
resources may a write reach?" and "which resources may an admin read?" are two questions;
`TestWriteMode_MatchesTheAdminReadMode` pins that they agree until someone deliberately changes one.

The public routes serve a resource that has NOT opted into `PublicRead` exactly the way they serve
one that does not exist: same 404, same body. The pair is not an enumeration oracle for an app's
private resources.

One consequence of the public list being a POST (its filter and page live in the body): it passes
through `middlewares.OriginAllowlist` like any other mutating method, so an app whose public frontend
is served from a different origin than its API must allowlist that origin. It is the same requirement
every other POST already has, but this is the one place a purely public, read-only endpoint meets it.

## The principal is bound by the route too (F15/A8, decisions #406–#407)

Every handler reaches the ORM through one function, `sessionFor(c, mode)`, and never through the
module's root session (`TestA8_HandlersUseOnlyTheRequestSession` fails on any other `m.session`
use):

- the public pair binds `authorization.Anonymous()`, statically, whatever is on the context;
- every other handler binds `middlewares.PrincipalFrom(c)`: behind `module.Admin` that is
  `Internal(user, admin=true)`, which passes every policy rule, so administrators see exactly what
  they saw before. With nothing published it is `Anonymous()`.

Models without a `Policy` behave as before for every principal. For a model WITH one, the ORM's
refusals answer one JSON document each:

| ORM error | status | body |
|---|---|---|
| `orm.ErrFieldNotReadable` (filter/sort on a field the principal may not read) | 400 | `Filter or sort field not allowed` |
| `orm.ErrForbidden` (readable row, write refused) | 403 | `Insufficient permissions` |
| `orm.ErrNotReadable`, or an unreadable row (`RecordNotFound`) | 404 | `Not found` |
| `orm.ErrNoPrincipal` (a handler reached the ORM unbound: a programming error, logged) | 500 | `Unavailable` |

App hooks and actions still use whatever session they captured; they can read the request's
principal with `middlewares.PrincipalFrom(c)` and bind it themselves.

## `gate: "internal"` and grants (F16/A9, decisions #410–#412)

Opt-in (`admin.gate`, `admin.Config.Gate`; default `admin` = everything above, unchanged). With
`gate: "internal"` every non-public route is mounted `module.Internal`: any internal account
(not a portal session, not anonymous: 401) reaches it, and its principal carries the role's
declared grants when `auth.grants.enabled`. A non-admin, non-System principal ("restricted") is
then held to what the ORM can judge:

| what | restricted principal |
|---|---|
| resource whose model has NO `Policy` | does not exist: absent from `/resources`, 404 on list/get/create/update/delete/reorder/action (the policy-less model would otherwise be readable and writable by everyone, A6/A7) |
| resource with a `Policy` | the policy decides rows, fields and writes (A6/A7); `ErrForbidden` 403, unreadable 404 |
| row action | 403 (app code the ORM cannot judge), unless registered grant-safe (see below) |
| create/update/delete hook on the resource | 403 before the hook runs (a `BeforeDelete` would otherwise run before the ORM refuses), unless registered grant-safe (see below) |
| grant-safe create hook | runs when the policy's `Create` rule can admit a row for the caller (`orm.Session.MayWrite`), else 403 before the body is read; the insert after the hook is judged by the ORM as always |
| grant-safe update/delete hook | runs when the `Update`/`Delete` rule can admit a row (else 403 before the body is read) AND admits the addressed row as loaded (`orm.Session.MayWriteRow`, else 403 before `BeforeWrite`/`BeforeDelete`); missing or unreadable row 404 |
| grant-safe row action | runs when the `Update` rule can admit a row and admits the addressed row (read as the caller: missing or unreadable 404), else 403 before the handler |
| nested child list whose model is policy-less | 403, nothing written |
| nested child list whose model has a hook | 403, nothing written, unless every hook of the model is registered nested-safe (next row); grant-safe hooks do not change this |
| nested child list whose hooks are all nested-safe | each hook runs only when the parent's rule and the child's rule for that write can admit a row, and, for an existing child, admit that row as the caller read it (else 403 before the hook, nothing written); the hook has the caller's principal; the write is then judged by the ORM in the parent's transaction as always (see "Child hooks on a nested write" below) |
| `/resources` form fields it can never write (`orm.Session.MayWriteField`) | `read_only: true` (copies; the shared config is untouched). A child list (`views.List`) counts like any other field: it is `read_only` exactly when the parent's `Update` rule or the field's `Write` rule admits no row for the caller, and then the form shows no add box and no create button for it |

Administrators see and do exactly what they did before, under either gate. The frontend's admin
entry gates on `can_use_admin` from `/api/auth/status` (present only with grants on): when the
field is present it decides, else `role.admin_access` does. `createAdminProxy` applies the rule
and `AdminLayoutClient` repeats it as a client-side backstop (see "The admin entry gate" in
`docs/15-frontend.md`), so a grant-only editor can open the UI. A package version from before this
rule still checks only `role.admin_access` and sends such an editor to `/` (fail closed).
Proven by `core/grants_a9_test.go` (`TestA9_AdminGateInternalMatrix`: 15 admin cells × editor,
viewer, ghost, portal, anonymous, with one-document, sentinel and no-state-change checks).

The gate does not change the files module: its upload route stays Admin under either gate. For an
editor who must add images, set `files.upload_grant` (G11, see "Uploads for grant holders" in the
files section below).

### Grant-safe hooks and row actions (G9, opt-in)

A hook is often needed for a rule (make a slug, fill a computed value), and the app still wants an
`editor` role with a grant (say `posts.edit`) to edit that resource. Without an opt-in that is
impossible under `gate: "internal"`: any hook makes the resource admin-only. The app can mark one
hook or one row action as safe for grant holders, **at registration** (the executable side):

```go
set.RegisterCreateHook("blog_post", makeSlug, actions.GrantSafe())
set.RegisterUpdateHook("blog_post", actions.UpdateHook{BeforeWrite: updateSlug}, actions.GrantSafe())
set.Register(actions.Action{Resource: "blog_post", Identifier: "republish", Handler: republish, GrantSafe: true})
```

- **Opt-in, per hook or action.** The default is off, which is the table above. A resource with no
  grant-safe code behaves exactly as before.
- **Never on the view.** `views.ActionConfig` has no such flag: a view is data a site author may edit
  without a security review; the registration is code. The double gate still holds: a grant-safe
  action that no resource declares is 404 for everyone.
- **The policy still judges.** Grant-safe only lets the code run when the resource's policy allows
  the underlying write for the caller (the table rows above). The write itself is then checked by
  the ORM as for any caller: field `Write` rules, the row after the change, cascades. A
  `BeforeWrite` or create hook can therefore run and the write still be refused (403, nothing
  stored), so keep consequences (mail, other rows) in `AfterWrite`/`AfterDelete`, which run only
  after the write was accepted.
- **Why `update` for a row action.** An action acts on one existing row, on behalf of whoever may
  edit it, and its handler writes through the session it captured, which the ORM does not judge
  against this caller. `read` would let a reader trigger side effects; `delete` is too narrow. An
  action that needs a stricter rule checks it itself (next point).
- **The code sees the caller.** `middlewares.PrincipalFrom(c)` (kind, user id, grants, `IsAdmin`) and
  `auth.UserFrom(c)` / `auth.RoleFrom(c)` work in every hook and action. A handler that wants the ORM
  to judge its own writes binds its session with `session.As(middlewares.PrincipalFrom(c))`.
- **Boot check.** A grant-safe registration on a declared resource whose model has **no** `Policy`
  fails `Init` (nothing would judge the write), under either gate.
- **The cms module uses it.** With `modules.cms.edit_grant` set, the cms models get a policy and
  the section and nav link hooks are registered grant-safe (docs/14 "Edit grant and draft pages").

Proven by `core/grantsafe_g9_test.go` (`TestG9_GrantSafeMatrix`: admin, grant holder, holder of
another grant, no grant, anonymous × create/update/delete hook and row action × grant-safe or not,
plus a hook-free resource; `…HookSeesTheCaller`, `…PolicyStillJudgesTheWrite`,
`…DoubleGateStillHolds`, `…GrantSafeNeedsAPolicy`, `…DefaultGateUnchanged`).

### Child hooks on a nested write (opt-in)

A child list written through its parent (see "Nested child writes") is refused to a non-admin caller when the
child model has any write hook. The reason is not the principal: a child hook gets the request's own context, so
`middlewares.PrincipalFrom(c)` is the caller. The reason is order. Child hooks run while the write is planned,
before the transaction opens, so before anything has judged the child write or the parent write, and a
`BeforeDelete` may even clear the way for a delete. On a direct write the grant-safe checks close that gap; the
nested path had no such checks, so it refused the whole combination. The effect for a site was that a rule with
its own text (for example "a child may not move to another parent while something refers to it") had no hook and
answered the generic "Invalid request body", or the child list was closed to everyone but administrators.

A site opts in per hook, at registration, with a flag that is separate from `GrantSafe()`:

```go
set.RegisterCreateHook("order_line", checkLine, actions.NestedSafe())
set.RegisterUpdateHook("order_line", actions.UpdateHook{BeforeWrite: checkLine}, actions.NestedSafe())
```

- **Default off.** Without `NestedSafe()` the table above holds, hook by hook: one hook of the model without it
  keeps the whole child list admin-only for a non-admin caller. A hook registered only `GrantSafe()` stays
  admin-only on the nested path (the two flags are two claims: a direct write, a write through a parent).
- **What is checked before a nested-safe hook runs**, for a non-admin caller (an administrator and the system pass):
  the parent's rule for the write (`Create` on a create, `Update` on an update, and on an update the loaded
  parent row), then the child's rule for the hook's write (`MayWrite`), and for an update or a delete of an
  existing child that row as the caller read it (`MayWriteRow`). Any "no" answers 403 `Insufficient permissions`
  before the hook runs and nothing is written. The write itself is then judged by the ORM in the parent's one
  transaction, as for any caller: field `Write` rules, the row after the change, cascades.
- **A hook runs ahead of the write.** A `BeforeWrite` or create hook may run and the write still be refused
  (a child that moves out of the caller's scope after the hook accepted it): everything rolls back, the parent
  too. Keep consequences in `AfterWrite` and `AfterDelete`, which run only after the commit.
- **Boot check.** A nested-safe registration on a declared resource whose model has no `Policy` fails `Init`, like
  a grant-safe one.

**Naming the field.** A hook refuses with `actions.RefuseField(field, text)`. The answer is a `400`
`{"error": text, "errors": {field: text}}`, the same shape as a refused `format:"..."` value, so the admin form can
mark the input (docs/15 "A refused write that names a field"). It works in every hook, direct or nested. For a
child list the field is named by its place in the body, `lines[2].quantity` (the list's JSON name, the element's
position in the submitted list, the child's field), because the child's field is not a field of the parent's
form; the form leaves a name it does not have to the banner, which shows the text. A `BeforeDelete` refusal of a
child that `DeleteMissing` removes has no element to name, so it answers the text alone. Write the text for an
editor: one sentence, no markup, no secret, no copy of the rejected value. Code that only knows echo errors still
sees a 400 with the text (`FieldError` wraps one).

Proven by `core/nested_hook_test.go`: the text and the field on update and create for a restricted caller and an
administrator, a refusal that names no field, a refused delete, the caller's principal on the hook's context,
no opt-in (grant-safe only, one hook of the model not nested-safe) unchanged, the callers the policy refuses
(no child grant, no parent grant, a locked row, a delete of a locked row) never reaching a hook, a refusal by the
policy after the hook rolling the parent back, a direct write naming a field, and the boot check.

## One resource lookup, for every verb (H3, R23)

```go
func (m *Module) resource(identifier string, mode readMode) (registry.ModelInfo, views.ResourceConfig, bool)
```

Every handler — read, write, reorder, action — resolves its `:model` parameter through this one
function, which applies two rules:

- **H3, the resource-allowlist gate.** A model with no `views.ResourceConfig` is not part of the
  admin surface, however thoroughly it is registered in the model registry. orakel's own comment
  (`crud.go:500`) is worth repeating: "the generated registry contains every model (user, role,
  session, file, ...) but we must only expose those deliberately declared".
- **the public route's `PublicRead` requirement** (via `mode.publicOnly`).

Both failures — and a config whose model is not registered — return the same zero values, so every
caller answers one indistinguishable 404.

**R23 is structural here.** orakel read the Disable flags from `info.ResourceConfig` in
Create/Update/Delete but from `resources.Registry` in Reorder/Action, so a partial migration could
leave a resource blocked through one verb and writable through another — and `Reorder` consulted the
flags not at all. Here there is one lookup path and reordering counts as an edit (`DisableEdit`),
because it writes a column on every row it touches.

A disabled verb answers **405 with an `Allow` header** (`crud.go:509,:651,:772`), not 404: the
resource exists and the caller may reach it, just not that way.

## The read path

### List (`POST /resource/:model/list`)

Body: `{"limit": N, "page": P, "filter": [...]}`. Response:
`{"items": [...], "total": N, "page": P}` — the total is counted under the same filter with no
LIMIT/OFFSET so a UI can render page numbers, and is queried first so a count failure short-circuits
before paying for the row scan.

- **L11, verbatim** (`crud.go:27,345-353`): `Limit == 0` is refused outright ("the caller forgot a
  limit" must never silently become "every row"), and a limit above `ListLimitMax` (100) is clamped
  **silently** — a client asking for more than the cap still gets a usable page rather than an error
  it cannot act on.
- **H12, reusing `orm/filter`'s validators rather than reimplementing them** (surface map Group 6
  says so in as many words). Every filter field and every declared order-by field must be in
  `views.FilterableFieldSet(cfg)`.
- **A hidden column is never a filter or sort target, in any scope.** A `hidden:"true"` field is
  removed from the filter allowlist and from the order-by allowlist before the request is checked,
  so a form that lists one (and so puts it in the derived allowlist) does not make it queryable: a
  filter or an order over a column that no answer carries is the same read oracle as reading it.
  `ValidateSet` rule (o) refuses the config that names one as a filterable field, a sort or a search
  field. The delivery log is the worked case: `Email.Body` and `Email.Headers` are hidden (the full
  mail holds one-time links), the admin shows `body_redacted` instead (docs/13-addons.md "A redacted
  copy of every mail"). Test: `core/email_redacted_admin_test.go`.
- **A malformed filter is a 400** — the one deliberate deviation on this path. orakel swallowed the
  parse error and continued with an EMPTY filter (`crud.go:360-363`), which turns a malformed
  *narrowing* filter into an unfiltered result set: the caller asked to see less and got more.
- **A table-qualified filter field is refused** (P7 close-out, decision #157). `orm/filter` validates
  a dotted name on its last segment, which is right for a shared validator, but the generic list
  builds a single-table SELECT: `"x"."caption"` reached SQLite as a 500, and
  `"demo_photos"."caption"` was a second spelling of a column that already has one. The refusal
  reuses filter's own message, so an un-allowlisted field and a qualified one are indistinguishable.
- **An overflowing page is refused.** `(page-1)*limit` is computed in `uint64` and range-checked
  before the `int` conversion; orakel's `crud.go:376-378` could land a negative offset, which the
  query builder drops silently — an absurd page number quietly answering with page 1's rows.

The order-by rule is worth stating on its own, because it bit on P7's first run (decision #129).
**Only the view-DECLARED `SortBy` is validated against the allowlist**; the fallback to the model's
`registry.ModelInfo.DefaultSort` is not. Sorting an admin list by a bearer-secret column is a paging
oracle over that secret's lexicographic order, so a resource that means to sort by a `ReadOnly`
column has to say so in `FilterableFields` — orakel's own convention, stated in the same words on
`backend/resources/ticket_voucher_resource.go:28`. The fallback is a registration-time value from the
app's own model set, never request-derived, and it governs contexts a view knows nothing about
(preloaded children, R13); running a deny-by-default form-field allowlist over it would 400 every
list of every resource whose model sorts by a column no form field declares.

Since P7's close-out that mismatch is also a **boot** error — `views.ValidateSet` rule (h), decision
#158 — so in an app that starts at all, the runtime 400 is unreachable.

### Get (`GET /resource/:model/:id`)

One row, preloaded, serialized in the route's scope. Not-found and a database failure are
distinguished (orakel returned the same 500 for both); a non-numeric id is a 400.

### `GET /resources` (L1)

The payload the admin UI renders itself from: every declared resource, `ResolveConfig`d (workflow
states become the status field's select options), enriched with the model's own `default:"…"` tags
(`ApplyModelDefaults`), and stamped with the page size the UI should ask for — clamped to
`ListLimitMax`, so the UI can never be told to page in units larger than `List` will return.

Admin-gated, because the payload leaks internal field layout, reorder keys, workflows and validation
rules: the same information the write endpoints act on, so it carries the same gate.

Since F15/A8 it lists only resources whose model the request principal may read
(`orm.Session.MayRead`: the Read rule does not compile to "no row" for that principal). An
administrator passes every policy rule and a policy-less model is readable, so the admin's payload
is unchanged; a failed check hides the resource (fail closed, logged).

**Client projection only:** `PublicRead` and `FilterableFields` are server policy and are tagged
`json:"-"` on `views.ResourceConfig` (P4, accepted default #12), so they are absent by construction
rather than by this handler remembering to strip them.

One non-obvious hazard, found by a test (decision #132): `views.SetIndexPageSize` writes through the
`ResourceConfig.Views` slice header, so it MUST run on a private copy. Without `copyViews` this
handler would mutate the app's own shared config on every request and race two concurrent requests
against each other.

## Allowlist mechanics — the write path (R1)

The policy comes from the resource's `FormItem` tree, through `views`, in one place:

```go
func fieldPolicy(cfg views.ResourceConfig) (allowed, readOnly, writeOnly map[string]bool)
// = views.CollectFieldNames / CollectReadOnlyFieldNames / CollectWriteOnlyFieldNames
```

Never from the model, never from the request. On top of it:

```go
var protectedFields = map[string]bool{"id": true, "created_at": true, "updated_at": true}
```

Ported verbatim (`crud.go:101`). A row's identity and its lifecycle timestamps belong to the database
and the ORM; letting a caller choose them turns "create a row" into "occupy a specific id" and makes
every audit timestamp a claim rather than a fact.

### Decision #16: a nil or empty allowlist DENIES

```go
// orakel:  if allowedFields != nil { return allowedFields[jsonTag] }; return true
// arcanum: return allowedFields[jsonName]      // nil and empty both DENY
```

This is the single most consequential line in the package, and the one place P7 deliberately changed
behaviour. A nil allowlist is what a resource with no `FormView`, or a `FormView` with no fields,
produces; in the ported original that configuration permitted **every** non-protected column on the
model. The same inversion was applied to filter and order-by allowlists in P0
(`filter.ValidateFilterFields`, with an explicit `filter.AllowAll` sentinel for callers that genuinely
mean "everything"), and it would be incoherent for the strictest layer in the framework to be the one
place an omission still opens the gate.

The ported unit suite carries the flipped assertion with its reason written in the test
(`admin/crud_security_test.go`, `TestIsFieldAllowed_NilAllowedSet`) — master plan ground rule 2 names
this test by name, with "INVERTED" beside it.

In a booted app the deny is belt-and-braces: `views.ValidateSet` rule (c) already refuses to start an
app whose *writable* resource has an empty allowlist. Decision #16's inversion is what happens if that
rule is ever relaxed.

### Two mechanisms, each ported where the audited original put it

|  | mechanism | finding |
|---|---|---|
| **Create** | filter the request body against the allowlist **before** binding | AUDIT-2026-21-010 (`crud.go:532-557`) |
| **Update** | snapshot every non-writable field, bind the whole body, restore the snapshots | H2 (`crud.go:677-720`) |

They are not unified on purpose. Update's is strictly the more conservative of the two — filtering
trusts that the bind touches only the keys it was given, restoring re-asserts every protected value
from the row itself, whatever the bind did — and it is what the audited original does. Create's is one
step earlier than orakel's (which bound into a scratch struct and copied the writable fields across):
the model never holds a rejected value, not even transiently. The finding Create's filter closes is
that `ReadOnly` fields commonly belong to a server-driven lifecycle (`redeemed_at`, `revoked_at`), and
without a create-side counterpart to H2 an administrator could forge one at row creation.

### H2's sharp edge: the snapshot must be a copy (decision #146)

orakel's `crud.go:708` stores `reflect.ValueOf(fv.Interface())`, which detaches a **scalar** and does
not detach a pointer, slice or map: the header is copied, what it points at is not. `encoding/json`
unmarshals into an existing non-nil pointer by writing THROUGH it, and into a slice with spare
capacity by writing into its backing array. So for a non-allowlisted `*time.Time` that is already set,
the bind mutates the very value the snapshot is protecting, and "restoring" it puts the crafted value
back.

It is invisible while the field happens to be nil, which is how it shipped and why only a test with a
**seeded non-nil pointer** finds it (`examples/demo/admin_write_test.go`
`TestUpdate_RestoresPointerFieldsMutatedInPlace`). `snapshotValue` copies one level of indirection —
new pointee, new backing array, new map — and returns `reflect.Zero(type)` for the nil cases. The
first fix returned the field's own `reflect.Value` there, turning the nil case into a live view of
what it was protecting; the ported `TestUpdate_StripsReadOnlyFields` caught that on the next run.

**This bypass is still live in orakel today** and is carried to P13 as a backport candidate
independent of the cut-over.

### The bind is `orm.Session.UnmarshalInto`, not `echo.Context.Bind` (decision #137)

arcanum models carry no `json` tags — the registry is the wire contract — so `encoding/json`'s field
matching resolves `recipient_email` against `RecipientEmail` only if a tag says so. A ported
`c.Bind(item)` would have silently ignored every snake_case key in every request. The write path
therefore reads the raw body (bounded by a local `maxWriteBody`, behind the server's own BodyLimit)
and binds through the ORM. Knowing WHICH keys the caller supplied is also what makes the WriteOnly
channel possible at all: "the body did not mention `password`" and "the body set `password` to the
value already stored" must not be the same thing.

### WriteOnly — how a secret gets written at all (decision #68a, #138)

`orm`'s generic UPDATE deliberately never writes a `hidden:"true"` column, so a mass assignment
cannot clobber a server-managed secret — which also means such a column has no write path through the
generic API. `views.FormItem.WriteOnly` opens exactly one:

| | in the mass-assignment allowlist? | in the derived filter allowlist? | serialized in a response? |
|---|---|---|---|
| ordinary field | yes | yes | yes |
| `ReadOnly` | no | no | yes |
| `WriteOnly` | yes | no | **never** (the model tags it `hidden:"true"`) |

`applyWriteOnly` binds the field explicitly and returns the column names
`orm.Session.UpdateColumnsBase` must then write — one narrow, named-column write. Every guard in it
fails closed, and none is redundant with `views.ValidateSet` rule (g) checking the same things at
boot: this is request-time code handling attacker-chosen values. The field must be declared
`WriteOnly` by the resource (never inferred from the model — a hidden column is not writable just
because it is hidden), must pass the ordinary allowlist, must resolve to a column-backed
non-relation non-computed field, and that field's registry visibility must be `HiddenAlways`, so a
value written here can never be read back out.

The WriteOnly write runs **last** in the update, after `UpdateBase` succeeds: a failure there leaves
the secret at its previous value and answers 500, which is the fail-safe direction (the old password
keeps working).

The *consequence* of the change is the resource's update hook, not this code: hashing the value,
revoking the account's sessions.

### Responses go through `MarshalMap` (decision #144)

orakel returned the generated twin struct directly, relying on its `json:"-"` tags. arcanum has no
twin structs and no such tags — visibility lives in the registry — so returning the model through
`encoding/json` would make create/update the one place every `hidden:"true"` field escapes. Both
verbs serialize through `orm.Session.MarshalMap`, and `CreateResponseExtras` overlays onto the
**serialized map**, which is both why it can carry a bearer secret at all and why nothing else can
ride along. On the frontend, `@arcanum/frontend/contexts/FormStateContext/one-shot` keeps those
extras for the detail page (`readOneShotExtra`/`clearOneShotExtra`, docs/15-frontend.md).

Create answers **201**, update **200**, delete `{"status":"deleted"}`, and a delete blocked by an
`onDelete:restrict` referrer answers **409** (`crud.go:789`) — the row exists and the caller may
delete it in principle, but other rows depend on it.

### Foreign-key failures (G10)

A create or update that points a foreign key at a row that does not exist (a section for an
unknown page) answers **400** `{"error":"Invalid request body"}` and writes nothing, like a NOT
NULL or UNIQUE failure: `database.NewDatabaseOperationError` classifies the SQLite `FOREIGN KEY constraint failed` error on `Insert`, `Update` and `UpdateColumns` as `ErrCodeInvalidInput`. A
delete the database refuses because other rows still reference the row (a relation with no
`onDelete` rule, so only the database foreign key guards it) answers **409** `{"error":"In use"}`
and deletes nothing (`ErrCodeInUse`, `database.IsInUse`). Neither answer carries SQL text; the
driver error is logged. Before G10 both were 500. Tests: `core/database/errors_fk_g10_test.go`,
`core/cms_g10_test.go` (`TestG10_WithoutEditGrant`, subtests "foreign key write is 400" and "foreign key delete is 409").

### A bad value for a `format:` field is a 400 that names the field

A write the ORM refuses as invalid input answers **400**. The body is the generic
`{"error":"Invalid request body"}` — with one exception. When the cause is a field tagged
`format:"..."` (docs/04 "Value formats"), the chain holds an `*orm.FieldFormatError` and the body
names the field and the expected shape:

```json
{
  "error": "Invalid value for field \"color\": must be a hex colour like #rrggbb or #rgb",
  "errors": {"color": "must be a hex colour like #rrggbb or #rgb"}
}
```

`errors` is the `ValidationErrorResponse` shape (docs/11 §8): the field's JSON name and the reason alone, so
the admin form can mark that input and focus it (docs/15 "A refused write that names a field"). A refusal that
is not about one field has no `errors` key and shows as the sentence only. A site hook that refuses a value
with `echo.NewHTTPError(400, ...)` answers `{"error": ...}` with no field name; one that returns
`actions.RefuseField(field, text)` names the field the same way (see "Hooks" and "Child hooks on a nested write").

The text comes from the registry, not from the request, and never quotes the rejected value.
`invalidInputMessage` (`admin.go`) is the one place that picks the sentence and `invalidInput` builds the answer;
create, update and the nested-write path all use them. No row is written. A good value is normalised (`#ABC` is stored and
returned as `#aabbcc`). Tests: `modules/admin` `TestInvalidInputMessage`, and end to end on
`examples/demo` `demo_task.color` (`color_e2e_test.go`).

One known gap: a `WriteOnly` field is written after the main update through `UpdateColumnsBase`,
and any error there still answers 500 (see "WriteOnly" above). A `WriteOnly` colour field is not a
real use case, so this was left as is.

## Hooks

An app hands `admin.New` an `*actions.Set` (`Config.Actions`) carrying handlers and hooks. Nil means
an empty registry.

| Hook | Signature | Runs |
|---|---|---|
| `CreateHook` | `func(c echo.Context, item any) error` | after the bind, before the insert |
| `CreateResponseExtras` | `func(item any) map[string]any` | over the serialized create response |
| `UpdateHook.BeforeWrite` | `func(c echo.Context, item, before any) error` | after bind+restore, before the write |
| `UpdateHook.AfterWrite` | `func(c echo.Context, item, before any) error` | after the row (and any WriteOnly column) is committed |
| `DeleteHook.BeforeDelete` | `func(c echo.Context, item any) error` | with the row still present |
| `DeleteHook.AfterDelete` | `func(c echo.Context, item any) error` | once the row is gone |

The create hook is the only thing standing between "a field is server-controlled" and "a field is
unset": it populates what the caller must not (a server-generated bearer code, the acting
administrator's id) after the allowlist has discarded whatever the body claimed.

**The update hook has two callbacks on purpose** (decision #139). `auth.HandleUserSensitiveFieldChange`
states the requirement as a contract for exactly this caller: transform-or-refuse must run *before*
the write (hashing a submitted password), and consequences must run only *after* the row is committed
(revoking that account's other sessions — otherwise a failed write leaves the user logged out of a
password change that never happened). That is how P7 closes the live TODO orakel's
`routes/auth/sessions.go:172` carries: a password or role change through the generic update path now
revokes the account's sessions (decision #140,
`examples/demo/admin_write_test.go` `TestUpdate_PasswordChangeRevokesTheUsersOtherSessions`).

`before` is a shallow copy of the loaded row — enough for the scalar comparison a hook actually makes
(a password hash, a role id), and honest about what it is.

A hook's error fails the request. An `*echo.HTTPError` is the hook saying "answer the caller with
this"; anything else is an internal failure whose detail stays in the log. The answer is
`{"error": "<message>"}` with the hook's status, and for a `400` the admin form and the page editor
show that message as plain text (`docs/15-frontend.md`, "A refused write shows the server's own
text"): write it for an editor, and put no secret and no markup in it.

A hook that refuses because of ONE field's value returns `actions.RefuseField("quantity", "must not be negative")`. The answer is a `400` `{"error": "must not be negative", "errors": {"quantity": "must not be negative"}}`, so the admin form marks and focuses that input instead of showing the banner only. The text is
shown as plain text, so the same rules apply: a sentence for an editor, no markup, no secret, no copy of the
rejected value. An empty field name answers the text alone. It works in a create, update and delete hook, and in
the hooks of a child list (the name is then qualified, see "Child hooks on a nested write").

Each of `RegisterCreateHook`, `RegisterUpdateHook` and `RegisterDeleteHook` takes options after the
hook. `actions.GrantSafe()` lets the hook run for a non-admin under `gate: "internal"` when the policy
allows the write (see "Grant-safe hooks and row actions" above); without it, under that gate, any hook makes
its verb admin-only. `actions.NestedSafe()` does the same for the hook when its resource is written as a child
list of a parent (see "Child hooks on a nested write"); without it any hook keeps that child list admin-only.

**Who acted (F8/FR-14).** Under the default gate every admin route is `module.Admin`, so in an
action handler and in every hook `auth.UserFrom(c)` returns the acting administrator (with
`auth.RoleFrom`/`auth.IsAdmin` beside it — see docs/09 "Reading the acting user"); under
`gate: "internal"` it is the acting internal account, and `middlewares.PrincipalFrom(c)` carries its
grants. Recording it from a create hook:

```go
set.RegisterCreateHook("ticket_voucher", func(c echo.Context, item any) error {
    u := auth.UserFrom(c)
    if u == nil {
        return echo.NewHTTPError(http.StatusUnauthorized, "not authenticated")
    }
    item.(*Voucher).IssuedByUserID = u.ID
    return nil
})
```

## Nested child writes (F8/FR-12, decision #343)

**Off by default.** Without a declaration a nested key in a create/update body is ignored, as it
always was (pinned by `TestNestedWrite_DefaultIgnoresNestedKey`). A resource opts in with two
policy fields on `views.ResourceConfig` (both `json:"-"`, never in `GET /resources`):

```go
views.ResourceConfig{
    Identifier: "page",
    // ...
    NestedWrites: []views.NestedWrite{
        {Field: "sections", Resource: "page.section", DeleteMissing: true},
    },
    RejectUnknownNested: true, // optional, independent of NestedWrites
}
```

`Field` is the parent's one-to-many relation by JSON name (a `[]Child`/`[]*Child` with a
`foreignKey` tag); `Resource` is the child's resource identifier, whose **FormView is the child
allowlist**. `ValidateSet` rule (i) checks both at boot (docs/10).

**Semantics of `POST /resource/:model` and `PUT /resource/:model/:id` with a declared key:**

| Body | Effect |
|---|---|
| key absent, or `null` | no child is touched (even with `DeleteMissing`) |
| not an array, an element not an object, a non-numeric or duplicate `id` | 400, nothing written |
| element without `id` (or `id: 0`) | a NEW child, bound like a direct create of `Resource` (filtered through its allowlist) |
| element with `id` | that child, which must belong to this parent **at plan time and again inside the transaction**; bound like a direct update (absent keys keep their value; non-writable fields are snapshot-and-restored, H2) |
| element `id` that is another parent's child, or does not exist | refused, never adopted; the verb's own failure answer: 500 `{"error":"Update failed"}` / `"Create failed"` (orakel's answer, B0 `page-put-children-failing`), detail in the log |
| the child's foreign key | always the parent's id, whatever the element says |
| `DeleteMissing: true` | existing children whose id is absent from the list are deleted with the usual cascade rules; `[]` deletes them all. Never on create |
| any child failing (NOT NULL → 400, everything else → 500) | the parent AND every child roll back together |
| `DisableCreate`/`DisableEdit`/`DisableDelete` on the child resource | 405 for the verb a child element would need |

The response renders the parent with the written list **in submitted order** (ids assigned), not a
re-read of the database.

**Hooks.** A child is written exactly as a direct write to its resource would be: the child
resource's `CreateHook`, `UpdateHook.BeforeWrite` and `DeleteHook.BeforeDelete` run during
planning, **before** the transaction opens (so a hook may read through the session; on `:memory:`
a read inside the transaction would deadlock), and the `After*` hooks plus `AfterDelete` side
effects (a File blob) run only **after** it commits. On create a child hook runs before the
parent's id exists; the foreign key is set inside the transaction. The parent's own hooks run as
before. WriteOnly fields are not written through a child list. Under `gate: "internal"` a non-admin
caller writes a child list with hooks only when every hook of the child is registered
`actions.NestedSafe()` (see "Child hooks on a nested write"); a hook's `actions.RefuseField` names the
child's field as `lines[2].quantity`.

**`RejectUnknownNested`.** A body key that names a relation of the model, or an unknown key whose
value is a JSON object/array, and that `NestedWrites` does not declare, is refused with 400 and
`{"error":"nested key \"sections\" is not writable on this resource"}` — instead of the silent
ignore. Scalar unknown keys (an echoed computed `name`, `id`) are still ignored, so a UI that
round-trips a record keeps working.

**Transaction.** Parent `InsertTx`/`UpdateTx`, then each child `InsertTx`/`UpdateTx`, then the
deletes (`orm.DeleteCascadeTx`), all in one `database.WithTransaction`. The parent's WriteOnly
columns are still written after it, as before. Tests: `core/f8_fr12_nested_test.go`,
`cmd/arcanum/f8_e2e_test.go`.

## Public reads on the admin paths (F9/FR-17, decision #347)

Orakel's gallery reads photos anonymously through the generic **admin** paths
(`POST /api/resource/photo/list`), the old line's single-route PublicRead semantics. Arcanum serves
anonymous reads on the `/public` pair only (G-3), so those paths answered 401. A resource opts back
in with `views.ResourceConfig.PublicReadOnAdminRoutes` (requires `PublicRead`):

| Caller on `POST /resource/:model/list`, `GET /resource/:model/:id` | opted-in resource | any other resource |
|---|---|---|
| anonymous, a stale/forged cookie | 200, **public scope** (the `/public` handler) | 401 `{"error":"Not authenticated"}` (the gate) |
| a session without admin access | 200, **public scope** | 403 `{"error":"Insufficient permissions"}` (the gate) |
| an administrator (`Role.AdminAccess`) | 200, admin scope | 200, admin scope |

- **Public scope** is the `/public` pair's own statically-scoped handler: `hidden:"public"` fields
  (scalars and whole relations) are absent at every preloaded depth; `hidden:"true"` never appears.
  This differs from the old line on the wire: the old line ZEROED top-level `hidden:"public"` fields
  in place (`"has_door_pin": false`) and did not redact nested relations; here the keys are absent
  (R15).
- **Writes, reorder and actions are untouched**: always `module.Admin`.
- **The mounting layer decides, not the handler** (G-4): the admin module attaches a
  `module.RouteSpec.PublicFallback` to the two read routes — only when at least one resource opts
  in, so an app without opt-ins mounts exactly the old route table. Boot wraps the unchanged Admin
  gate: a request whose `:model` is not opted in goes through the gate (its refusal is the gate's,
  byte for byte, one JSON document, nothing after it); an opted-in request from a caller who passes
  the admin predicate goes through the gate to the admin handler; every other opted-in request is
  served by the public handler. The route table shows `public_fallback=admin:public-read-on-admin-routes`.
- **Filtering on a hidden field is refused in the public scope**: a `hidden:"public"` column can be
  a writable form field (so in the form's filter allowlist), and a public `contains` filter on it
  answers "does any row's hidden value contain X?" through the rows and the total. A public-scope
  list (the fallback AND the `/public` pair) now removes every field the public scope hides from the
  filter allowlist (400 like any other un-allowlisted field). This also closes the oracle on the
  `/public` pair, where it existed before F9 (reproduced: `total:1` for an anonymous
  `["uploader_email","contains","pr-canary"]`). The admin scope keeps the form's allowlist.
- **Sort**: `ValidateSet` rule (j) refuses an opt-in whose effective list order (declared `SortBy`,
  else the model's `DefaultSort`) names a field hidden from the public: the public rows' order would
  leak it.
- For an administrator on an opted-in resource the session is resolved twice (fallback check, then
  the gate): one extra lookup, on opted-in resources only.

Tests: `core/f9_fr17_public_read_test.go` (a canary per field class: top-level `hidden:"public"`
that is also a form field, top-level `hidden:"true"`, a `*T` and a `[]T` relation's
`hidden:"public"`, a `[]T` relation's `hidden:"true"`, a `hidden:"public"` relation, a private
resource's rows; anonymous, viewer and stale-cookie callers; the default route table; the gate's
exact refusal for non-opted, private and unknown resources; writes refused; the filter oracle on
both public paths; boot rule (j)), `core/module/publicfallback_f9_test.go`, and on a real binary
`cmd/arcanum/f9_e2e_test.go`.

## The action double gate (R25)

```
POST /api/resources/:model/:id/actions/:action
```

An action runs only if it is **both** declared on the resource's own `views.ResourceConfig`
(`Actions []views.ActionConfig`) **and** registered as a handler in the app's `actions.Set`. Neither
half alone is sufficient, and the two are checked in that order, so an undeclared action is refused
before the registry is even consulted. That ordering is the property that stops any resource
identifier from reaching any handler in the process — the security property the ported original
documents at `actions/types.go:12-14`.

R25's missing half is now closed at boot. `(*admin.Module).UseViews` — the app's merged `views.Set`
arriving from `Boot` — runs `admin.ValidateActions(set, actions)`:

- **a declared action with no registered handler fails the boot**, naming every offender at once
  ("discovered at click time" was R25's complaint);
- **a registered handler no resource declares is a warning, not an error**: it is the safe side of
  the gate (the handler is simply unreachable), and refusing it would break an app that registers a
  shared module's actions without enabling every one of that module's resources.

`examples/demo` ships one deliberately orphaned handler so
`TestAction_UndeclaredActionIsRefusedEvenThoughAHandlerExists` proves the declarative gate is
load-bearing rather than decorative.

Registries are instance-based, one per app, with duplicate-key errors on every `Register` — replacing
three package-level maps populated from `init()` (R25: "two addons claiming a key silently
overwrite", and two apps in one process sharing each other's handlers).

Under `gate: "internal"` a non-admin caller is refused every action (403) unless the action was
registered with `GrantSafe: true` on `actions.Action`; it then runs only on a row the resource's
`Update` rule admits for that caller (see "Grant-safe hooks and row actions"). The order is:
declared (else 404), grant-safe (else 403), `Update` rule can admit some row (else 403), handler
registered (else 501), valid id (else 400), row readable (else 404), `Update` rule admits the row
(else 403), then the handler.

**A handler's error text no longer reaches the client** (decision #143a): orakel's `actions.go:63`
returned `err.Error()` in the body, so any handler wrapping a database or third-party error leaked
its text. A handler that wants to say something to the caller returns an `*echo.HTTPError`.

The response shape is `{"result": …}` — the handler's return value, JSON-encoded. Note the gap this
leaves, carried to P10: the admin UI renders every action as a button and discards the body, so an
action whose *returned value* the UI should do something with (orakel's `voucher_link.go`, a
clipboard write inside the click gesture) cannot be expressed generically. That is why `voucher_link.go`
stays in orakel rather than porting.

### Prompts: a count or a text input

An action can ask the user for one value before it runs. The config is the declarative half; the
handler stays the source of truth.

| `ActionConfig` field | The UI shows | The request body |
|---|---|---|
| `CountPrompt{Label, MaxField}` | a number input, capped by the record's `MaxField` | `{"count": N}` |
| `InputPrompt{Field, Label, Secret, MinLength, MaxLength}` | a text input (a masked password input when `Secret`) | `{"<Field>": "<value>"}` |
| neither | nothing: the button runs the action at once (or after `Confirm`) | none |

An action takes at most one prompt: `views.ValidateSet` rule (l) refuses both on one action, an
`InputPrompt` with no `Field`, and impossible length bounds (docs/10 "(l)").

The dispatcher does not read the body. The handler binds it from the `echo.Context` it receives, the
same way it does for `{"count": N}`:

```go
// Declared on the resource:
//   views.ActionConfig{
//       Identifier:  "set_pin",
//       Label:       "Set PIN",
//       InputPrompt: &views.ActionInputPrompt{Field: "pin", Label: "New PIN", Secret: true, MinLength: 4, MaxLength: 8},
//   }
func setPIN(c echo.Context, id uint) (any, error) {
	var body struct {
		PIN string `json:"pin"`
	}
	if err := c.Bind(&body); err != nil {
		return nil, echo.NewHTTPError(http.StatusBadRequest, "Invalid body")
	}
	if n := utf8.RuneCountInString(body.PIN); n < 4 || n > 8 {
		return nil, echo.NewHTTPError(http.StatusBadRequest, "The PIN must be 4 to 8 characters")
	}
	// Hash or store it, then answer without the value.
	return map[string]any{"message": "PIN updated"}, nil
}
```

Rules for a handler behind an `InputPrompt`, most of all a `Secret` one:

- **Re-validate.** `MinLength`/`MaxLength` are a hint for the UI (counted in characters, so count
  runes, not bytes). A direct API call skips the UI.
- **Never log the body and never echo the value.** The framework's request logger records the
  method, path, query, status and latency, never a body; keep it that way in the handler. Do not put
  the value in the `{"result": …}` or in an `*echo.HTTPError` message either: the UI shows
  `result.message` or `error` in a toast, so a value that reaches it is on screen. The UI itself
  never puts the typed value in a toast, and drops it when the dialog closes.
- **Store a secret as a secret**: hash it (`utils/crypto`) unless the app must read it back, and never
  keep it in a column a list or get response serializes (tag it `hidden:"true"`).
- A prompt does not change who may run the action: the gates above (declared, grant-safe, `Update`
  rule) all run first.

## Reorder

```
POST /api/resource/:model/reorder   {"ids": [3, 1, 2]}
```

Writes each row's position in the submitted order into the resource's declared ordering column.

- The column is resolved through **`views.ResolveReorderField`**, never `reflect.FieldByName` on the
  raw config string (decision #77). orakel's `crud.go:903` did the latter, so it worked only for a
  config that happened to be written in Go's PascalCase (`"Sequence"`) and 400'd for one written with
  the JSON/column-name convention every other config value uses.
- Every row is loaded and stamped **before** the transaction opens (`crud.go:889-912`): an unknown id
  is a clean 404 with nothing written, and no read holds the database's write transaction open.
- One transaction for the writes, so a partial reorder cannot survive a failure halfway down the list.
- A non-integer ordering column is a **400**, where orakel called `reflect.Value.SetInt`
  unconditionally and panicked (decision #143b): a misconfigured resource must not be able to take
  the process down.
- `DisableEdit` applies (see R23 above).

### Scoped reorder (`ReorderScope`)

The unscoped reorder above takes any rows of the resource, in any mix. That is wrong for a **child
list of one parent**: the sections of a page, the tracks of a playlist. A resource opts into the
scope with `views.ResourceConfig.ReorderScope`, the parent foreign-key field by JSON or column name:

```go
views.ResourceConfig{
    Identifier:   "section",
    ReorderScope: "page_id", // policy, json:"-": it never reaches the client
    Views: []views.View{ /* ... */ views.ListView{ReorderField: "sequence", /* ... */} },
}
```

With a scope declared, one reorder call is refused with **400**, and nothing is written, when:

- the ids belong to **two parents** (the first id sets the scope; the first row that differs is refused);
- an id is **repeated**;
- an id does **not exist** (or the caller's policy hides it). Unscoped resources keep their 404 here.

Rules that stay the same: the ids of ONE parent are enough (a partial list is allowed, and the rows
are numbered 0..n-1 in the order given); the whole call is one transaction; `DisableEdit` applies;
the policy of each row is checked as before. A `NULL` scope (a pointer field that is nil) is one scope
of its own. The scope field may be an integer or a string column, or a pointer to one.

`ReorderScope` is optional and off by default: a resource that does not set it behaves exactly as
before. `ValidateSet` rule (m) refuses a scope without the list view's `ReorderField`, a scope that is
the reorder field, the primary key, a relation, or a column of another type, and rule (a) refuses an
unknown name. The cms `section` resource sets `ReorderScope: "page_id"`: an editor holding the
`edit_grant` could otherwise reorder, or number twice, the sections of any page.

## `arcanum/modules/files`

Two routes: an Admin-gated upload (`POST /api/file/upload`, multipart: `file`, optional `alt`,
optional `crop`; opt-in: also open to one grant, see below) and a serve route
(`GET /api/uploads/:filename`).

### Options

```go
files.New(files.Options{
    Root:        "/var/lib/app/uploads", // the default LocalStore's directory
    Store:       nil,                    // nil → NewLocalStore(Root)
    MaxBytes:    0,                      // 0 → DefaultMaxBytes (10 MiB, orakel's own)
    Encode:      nil,                    // nil → JPEGEncoder{} (orakel's pipeline exactly)
    ServeAuth:   module.Public,          // zero value → Public
    UploadGrant: "",                     // "" → the upload route is Admin; see "Uploads for grant holders"
    Logger:      nil,                    // nil → slog.Default()
})
```

orakel hardcoded the `uploads` directory, a JPEG-only re-encode at quality 85 and an `image/jpeg`
response; those are the three seams. What is deliberately *not* configurable: the upload route is
never public. By default it is `module.Admin`; the one opt-in (`UploadGrant`, below) widens it to the
holders of one named grant, never to anonymous or portal callers. An unauthenticated write path that
creates rows and consumes disk is not a configuration an app should be able to reach by setting a field.

### Uploads for grant holders (`upload_grant`, G11, opt-in)

Under `admin.gate: "internal"` an editor (an internal account whose role holds a content grant) may
edit pages through the policies, but the upload route is `module.Admin`, so the editor cannot add an
image. `files.Options.UploadGrant` (config: `modules.files.upload_grant`) names the grant that may
upload:

```json
"files": { "upload_grant": "content.edit" },
"auth":  { "grants": { "enabled": true } },
"admin": { "gate": "internal" }
```

| caller | `upload_grant` empty (default) | `upload_grant` set |
|---|---|---|
| administrator | 200 | 200 |
| internal account holding the grant | 403 | 200 |
| internal account with another grant, or none | 403 | 403 `Insufficient permissions` |
| portal session | 401 | 401 `Not authenticated` |
| anonymous | 401 | 401 `Not authenticated` |

- **How.** With the key set the route is mounted `module.Internal` (the gate publishes the account's
  grants; portal and anonymous callers never pass it), and the handler answers 403 before it reads the
  body unless `PrincipalFrom(c)` is an administrator or holds the grant. Empty: the route stays
  `module.Admin`, byte-for-byte the old behaviour.
- **The grant is declared by the files module** (`DeclaredGrants`), so the auth module loads it into
  principals (with `auth.grants.enabled`), and Boot refuses a malformed name (lower-case letters,
  digits, `.`, `_`, `-`) with `module "files" declares grant "…"`. Use the grant the site's content
  policies already use (say `content.edit`); a grant no policy references only gets Boot's existing
  "declared grants no policy references" WARN. Without `auth.grants.enabled` no account holds a
  grant, so only administrators can upload.
- **Everything else is unchanged**: the size limit (`max_bytes`/`max_mb`, the body limit), the image
  decode and re-encode (which drops EXIF), the storage name, the response.
- **No policy on `File`.** `models.File` is one of the framework tables `require_policies` exempts
  (`core/require_policies.go`); the upload writes its row on the module's root session, as before. The
  route check above is the whole authorization for an upload. The `File` row does not record who
  uploaded it (it never did). The row an editor then points at the file (a page's image field) is
  judged by that model's own policy.

Proven by `core/files_upload_grant_g11_test.go` (`TestG11_UploadGrantMatrix`,
`…UploadDefaultUnchanged`, `…UploadGrantHolderStillLimitedBySize`,
`…UploadGrantMalformedNameRefusesBoot`) and `modules/files/upload_grant_test.go`.

**`ServeAuth` defaults to Public, and says so** (decision #149). The surface map flags orakel's
`ServeFile` as unauthenticated twice, but that is a statement about one app's needs rather than a
defect: orakel serves public production photography from this route and gating it would break every
`<img>` on the public site, while cuetone may serve licence artefacts that need a session. Making the
gate configuration is therefore the port. An unset `AuthMode` meaning "public" is exactly the shape
G-4 warns about, so it is closed the way G-4 asks: a resolved-Public serve route always carries a
framework-authored `RouteSpec.WhyPublic` explaining the capability-URL reasoning (Admin-gated upload,
or admin-or-grant with `UploadGrant`; 122-bit unguessable name), so the boot route dump can never make
"the author forgot to gate this" and "this is public on purpose" look the same.

### The invariants that port verbatim

| Invariant | Where | Why |
|---|---|---|
| uuid-only filename validation | `storagename.go`, called first in `handleServe` | this, not path cleaning, is what makes a traversal attempt unrepresentable |
| hardcoded `Content-Type` (L2) | `serve.go`, from `Encoder.ContentType()` | never the row's `MimeType`: a tampered row claiming `text/html` would make every upload an XSS vector |
| `X-Content-Type-Options: nosniff` | `serve.go` | last-resort defence if anything upstream overrides Content-Type |
| immutable `Cache-Control` | `serve.go` | safe precisely because storage names are fresh uuids |
| RFC 2231 `Content-Disposition` + CR/LF strip | `serve.go` `buildContentDisposition` | the filename there is CLIENT-supplied; defence in depth against response splitting |
| `io.LimitReader` over the declared length (M10) | `upload.go` `readAtMost` | the declared `Content-Length` and the multipart part header are both attacker input |
| the client filename never reaches the filesystem | `upload.go` (server-generated name) + `models.LocalFileStore`'s plain-filename check | |

`files_disposition_test.go` ported **character for character** — the function under test is pure, so
there was nothing to adapt, and rewriting a response-splitting regression test while porting it is
how a subtly weaker assertion ships.

Arcanum grows its own 30-line canonical uuid rather than taking `github.com/google/uuid`, whose
`Parse` is deliberately permissive: canonical, undashed, `urn:uuid:`-prefixed, brace-wrapped and
uppercase forms all name the same logical object, which is precisely the ambiguity a filename gate
must not have (decision #150). `validStorageName` accepts only what `newStorageName` produces — and
orakel's existing names, from `uuid.NewString()`, are exactly that form, so no data migration is
implied at cut-over.

### One store, two consumers

`files.Storer` **extends** `models.FileStore` (P3's decision #57 gave `models.File` an injected store
for the computed URL and the post-commit `AfterDelete` blob removal). One value implements
`URL`/`Remove`/`Save`/`Open`; the app installs THAT value with `models.SetFileStore`; and
`(*files.Module).Init` compares the installed store against its own on both `URL(probe)` and
`Path(probe)`, refusing to boot when they disagree (decision #148). The failure mode it removes is
silent: uploads landing in one directory while `AfterDelete` removes from another, so every deleted
file's blob stays on disk forever with nothing reporting it.

The module deliberately does not call `models.SetFileStore` itself — a process-global write from
inside a module is the exact shape G-20's two-apps-in-one-process isolation exists to keep out of
framework code.

### File URLs from config (`store.base_url`, `store.normalize_base_url`)

Composed from config, `Setup` builds the local store with the base `store.base_url`, else
`app.public_address`; both empty means root-relative `/api/uploads/<name>`. The base is used AS
GIVEN: `models.LocalFileStore.URL` trims one trailing slash and escapes the name, nothing else. So a
bare-port `PUBLIC_ADDRESS=":8080"` (orakel's dev and B0 default, which its `GetBasePath` turned into
`http://127.0.0.1:8080`) yields `":8080/api/uploads/…"`, and `"https://x//"` yields `//api/uploads/`.

The opt-in `store.normalize_base_url` (F10/FR-20, decision #352, `normalizeBaseURL` in
`modules/files/setup.go`) applies `GetBasePath`'s rules to the effective base — `":8080"` →
`http://127.0.0.1:8080`, scheme-less `host[:port]` → `http://host[:port]`, `http(s)://…` kept — and
drops every trailing slash. Empty, `"/"` and a rooted `"/prefix"` stay root-relative. A base that
cannot become an absolute http(s) URL (another scheme, whitespace, a query or fragment, no host)
refuses the boot rather than putting a broken URL on every file. One deliberate difference from
`GetBasePath`: a scheme-less host that merely starts with `http` (`httpbin.example:8080`) is
prefixed, where `GetBasePath` passes it through unchanged. The default is unchanged. Tests:
`modules/files/setup_f10_test.go` (default pins, orakel's B0 vectors, parity with `GetBasePath`,
refusals), `cmd/arcanum/f10_e2e_test.go` (upload URL and serve on a real binary).

### No delete route (decision #153)

Deleting an upload is `DELETE /api/resource/file/:id` through `arcanum/modules/admin`, over an app-declared
`views.ResourceConfig`, with the blob removal riding on `models.File.AfterDelete`. A second delete
route here would be a second policy surface for no new capability. The cost is one resource config,
which `examples/demo` carries: `DisableCreate` (a row minted without a blob is meaningless; a row
minted with a hand-picked `storage_name` points at ANOTHER row's blob, whose deletion would then
remove an image still in use), `filename`/`storage_name` `ReadOnly` (the same attack by a different
verb — H2 is what refuses it), `alt` as the one writable field, plus
`views.AllowFrameworkOwnedExposure(FileResource)`.

### Body limits (decision #154)

P5 replaced orakel's route-scoped `middleware.BodyLimit` with one server-owned table
(`server.BodyLimits.PerPath`), which leaves a module needing a larger limit no way to attach one
itself — correctly, since that table is transport configuration an app owns. So the module **states**
what it needs and the app merges it:

```go
filesMod := files.New(files.Options{Root: uploadsRoot, Store: store})
serverCfg.BodyLimits.PerPath = mergeBodyLimits(serverCfg.BodyLimits.PerPath, filesMod.BodyLimits())
```

The stated limit is `MaxBytes + 64 KiB`. The headroom is a correction, not a port: orakel sized the
route limit to exactly `MaxUploadSizeMB`, but a multipart envelope carries part headers, boundaries
and the `alt`/`crop` fields ON TOP of the file, so a file at exactly the cap was refused by the
transport before the handler's own (identical) check could produce its 413.

### The upload response (decision #155)

`200` with the **serialized `File` row** (`MarshalMap`, decision #144's reasoning), not orakel's
five-field `models.FileModel` twin struct. `File.URL` is a `compute:` field with no column, evaluated
on read, so the handler re-reads the row before serializing — which makes an upload response
identical to what a subsequent GET returns, which is what an admin UI's image field consumes. A
failed re-read logs and falls back to the in-memory item rather than answering 500: the upload
SUCCEEDED, and a 500 would invite a retry that stores the object twice.

The one hardening this port **adds**: `JPEGEncoder.MaxPixels` (50 MP by default), checked from
`image.DecodeConfig` before `image.Decode`. `MaxBytes` bounds the compressed upload and says nothing
about what it expands into, and a few hundred kilobytes of PNG can decode to gigabytes of RGBA — a
decompression bomb against a route whose whole job is decoding attacker-supplied images
(decision #151).

## Wiring an app

From `examples/demo/main.go`, which is the worked example the tests drive:

```go
store, cleanup := newDemoFileStore(uploadsRoot)   // one value...
models.SetFileStore(store)                        // ...installed once, for models.File
filesMod := files.New(files.Options{Root: uploadsRoot, Store: store})
serverCfg.BodyLimits.PerPath = mergeBodyLimits(serverCfg.BodyLimits.PerPath, filesMod.BodyLimits())

app, err := arcanum.New(arcanum.Config{
    Registry: reg, Database: db, Server: serverCfg,
    ValidateOptions: []views.ValidateOption{
        views.AllowFrameworkOwnedExposure(demomod.UserResource, demomod.FileResource), // G-4
    },
})
app.Use(coreMod)                                   // base models + auth + seed
app.Use(demomod.New(...))                          // the app's own models + resource configs
app.Use(admin.New(admin.Config{Actions: acts}))    // the generic CRUD surface
app.Use(filesMod)
if err := app.Boot(ctx); err != nil { ... }
```

Order does not matter for `admin`: it reads the app's **merged** `views.Set`, handed over in Boot
step 1 through the `arcanum.ViewsConsumer` optional interface (decision #126), so a module activated
after it still contributes resources it will serve. What does matter is that both halves of the
double gate exist before Boot: the declarations live in the resource configs, the handlers in the
`actions.Set` passed to `admin.New`, and `UseViews` refuses the boot if they disagree.

The app's `actions.Set` (`examples/demo/demoactions.go`) is the readable half of this:

```go
acts := actions.New()
acts.Register(actions.Action{Resource: "demo_voucher", Identifier: "revoke", Handler: revokeVoucher(app)})
acts.RegisterCreateHook("demo_voucher", mintVoucherCode)          // fills the server-controlled fields
acts.RegisterCreateResponseExtras("demo_voucher", voucherCodeOnce) // the bearer secret, exactly once
acts.RegisterUpdateHook(demomod.UserResource, actions.UpdateHook{
    BeforeWrite: hashChangedPassword,                              // the WriteOnly channel's consumer
    AfterWrite:  revokeSessionsOnSensitiveChange(coreMod),         // auth.HandleUserSensitiveFieldChange
})
```

## What this layer deliberately does not do

- **It contributes no models, tables or views.** It cannot decide that a framework-owned model
  (User/Role/Session/File) belongs on the admin surface — that stays an explicit app-side act through
  `views.ValidateSet`'s `AllowFrameworkOwnedExposure` (G-4).
- **It does not gate itself.** Every route's auth is a `module.RouteSpec.Auth` the framework mounts,
  so the boot route dump is the whole truth about who can reach what. orakel's `AdminOnly` /
  `requireResourceAuth` / `hasAdminSession` are not ported.
- **It does not redact by reflection after the fact.** `redactPublicHiddenFields` /
  `zeroNamedStructFields` are replaced by `orm.Scope` + `registry.Visibility` at serialization time
  (R15).
- **It does not validate `binding:"required"` struct tags.** arcanum models carry none; `orm`'s own
  `validateRequired` over `db:"not null"` is the equivalent and already runs on every write. A
  missing NOT NULL column comes back as a 400, the same answer orakel gave.
- **It bounds no total.** Nothing here limits how many uploads an administrator may make in
  aggregate. That is a quota question (per account, per app), not a per-request one, and no consumer
  needs it yet.

## Where each ported invariant is proven

Every one of these runs against the **real composed demo app** (core + extramod + demomod + admin +
files) through the real mounted server, so the gate under test is the framework's own. orakel's
versions called the handler function directly, which is no longer even possible: the gate is the
module system's job now, not the handler's.

| Invariant | Test |
|---|---|
| L11 (`Limit==0`, the 100 clamp) | `examples/demo/admin_read_test.go` `TestList_ZeroLimitRejected`, `TestList_LimitCappedAt100` |
| H12 + R2 (filter/order-by allowlist, ReadOnly excluded) | `TestList_RejectsFilterOnCode`, `TestList_FilterOnHiddenFieldRejected`, `TestList_RejectsFilterOnPassword` |
| dotted filter fields (close-out) | `TestList_RejectsARelationQualifiedFilterField` |
| C1 / L1 (admin gates) | `TestGetResources_AdminOnly`, `TestList_PrivateResourceRequiresAdmin`, `TestWriteVerbs_RequireAnAdministrator` |
| G-3 (scope by route) + R15 (nested redaction) | `admin_public_canary_test.go` `TestPublicReadRoutes_LeakNoCanary`, `TestPublicScope_RedactsNestedHiddenPublicFields` |
| decision #16 (empty allowlist denies) | `admin/crud_security_test.go` `TestIsFieldAllowed_NilAllowedSet` (INVERTED) |
| AUDIT-2026-21-010 (Create strips ReadOnly) | `admin_write_test.go` `TestCreate_StripsReadOnlyFields`, `TestCreate_CannotForgeAnIdentityBearingColumn` |
| H2 (Update snapshot/restore, incl. #146) | `TestUpdate_StripsReadOnlyFields`, `TestUpdate_RestoresPointerFieldsMutatedInPlace` |
| R1 (the allowlist as a whole) | `TestWriteRoutes_CannotSetFieldsOutsideTheAllowlist` |
| H3 + R23 (one config, every verb) | `TestWriteVerbs_RefuseAResourceWithNoConfig`, `TestWriteVerbs_HonourTheDisableFlags` |
| the double gate | `TestAction_RunsWhenDeclaredAndRegistered`, `TestAction_UndeclaredActionIsRefusedEvenThoughAHandlerExists`, `admin/action_test.go` |
| R25 (registries, duplicates, boot check) | `admin/actions/actions_test.go`, `admin/action_test.go` `TestValidateActions_*` |
| decision #77 (reorder through the registry) | `TestReorder_ResolvesTheFieldThroughTheRegistry`, `TestReorder_RefusalsWriteNothing` |
| scoped reorder (A-05) | `TestReorderScope_*` (`examples/demo/reorder_scope_test.go`), `core/cms_g10_test.go` `g10ScopedSectionReorder`, `admin/reorder_scope_test.go` |
| the WriteOnly channel | `views/writeonly_test.go`, `orm/columns_test.go`, `TestUpdate_PasswordChangeRevokesTheUsersOtherSessions` |
| cascade delete + restrict 409 | `TestDelete_CascadesOwnedAndChildRows`, `TestDelete_CascadeRestrictIsAConflict` |
| foreign key: 400 on write, 409 "In use" on delete (G10) | `core/cms_g10_test.go` `TestG10_WithoutEditGrant` (foreign key subtests) |
| files: disposition, serve headers, uuid gate | `files/files_disposition_test.go`, `files/files_serve_test.go` |
| files: M10 cap, 413 pair, body limit | `files/files_upload_test.go`, `examples/demo/files_e2e_test.go` |
| files: the whole round trip incl. delete-to-disk | `examples/demo/files_e2e_test.go` `TestFiles_RoundTrip_UploadServeDelete` |

`go run ./examples/demo` exercises the same surface in the app's own boot path (`adminfixture.go`,
`filesfixture.go`): the `/resources` gate, public-vs-admin read scopes, create with a hook and a
one-shot secret, update under H2, a disabled verb's 405, reorder, delete, both action gates, the
WriteOnly password channel, and an upload→serve→delete round trip.

## Carry-forward

- **P9 (CMS)**: FULFILLED, in superseded form (decision #212). The originally-worded mechanism —
  a `publicCanaries` entry plus a seeded section inside `TestPublicReadRoutes_LeakNoCanary` — is
  structurally inapplicable: `page`/`page.section` are not `PublicRead` resources, so the generic
  sweep can never reach them, and `Section.Data` is public-by-design page content, not a hidden
  field. The property decision #27 actually protects (hidden fields of OTHER models must not
  escape through the CMS's bespoke public render route, incl. via embedded collections) is proven
  by `examples/demo/cms_e2e_test.go` `TestCMS_RenderEndpoint_HiddenFieldCanary`, which reuses this
  suite's own `publicCanaries`/`assertNoCanary` corpus against `GET /api/cms/pages/:slug`. The
  per-key guarantees inside a `Data` blob are the CMS validator's job; the top-level
  mass-assignment allowlist only ever sees `Data` as one opaque field.
- **P10 (frontend)**: `GET /resources` is the payload the admin UI renders itself from; the public
  read pair lives under `/api/public/resource/…` (a new path shape for the TS emitter);
  `FormItem.WriteOnly` is a new field the TS contract must emit (render a write-only input, never
  display a current value); the action dispatcher's discarded response body is the one gap that would
  let an app express a clipboard-style action generically; and the upload response is now the
  serialized file row, so `ModelsFileModel` disappears and `ImageField` gains a `url` it currently
  derives itself.
- **P13 (orakel cut-over)**: install the files module's own store or the boot check refuses to start;
  merge `filesModule.BodyLimits()` into `server.Config`; declare a `file` resource config to keep
  deleting uploads; re-read every resource literal against `ReorderField` now being a JSON/column
  name (decision #77) and against rules (c)/(h) of `views.ValidateSet` (a form with no writable field,
  or a `SortBy` outside `FilterableFields`, now fails the boot). And H2's aliasing bypass
  (decision #146) is live in orakel today — worth backporting independently if the cut-over slips.
