# 14 — CMS module

`arcanum/modules/cms` is arcanum's generalized page-builder module: `Page`, `Section` and `NavLink` as
first-class arcanum models, with app-registered "section types" standing in for the bespoke,
hardcoded landing-page sections a single-app CMS would otherwise need a migration to extend.
Landing in migration phase P9 (`docs/migration/01-MASTER-PLAN.md` P9, decisions #14/#23/#27,
`00-DECISIONS.md` #195-#211). **P9 is COMPLETE.**

Unlike `docs/09-modules.md`, `docs/12-admin.md` and `docs/13-addons.md` — each written after its
phase closed — several of P9's own decisions required specific facts to live in this document
*before* the phase closed (decision #198b: "docs/14-cms.md states the one-Set-per-app
construction convention"; decision #202: "docs/14-cms.md states Collections() is deliberately
type-scoped and UNFILTERED"). This document was therefore written incrementally, one section per
step, S2 through S4. It does not replace the package's own doc comments (`cms/doc.go` and the
file-level comments in `cms/hooks.go`, `cms/section_validate.go` and `cms/sanitize.go` are the
source of truth if this document and they ever disagree).

**Progress**: all four steps — S1 (cms-models), S2 (cms-validation), S3 (cms-render) and S4
(close-out) — are covered below. `docs/migration/phases/P9-notes.md` is the step-by-step record;
`.claude/skills/arcanum-cms/SKILL.md` is the day-to-day reference for working in this package.

## Package map (as of S4)

```
cms/
  doc.go               package-level design rationale — the primary source
  models.go            Page/Section/NavLink + modelsRegistrations(editGrant), editPolicy
  views.go             the three resource configs (page/section/nav_link)
  sectiontypes.go       RegisterSectionType, sectionType, SectionTypeOption, Collections, the freeze flag
  module.go            Config, Module, New, Init, Views, Routes, DeclaredGrants, mayEdit, Messages, handleSectionTypes
  setup.go             Setup (config.json modules.cms: edit_grant, fixed_addresses)
  slug.go              NormalizeSlug: the one rule for what a page address may be
  address.go           the change_slug row action on the page resource
  hooks.go             the four create/update hook adapters cms.New registers
  section_validate.go  the Section.Data schema/kind validator (validateAndSanitizeSection)
  sanitize.go          FieldKindURL, FieldKindLink, the bluemonday policy, the safe-URL and link checks
  render.go            the two public render routes: handlePageBySlug, handleNavLinks, linksToSlug
  messages.go          decision #15's English-default label bag
```

## Section content storage (decision #195)

`Section` carries no app foreign keys at all. `Type` names an app-registered section type
(`RegisterSectionType`); `Data` is a `json.RawMessage` column holding that type's own field
values as opaque JSON. An app's domain model never appears in this package — a section type that
needs domain rows declares `cms.Collections(identifiers...)` (a `RegisterSectionType` option,
S3) instead of a column: the public render route resolves them at request time by registry
identifier, never by importing the app's own model package.

The `page.section` FormView (`cms/views.go`) carries **only the real Section columns**: a `type`
Select whose Options are the registered section-type names, the single opaque `data` field, and
the ordering/page fields. Per-type fields are never merged into it — `views.ValidateSet`'s
field-existence rule would reject them, and `orm.Session.UnmarshalInto` drops unknown top-level
keys, so a per-type field spliced into this FormView could never actually reach `Data` through
the generic write path even if it were declared there. Per-type schemas are instead served whole,
keyed by name, from `GET /api/cms/section-types` (Admin-gated) — the P10 SectionSidebar contract:
the client composes the typed object client-side and writes it under `Section`'s single `data`
key.

The `page.section` resource also sets `ReorderScope: "page_id"` (A-05): the generic reorder
(`POST /api/resource/section/reorder`) takes the sections of **one page** only, each id once, all
existing, and answers 400 otherwise (docs/12-admin.md "Scoped reorder"). It matters most with
`edit_grant`: an editor is not an administrator and must not be able to reorder, or number twice,
the sections of another page.

## Two-phase construction and the one-Set-per-app convention (decisions #196/#198b/#201a)

```go
set := actions.New()
cmsMod, err := cms.New(cms.Config{}, set)   // registers section + nav_link hooks into set
if err != nil {
    return err
}
if err := cmsMod.RegisterSectionType("hero", []views.FormItem{...}); err != nil {
    return err
}
// ... register every other section type here, strictly before app.Use ...

app.Use(coreMod, cmsMod, admin.New(admin.Config{Actions: set}), /* ... */)
```

`cms.New(cfg, set *actions.Set) (*Module, error)` registers this module's **own** create and
update hooks into `set` at construction — for both the `section` identifier and the `nav_link`
identifier (decision #196/#200a) — because modules cannot contribute admin hooks any other way:
`actions.Set` is built by the app before `admin.New` runs, and `module.Module` has no hook method
(verified against `admin/admin.go` and `module/module.go`). The constructor's error must be
checked: the inline `RegisterCreateHook`/`RegisterUpdateHook` calls are themselves fallible
(decision #201a) — a duplicate registration (two `cms.New` calls sharing one `Set`, or an app
that also tries to register its own `"section"`/`"nav_link"` hook directly) makes `New` fail
rather than silently overwrite anything.

**The one-Set-per-app convention, stated plainly (decision #198b):** the app **must** pass the
SAME `*actions.Set` to `cms.New` and to `admin.New(admin.Config{Actions: set})`. `cms.New`'s
signature only forces the caller to supply *a* Set — it cannot, from inside this package, detect
that the Set it received is a different one than the app later hands `admin.New`. That mistake
**compiles cleanly** and **silently disables every check this package does**: Section writes and
NavLink writes would go through arcanum/modules/admin's ordinary mass-assignment allowlist with no
per-type schema check, no HTML sanitization and no safe-URL check at all, and nothing about the
running app would look wrong until an attacker (or a careless editor) stored a `<script>` tag or
a `javascript:` href.

There is no boot-time check that could catch this from inside `cms` or `admin` — an `actions.Set`
carries no back-reference to whichever `admin.New` call, if any, eventually consumes it. **The
real enforcement is the composed-app rejection test**: an unregistered section type, an unknown
`Data` field, and an unsafe `NavLink.Href` must each be rejected at the real HTTP API, through a
fully wired app built the way a real app is built (one `actions.Set`, handed to both `cms.New`
and `admin.New`). S4's own exit criteria names this test as the security-critical regression net
— treat a green build of the `cms` package's own unit tests as proof the validation LOGIC is
correct, never as proof the WIRING in a specific app is correct. Only the composed-app test proves
the latter.

**Known gap (decision #204): `cms.New` owns the `section`/`nav_link` create and update hooks
outright.** `actions.Set.RegisterCreateHook`/`RegisterUpdateHook` refuse a duplicate registration
per resource — an app that needs its own extra logic on either write (an audit log, a page-count
cap) has no extension point today. No P9 exit criterion needs one, so none exists; this is a
recorded limitation for a future phase, not an oversight to work around.

## Validation and sanitization (decisions #196/#198a) — S2's own scope

The section create/update hooks `cms.New` registers (`createSectionHook`/`updateSectionHook` in
`hooks.go`) both delegate to `validateAndSanitizeSection` (`section_validate.go`), which runs
after admin's own bind (so `Section.Data` is already populated — `"data"` is a real, allowlisted
`FormItem` field) and before the row is written:

1. **Unknown type rejected.** `Section.Type` must name a currently-registered section type. A
   typo'd `Type` is refused outright, never silently accepted against an empty schema.
2. **Absent/empty `Data` defaults to `"{}"`** (decision #198a) — a `Section` written through this
   module's own hooks is always valid, non-NULL JSON. (The database-layer NULL-to-nil fix S1
   implemented as this phase's own prerequisite — `database.AssignScanned`'s `json.RawMessage`
   special case — is a separate, READ-path guarantee: it is what keeps a row written OUTSIDE this
   hook, by raw SQL or a hand migration, from 500ing on `Get`/`List`. It does not by itself make
   such a row's `Data` a valid JSON object; only this hook's own default does that, and only for
   writes that go through it.)
3. **Unknown field inside `Data` rejected.** Every top-level key in `Data` must be a field the
   registered schema declares (`flattenSectionFields`, walking the schema's `[]views.FormItem`
   tree recursively through `"group"` nesting the same way `views.CollectFieldNames` does).
4. **Declared field kinds enforced**, per key present in `Data`:
   - `views.FieldTypeHTML` is **sanitized in place** with a `bluemonday` policy — `UGCPolicy()`
     by default, overridable via `Config.HTMLPolicy`.
   - `FieldKindURL` (`cms.FieldKindURL`, decision #196's own exported const: `views.FieldType = "url"`) is checked with `validateURL` — the STRICT form; see the next section for why this is
     deliberately narrower than `NavLink.Href`'s own check.
   - `FieldKindLink` (`cms.FieldKindLink`: `views.FieldType = "link"`) is checked with
     `validateLink`: everything `url` accepts, plus a path on the same site and an in-page anchor;
     see "Choosing between `url` and `link`" below.
   - Every other declared scalar kind (`string`/`text`/`select`/`date`/`datetime` as a JSON
     string; `number`/`float` as a JSON number; `boolean` as a JSON boolean) gets a basic
     JSON-shape check, so a schema mismatch is caught at write time.
   - A compound kind (`list`/`reference`/`image`/`icon`, or an app-registered widget name) is
     accepted opaquely: this step's `Data` blob supports the scalar leaf-field vocabulary decision
     #196 exercises; a section type declaring a compound kind is a later phase's own concern.

`NavLink`'s own create/update hooks (`createNavLinkHook`/`updateNavLinkHook`) run `validateNavHref`
over `Href` directly — `NavLink` has no per-type schema (its shape is fixed), so there is nothing
to walk beyond the one field.

Every rejection from any of the four hooks is an `*echo.HTTPError` with status 400: this is
request-time validation over caller-supplied JSON, not a server fault.

## The two safe-URL checks, and why they differ (decisions #196/#200a/#203)

`cms.FieldKindURL`'s dispatch (used for a section type's own `Data` fields) and `NavLink.Href`'s
own hook both refuse `javascript:`/`data:` and anything else outside an explicit scheme
allowlist — but they do **not** behave identically, and that split is deliberate, not an
oversight the plan-grill process flagged and left unresolved (decision #203 records the
resolution):

| | scheme allowlist | relative path (`/tickets`) | fragment-only (`#pricing`) |
|---|---|---|---|
| `validateURL` — a section type's `FieldKindURL` Data field | http, https, mailto | refused | refused |
| `validateNavHref` — `NavLink.Href` | http, https, mailto | **allowed** | **allowed** |

Decision #200a scopes the relative/fragment extension explicitly to `NavLink.Href` alone
("NavLink keeps a free-text href ... and therefore gets its OWN create/update hook ... reusing
the `FieldKindURL` safe-URL check — extended to also permit relative paths and fragment-only
URLs"); decision #196 states the Data-field form as the plain scheme allowlist with no such
extension. A section-type field that needs `/tickets` or `#pricing` declares `cms.FieldKindLink`
instead of `cms.FieldKindURL` (next section); `FieldKindURL` itself stays strict.

The admin form for a navigation link declares `cms.FieldKindLink` for `href`, not `FieldKindURL`.
The form reads a field's declared kind to check the value in the browser before a save is sent
(`frontend/package/src/lib/links.ts`), so the declared kind has to take what the save logic takes:
with `url` the form refused `/about` on screen, and so also every relative address already stored,
while `validateNavHref` accepts them. The save logic stays the wider of the two. It still takes a
scheme-relative `//host/x`, a bare `about`, `./about`, a query-only `?x=1` and a space or backslash
inside a path, which the link kind refuses; the form asks an editor to correct those, and the API
still takes them. What matters is the direction: every address the link kind takes is one
`validateNavHref` takes, so the form never promises a save the server then refuses
(`TestNavLinkView_EveryAddressTheFormTakesTheSaveLogicTakes`).

**The two checks are still built from ONE shared implementation, not two independently-maintained
scheme lists**, so they cannot quietly diverge on what counts as a safe absolute scheme:
`validateNavHref` is `validateURL` wrapped with an early "no scheme at all → allowed" branch (see
`sanitize.go`). A value that merely *looks* relative but actually carries an unsafe scheme is
never misclassified: `url.Parse("javascript:alert(1)")` gives a real, non-empty `Scheme`, so it
never reaches the relative/fragment branch and falls straight through to `validateURL`'s own
refusal either way.

A protocol-relative value (`"//evil.example/x"`) also parses with an empty `Scheme` and is
therefore permitted by `validateNavHref` — that is outside what decision #200a guards against
(script execution via an unsafe scheme), not a gap in this check. An open-redirect-style concern
over `NavLink.Href` accepting an arbitrary external host is a different, unaddressed hazard this
step does not claim to cover.

## Choosing between `url` and `link`

Both kinds hold a string and are rendered by the admin form as a plain text input. They differ in
what they accept:

| value | `cms.FieldKindURL` (`"url"`) | `cms.FieldKindLink` (`"link"`) |
|---|---|---|
| `https://example.test/about`, `http://…`, `mailto:hello@example.test` | accepted | accepted |
| `/about`, `/products/widget`, `/about#team`, `/p?x=1` | refused | accepted |
| `#team` | refused | accepted |
| `//evil.example` (a link to another host) | refused | refused |
| `javascript:alert(1)`, `data:text/html,x` | refused | refused |
| a value with whitespace, a control character or a backslash inside | refused | refused |
| empty | accepted | accepted |

Use `url` where the value must name an address outside the site, such as a link to another
organisation's page or a social profile. Use `link` for a button or call-to-action target that an
editor may point at a page of the same site: a saved `/about` keeps working when the site moves to
another address, which a saved `https://old.example/about` does not.

The `link` check (`validateLink`, `sanitize.go`) trims the value and accepts an empty one. It then
refuses any whitespace, control character or backslash anywhere in the value: a browser drops tabs
and newlines and reads a backslash as a slash, so `/\t/evil.example` and `/\evil.example` would
otherwise turn a path into a link to another host. What is left is judged by its first character:

- `/`: a path on this site. `//` is refused, and the parsed value must carry no scheme and no host.
- `#`: an in-page anchor, judged by `validateNavHref`, so a navigation link and a `link` field agree
  on what an anchor is.
- anything else: an absolute URL, judged by `validateURL` (http, https, mailto). A bare word such
  as `about` is refused here, as it is for `url`.

The stored value is the value as written, as for `url`. The link kind adds no length limit, and
`validateURL` has none either. Do not give a field a custom kind name to get this behaviour: a
field kind the module does not know is accepted without any check at all.

## XSS canaries (decision #196/#200a's own exit bar) — the S2 half

`cms/hooks_test.go` stores a `<script>` element, an `onerror`-attribute payload, and a
`javascript:`/`data:` href, and asserts the value the hook produces — including, in
`TestSectionXSSCanary_StoredRowIsSanitized`, the row as read back from a real SQLite database —
never carries them. This is the "assert the stored value ... never emit them" half of the step
plan's own canary requirement. **The render-endpoint half** — `cms/render_test.go`'s
`TestHandlePageBySlug_XSSCanary_RenderEndpointNeverEmitsStoredPayloads` (S3) — stores the same
sanitized payload through the real registered hook, persists it for real, then asserts the public
`GET` page-by-slug response never carries it either. `javascript:`/`data:` on a url-kind `Data`
field or a `NavLink.Href` are *rejected at write time* (S2's own canaries) — they can never reach
storage, so there is nothing further for the render route to prove about them. S4 delivered the composed-app half in superseded form (decision #212): not a `publicCanaries`
entry (the generic sweep cannot reach non-`PublicRead` CMS resources, and `Data` is
public-by-design content) but `TestCMS_RenderEndpoint_HiddenFieldCanary`, which drives the real
HTTP server against the bespoke render route using the same `publicCanaries` corpus.

## Public render endpoints (decisions #197/#202/#205/#206/#207) — S3's own scope

`Routes()` (`module.go`) mounts two `module.Public` `GET` routes on top of S1's Admin-gated
`SectionTypesPath`, implemented in `render.go` — the P10 **PageRenderer contract**:

```
GET /cms/pages/:slug   handlePageBySlug   the Page named by :slug, its Sections, their Data
GET /cms/nav-links     handleNavLinks     every NavLink, ordered by Sequence
```

Neither needs `RouteSpec.WhyPublic` — that field is only required for a `Public` route whose
*method mutates*; a public `GET` needs no justification, reading a published page or the site nav
being the entire point of a CMS-driven public site. Neither route gates per-resource the way
`arcanum/modules/admin`'s own public read pair does (`ResourceConfig.PublicRead`): Page/Section/NavLink
are this module's whole admin surface, and every one of them is meant to render publicly. The one
exception is a **draft page** (`Page.Draft`, G10), which both routes leave out for callers who may
not edit — see "Edit grant and draft pages (G10)" below. With `edit_grant` set the two routes are
mounted `Internal` with a public fallback instead of `Public` (same paths, same JSON).

**`GET /cms/pages/:slug` response shape** (unwrapped — the Page's own marshaled fields directly,
mirroring `arcanum/modules/admin`'s own single-row `Get` response):

```jsonc
{
  "id": 1, "title": "Home", "slug": "home", "is_homepage": true, "draft": false,
  "sections": [
    {
      "id": 10, "page_id": 1, "sequence": 1, "type": "gallery",
      "data": { /* the type's own typed fields, exactly as validateAndSanitizeSection wrote them */ },
      "collections": { "demo_photo": [ { "id": 1, "caption": "..." }, /* ... */ ] },
      "created_at": "...", "updated_at": "..."
    }
  ],
  "created_at": "...", "updated_at": "..."
}
```

`"sections"` comes from `MarshalMap`'s own recursive rendering of `Page.Sections` — a real,
registered relation (`models.go`) — already `ScopePublic`, already in `Sequence` order (the R13
preload fix; `orm/preload.go`'s `fetchWhereIn` doc comment names `page.section` by name as the
motivating case). `handlePageBySlug` only *adds* the `"collections"` key per element; it never
re-derives or re-orders what `MarshalMap` already decided. `"collections"` is present on every
section (an empty object `{}` when the type declares none) — one predictable shape, not an
optional key a client has to branch on.

**`GET /cms/nav-links` response shape** (wrapped, unlike the page route):

```json
{ "nav_links": [ { "id": 1, "name": "Home", "href": "/", "sequence": 1, "created_at": "...", "updated_at": "..." } ] }
```

Wrapped in `{"nav_links": [...]}` rather than a bare array, and *not* `arcanum/modules/admin`'s own
`ListResponse{Items, Total, Page}` shape: a site's navigation is never paginated, so reusing
`ListResponse` verbatim would advertise pagination fields (`Total`, `Page`) that do not exist here.
The named key keeps the response self-describing and leaves room to add fields later without an
incompatible shape change. Ordered by `NavLink.Sequence` — `modelsRegistrations()`'s own
`DefaultSort: []string{"sequence"}`, the same "no explicit `OrderBy` given" fallback the Sections
preload above relies on.

**`Collections()` is deliberately type-scoped and UNFILTERED by design** (decision #202): a
section type declares `cms.Collections("demo_photo", ...)` as a `RegisterSectionType` option, and
the render route resolves EVERY row of each named model — by registry identifier, via the app's
shared `*orm.Session`, never by this package importing the app's own model package — ordered by
that model's own registered `DefaultSort`, with no `WHERE` clause this package adds on top. A
section type that needs a NARROWER set (drafts excluded, only "published" rows) must express that
itself — a second, already-filtered model/view registered for the purpose, or a later phase's own
scoping mechanism. This package's job ends at "every row of the named model, safely serialized";
a future `cuetone` draft-state model must not be able to leak through this path by accident.

**Every `Collections()` identifier is boot-checked, not just request-checked** (S3's own addition
to decision #201b's "at least one section type registered" assertion): `Init` additionally
resolves every registered section type's own `Collections()` identifiers against
`session.Registry()`, and fails Boot outright if any does not resolve. This is safe because, by
the time ANY module's `Init` runs, every activated module's `Models()` has already registered
(`boot.go`'s own `initModules` doc comment: collected in full during `Use`, before `Boot`'s step 1
even starts) — an identifier a section type declares is either resolvable now or never will be
for this boot. A misspelled or premature `Collections()` name therefore fails loudly at startup,
never silently as an always-empty collection nobody notices until a support ticket.

**Serialization (decision #197): every value either route emits goes through
`(*orm.Session).MarshalMap`/`MarshalToJSON` with `orm.ScopePublic` — never a bare
`encoding/json.Marshal` of a model.** Page, every Section including `Data`, every resolved
`Collections()` row, every NavLink — all of it. Arcanum models carry no `json` tags of their own,
so a bare marshal would serialize by Go field name rather than the registry's `JSONName`, and —
the actual hazard, not merely a cosmetic one — would ignore field visibility (`hidden:"true"`/
`hidden:"public"`) entirely, on two ENTIRELY UNAUTHENTICATED routes. `cms/render_test.go`'s own
`TestHandlePageBySlug_ReturnsPageWithOrderedSectionsAndCollections` proves this concretely over a
resolved collection row: a fixture model with a `hidden:"public"` field never appears in the
response. (The views.Set-driven canary harness `docs/12-admin.md` describes cannot discover this
bespoke module route at all — S4's own exit criteria names a dedicated render-endpoint
hidden-field canary, seeded on `Section` and on the demo's own collection-backed model, as the
regression net once `cms` is wired into `examples/demo`.)

A `Section` row whose `Data` column is a genuine SQL `NULL` (decision #198a: written outside this
module's own hooks, by raw SQL or a hand migration) does not 500 either route — `data` renders as
the JSON literal `null`, the same guarantee `models_test.go`'s own
`TestSectionData_ToleratesForcedNULL` proves one layer down at `MarshalMap` directly;
`render_test.go`'s `TestHandlePageBySlug_ForcedNULLDataDoesNotCrashRender` proves it through the
real HTTP route.

## Edit grant and draft pages (G10)

Two opt-in additions, both off by default: an **edit grant** so a non-administrator can edit the
cms, and a **draft** flag on `Page`. With neither used, the module behaves exactly as before:
same models (plus one column), same route table, same hooks.

### `edit_grant`

```jsonc
// config.json
"app": { "require_policies": true },          // optional
"modules": {
  "auth":  { "grants": { "enabled": true } },
  "admin": { "gate": "internal" },
  "cms":   { "edit_grant": "content.edit" }
}
```

Hand-wired: `cms.New(cms.Config{EditGrant: "content.edit"}, set)`. When it is set:

| What | Empty (default) | Set |
|---|---|---|
| `page`, `section`, `nav_link` policy | none | Read: `Anyone()`; Create, Update, Delete: `Grant(edit_grant)` |
| Grant declared by the module | — | `edit_grant` (`DeclaredGrants`; Boot refuses a malformed name) |
| Section and nav link create/update hooks | admin-only under gate `internal` | registered `actions.GrantSafe()` |
| `GET /cms/section-types` | `Admin` | `Internal`; 403 unless administrator or grant holder |
| `GET /cms/pages/:slug`, `GET /cms/nav-links` | `Public` | `Internal` + public fallback `cms-drafts` |

- **Administrators pass every rule**, so nothing changes for them. Under the default admin gate
  (`admin`) the admin routes stay administrator-only; the grant matters under gate `internal`.
- **The hooks still run for the grant holder.** Grant-safe means the cms validation (section type
  and `Data` schema, HTML sanitizing, the nav link `href` check) runs for an editor exactly as for
  an administrator; it is not skipped. The admin still refuses a grant-safe hook on a model
  without a policy (G9), which is why the flag is only set together with the policy.
- **`require_policies` and `policy_exempt`.** With `edit_grant` set the three models have a policy,
  so `require_policies` needs no exemption for them. A `policy_exempt` entry left for `page`,
  `section` or `nav_link` **fails Boot** (`exempted model "page" has a policy; remove the exemption`): this is the existing stale-exemption rule, not new. Remove the three entries in the
  same change that sets `edit_grant`. Without `edit_grant` they still need an exemption.
- **Read is `Anyone()`.** Page content is public by design; a draft page is hidden by the render
  routes (below), not by the read rule. A staff account without the grant can therefore read a
  draft page in the admin (gate `internal`), but not write it.
- **Needs an auth module.** The render routes become `Internal`, so Boot needs an activated module
  that provides authentication (the auth module). Grants come from `auth.grants`; with grants off
  nobody holds `edit_grant` and only administrators edit.

### Draft pages

`Page.Draft bool` (JSON `draft`, admin form field "Draft (hidden from the public)", list column
`draft`). The zero value is public: a row from before the column existed (`NULL`), a page created
in the admin without the field, and a page a site creates in code all stay public. Auto-migrate
adds the column; no data migration is needed.

Why `draft` and not `published` with a default of true: the `default:` tag is a form default, not
a SQL default (docs/04), and the ORM writes every column on insert. A `Published bool` would read
`false` for every existing row (the added column is `NULL`) and for every `cms.Page{...}` a site
seeds in code, so every existing site would lose its pages. With `Draft` the safe state is the
zero value.

Who sees a draft on the render routes:

| Caller | Draft page | Links to it in nav-links |
|---|---|---|
| Anonymous, portal session, stale session | 404 `{"error":"Not found"}` | left out |
| Internal account without `edit_grant` | 404 | left out |
| Holder of `edit_grant`, administrator | 200, with `"draft": true` | listed |

- **With `edit_grant` empty** the routes stay `Public`, so the handler cannot tell who is asking:
  a draft page is 404 for **everyone, administrators included**, and its links are left out.
  Preview a draft in the admin, or set `edit_grant`.
- **How the routes know the caller.** With `edit_grant` set both routes are `module.Internal`
  with a `PublicFallback` (docs/09 "Public fallback on an Admin route") whose `Applies` is always
  true. An internal account goes through the `Internal` gate, which publishes its principal with
  its grants; every other caller (no session, a stale one, a portal session) is served by the same
  handler through the fallback as `Anonymous`, never a 401. The handler shows a draft when the
  principal is an administrator, System, or holds `edit_grant` (`mayEdit`). The route table shows
  `Internal` with `public_fallback=cms-drafts`; the JSON is unchanged.
- **The same 404 as an unknown slug**, byte for byte, so the route is no existence oracle.
- **Caching.** A response to a caller who may edit carries `Cache-Control: private, no-store`,
  because it can differ from the public one. Keep `publicCacheInit` (frontend) for anonymous
  fetches only.
- **The page read runs as the caller.** Both handlers read through the root session bound to the
  request principal (`session.As(middlewares.PrincipalFrom(c))`), which a model with a policy
  needs (an unbound session gets `ErrNoPrincipal`). For a model without a policy this changes
  nothing. `Collections()` rows are still read on the root session, unchanged.

**Which nav links count as "a link to a draft page".** `NavLink.Href` is free text, not a page
reference (decision #200a), and there is no page relation on `NavLink`. A link is left out when
its `href` is a site-internal path to the page: no scheme, no host, a path that starts with `/`,
and that path without a trailing slash equals `/` + the page's slug (slashes around the slug are
ignored; the path is compared decoded). Query and fragment are ignored. So for slug `plans`:
`/plans`, `/plans/`, `/plans?x=1` and `/plans#team` are left out; `#plans`, `plans` (no leading
slash), `https://example.com/plans` and `//example.com/plans` are kept, because the module cannot
tell them apart from links elsewhere. A site that renders pages under a prefix (`/p/<slug>`) is
not matched; such a site filters its own nav or uses root paths.

### Foreign keys in the admin (G10)

A section for an unknown page used to answer 500 `Create failed`. `database.NewDatabaseOperationError`
now maps the SQLite `FOREIGN KEY constraint failed` error by operation: on `Insert`, `Update` and
`UpdateColumns` it is `ErrCodeInvalidInput` (the admin answers 400 `Invalid request body`, nothing
written, no SQL text), and on `Delete` it is the new `ErrCodeInUse` (`database.IsInUse`), which the
admin delete answers with 409 `{"error":"In use"}`. Any other operation keeps
`ErrCodeDatabaseOperation`. This is the one change in G10 that is not opt-in: it is a fix. See
docs/12 "Foreign-key failures (G10)".

### Tests (G10)

`core/cms_g10_test.go`, over a composed app (auth with grants and portal, admin, cms, a site
declaring a second grant): `TestG10_EditGrantMatrix` (administrator, grant holder, holder of
another grant, staff without a grant, portal, anonymous × page/section/nav_link ×
create/update/delete; every refusal is one JSON document and changes no row),
`…DefaultGateKeepsTheAdminOnly`, `…RequirePolicies` (no exemption needed; stale exemption fails
Boot; without the grant the three models are still listed), `…WithEditGrant` (one app, subtests:
policy shape, the grant holder runs the cms hooks, section types for editors, draft pages — the
reader table above, nav links, `no-store`, the route table — and draft default and flip: no field
= public, `NULL` = public, the administrator flips it both ways), `…WithoutEditGrant` (one app,
subtests: nothing changes, drafts without the grant, foreign key write 400, foreign key delete
409). Tests share an app where they can, because a boot is slow under `-race`.
`cms/editgrant_g10_test.go`: the module's own
surface with and without the grant, `Setup` reading `edit_grant`, and the `linksToSlug` table.
`core/database/errors_fk_g10_test.go`: the error classes per operation.

## The fullscreen page editor

A page can be edited in a fullscreen editor at `/admin/page/<id>/editor`. It draws the page with the
site's own section components and real data, opens a popover (a bottom sheet on a phone) for the
section you click, saves a section a second after the last change, and keeps the page's `draft`
flag as the publish switch; a page settings panel in the top bar draws the page's own form view
(title, address, homepage flag and any field a site adds), saved only when asked. The code is `@arcanum/frontend/cms-editor` (`docs/15-frontend.md`, "The
fullscreen page editor"). **It needs no change in Go**: it uses the routes this module and the
admin module already serve.

| What the editor does | Call |
|---|---|
| open a page, publish it or put it back to draft | `GET` and `PUT /api/resource/page/:id` (`{draft}` alone is enough) |
| change the page's own fields (title, homepage flag, any field of its form view; the address too, while the page resource has no change address action) | `GET /api/resources` for the view, then `GET` and `PUT /api/resource/page/:id` with every field of the view, from the page settings panel |
| change the page's address | `POST /api/resources/page/:id/actions/change_slug` with `{"slug": "..."}`, from the change address dialog; it answers `{"result": {"slug": "..."}}` |
| the page as visitors get it (drafts for editors) | `GET /api/cms/pages/<slug>` |
| the fields of each section type | `GET /api/cms/section-types` |
| save, add or delete a section | `PUT`, `POST`, `DELETE /api/resource/section` |
| move a section | `POST /api/resource/section/reorder` with `{ids}` (scoped to one page by `ReorderScope`) |
| upload a picture | `POST /api/file/upload` |
| what this user may do | `GET /api/resources` |

The editor shows what `/api/resources` allows for `page` and `section`: no create right, no "add"
lines; no delete right, no "Delete"; no edit right, read-only popovers and no publish; a page field the
view lists as read only, or a page resource that cannot be edited, shows in the page settings read only
and without a Save button. A write the
server refuses anyway (the `edit_grant` policy decides every write) shows the refused-write text. A
write refused with a `400` and a message (a section or page hook answering with an
`*echo.HTTPError`, as the cms's own validation does) shows that message as plain text, up to 300
characters, next to or instead of the fixed text; a site can use it to say why a page may not be
published (`docs/15-frontend.md`, "A refused write shows the server's own text"). A
non-administrator editor needs `modules.cms.edit_grant`, as described above.

### The address of a page

A page's address (its `slug`) is its public URL, so the editor changes it with an explicit action and not
with the save of the page settings. The page resource declares a `change_slug` row action (a text prompt
for `slug`, shown by the admin form too) and the module registers its handler. The handler runs the new
value through `cms.NormalizeSlug`, the one rule for an address: trimmed and lowercase, letters, digits and
single hyphens, at most 100 characters; anything else is refused, never rewritten. It refuses an empty,
malformed, too long or taken address with `400` and a plain sentence, writes the `slug` column and nothing
else, answers the stored address and logs one line (`cms: page address changed`, the framework has no audit
trail for actions). It needs the same right as editing the page: with `edit_grant` it is grant-safe, and the
ORM judges the write by the page's Update rule. The homepage is found by its `is_homepage` flag, not by its
address, so it may change address like any page. Nothing here creates or recomputes an address: the module
registers no page create or update hook (a second registration for a resource is a boot error, and a site that
makes an address from the title has its own), so a site that does should pass its result through
`cms.NormalizeSlug`. Links that point at the old address, nav links included, are not rewritten and
the framework has no redirect table; both are follow-ups. `modules.cms.fixed_addresses: true` (`Config.FixedAddresses`)
leaves the action out for a site that keeps its addresses as they are: it is neither declared nor registered, the
dispatcher answers `404`, and the editor draws no button. `core/cms_address_test.go` and
`modules/cms/address_test.go` pin it.

### How a site uses it

The editor is a client component that gets a **catalog**: for each section type the site draws, a
view, its texts and, where the view needs other records, a browser loader. The site writes four
small things, all in `frontend/smoke/` as a working example:

1. **The route**, `app/admin/page/[id]/editor/page.tsx`, a server component that reads the number
   from the path (`notFound()` for anything that is not a whole number) and renders the client entry.
   It sits under the admin layout, so the proxy gate, the messages, the query client and the form
   context the package fields need all apply. Next matches whole routes, so `/admin/page` and
   `/admin/page/<id>` still go to the catch-all page.
2. **The client entry**, a `"use client"` file that renders `<PageEditor pageId catalog closeHref />`.
   It has to be a client component: a catalog holds views and functions, which a server component
   cannot hand to a client component, and the views and browser loaders must be bundled for the
   browser.
3. **The catalog** (a value, see below).
4. **The way in**: a link to `/admin/page/<id>/editor` below the form of an existing page, from the
   `formFooterSlot` of the page resource's `AdminResourcePage` override. The override is a function,
   so it lives in a client component too.

```tsx
"use client";
import { PageEditor, type SectionCatalog } from "@arcanum/frontend/cms-editor";

const catalog: SectionCatalog = {
  sections: {
    quote: { label: "Quote", description: "A sentence with a link.", View: QuoteView },
  },
};

export function PageEditorEntry({ pageId }: { pageId: number }) {
  return <PageEditor pageId={pageId} catalog={catalog} closeHref={`/admin/page/${pageId}`} />;
}
```

The texts are the `pageEditor` group of the admin messages: translate them with the rest of the
admin (`docs/15-frontend.md`, "Making the admin Dutch"). The section names and descriptions in the
catalog are the site's own.

### Loader and view

Each section type is drawn by a **pure view**: `View({ section, index, page, data, files })`, no
fetching. Where a view needs other records (a list of other rows, a count), the site gives the type
two loaders that return the same `D`: a **server loader** for the site's own page route and a
**browser loader** (`load`) for the editor. Both feed the one view, with the unsaved values laid
over the saved ones, so the editor cannot drift from the site.

`SectionDefinition` carries: `label` and `description` (the add menu), `View`, `load` and `loadKey`
(the values whose change loads the data again, debounced), `emptyReason` (why visitors see nothing:
the canvas shows a grey note instead, so the section can still be clicked), `unshownFields` (stored
fields the view never draws: the popover says "not visible on the site"), and `group` (consecutive
sections of one group share one container, as a board of cards does). `SectionCatalog` adds the
group containers and `loadFiles`, which answers the picture data (`FileRef`) a page needs. A type is
offered in the add menu when the catalog has it **and** the server registered it.

**The catalog is a value, not a registry.** A view, a browser loader and a server loader live in
different module graphs. A registry filled by a side-effect import in one graph is empty in the
other, which is the trap the section-widget registry sets for any code that runs in two places. The
site passes the catalog object from a client component that the route renders.

### Adding a section type, end to end

1. **Go**: in the site module's `Setup`, `cm.RegisterSectionType("quote", []views.FormItem{ views.Field("text", "Quote", views.FieldTypeHTML), views.Field("link", "Link", cms.FieldKindLink)})`.
   A test checks that a valid section gives 201 and an unknown key gives 400.
2. **View**: `quote/View.tsx`, pure, typed with `SectionViewProps<D>`. Use container queries (`@min-*`
   in Tailwind) rather than viewport queries, so the editor's phone width switch works, and no CSS
   sibling selectors between sections, because the canvas wraps each one.
3. **Data**, only if the view shows other records: a browser loader and a server loader that
   return the same `D`.
4. **Register**: one entry in the catalog the editor gets (view, label, description, browser loader)
   and one in the catalog the site's own page renderer uses (the same view, the server loader).
5. **Tests**: the view with sample fields, the loaders with a stubbed fetch, and a test that every
   type `GET /api/cms/section-types` reports (a fixture) has a catalog entry.

### Link fields in the browser

A `url` field is checked in the browser with the same rule as `validateURL` (an absolute http,
https or mailto address) and a `link` field with the same rule as `validateLink` (that, plus a path
on the site and an in-page anchor; `//host`, `javascript:`, whitespace, control characters and
backslashes are refused). The rules are `isAbsoluteUrl` and `isLink` in `@arcanum/frontend/lib/links`,
and `lib/validation.ts` applies them to every form that holds such a field, the editor's popover
included; the texts are `validation.mustBeUrl` and `validation.mustBeLink`. The browser is stricter
than the server in one way only: an address with no host (`https://`) is refused, which the server
would still store. When the Go rule changes, change `lib/links.ts` and its test with it.

### Known limits

- **A save on a published page is live.** The page's `draft` flag is the only staging, so a change
  shows on the site as soon as the site's own page cache lets it. Holding changes until "Publish"
  needs a draft copy of the sections in this module.
- **A picture field has no public file route by id**, so a generic site cannot draw a stored
  picture from `section.data` alone. The catalog's `loadFiles` fills that gap (a site can answer it
  from its own page route); the render route could resolve `image` fields in a later change.
- **`Collections()` returns every row, drafts included**; a browser loader that needs "published
  only" filters in the loader.
- **The editor covers the admin sidebar with a fixed layer** (`z-50`, earlier in the page than the
  popovers, which are added at the end of the body). Never give the layer a higher index.
- **The editor's picture input is its own** (it uploads and shows the current file itself), because
  `ImageField` reads and saves the surrounding resource form.
- The older `PageSectionsEditor`, `SectionSidebar` and `PageRenderer` stay as they are.

## S4 — `examples/demo`'s own section type, and the phase's exit criteria

`examples/demo` registers one section type, `"gallery"` (`GallerySectionType`,
`examples/demo/cmsfixture.go`), with two typed `Data` fields — `body` (`views.FieldTypeHTML`) and
`cta_href` (`cms.FieldKindURL`), so the real admin-write → render round trip proves both
sanitizer dispatch paths decision #197 asked for — and one `Collections()` target:
`demo_photo`, this app's own P7 `PublicRead`/PII-canary carrier (`examples/demo/models.Photo` and
its preloaded `Album`/`Tags`), reused rather than duplicated into a fourth demo model. Reusing it
means the CMS's own render-endpoint hidden-field canary walks the EXACT SAME `Photo` →
`Album`/`Tags` graph `admin_public_canary_test.go` already proves at the generic admin layer —
now through `arcanum/modules/cms`'s own bespoke public route instead, which that generic sweep cannot
discover on its own (it walks `views.Set` for `PublicRead` resource configs; `Page`/`Section`/
`NavLink`'s public routes are module-owned `RouteSpec`s, not `PublicRead` resources at all).

**`cms.Module` contributes no bespoke WRITE route of its own.** `Page`, `Section` and `NavLink`
round-trip through `arcanum/modules/admin`'s ordinary generic CRUD create/update routes — the SAME routes
every other resource in the app uses — validated by `cms.New`'s own registered hooks (S2) exactly
as they would be inside any other app. `examples/demo/cmsfixture.go`'s `smokeTestCMS` (run from
`go run ./examples/demo` itself, via `smokeTestHTTP`) proves the happy path this way: a Page, a
`"gallery"` Section and a NavLink created through `POST /api/resource/{page,section,nav_link}`,
then read back through `GET /api/cms/pages/:slug` and `GET /api/cms/nav-links`, unauthenticated.

**The one-Set-per-app convention (decision #198b) is realized for real here, for the first time.**
`examples/demo/main.go`'s `buildDemoApp` builds ONE `*actions.Set` before `app.Use`, hands it to
`cms.New` first (which claims the `"section"`/`"nav_link"` create/update hooks at construction —
decision #204, `cms.New` owns those two identifiers outright), then to `demoActions` (which grew
a `set *actions.Set` parameter and now registers this app's OWN row action and create/update/
delete hooks onto that SAME Set, rather than building and returning a second one of its own), then
to `admin.New(admin.Config{Actions: set})`. Every prior step's own test suites proved the
VALIDATION LOGIC correct over a package-local `*actions.Set`; this is the first point in the phase
where the WIRING itself — "did the app actually hand the same Set to both calls" — is proven
against a real, fully composed `*arcanum.App`.

**Exit criteria, self-verified** (`examples/demo/cms_e2e_test.go`, over the real composed app,
through the real HTTP server, unless noted):

| Exit criterion | Where proven |
|---|---|
| A registered type round-trips create/edit/render | `TestCMS_RegisteredType_RoundTripsCreateEditRender` — create, then a real PUT through the SAME `validateAndSanitizeSection` (decision #196), then the public render route carries the edited `Data`, not the pre-edit value |
| An unregistered type is rejected at the API | `TestCMS_UnregisteredType_RejectedAtAPI` — 400 |
| An unknown `Data` field is rejected at the API | `TestCMS_UnknownDataField_RejectedAtAPI` — 400 |
| A `javascript:` `cta_href` (the gallery type's own `cms.FieldKindURL` field) is rejected at the API | `TestCMS_GallerySectionUnsafeCTAHref_RejectedAtAPI` — 400, the real admin-write → render round trip S1's own text named |
| An unsafe `NavLink.Href` is rejected at the API | `TestCMS_NavLinkUnsafeHref_RejectedAtAPI` — `javascript:`, 400 |
| An ordered collection renders | `TestCMS_OrderedCollectionRenders` — three `demo_photo` rows, `-created_at` order, through the real `"gallery"` section |
| The XSS canary is green | `cms/hooks_test.go` + `cms/render_test.go` (S2/S3, package-level, unchanged); `smokeTestCMS`'s own round trip additionally exercises the real registered hook end to end over HTTP |
| A two-`cms.Module` isolation test | `cms/module_test.go`'s `TestTwoModuleInstances_FullIsolationThroughHandlers` (package-level — see decision #210 for why it lives there, not in `examples/demo`) |
| A forced-NULL/empty-`Data` Section row does not 500 | public render route: `cms/render_test.go` (S3, unchanged); admin Get/List: `TestCMS_ForcedNULLDataSection_AdminGetListDoesNotCrash` (S4, new) |
| The render-endpoint hidden-field canary is green | `TestCMS_RenderEndpoint_HiddenFieldCanary` — seeds `demo_photo`'s own P7 canaries, hits `GET /api/cms/pages/:slug` unauthenticated, asserts none of `admin_public_canary_test.go`'s `publicCanaries` appear |

## Tests (as of S4)

`cms/module_test.go` (S1: construction, freeze, isolation, `Init`, `Views`, the section-types
route) and `cms/validate_test.go`/`cms/models_test.go` (S1: `ValidateSet`, preload derivation,
the `Page.Slug` unique constraint, the forced-NULL `Data` read path) are unchanged since S1.
`cms/hooks_test.go` (S2) covers: `nav_link` hook wiring; unknown type/unknown field/non-object
`Data` rejected; absent/empty `Data` defaulting to `{}`; declared field kinds enforced; the html
and url sanitizer dispatch, including the round trip through a real `orm.Session`-backed SQLite
database; the update hook re-validating against the row's CURRENT `Type` (including across a
`Type` change in the same request); every XSS canary named above; and `validateURL`/
`validateNavHref` exercised directly, proving the relative/fragment split table above.

`cms/render_test.go` (new, S3) covers: both new routes' `Auth`/`Validate`/fail-closed-before-`Init`
shape; `Init`'s new Collections()-identifier boot check (accepts a registered identifier, rejects
an unregistered one); `GET /cms/pages/:slug` — unknown slug 404s, a page with no sections renders
an empty `"sections"` array, Sections created out of `Sequence` order come back IN order (the R13
dependency), a section's resolved `Collections()` rows come back ordered by their OWN
`DefaultSort` and with a `hidden:"public"` field redacted (`ScopePublic`), a forced-NULL `Data` row
renders `null` rather than 500ing, and the render-endpoint half of the stored-XSS-payload canary
(the section's own sanitized `Data`, round-tripped through a real hook and a real database row,
never resurfaces in the response); and `GET /cms/nav-links` — empty is `[]` not `null`, and
`NavLink`s come back ordered by `Sequence`.

`cms/module_test.go` gains one S4 addition: `TestTwoModuleInstances_FullIsolationThroughHandlers`
(decision #199/#210) — the full two-`cms.Module` isolation test, through each module's own HTTP
handlers rather than the unexported `sectionTypes` map. `examples/demo/cmsfixture.go` (S4, new,
non-test) wires the demo's own `"gallery"` section type and `smokeTestCMS`'s happy-path round
trip; `examples/demo/cms_e2e_test.go` (S4, new) is the exit-criteria table above, over the real
composed app; `examples/demo/routes_test.go`'s composed-route-table assertion grows by cms's three
routes; `examples/demo/demoactions.go` and `examples/demo/main.go` carry the one-Set-per-app
wiring itself (see the S4 section above).
