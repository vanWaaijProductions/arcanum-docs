# 15 — Frontend package (`@arcanum/frontend`)

`@arcanum/frontend` is arcanum's Next.js frontend package: the admin CRUD shell, the CMS page
renderer, and the TypeScript wire types generated from the Go framework — consumed by apps via a
`file:` dependency into their own submodule checkout (`docs/migration/00-DECISIONS.md` decision
#2). Landing in migration phase P10 (`docs/migration/01-MASTER-PLAN.md` P10, decisions #2/#12/
#19/#20/#25, `00-DECISIONS.md` #213-#264; phase notes: `docs/migration/phases/P10-notes.md`).
**P10 is COMPLETE.**

This document does not replace `docs/11-ts-contract.md` (the authoritative wire-shape spec every
generated file and every hand-written accessor is checked against) or `docs/14-cms.md` (the
render/section-types contract `cms/PageRenderer.tsx` and `SectionSidebar.tsx` implement). It
covers the package's own architecture: what lives where, which seams are injected and why, and
how a consuming app wires it together — the `docs/12-admin.md`/`docs/13-addons.md`/`docs/14-cms.md`
role, one level up the stack.

**Read `.claude/skills/arcanum-frontend-pkg/SKILL.md` for day-to-day implementation depth.**

## Package map

```
frontend/
  src/
    generated/                  arcanum-gen's TS/zod output (docs/11) — committed, never hand-edited
      views.ts / views.zod.ts       ResourceConfig, FormItem, ListView, KanbanView, ...
      api.ts / api.zod.ts           LoginRequest/Response, ListParams, ActionInvokeRequest, ...
      models.ts / models.zod.ts     User, Role, Session, File, ...
    views-accessors.ts           the 14 hand-written runtime accessors (docs/11 §10, G-23 parity)
    client.ts                    AdminClient — the hand-written HTTP client every wire call goes through
    proxy.ts                     createAdminProxy — the admin-gate middleware factory (R28)
    ui-config.tsx                ArcanumUiConfig — currency/locale/timezone (decision #15)
    messages.tsx                 AdminMessages — English-default text bag for the whole admin layer (decision #15)
    messages/                    one file per group (page-editor.ts: the page editor's texts)
    lib/                         filter, validation, links, sanitize, url-safety, safe-redirect, date, zoned-time, image-src, ...
    ui/                           @arcanum/frontend/ui — the shadcn primitive set this package owns
    contexts/
      AuthProvider.tsx               injected auth actions (decision #19)
      AdminDataContext.tsx           injected admin-CRUD/resource-config actions (P10 S5, decision #247)
      ErrorContext.tsx
      FormStateContext/              form/list/resource-loading state, reads both contexts above; follows the
                                      route, or one named row (`source`); a new row starts from the
                                      view's declared defaults, a boolean with none starts `false`, and it
                                      is checked from its first change on;
                                      one-shot.ts: stash/read/clear of create-response extras
    auth/Login/                  the internal login: one screen, a name, a password, Log in
                                  ("The login" below)
    admin/                       the admin shell: layout, list/kanban/form views, 15 field renderers,
                                  the SECTION-widget registry, the page-builder (PageSectionsEditor,
                                  SectionSidebar)
    cms/
      PageRenderer.tsx            the public docs/14-cms.md payload -> section-widget dispatch
    cms-editor.ts                public entry of the fullscreen page editor (docs/14-cms.md)
    cms-editor/                  the fullscreen page editor: catalog/ (the seam) and editor/ (below)
    with-arcanum.mjs             withArcanum(nextConfig) — the packaging/React-singleton wrapper
  scripts/
    gen-exports.mjs              regenerates package.json's own exports map from src/ (run after
                                  adding/removing/renaming a public file)
    codemod-at-imports.mjs       the one-time @/-import -> package-relative codemod (S3)
```

`frontend/smoke/` (a sibling of `frontend/package/` inside the one `frontend/` folder) is
arcanum's own in-repo proof that a real app can consume the package this way — see "The smoke
app" below. `frontend/starter/` is the template a new app copies — see "The starter pack" below.

## The generated layer (docs/11-ts-contract.md, P10 S1)

`arcanum-gen` gained three modes this phase: `-mode=models -ts-out` (per-model TS interfaces +
zod schemas, mirroring `orm/serialize.go`'s `MarshalMap` field-by-field: `HiddenAlways` dropped,
`HiddenPublic` optional, `*T` relations optional when nil/unloaded, slices always present never
optional), `-mode=struct` (framework-owned request/response envelopes with no registration list —
`views`, `workflows`, `auth`, `admin`), and `-mode=fixtures` (imports and runs `arcanum/core/views` for
real to marshal the shared Go<->TS parity JSON corpus, `arcanum/core/views/fixtures.go` — a P4
deliverable docs/11 §11 assumed already existed and this phase built retroactively, decision
#217). All three modes are deterministic — `TestTSEmissionIsDeterministic` runs emission twice and
diffs byte-for-byte.

The 14 runtime accessors (`flattenFields`, `formFields`, `indexFilters`, `kanbanView`, `isFieldItem`,
...) are hand-written in `views-accessors.ts`, proven against the identical fixture corpus the
Go-side `views` package's own accessor parity test consumes (G-23) — two independent
implementations checked against one shared oracle, never one computing the other's expected
output.

## `AdminClient` and `createAdminProxy` (P10 S2)

`AdminClient` (`client.ts`) is one hand-written class covering every framework HTTP endpoint:
`auth` (the four `arcanum/modules/auth` handlers), `admin` (CRUD + `/resources` + the action dispatcher +
reorder), `public` (the `PublicRead` pair), `files` (upload), `cms` (section-types, page-by-slug,
nav-links). Its `request()`/`AdminClientResponse<T>` plumbing is a genericized port of orakel's
own Orval mutator — never throws on non-2xx, same safe-JSON-parse-with-fallback. Exported both as
a class (`createAdminClient(config?)`, for a test needing its own `baseUrl`) and a shared
singleton (`adminClient`, what every other file in this package and every app-side seed module
imports).

`createAdminProxy({cookieName, adminPath, checkAuthStatus, cacheTTL})` (`proxy.ts`) replaces
orakel's own three hardcoded constants — the session cookie name, the `/admin` path prefix, and
(the one that could not become a plain config value) a direct import of an app-side
`checkAuthStatus`. The cache is per-instance, not a module-level singleton, so two apps' test
suites — or, at runtime, a server hosting more than one arcanum app — never share one another's
state. Every R28 cache-invalidation case (cache-hit gated on the entry rule below, cached-non-admin
redirect, `invalidateSession`'s own logout case) is ported and green.

### The admin entry gate (`can_use_admin`)

With `auth.grants` on, `GET /api/auth/status` and the login response carry a top-level
`can_use_admin` next to `user` (docs/12-admin.md, "Grants"). It is true for an internal account that
is an administrator or holds a grant, so an editor with grants but no `role.admin_access` may enter.
The rule is one pure function, `mayEnterAdmin(canUseAdmin, adminAccess)` in `lib/admin-gate.ts`:

| `can_use_admin` in the status body | the admin entry is open when |
|---|---|
| `true` or `false` | it is `true` (a present `false` wins over `admin_access: true`: fails closed) |
| absent (grants off) or not a boolean | `role.admin_access` is `true` (the behaviour before this rule) |

Two places apply it, so they cannot disagree:

- `createAdminProxy` reads the field in `extractRole` and gates both a cache miss and a cache hit on
  the rule. The role-bound cache key now includes `can_use_admin` (absent, `false` and `true` are three
  distinct values), so a grant change on the same session cannot resurrect an old entry. Staleness is
  still bounded by `cacheTTL`.
- `AdminLayoutClient` keeps its client-side backstop (the "Access Denied" screen) on the same rule.
  `AuthProvider` stores `can_use_admin` from the status and login bodies and exposes it as
  `useAuth().canUseAdmin` (`undefined` when absent or logged out).

An app needs no change: the starter's `checkAuthStatus` already returns the whole status body. The
flag only gates the admin entry. What an editor may then read or write is decided by the backend
policies and grants, never by this flag.

## The injection seams: why `"use server"` stays app-side

Decision #19: `"use server"` Server Action modules (`api/{auth,admin,resources}.ts`) stay
app-side, scaffolded by the starter with their own tests — a package cannot ship server-only
`next/headers` code that runs inside a *consuming app's* own Next.js server action boundary. This
is not one seam but three, each closing a different edge of what would otherwise be a
package<->app import cycle:

| Seam | Package side | App side | Closes |
|---|---|---|---|
| Auth actions | `AuthProvider`'s `actions: AuthActions` prop | `api/auth.ts`'s four exports | package -> app (a package cannot import an app's Server Action module) |
| Admin gate | `createAdminProxy`'s `checkAuthStatus` config value | `api/auth.ts`'s `checkAuthStatus` | same, for `proxy.ts` specifically |
| Logout cache drop | `createAdminProxy(...).invalidateSession`, returned to the app | `api/auth.ts`'s `logout(invalidateSession?)` optional callback param | app -> package -> app (the reverse edge orakel's own `proxy.ts` <-> `api/auth.ts` two-file cycle had) |
| Admin CRUD/resource-config | `AdminDataProvider`'s `actions: AdminDataActions` prop, `useAdminData()` | `api/admin.ts` + `api/resources.ts`'s nine exports | package -> app, for every field renderer / form-state hook that needs to list/get/create/update/delete/reorder/invoke-action or read a resource config |

The fourth row is P10 S5's own addition, closing a gap the plan-grill flagged (decision #247) and
this step generalized: physically relocating `api/{admin,resources}.ts` to the starter (decision
#227's own "destined for starter/ at S5") would have broken **eight** package-owned files that
imported real, non-type bindings from them by a fixed relative path — not the one
(`contexts/FormStateContext/resource-loader.ts`) decision #247 named, but also `form-state.ts`,
`list-state.ts`, `admin/fields/{ListField,ReferenceField}.tsx`, `admin/FormActions.tsx`,
`admin/KanbanView.tsx` (its own `FilterChips`), and `admin/ReferenceCell.tsx`. `AdminDataContext`
mirrors `AuthProvider`'s own shape exactly (`actions` prop, `useX()` hook that throws outside its
provider) rather than inventing a new pattern. It is mounted once, inside
`AdminLayoutClient` (which grew an `actions: AdminDataActions` prop), wrapping `FormStateProvider`
— every hook and component below that point reads it via `useAdminData()` instead of a static
import.

## UI primitives — the package owns `@arcanum/frontend/ui`

Every shadcn/ui primitive this package's own components need (`button`, `input`, `dialog`,
`table`, `sheet`, `select`, ...) lives under `src/ui/` and is exported individually. **A consuming
app must not `shadcn add` over this path** — doing so would fork the primitives a package
component itself renders, silently diverging from whatever the app's own copy becomes.
`badge.tsx`'s three-variant color prop (`"orakel-primary"`/`"orakel-primary-dark"`/
`"orakel-secondary"` in the ported original) is load-bearing for `StateWidget`'s workflow-status
coloring and was generalized, not dropped, during extraction — see that file's own doc comment.

Keyboard focus on these controls is a 3 px outline, 2 px off the edge, in the `ring` colour at full
strength (the app's `--ring`, which its `@theme` maps to `--color-ring`; pick one that shows against
both the page and the control's border), drawn for `:focus-visible` only and in the `destructive`
colour on an `aria-invalid` control. It comes from the one `FOCUS_OUTLINE` constant in
`ui/focus-outline.ts` (decision #438), so a control of your own can import it from
`@arcanum/frontend/ui/focus-outline`; no control that takes the keyboard focus may keep
`outline-none`.

## Admin layer

`AdminLayoutClient` is the shell (sidebar, mobile drawer, logout) — injected `logo` (a
`ReactNode`, since a package cannot ship an app's brand mark) and `actions`
(`AdminDataActions`). `AdminResourcePage` is the generic list/kanban/form dispatcher that used to
be inline app-route logic in orakel (`app/admin/[...path]/page.tsx:15`'s own
`identifier === "photo"` hardcode) — it takes an injected `override` resolver instead (R20's third
seam, below). The field renderers (`admin/fields/*`) plus `FieldRenderer`/`fields/index.tsx`
cover every `views.FieldType`; the CMS-specific `"url"` field kind (`cms.FieldKindURL`, added in
P9 after docs/11 was written) is handled the same way the pre-existing `"widget"`
out-of-band-value exception is — see docs/11 §4's own note.
The `"link"` kind (`cms.FieldKindLink`) takes the same path and renders as a plain text input.

### What the resource page draws when there is nothing to list or edit

`AdminResourcePage` never leaves its content area empty. The form state (`useFormState()`) carries
a `status` next to `type`, and the page draws one thing for each:

| `status` | when | the page draws |
|---|---|---|
| `loading` | the first answer for this address is on its way (also a row that is gone, until the redirect to its list lands) | a spinner (`role="status"`, screen-reader text `layout.loading`) |
| `ready` | a list or a form is there (`type` is set) | the list, the kanban or the form, as before |
| `no-access` | the server answered 401 or 403 to the list or the row | the access-denied screen inside the content area (`AccessDenied`, the component `AdminLayoutClient` draws full-window) |
| `not-found` | anything else: an unknown resource, a wrong path such as `/admin/resources/widget`, a path with extra parts, or a resource the account may not read | a short message and a link back to `/admin` (`ResourceNotFound`) |

A resource the account may not read is left out of `GET /resources` and answered with 404 on every
verb, on purpose, so that the answer does not tell whether it exists. The browser cannot tell it from
an unknown one, and the not-found text says so ("does not exist, or your account may not open it")
instead of the page guessing which. The texts are the `layout` group (`loading`, `notFound`,
`notFoundBody`, `backToOverview`, next to the existing `accessDenied`, `accessDeniedBody` and
`returnHome`); the defaults are English and an app adds its own language the way it does for the rest
of the group. A load that fails for good (an injected call throws) has no answer and is drawn as
`not-found`.

### `ColorField` — the `"color"` field type

`admin/fields/ColorField.tsx` (export `@arcanum/frontend/admin/fields/ColorField`) is the widget
for `views.FieldTypeColor`. `FieldRenderer` picks it for `type: "color"`. It is the one colour
widget: a site does not copy it. A site that wants a different colour UI registers its own widget
through `admin/widgets/registry` (`registerWidget`) and uses a `"widget"`-kind item; it does not
keep a changed copy of a package file.

Parts, all from the package's own `ui/` set and Tailwind classes:

- a swatch (a `span` with the colour as its background) with the native `<input type="color">`
  laid over it at zero opacity, so the swatch is what you see and the native picker is what you
  click or focus. The picker's accessible name is `messages.colorField.pick`; its focus ring is
  drawn on the swatch (`peer-focus-visible:`);
- the hex text `Input`, labelled by the field label (`FieldWrapper`), monospace;
- a ghost icon `Button` with an `X` to clear (accessible name `messages.colorField.clear`), shown
  only when there is a value.

Behaviour: typing updates the form value as typed. On blur the value is normalised with
`lib/color.ts` `normalizeColor` (same rule as the Go side: `#ABC` becomes `#aabbcc`). A value that
is not a colour is kept as typed, the input gets `aria-invalid`, and `messages.colorField.invalid`
is shown under it (linked with `aria-describedby`). A form-level error for the field (from
`lib/validation.ts`, which has a `"color"` case with the same rule) is shown by `FieldWrapper`
instead, never both. A read-only field shows the swatch and a read-only input, with no picker and
no clear button. The one inline `style` is the swatch's `backgroundColor`, because the colour is
data; there is no hand-written CSS.

The list table cell (`lib/table-utils.tsx` `formatValue`, used by `SharedDataTable`/`SortableDataTable`) renders a `"color"` value as a small
swatch plus the hex code, and an old bad value as plain text.

The server is the authority: the model field must be `format:"color"` (docs/04; `ValidateSet`
rule (k) in docs/10 refuses a `"color"` form field over an untagged column), and a bad value from
any client is a 400 that names the field (docs/12). Tests: `ColorField.test.tsx`,
`lib/color.test.ts`, the `"color"` cases in `lib/validation.test.ts` and `lib/table-utils.test.tsx`.

### The list table cell

`SharedDataTable` and `SortableDataTable` draw every body cell through `admin/ListCell.tsx`. A table sizes a
column to its longest value, so before this one long title stretched its column for every row and pushed the
other columns off the screen. `ListCell` puts the cell's content in a block with `truncate` and a maximum
width, so a longer value ends in an ellipsis. The width comes from the list view's `column_widths`
(docs/10-views.md, `ListView.ColumnWidths`): `narrow` is `max-w-32`, `medium` (the default for a column that is
not listed) `max-w-xs`, `wide` `max-w-xl`, and `none` puts no block and no limit around the value, so the column
grows to its longest value as before. The four are whole class names in the source, which is how Tailwind finds
them; a width is never built from a string at run time.

The cut is CSS only: the full text stays in the page, so a screen reader reads all of it and the browser's
find-in-page matches it. A cell whose content is text also carries it as its `title`, for a pointer; a badge, a
date or a reference does not (it is short, or not text). A keyboard user does not get the title, and a row is
not focusable, so a cut value can be read in full only by a screen reader or by opening the row. `ListCell`
does not change the `TableCell` primitive in `ui/table.tsx`, which a consuming app's own tables also use.
Tests: `admin/list-cells.test.tsx`, `admin/ListView.widths.test.tsx`; the browser measurement is
`frontend/smoke/scripts/list-fit.mjs` (each browser `npm run smoke` is given, at 1440 and 768 px).

### `HtmlPreviewField` — the `"html_preview"` field type

`admin/fields/HtmlPreviewField.tsx` (export `@arcanum/frontend/admin/fields/HtmlPreviewField`) is
the widget for `views.FieldTypeHTMLPreview`. `FieldRenderer` picks it for `type: "html_preview"`.
Any resource can declare a read-only preview of a stored HTML string (a rendered mail, a generated
document); a site does not keep its own copy. `ValidateSet` rule (n) in docs/10 requires the field
to be `ReadOnly()`.

- The HTML is the `srcdoc` of an `iframe` with `sandbox=""` (no scripts, no forms, no popups, not
  same-origin; no `allow-` token is ever added) and `referrerpolicy="no-referrer"`. The frame has a
  fixed height (`h-[32rem]`) with a minimum and a maximum and scrolls inside; there is no inline
  style. The frame's `title` is the field label.
- A button toggles "view as text": the text of the same HTML (`lib/html-text.ts`, `htmlToText`),
  in a `pre` with `whitespace-pre-wrap`, so line breaks stay. `htmlToText` reads the markup with
  `DOMParser`, which builds an inert document (nothing runs, nothing is fetched), drops scripts,
  styles and the title, and puts a line break after each block element and `<br>`. The button has
  `aria-pressed`.
- A row without a copy (an empty value, `null`, whitespace) shows a short note instead of an empty
  frame. The note and both button texts are in the `fields` group of `AdminMessages`
  (`htmlPreviewViewAsText`, `htmlPreviewViewAsHtml`, `htmlPreviewEmpty`).

The sandbox keeps the content out of the admin page; it does not make the content true. A
site that shows a redacted mail as a preview relies on the mail's own redaction (docs/13-addons.md
"A redacted copy of every mail"). Tests: `HtmlPreviewField.test.tsx`, `lib/html-text.test.ts`.

### Action prompts in `FormActions`

`admin/FormActions.tsx` renders `ResourceConfig.Actions` as buttons on a saved record. Three shapes:

| `ActionConfig` | Click does | Body sent through `invokeAction` |
|---|---|---|
| `count_prompt` | a number dialog, capped by the record's `max_field` | `{count: N}` |
| `input_prompt` | a text dialog (`admin/ActionInputDialog.tsx`) | `{[input_prompt.field]: value}` |
| neither | runs at once, or after a `confirm` dialog | none |

`input_prompt` is `{field, label, secret?, min_length?, max_length?}` (generated type
`ActionInputPrompt`, Go `views.ActionInputPrompt`, docs/12 "Prompts"). Behaviour of the dialog:

- The input is `type="password"` when `secret` is set, `type="text"` otherwise. The dialog title is the
  action label; the description is the action's `confirm` text (with `{{field}}` filled in) or else the
  prompt label.
- **Client length check** on submit, in characters (an emoji counts once). A value outside
  `min_length`/`max_length` shows an inline error (`role="alert"`) and sends nothing. The input has no
  native `maxlength` on purpose: a pasted secret must be refused, never cut short without a word. The
  server re-validates; this check is a convenience.
- **The secret stays in the dialog.** The typed value lives in the dialog's own state, so closing it
  (submit, cancel, or a failed call) drops it. It is never put in a toast: the toast is the server's
  `result.message` / `error`, or `"<label>: OK"`. The error messages for a short or long value never
  contain the value either.
- Enter submits. The dialog is shared by every `input_prompt` action; there is no resource-specific
  code in it.

The two inline error strings are `AdminMessages.actionInput.tooShort(min)` / `.tooLong(max)` (English
defaults, overridable per app like every other label).

`AdminClient.admin.invokeAction` takes `ActionInvokeRequest | Record<string, unknown>` as its body, since
the key of an input prompt is chosen by the config. An app's scaffolded `api/admin.ts` already passes
the body through unchanged. Tests: `src/admin/FormActions.test.tsx`.

### The three R20 seams (risk register: "two of the three needed seams don't exist")

Orakel's admin layer had four bespoke, resource-identifier-hardcoded specials the package
deliberately does **not** carry: a `StateWidget` post-transition hook opening a specific dialog
for one production workflow, `ListView`'s missing `headerSlot` (`KanbanView` already had one),
`ShowtimeDoorPinWidget`, and `VoucherCopyLinkWidget`. Each of the first two gets a real,
resource-agnostic seam instead:

- **`StateWidget` post-transition hook** (`admin/fields/state-widget-hooks.ts`) — a plain
  callback registry keyed by `WorkflowConfig.identifier`, called immediately after a transition
  commits with `{workflow, transition, formData}`. What it does is entirely the app's concern.
- **`ListView.headerSlot`** — added, mirroring `KanbanView`'s pre-existing one.
- **`AdminResourcePage`'s injected `override`** resolver — `(resource, {type, isNew, formData}) => {headerSlot?, formFooterSlot?}` — replaces the hardcoded string comparison. `formFooterSlot`
  doubles as the page-builder's own mounting point (below).

None of the four orakel specials is copied into this package at all — every seam above is proven
by a component with no idea any of them exist.

### The page-builder

`arcanum/modules/cms`'s real `Section` shape (`{id, page_id, sequence, type, data: json.RawMessage}`,
`docs/14-cms.md`) has no `kind:"widget"` field for a page-builder to attach to the way orakel's
bespoke, per-field `Section` did — the page-builder here is a redesign, not a path-rewrite:

- **`PageSectionsEditor.tsx`** is mounted via `AdminResourcePage`'s own `formFooterSlot`, not the
  FormItem widget registry (there is no widget slot to attach to). It fetches sections by its own
  `pageId` prop rather than reading a parent form's nested array — the original
  `PageWidgetRenderer`'s rules-of-hooks violation (`useState` calls after an early `if (type != "form") return`, the bug the step plan names by name) is fixed structurally: this component has
  no early return in its body at all, so there is no "wrong view type" case to return early from.
  `eslint-plugin-react-hooks`'s `rules-of-hooks` rule is the regression net going forward.
- Every section edit writes through the real, independent `section` admin resource immediately —
  there is no parent-form batch-save to defer through.
- **`SectionSidebar.tsx`** is driven by the per-type schema route (`AdminClient.cms.sectionTypes()`)
  — it renders whichever type's schema matches the selected section's own `type`, through the same
  `<FieldRenderer/>` an ordinary FormView uses, bound to `section.data[field.name]`.
- **The SECTION-widget registry** (`admin/pages/section-widget-registry.ts`,
  `registerSectionWidget`/`getSectionWidget`, keyed by `cms.RegisterSectionType`'s own name) is
  deliberately distinct from `admin/widgets/registry.tsx`'s FormItem `"widget"`-kind registry —
  they serve unrelated extension points (a form-building-block substitute vs. a whole CMS content
  block) that would collide if conflated. `SectionWidget.tsx` dispatches through it and is shared,
  unchanged, between the admin preview and the public renderer.

### `cms/PageRenderer.tsx`

Implements the `docs/14-cms.md` payload contract: renders `CmsPage.sections` through the same
`SectionWidget`/section-widget-registry dispatch the admin preview uses, in the order the payload
already carries them (already Sequence-ordered server-side — never re-sorted client-side).

### The fullscreen page editor (`cms-editor/`)

`@arcanum/frontend/cms-editor` is a fullscreen editor for a cms page: the page drawn from the site's
own section views with real data, a popover per section whose fields come from
`GET /api/cms/section-types`, autosave, draft and publish, add, move and delete, and a width switch.
`docs/14-cms.md` ("The fullscreen page editor") says how a site uses it and how it adds a section
type; this section is about the code.

```
cms-editor.ts            the public entry: PageEditor, the seam types, PageEditorMessages
cms-editor/
  catalog/                 types.ts (the seam), groups.ts (consecutive sections of one group)
  editor/
    PageEditor.tsx           the entry component: a fixed inset-0 z-50 layer, loading and failure screens
    state/                   the loaded page with the unsaved values laid over it, the selection, the files
    data/                    the react-query hooks, autosave, publish, structure calls, the rights
    canvas/                  Canvas, Block (an inert view with one overlay button), GroupRun, EmptyNote
    panel/                   the popover and the bottom sheet, the generated section form, the picture input
    settings/                the page settings panel: the page's own form view in a panel
    toolbar/                 top bar, save status, publish, width switch, phone bar, leave guard
    structure/               add menu, insert points, move and delete
    rules/                   pure rules: live values over saved ones, what a save sends, validation, moving
```

Tests sit next to the code in `__tests__/` folders. The pieces to know:

- **The seam is `catalog/types.ts`.** `SectionViewProps<D>` is all a pure view gets;
  `BrowserLoader<D>` and `ServerLoader<D>` return the same `D`; `SectionDefinition` and
  `SectionCatalog` describe a site's types. They are exported from `@arcanum/frontend/cms-editor`
  with `PageEditor`, `PageEditorProps`, `EditorSection`, `PageContext`, `FileRef`, `LoadArgs` and
  `PageEditorMessages`. The catalog is passed as a value from a client component, not read from a
  registry (see `docs/14-cms.md`).
- **The texts are the `pageEditor` group of `AdminMessages`** (`messages/page-editor.ts`, English
  defaults). `usePageEditorMessages()` in `cms-editor/messages.ts` is `useMessages().pageEditor`.
  There is no messages prop on `PageEditor`: a site translates the group once with the rest of the
  admin. The group holds the top bar, the save status, the loading and failure texts, the popover,
  the add and move texts and the errors of a refused or failed write.
- **The fields are the package's own.** The popover draws every field kind with `FieldRenderer`
  (`admin/fields`) and checks values with `validateForm` (`lib/validation.ts`), so a `url` or a
  `link` field gets the cms's rule in the browser (`lib/links.ts`). The one exception is the picture
  input (`editor/panel/ImageInput.tsx`), which stays inside the folder: `ImageField` reads and saves
  the surrounding resource form, which a section is not.
- **A section is deselected by a second click on its block, by the close icon in the panel's header
  (the message `closePanel`), by a click on the editor's own background (`canvas/Area.tsx`), by
  Escape or by the footer button, and each of the five calls `select(null)`, so autosave sends the
  section that was left.**
- **It runs inside the admin layout.** The route is under `/admin`, so the proxy gate and
  `can_use_admin` apply; the admin layout gives the messages, the query client, the form context the
  fields need, the error dialog and the toaster. The editor draws its own `fixed inset-0 z-50` layer
  over the sidebar. The sidebar is also `z-50` but earlier in the page; popovers, sheets and menus
  are added to the end of the body. Never use a higher index. There is no bare layout mode in the
  admin shell yet; the covering layer stands in for it. A layer does not hide what is under it from
  Tab or a screen reader, so while the editor is mounted `PageEditor` calls `useCoverShell()`
  (`contexts/ShellCoverContext.tsx`) and `AdminLayoutClient` makes its sidebar and its action bar
  `inert`. The editor sits inside the shell's `main`, so the shell cannot be inert as a whole; the
  layout hands the cover to its page content only. Outside the layout the call does nothing. A drawer
  that is open when the editor mounts is closed by the route change. Tests: `admin/shell-cover.test.tsx`
  (the real layout with the real editor inside), `cms-editor/editor/__tests__/shell-cover.test.tsx`; the
  Tab walk is `frontend/smoke/scripts/shell-focus.mjs`.
- **Imports are relative and only these packages**: `react`, `next`, `@tanstack/react-query`,
  `lucide-react`. `src/cms-editor/__tests__/imports.test.ts` fails on an `@/` alias, on the
  package's own name (`@arcanum/frontend/...` inside the package is a relative path), on any other
  package and on a path out of `src/`. `size.test.ts` keeps every file, tests included, to 200
  lines. The admin literal scan (`scripts/find-admin-literals.mjs`) covers `src/cms-editor`, and
  skips `__tests__` folders, so a visible text in the editor has to come from the messages.
- **The old page builder is still there.** `PageSectionsEditor`, `SectionSidebar`, the section-widget
  registry and `cms/PageRenderer.tsx` stay until a site renderer takes over their job.

### The page settings panel

A ghost icon button in the top bar (an item in the menu of a narrow bar) opens the page settings: a
panel on the section panel's own shell (`panel/PanelShell.tsx`: a popover from 768 px, a bottom sheet
below). **It draws the page resource's own form view and nothing else**, so a site that adds a field
to the page's view sees it in the panel without a change here.

```
settings/
  SettingsButton.tsx    the button (bar) and the menu item (narrow bar)
  SettingsPanel.tsx     mounts the form state for the page row, once per opening
  SettingsDialog.tsx    the shell, the fields, Save and Cancel, the form state's error
  fields.ts             which fields are shown; whether anything can be changed
  use-submit.ts         one save at a time
```

- **The fields.** Every field of the form view in its order (`flattenFormItems`, so a field in a group
  counts), drawn by `FieldRenderer`, with the label, the required mark, the widget and the validation
  the view gives. Left out: a field the view hides, and `draft`, which is the publish button's (it
  flushes the waiting saves and has its own alert; two ways to change one flag are two places to keep
  in step). The view carries no help text today, so the panel shows none; the editor's messages have
  no text for any field.
- **The state.** The admin's own form state, bound to the row by the `source` prop of
  `FormStateProvider` (below): `updateField`, `fieldErrors`, `error` and `save` are the generic
  form's. `validateForm` checks the values with the view's rules (a required title or address, a `url`
  or `link` field) before anything is sent. The panel makes the provider again each time it opens, so
  Cancel and Escape throw away what was typed; nothing is loaded before the first opening, so an
  editor that never opens the panel needs nothing but what it needed before.
- **Save is explicit, never autosave.** The address is the one field whose change breaks links, so a
  half-typed one must never go live. Save (or Enter in a field) calls `save()`; the button is busy and
  a second press does nothing. On success the form state calls `onSaved`, which loads the page again
  (`invalidateQueries(editorKeys.page(id))`) so the bar and the canvas show what the server kept, and
  closes the panel; the form's own toast confirms it. A refused save shows the form state's `error`
  (`form.saveFailed` and then the server's own text, by the rule of "A refused write shows the
  server's own text") inside the panel, which stays open with what was typed.
- **The draft flag is not undone.** The form's copy of the row was read when the panel opened, and a
  save sends every field of the view. So that a publish made while the panel is open is not turned
  back by a save, the panel registers the page's current `draft` as a save trigger
  (`registerSaveTrigger`) just before it saves.
- **Rights are the view's.** There is no rights entry for the panel. A field the view lists as
  `read_only`, or a resource with `disable_edit`, is drawn read only by the field renderer, as in the
  generic form; when nothing can be changed the panel says so and has no Save button. The button is
  always there: a caller who can open the page can see its settings.
- **An empty address.** The panel has no rule of its own for it. The cms marks `slug` required in the
  page's form view, so `validateForm` refuses it in the browser; a site whose view does not require it
  is accepted by the server, and the editor cannot open such a page (it asks the render route by
  slug), so a site that drops the flag should refuse the empty address on the server.
- **The two panels take turns.** `settingsOpen` and `setSettingsOpen` in the editor state: opening the
  settings clears the selected section, selecting a section closes the settings, and each leaves the
  focus to the other. The focus goes to the panel on open, back to the button on close (to the menu
  button on a narrow window); Escape closes.
- **Not done here.** A page that was deleted meanwhile takes the app to the page list, as the generic
  form does; a form view or row that cannot be loaded leaves the panel on "Loading the page…" with
  Cancel to close it, as the generic form leaves a blank page.

The panel needs the admin layout's `AdminDataProvider` (the form state reads its calls from it) once it
is opened, as the section panel already needs the layout's `FormStateProvider`.

**The embedded form state.** `FormStateProvider` takes an optional `source`:
`{ identifier, id, onSaved? }`. Given one it loads that resource's config and that row instead of the
route's (the row's admin route is the key, `rowPath`), and `useFormOperations` calls `onSaved` and
waits for it after a successful save. Without a `source` nothing changes: the route decides, and the
existing tests are untouched. A save of an existing row never navigates (only a create replaces the
route). `save()` returns the row's id when the answer carries one, which is not a success signal for an
update (an answer with no id looks like a refusal), hence `onSaved`. The loader now hands out one shared
empty list while it loads: a new `[]` on every render was a new input to the list state, which set itself
again each time, endlessly, until the answer arrived.

### The change address button

The address of a page is changed by an explicit action, not by the settings panel's save. An icon button in
the left group of the top bar, after the title (an item in the menu of a narrow bar), opens a dialog (the
editor's own `Dialog`, as the delete question uses) with the current address in full, one line on what the
change does to links, one field and Save and Cancel. Save posts to the page resource's `change_slug` action
(`POST /api/resources/page/:id/actions/change_slug`, `{"slug": "..."}`); a refusal shows the server's own
text in the dialog, which stays open with what was typed. On success the dialog closes and the address in the
editor's cached page is replaced by the one the server answers (`setQueryData`, nothing loaded again), so the
views, the next opening of the dialog and of the settings show it, and the sections, what waits to be saved in
them and their saving are untouched; the editor state takes only a new list of sections as a new load. The
button is drawn when the page resource declares the action and the user may write the address
(`rights.changeAddress`), so a site with `fixed_addresses` has none. While it is there the settings panel
draws the address read only, and opening the dialog closes the panel (an open settings form would send the
old address back). Code: `cms-editor/editor/address/`; its texts are `changeAddress`, `addressCurrent`,
`addressNew` and `addressWarning`; the server side is in `docs/14-cms.md`, "The address of a page".

**The bar.** The settings button is a `shrink-0` item of the bar's row, between the save status and the
width switch, and the bar keeps its rule (the title gives way first, then the alert).
`frontend/smoke/scripts/bar-fit.mjs` now also requires the button to stay whole and inside the bar.

Tests: `contexts/FormStateContext/{source,route,resource-loader}.test.tsx` (the form state for a named row, the
route's unchanged, the loader), `cms-editor/editor/settings/__tests__/*` (the button, the fields, read
only, saving, a refused save, validation, Cancel, the focus, the turns with the section panel, the
texts) and `state/__tests__/editor-state.test.tsx`. The smoke app's boot check reads the page's form
view from the demo backend and asks it for a refused save of every field of it.

### A refused write shows the server's own text

A site's server can refuse a write and say why: a create, update or delete hook returns
`echo.NewHTTPError(http.StatusBadRequest, "This page still has fill-in markers, fill them in before publishing.")` and the admin module answers `400` with `{"error": "<text>"}`. The page editor and the
generic admin form show that text. Nothing in a site's frontend is needed for it.

- **What counts.** A `400` whose JSON body has a string `error`. `refusalReason(status, body)` in
  `@arcanum/frontend/lib/error-body` is the one place that decides: it gives the text on one line
  (line breaks, tabs and other control characters become a space), trimmed, at most 300 characters
  (`REASON_LIMIT`) with an ellipsis where it was cut, or `null`. A missing or empty `error`, one that
  is not a string, and a body that is not an object all give `null`; so does any other status. The
  `message` key is not read here (the upload error reads it, for the framework's other routes).
- **What never shows.** A `401` or a `403` is an authorisation failure and its body is never echoed;
  a `5xx` is not the caller's doing. Neither the editor nor the form treats a `409` or a `422` as a
  rejection (the editor sorts only `400` as "rejected"), so they keep their fixed texts too. To take
  more statuses, widen `refusalReason` and, in the editor, `writeFailure`.
- **It is text, never markup.** React puts it in as a text node. There is no `dangerouslySetInnerHTML`
  and no markdown; `<b>x</b>` is shown as `<b>x</b>`.
- **No usable text: today's fixed text, exactly.** The fixed texts stay in the messages
  (`pageEditor.writeRejected`, `form.saveFailed` and the rest); the server's text is shown in
  addition. Where there is room the fixed text comes first, joined by the `withReason(text, reason)`
  message of the `pageEditor` and `form` groups (default: the two with a space between), so an app
  that translates the fixed texts and overrides `withReason` decides where the server's text goes.
  The server's own text is not translated by this package.

| Where | What shows |
|---|---|
| top bar, after a refused publish or back to draft | the server's text alone (`role="alert"`); without one, `writeRejected` |
| the popover of a section whose save was refused | `writeRejected`, then the server's text (`SaveError`) |
| the notice under the bar after a refused add or move, and the question of a refused delete | `createFailed`, `moveFailed` or `deleteFailed`, then the server's text |
| under the admin form after a refused create or save | `form.saveFailed`, then the server's text |

Where the text travels in the editor: `attemptWrite` returns `{ ok: false, failure, reason? }` (the
`reason` key is only there when there is a text); autosave keeps the reason per section next to its
failure (`Autosave.reasons`), publish returns it as `reason`, and `StructureFailure` carries it.
The form reads it from the answer of `createResource` or `updateResource`, so a site's own
`api/admin.ts` has to hand the body of a refused write through, as the starter's does.

### A refused write that names a field

When a `400` also carries `errors: {"<field>": "<why>"}` (the framework's `ValidationErrorResponse`; the admin
module sends it for a `format:"..."` value, docs/12 "A bad value for a `format:` field", and for a site hook that
returns `actions.RefuseField`, docs/12 "Hooks"), the form state puts
that text in `form.fieldErrors` for the field, so `FieldWrapper` shows it under the input and the input gets its
red border, and it focuses the input (`fieldInputId(name)`, the id the field renderer sets). The banner stays, with
the sentence from `error`. `refusedFields(status, body, known)` in `lib/error-body.ts` is the one place that
decides: only a `400`; only a name the form has as an editable field (an unknown name, a nested name such as
`items[0].name`, a read-only or a hidden field are left to the banner); each text read like the banner's
(one line, at most 300 characters, never markup); anything that is not a map of text is ignored, so no answer can
make the save throw. The first input in the form's own order takes the focus, not the first key of the answer.
The next edit of any field checks the whole form again, which replaces the server's message, so the Save button
is never stuck. A refusal with no `errors` is a banner only. A hook of a child list written through the parent
names the child's field by its place in the body, `lines[2].quantity` (docs/12 "Child hooks on a nested write"),
which is not a field of the parent's form, so by the rule above that refusal shows as the banner, with the hook's
text. Tests: `contexts/FormStateContext/server-field-errors.test.tsx`.

**A save the form refuses before sending (decision 444).** The Save button of a form is never greyed out for validation errors: a greyed button says nothing. A press runs the whole form check; when it fails nothing is sent, the banner shows, a popup (a toast titled `actionBar.saveBlocked`, ten seconds) lists "Label: message" for every field that is wrong, in the form's own order, and the first one takes the focus. A field whose widget shows no error of its own is listed too, by its name. A required field with no value at all (a new row holds nothing for a field until it is typed into) says "X is required" (`requiredFirst` in `lib/validation.ts`), not the schema library's "expected string, received undefined". A `list` or `icon` field is optional in the schema: a new row has no value for it until its widget makes one, and a bare `z.any()` in zod 4 is a key that must be present, which blocked every new row of a resource that has a list. Tests: `lib/validation.test.ts` (every optional field type accepts no value; every required one names itself), `contexts/FormStateContext/form-state.test.tsx`, `admin/ActionBar.test.tsx`, `admin/NewRowForm.test.tsx`.

**The bar.** The top bar is a fixed 56 px row with `overflow-x-auto`, so an alert that is as wide as
its text pushes the publish button out of sight (measured: a 69-character text made the content of the
bar 1478 px wide in a 1280 px window, a 300-character text 2991 px). The items on the right are items of the bar's own row (the groups around them take no box,
`contents`), where the title gives way first (it has a shrink weight of 100, and shrinks to nothing)
and only then the alert, a two-line `line-clamp-2` box with `break-words` and the full text in its
`title`; the save status, the width switch, the note and the buttons are `shrink-0` and never get
narrower than they are. A box around them that may shrink lets them spill out of the bar, which a
failed save on a published page with a long title did (277 px of sideways scroll at 768 px, 0 now).
The note that saves go live makes way while an alert shows. A screen reader gets
the whole text. The server's text stands alone there because a fixed text before it would use the
room the reason needs (of a 68-character text, 42, 68 and 57 characters show at 768, 900 and 1024 px,
against 0, 42 and 28 of it with the fixed text in front; at 1280 px, where the note gives way, all 68
show). In the narrow window's menu
the alert is in a stacked column and wraps in full. The other alerts have room to wrap and use
`break-words` (`min-w-0` in the flex row of the popover). The numbers were read in Chromium 155 and
Firefox 158 against the smoke build, with the demo backend behind a scratch proxy that answers the
write with a chosen text. `frontend/smoke/scripts/bar-fit.mjs` repeats the measurement for a failed
autosave and a refused publish, on a published page and a concept, with a long title, at those four
widths; the boot check runs it when `CHROMIUM_BIN` or `FIREFOX_BIN` is set.

Tests: `lib/error-body.test.ts` (the mapping), `cms-editor/editor/data/__tests__/{write-result, autosave-write,autosave-reasons}.test.ts*`, `structure/__tests__/reasons.test.tsx`,
`toolbar/__tests__/publish-reasons.test.tsx`, `contexts/FormStateContext/form-state.test.tsx`,
`admin/FormView.test.tsx`. The smoke app's boot check asks the demo backend for two refused writes (a
nav link with an unsafe href, a gallery section with a link that is not allowed) and reads the `400`
and its text; `src/api/admin.test.ts` there pins that the write actions hand the body through.

## One-shot create extras (`contexts/FormStateContext/one-shot.ts`)

A backend `CreateResponseExtras` hook (docs/12-admin.md) can add fields to the create response
that the model hides on every later read, such as a bearer secret shown once. The create page
navigates away and the detail page loads a record without those fields. So `form-state.ts` stashes
them in `sessionStorage` right after a successful create, and a widget on the detail page reads
them back. Import from `@arcanum/frontend/contexts/FormStateContext/one-shot`.

| Export | What it does |
|---|---|
| `stashOneShotExtras(resource, id, responseData, submitData)` | Called by the form save. Stores each non-empty string field of the response, except `id`, `created_at`, `updated_at` and any field the client submitted (an echo, not an extra). |
| `readOneShotExtra(resource, id, key)` | Returns the stored string, or `null`. Does **not** remove it. |
| `clearOneShotExtra(resource, id, key)` | Removes one stored value. Safe when none exists. |

Rules:

- Storage is per browser tab (`sessionStorage`). Keys are `oneshot:<resource>:<id>:<key>`, so
  two records or two resources never mix.
- Reading is not consuming. The widget decides when the value is used up and calls
  `clearOneShotExtra` itself, for example after the user copied it.
- Only non-empty strings are kept. Numbers, booleans, objects and `null` are ignored.
- On the server (no `window`) and when the browser blocks storage, all three functions do nothing
  and `readOneShotExtra` returns `null`. Nothing throws.
- A value is stored only for a record created in this tab. After a reload of the tab it is still
  there; after the tab closes, or after `clearOneShotExtra`, it is gone. A widget must handle
  `null` and tell the user the value is only shown right after creation.

## `ArcanumUiConfig` and `AdminMessages` (decision #15)

No hardcoded euro/Amsterdam, no hardcoded Dutch strings, anywhere in this package.
`ArcanumUiConfigProvider`/`useArcanumUiConfig()` (`ui-config.tsx`) carries currency/locale/
timezone, defaulting to `{currency: "USD", locale: "en-US", timezone: "UTC"}` if an app mounts
none. `AdminMessages`/`useMessages()` (`messages.tsx`) carries every user-visible text of the
admin layer, with English defaults. An app overrides either provider's `config`/`messages` prop for
its own locale/brand. An app that sets no messages sees the same English text as before.

### Making the admin Dutch (or any language)

Mount `ArcanumMessagesProvider` once, in the root layout, and pass the groups you change. A group
is given whole, so spread the default group first:

```tsx
import { ArcanumMessagesProvider, defaultAdminMessages as en } from "@arcanum/frontend/messages";

const nl = {
  common: { ...en.common, cancel: "Annuleren", delete: "Verwijderen" },
  imageField: {
    ...en.imageField,
    upload: "Uploaden",
    uploadError: (status, body) =>
      status === 413 ? "Het bestand is te groot." : "Uploaden mislukt.",
  },
  table: { ...en.table, yes: "Ja", no: "Nee" },
};

<ArcanumMessagesProvider messages={nl}>{children}</ArcanumMessagesProvider>;
```

A key that holds a function takes the dynamic parts (a count, a resource name, a field label) so a
language can reorder them: `actionBar.selected(count)`, `validation.required(label)`,
`form.created(singular)`. Every default equals the old hard-coded English text exactly.

### The groups

| Group | Texts |
|---|---|
| `common`, `actionInput`, `list`, `kanban`, `listField`, `iconField`, `colorField` | Cancel/Delete/Working…, the action text prompt errors, the list empty state, the kanban "(none)" column, the inline list "Create", icon and colour pickers |
| `imageField` | the upload field and dialog, the nine crop-position labels, `uploadError(status, body)` |
| `actionBar` | back, the Create/Editing/Listing heading, the selected count, bulk menu, delete and archive confirm texts, the save button titles |
| `stateWidget` | "Continue", `changeTo(stateLabel)`, the "Next" badge |
| `listView` | filter heading, "No results found.", `showing(start, end, total)`, the search box and its suggestion rows, the bulk delete/archive/reorder toasts |
| `table` | the default empty text, select-all and select-row names, Yes/No, `unnamedReference(resource)` |
| `form` | the failed-save error under the form and `withReason` (how it is joined to the server's text), created/saved/deleted/failed toasts, row-action OK/failed toasts, the count-prompt hint |
| `layout` | the sidebar (Dashboard, Resources, Logout), the access-denied page, the resource page's loading and not-found texts, the mobile drawer, the Processing… confirm state, the error dialog buttons |
| `validation` | the field errors: required, number, date, option, colour, url, link |
| `fields` | the date pickers, the select placeholder, the reference search texts, the HTML preview field's two buttons and its empty note |
| `richText` | the rich text toolbar titles and the link dialog with its three errors |
| `pages` | the page builder: new section, sidebar, delete confirm, the four failed-write dialogs |
| `pageEditor` | the fullscreen page editor: top bar, save status, loading and failure texts, popover, add and move, refused and failed writes, `withReason` |
| `login` | the internal login (`auth/Login/`): heading, the two labels, the empty-field and refusal texts |

### `uploadError(status, body)`

`ImageField` calls `messages.imageField.uploadError(response.status, response.data)` after any
non-200 upload answer. `body` is the parsed JSON answer, or `{}` when the body was empty or not
JSON. The default maps 413 to "The file is too large. Choose a smaller image."; 400 and 415 to the
server's own reason, read from `{"error": "..."}` or `{"message": "..."}` (`error` first, via
`errorTextFromBody` in `@arcanum/frontend/lib/error-body`); everything else, and a 400/415 with no
usable text, to "Upload failed. Please try again.". An override can use any part of `status` and
`body`. The server's own text is not translated by this package.

### Functions that are not components

`formatValue` (`lib/table-utils.tsx`) and `buildFieldSchema`/`buildFormSchema`/`validateForm`
(`lib/validation.ts`) are plain functions and cannot call `useMessages()`. Like `formatValue`'s
`uiConfig`, they take the group as a last optional argument (`messages.table`,
`messages.validation`), default to English, and the caller (a component or hook) reads it.

### What stays English

- The shadcn primitives under `src/ui` ("Close" in dialogs and sheets, the pagination
  "Previous"/"Next"/aria-labels).
- The two diagnostics in `admin/pages/SectionWidget.tsx` (no widget registered for a type; no type
  chosen yet). The component also renders on the server, where the client message context is not
  available.
- Developer errors ("useFormState must be used within…").
- Zod's own built-in messages, for the rules this package gives no text of its own (for example a
  required select with no options, a boolean, or an optional number that does not parse).
- Anything the server sends (an action's `message`/`error`, an upload's `error`).

### The guard test

`src/admin/no-literals.test.ts` fails when a user-visible English literal is left in
`src/admin/**`, `src/cms-editor/**` and `src/auth/Login/**` (tests and `__tests__` folders excluded), `form-state.ts`, `list-state.ts`, `lib/validation.ts` or
`lib/table-utils.tsx`. The detector is `scripts/find-admin-literals.mjs`; it reads the TypeScript
AST and flags JSX text, `{"…"}` and `{cond ? "a" : "b"}` children, text attributes (`title`,
`placeholder`, `aria-label`, …), `toast.*`/`alert`/`confirm` arguments, `setXxxError` setters,
properties and bindings named like text (`label`, `title`, `message`, `confirmText`, …), zod
messages, `new Error` text, and a fallback for any string that reads like a sentence. Run
`node scripts/find-admin-literals.mjs` to see the list. A literal no user can see goes in
`scripts/admin-literals-allowlist.json` with a reason; a visible one never does. The test also
checks that every allowlist entry still matches something.

When you add a new admin text: add a key to the right group in `messages.tsx` (and one line to
`mergeMessages`), read it with `useMessages()`, and the guard stays green. `src/messages.test.tsx`
fails if a group is not merged.

### Date and time fields

`ArcanumUiConfig.timezone` (an IANA name such as `"Europe/Amsterdam"`) and `locale` decide how every
date is shown and edited in the admin. A site sets them once:

```tsx
<ArcanumUiConfigProvider config={{ locale: "nl-NL", timezone: "Europe/Amsterdam" }}>
```

Without a provider the zone is `UTC` and the locale `en-US`. The stored value is always an ISO
instant (UTC); nothing about the API or the database changes.

- **Display.** The list columns, the read-only `DateField`/`DateTimeField`, the date button of the
  editable fields and the dates on kanban cards all go through `formatDate`/`formatDateTime`
  (`lib/date.ts`), so one instant reads the same everywhere: `2026-11-16T23:37:31Z` is
  `17 nov 26, 00:37:31` under the config above and `Nov 16, 26, 23:37:31` under the defaults.
- **Editing.** `lib/zoned-time.ts` (`toZonedParts`, `fromZonedParts`) turns the instant into a
  calendar date and a clock time in the configured zone and back. The calendar popover selects a
  calendar date, and the time input (`type="time"`, a 24 hour `HH:MM` value) shows the zone's clock;
  the browser's own zone is never read. Whether the browser draws that input with AM/PM is the
  browser's setting, not the value's.
- **What gets saved.** A `DateField` saves the start of the chosen day in the zone. A
  `DateTimeField` changing only the date keeps the clock time; changing only the time keeps the
  date (seconds go to zero). The first date of an empty field gets 12:00; the first time gets today
  in the zone.
- **Daylight saving.** A wall time the zone skips (02:30 on the day the clocks go forward) moves
  forward past the gap; a wall time it shows twice (02:30 when they go back) is the first pass.
- **Month names** in the calendar follow `locale`.
- **Year dropdown.** The calendar's year dropdown runs from 100 years before the current year (the
  year in the configured zone) to 10 years after it, widened to the year of a selected date outside
  that range; a site's own use of `Calendar` (`@arcanum/frontend/ui/calendar`) changes the 10 with its
  `yearsAhead` prop, or sets its own `startMonth` and `endMonth`.

An unknown timezone name makes `Intl` throw a `RangeError`: that is a configuration error and is
left to surface. `@arcanum/frontend/lib/zoned-time` is part of the package's exports for a site's
own date widgets.

## The login (`auth/Login/`)

Arcanum has two kinds of user, and they sign in in different ways:

- **Internal users** use the backend (the admin, and whatever a site builds on it). They always
  have a password and sign in with it. This is the login described here.
- **External (portal) users** sign in only with an e-mailed single-use link and never have a
  password. Their login is the portal module's own: a separate generic module and frontend kit.
  It is not this component, and this component has no way to send or redeem a link.

`Login` is the internal login, and only that. It is one screen: a field for an e-mail address or a
username, a password field, and a Log in button. The two kinds of user are different kinds and do
not share a login screen, so there is no second step, no "use another address" action and no
e-mailed link way here. The one call this screen makes to the server is the login itself.

```tsx
// app/auth/login/page.tsx (nothing else to write)
import { Login } from "@arcanum/frontend/auth/Login/Login";
import { Suspense } from "react";

export default function LoginPage() {
  return (
    <main className="max-w-sm mx-auto p-8">
      <Suspense>
        <Login defaultRedirect="/admin" />
      </Suspense>
    </main>
  );
}
```

The `Suspense` is the page's, not the component's: `Login` reads `?redirect=` with
`useSearchParams()`, and `next build` needs a boundary above that. The component draws its own
`h1`, so a page must not add another.

| Prop | Meaning |
|---|---|
| `onLoggedIn()` | Called after a login instead of navigating. |
| `defaultRedirect` | Where to go after a login when the page has no safe `redirect` parameter. Default `/`. |

After a login the component calls `onLoggedIn` when it is given, and otherwise moves to the page's
`redirect` search parameter when it passes `safeRedirect` (`lib/safe-redirect.ts`: a path of this
site and nothing else; `//host`, `http://host`, a backslash, a control character or a
`javascript:` address fall back), or to `defaultRedirect`. The login is `useAuth().login`, so it
needs the `AuthProvider` the app already mounts; a login ends the account's other sessions, as it
always did.

### What the framework never reveals

- **Whether a name belongs to an account, and why a login was refused.** A wrong password shows one
  text, "Login failed", for a known and an unknown name alike. So does an answer that is not a
  success for any other reason, a throttled login included: `useAuth().login` answers only
  whether it worked, and the server's own words are never shown for a login.
- **Anything before the login is attempted.** An empty field is refused on the screen and nothing
  is sent, so a slip of the Enter key is not counted as a failed try towards the lockout.

### Texts and accessibility

The texts are the `login` group of the admin messages (nine strings, English defaults, translated by
a site as in "Making the admin Dutch"); no literal text is in the component, and the literal guard
covers the folder. Every field has a label and the form is named by its heading. An empty field
or a refused login is a `role="alert"` tied to its field with `aria-describedby`, and the focus
goes to the first field with a problem (a refused login puts the cursor back in the password
field). The page's first draw leaves the focus alone, and Enter in either field submits.

## Packaging (`with-arcanum.mjs`, P10 S4)

`withArcanum(nextConfig, options)` sets `turbopack.resolveAlias` (Next 16's default bundler — what
un-flagged `next dev`/`next build` actually invoke, decision #25) **and** `webpack.resolve.alias`
for `react`/`react-dom`/`next`/`@tanstack/react-query`/`zod`/`react-hook-form`/`radix` resolved to
the app root, `outputFileTracingRoot`, the `/api/:path*` rewrite (`options.backendUrl`, a
BUILD-time value — Next bakes `rewrites()` into the compiled routes manifest once, at `next build`, decision #251), and the framework half of the CSP (`options.csp.extra{Script,Img,Frame, Connect}Src` for whatever an app needs beyond the hardening baseline, decision #250). Ships as
plain ESM JavaScript with JSDoc types (`.mjs`, not `.ts`) — it is loaded directly by Next's own
lightweight config loader, before any bundler exists to compile TypeScript.

Every runtime dependency (`react`, `next`, `@tanstack/react-query`, `zod`, `react-hook-form`,
every `@radix-ui/*` package) is a **peerDependency only** — plain `file:` + peerDependencies alone
is insufficient to guarantee one React instance (empirically confirmed: a duplicate-instance build
either fails outright or a consumer silently falls back to a context's default value instead of
the app's configured one); `withArcanum()`'s alias resolution is what actually closes the gap.

### The package's `exports` map

One explicit, non-wildcard entry per real public file (`scripts/gen-exports.mjs`), not a wildcard
pattern — Node's own runtime resolution only falls through an `exports` array target when an
earlier candidate's *syntax* is unsupported, never merely because the file doesn't exist on disk,
so a single `.tsx`-first wildcard pattern 404s on every real `.ts` file. Run `npm run gen:exports`
after adding, removing, or renaming a file under `src/` a consuming app should be able to import.
The script leaves out `src/test/`, test files and any `__tests__` folder (test support files are not
public), and `node scripts/gen-exports.mjs --check` writes nothing and fails when `package.json` is
behind `src/`; `src/exports.test.ts` runs it, so a forgotten regeneration fails `npm test`. The page
editor is `@arcanum/frontend/cms-editor`.

## The smoke app (`frontend/smoke/`, P10 S4/S5)

A sibling of `frontend/package/` inside the `frontend/` folder (not under `examples/`) — a real,
separate Next.js
project with its own `package.json`/`node_modules`/`.next`, consuming `@arcanum/frontend` via
`file:../frontend` exactly the way a real submodule-based app would. Proves the whole chain for
real: `withArcanum()`, `createAdminProxy` (`proxy.ts`), `AuthProvider`/`AdminDataProvider`/
`ArcanumUiConfigProvider` (`app/layout.tsx`, `app/admin/layout.tsx`), `AdminLayoutClient`/
`AdminResourcePage`, `PageRenderer` + the SECTION-widget registry — against `examples/demo`'s real
`demo_task` resource and its seeded `home` CMS page, and the fullscreen page editor: a route at
`/admin/page/<id>/editor`, a client entry with an example catalog (a gallery view with a browser
loader, a callout view without one) and, in the page form, a link to the editor
(`src/page-editor/`). The boot check opens the editor route in the standalone build and the smoke
tests draw the views, run the loader against a stubbed fetch and render the entry on the server;
`vitest.config.ts` resolves every dependency of the app to the app's own copy, so the package's
sources and the app's share one React. The demo backend accepts a write (and the loader's
`POST` to the public list) only from its own origin, so in a browser on another port the editor
reads and draws the page, and a save is refused with a 403; the smoke app proves the build and the
wiring, not a browser session against the demo. `npm run build` (Turbopack,
`output:"standalone"`) + `scripts/boot-check.mjs` (boots the standalone server against a real
`examples/demo -http` backend, curls it, asserts the CMS page renders, the one-React-instance
value resolves, the admin shell + Kanban board render for an authenticated session, and an
anonymous `/admin` request is redirected) all stay green. `npm test` (vitest, added in P10 S5 —
see "A real Tailwind gap, found and fixed" below) covers its own scaffolded
`src/api/{admin,auth,resources}.ts`. The boot check also asks the demo backend for two writes it
refuses and reads the `400` and its string `error` ("A refused write shows the server's own text"
above).

### A real Tailwind gap, found and fixed (P10 S5)

Tailwind 4's own automatic content detection does not descend into `node_modules` — and
`@arcanum/frontend` is resolved through exactly that symlink (`file:` dependencies resolve there).
Without an explicit `@source` directive, none of the Tailwind utility classes used *inside* the
package's own component files were ever scanned into the smoke app's compiled CSS: verified
directly (byte-count before/after), its production build's utilities layer grew from 8,959 bytes
(only the classes the smoke app's own `app/*.tsx` files use) to over 70,000 bytes once
`app/globals.css` gained `@source "../../package/src/**/*.{ts,tsx}";` — every button, input,
dialog, sheet and table primitive's own styling was silently absent before this fix. Every
consuming app needs the equivalent line — `frontend/starter/README.md`'s own "Tailwind @source
directives" section documents it, and `frontend/starter/app/globals.css` ships it already, pointed
at the submodule layout (`../../arcanum/frontend/package/src/**/*.{ts,tsx}`).

### A second real `file:`-dependency gap, found by cuetone (P11 S0)

Same root cause class as the Tailwind gap above — `node_modules` resolution through a `file:`
symlink not doing what naive intuition expects — different subsystem: **npm does not install a
`file:`-linked package's own `dependencies`.** `@arcanum/frontend`'s real, non-peer dependencies
(`lucide-react`, `clsx`, `tailwind-merge`, `@dnd-kit/*`, `@tiptap/*`, `class-variance-authority`,
`isomorphic-dompurify`, `react-day-picker`, `sonner`) never land in a consumer's `node_modules`,
nor nested inside the linked package's own directory, purely from the consumer's own `npm install` — reproduced with a minimal two-package repro (`docs/migration/00-DECISIONS.md` decision
#258). Because npm *links* rather than copies, Node's resolution for anything imported from
`arcanum/frontend/package/src/*` climbs that path's own real (symlink-resolved) ancestors — never the
consumer's `node_modules`, which is not an ancestor of a submodule-nested `arcanum/frontend/`.
Left unfixed, `next build`/`tsc --noEmit` fail with "Cannot find module 'react'" for every file
under `arcanum/frontend/package/src/`, with no indication anything was skipped.

This was invisible to every P10 build in *this* repo — `frontend/node_modules` was always already
populated (by `frontend`'s own `npm test`/`npm install` runs during ordinary package development)
before the smoke app or the starter's own scratch-directory verification ever ran — and stayed
invisible until cuetone (P11 S0) built `website/frontend` against a truly fresh `git submodule add` checkout of arcanum, with no pre-existing `arcanum/frontend/node_modules` to mask it. **Fix:
`npm install` must run twice** — once inside `arcanum/frontend/` itself, once inside the
consumer's own `frontend/` — landed in `frontend/starter/Dockerfile`, `frontend/smoke/Dockerfile`,
the `justfile`'s `frontend-smoke-boot` recipe, and `frontend/starter/README.md` §2 (decision #258).

## The starter pack (`frontend/starter/`, P10 S5)

A template, not a project run as part of this repo's own CI — copy it into a new app's repo as
its `frontend/` project (sibling of the `arcanum/` submodule checkout, decision #213's own
layout). Ships: `app/layout.tsx` (fonts via `next/font/google` — it needs the network at `next build`,
so an offline build swaps in `next/font/local`, see the README's "Fonts" section —
`ArcanumUiConfigProvider` with neutral placeholder values, `AuthProvider`), `app/globals.css` (the same neutral shadcn theme
tokens the smoke app proves, with a worked comment showing how cuetone's own palette — cream/
ink/amber/teal — would map onto the same `--color-*` names, commented out rather than shipped as
the default), one example admin resource page (`app/admin/[...path]/page.tsx`, generic — no
per-resource code), one example CMS section widget (`src/register-sections.tsx`, placeholder type
name `"example"`), the scaffolded `api/{auth,admin,resources}.ts` + `proxy.ts` (the Next 16 name for
`middleware.ts`; matcher `/admin/:path*` only) + their tests, the login page (`app/auth/login/page.tsx`, a thin user of the package's `Login`; the
`?redirect=` handling is the package's `safeRedirect`, which only accepts a same-origin path, so it is
not an open redirect), an `@/*` →
`src/*` alias (`tsconfig.json`, `vitest.config.ts`), a `lint` script (ESLint with
`eslint-config-next`; `next lint` is gone in Next 16), a committed `package-lock.json`, and a
`<Toaster/>` in `app/admin/layout.tsx` (the package toasts through sonner but mounts no Toaster;
`next.config.mjs` aliases `sonner` to the app's copy so the package and the Toaster share one toast
store — sonner keeps it in module state). `getResources` fetches `no-store`: the resource list is
per user, so it never goes in Next's shared data cache,
a `Dockerfile` (adapted from `frontend/smoke/Dockerfile` for a real submodule layout — the one
line it changes is named in its own top-of-file comment), and a README covering all of the above
plus the `file:` dependency setup and the Tailwind `@source` gap. Independently `npm install`ed
once, in a scratch directory, at the commit that added it (`tsc --noEmit` clean, 24 ported tests
green, `next build` succeeding), and again for the A-06 fixes (`npm ci` from the committed
lockfile, `npm run lint` and `tsc --noEmit` clean, 52 tests green, `next build` succeeding) — not
re-verified automatically afterward, since the smoke app
is the wiring's ongoing, CI-maintained proof (see `frontend/starter/README.md`'s own "Not npm-installed
here" section for the full reasoning).

## Auditing the package's lock file

A site links this package, so the libraries the package itself ships (the rich text editor, the HTML
sanitiser and what they depend on) are installed from the package's own `package-lock.json`, by the
`npm install` inside `arcanum/frontend/package` (see "A second real `file:`-dependency gap" above).
The site's `npm audit` reads only the site's own lock file and never sees them: it can report nothing
while the package holds a library with a known advisory. Audit both:

```sh
cd arcanum/frontend/package && npm audit --omit=dev    # what the package ships
cd ../../frontend && npm audit --omit=dev              # the site's own
```

`--omit=dev` leaves out the test tooling, which is not part of a site's build. The package lists its
peer dependencies (`next`, `react`, `zod`, the Radix packages) in `devDependencies` too, for its own
tests; a site builds with its own copies (`with-arcanum.mjs` points them there), so an advisory on the
package's copy concerns the package's test run only, and the same advisory on the site's copy is the
site's to fix. A lock file whose `file:` link target is not installed (the starter's) can still be
audited: `npm audit --package-lock-only --omit=dev`.

To fix a finding, raise the range in `package.json` to the fixed release (a minimum version with a
caret, as the file already writes them) and run `npm install <name>@<range>`; for a library only
another dependency uses, `npm update <name>` moves it within the ranges its parents allow. Then run
the package's checks (`npx tsc --noEmit`, `npm run lint`, `npm run test:run`) and the smoke app's
build and boot check. The tiptap packages pin each other exactly, so raise `@tiptap/react`,
`@tiptap/starter-kit` and `@tiptap/extension-link` together; if npm stops on a peer conflict with
the old lock, remove the `node_modules/@tiptap/*` entries from `package-lock.json` and run
`npm install` again. A site's and the starter's lock files record the linked package's own ranges,
so after a change to `package/package.json` run `npm install --package-lock-only` in each of them,
with npm 11 or newer (npm 10 drops the `libc` fields of the optional platform packages). A site that
moves the submodule to a new commit runs both installs again.

## Testing harness

`vitest` + `@testing-library/react` + `msw`, mirroring orakel's own `frontend/vitest.config.ts`.
The four security suites (`proxy.test.ts` incl. every R28 cache-invalidation case,
`lib/sanitize.test.ts`, `lib/url-safety.test.ts`, `client.test.ts`'s own auth-header coverage) were
ported FIRST, before any extraction, per ground rule 2. `src/test/render.tsx`'s `renderWithProviders`
wraps every test in a fresh `QueryClient` and a default `AdminDataProvider` whose every action
rejects with a descriptive error unless a test supplies its own — a component that calls
`useAdminData()` unconditionally never throws "must be used within an AdminDataProvider" in a test
that never exercises the path using it, matching orakel's own "fail loud if actually invoked,
silent otherwise" test-double convention. `enforcement.test.ts` is the docs/11 §13 CI grep,
written as a real Vitest test (mirroring the Go-side `enforcement_test.go`'s own P6 precedent)
rather than a shell script, so it cannot silently rot out of CI. `src/test/editor-support.ts`
(builders for a section, a page, the props of a view and the arguments of a browser loader) and
`src/test/import-graph.ts` (which files a file reaches through its imports, for a guard that keeps
server code out of a browser bundle) are helpers written for the tests of a site's catalog. They
are not exported (`src/test/` never is), and in this package only `import-graph.test.ts` uses one
of them; the editor's own tests use the support files in their `__tests__` folders.

## Portal kit (`@arcanum/frontend/portal/*`, decision #431)

A small kit any site uses to offer non-staff visitors (cast, crew, ticket buyers) an
e-mailed-link sign-in: enter an address, receive a link, open it, **click**, land signed in, see a
shell with a logout button. Builds to the portal's wire contract (`docs/17-portal.md`): base path `/api{prefix}`
(`prefix` is the backend's own `route_prefix`, default `/portal`), every POST under the Origin
check, success `{"ok":true}`, refusals `410 {"error":"link_expired"}`, `400 {"error":"link_invalid"}` and `429` for the limits.

The kit is for external users only. Internal users, who have a password, sign in with the package's
`Login` ("The login" above): a different component that shares no screen, no texts (the `portal` and
`login` message groups are separate) and no call with this one. The one thing both use is `safeRedirect`.

### The three calls

```ts
type PortalResult = { ok: true } | { ok: false; status: number };

requestPortalLink(email, { captchaToken?, prefix? }): Promise<PortalResult>
redeemPortalLink(token, { prefix? }): Promise<PortalResult>
logoutPortal({ prefix? }): Promise<PortalResult>
```

`src/portal/requests.ts`. Each one answers `{ok:true}` or `{ok:false, status}` and **never throws**
— not on a 4xx or 5xx, and not on a dead connection either (`status: 0`, "no answer at all"). A
caller renders a text from the status and never needs the response body, so no server string can
reach the screen. The base URL comes from the package client (`AdminClient`, so
`NEXT_PUBLIC_API_URL` or the same-origin `/api` rewrite); `prefix` defaults to `/portal` and is
normalized to the backend's own rule (leading slash, no trailing one) by `src/portal/prefix.ts`.

- **`PortalSessionProvider` / `usePortalSession()`** (`src/portal/PortalSessionProvider.tsx`):
  reads `GET /api{prefix}/session` once on mount through `AdminClient.portal` (same-origin,
  `credentials: "include"`); exposes `status` (`"loading" | "authenticated" | "anonymous" | "error"`), `email`, `refresh()`, `logout()` (which goes through `logoutPortal`). Never throws — a
  network failure or an unexpected response shape lands on `"error"`, not a propagated exception.
  Takes an optional `prefix`.
- **`PortalLoginForm`** (`src/portal/PortalLoginForm.tsx`): one e-mail field, asking through
  `requestPortalLink`; `noValidate` on the `<form>` (the contract answers 200 for a malformed
  address too — a native constraint-validation block would contradict that in a real browser, not
  just in a test). Any 200 → the fixed confirmation text, regardless of input or body; **429 → a
  "too many tries" text**; anything else (a refused captcha, a 500, a dead connection) → one
  general error. It never shows "sent" on a failure, and never reads a response body to decide
  which text to show, so there is no path by which it could hint whether an address is known.
  Two slots a site fills: **`linkExtra`** (a `ReactNode` drawn above the submit button — where a
  site puts its captcha widget) and **`captchaToken`** (a getter read at SUBMIT time, since a
  widget hands out a fresh token after the form was drawn; its value is sent as `captcha_token`,
  and no getter means no such field at all). Disables the submit button while sending; focuses an
  `aria-live="polite"` status region once the submit settles.
- **`PortalVerify`** (`src/portal/PortalVerify.tsx`) — **the click comes first**: the page draws
  ONE button and posts **nothing** until it is clicked. Mail scanners and link previewers open the
  links they find and some of them run scripts; a page that posted on load spent the single-use
  token before the person ever saw it, and they landed on "expired" (this is the bug the click
  page fixes). `token` is a prop (works with any router), is stripped from the address bar via
  `history.replaceState` **before** the post goes out, and is never rendered. One post per mount: a
  `useRef` flag set before the async call starts covers both a double tap on a slow connection
  (three clicks in one tick reach the network once — `disabled` alone does not, React has not
  re-rendered the button yet) and React strict mode's double-invoked render/effects. A link opened
  with no `token` in the query shows the invalid screen and asks the server nothing. The outcome is
  decided on the STATUS alone: `200` → `onSuccess()`, `410` → "expired", `400` → "invalid",
  anything else → a general failure — and every failure screen carries the new-link form
  (`PortalLoginForm`, with `linkExtra`/`captchaToken`/`prefix` passed straight through).
- **`PortalShell`** (`src/portal/PortalShell.tsx`): header with an `appName` slot, a
  `scopeSwitcher` slot (unused today — reserved for a scope picker for a visitor who belongs to
  several scopes), the signed-in address and a logout button; a `main` slot for `children`. Renders
  `children` only once `usePortalSession()` is `"authenticated"`; calls `onUnauthenticated()` once
  status settles on `"anonymous"` or `"error"` — not while still `"loading"`, so a page never
  flashes a redirect before the session check even returns.
- **`createPortalProxy`** (`src/portal/proxy.ts`): a Next middleware helper gating configured
  path prefixes on the **presence** of the portal cookie only — it cannot verify the session is
  still valid (expired, revoked), only the page can (`PortalShell`'s own `onUnauthenticated`
  does). On a missing cookie, redirects to a configurable login path with a `redirect` query
  param built by `isSafePortalRedirectTarget`: same-origin absolute paths only, by the same rule as
  the internal login's `?redirect=` (`safeRedirect`, `lib/safe-redirect.ts`: no protocol-relative
  `//evil.test`, absolute `https://evil.test`, backslash-trick `/\evil` or control character), applied
  after a bounded repeated-decode pass so the encoded variants of those are refused as well.
- **Messages** (`src/messages/portal.ts`): `portalDefaults` (English) and `portalMessagesNl` (a
  full Dutch bag, same keys and the same placeholder arity per key — a parity test compares both,
  not just key presence, since a translation can drop a `{email}`-style substitution while
  keeping the key). Wired into `AdminMessages`/`ArcanumMessagesProvider` as the `portal` group,
  the same override mechanism every other group uses.
- **API surface**: `AdminClient.portal` (`src/client.ts`) — `login`, `verify`, `logout`,
  `session`, each taking an optional `{prefix}`, against `/api{prefix}/*`, with the same
  `requestJson`/`request` plumbing (never throws on a non-2xx) every other `AdminClient` namespace
  uses. The three helpers above are what a site calls; this is the layer under them. Wire types
  (`src/portal/types.ts`) are hand-written against the wire contract in `docs/17-portal.md` rather
  than generated — the generation pipeline (`docs/11-ts-contract.md`) does not cover the `portal`
  Go module, so there is no generated type to import (the same situation `client.ts`'s own CMS
  types are already in).
- **Guard coverage**: the admin literal guard's scope (`scripts/admin-literals/scope.mjs`)
  extends to `src/portal` — every portal string renders through `AdminMessages`, the one
  allowlisted exception being `PortalSessionProvider`'s own developer-only `useX must be used within a YProvider` error (no user ever sees it, same convention as `useAuth`'s).
  `src/portal/styling-rules.test.ts` adds the two rules the kit is drawn under: **Tailwind only**
  (no inline `style={...}`, no imported stylesheet — a site drops this kit into its OWN Tailwind
  theme, which an inline style cannot reach) and **shadcn first** (every visible control from
  `../ui/*`, never a raw `<button>`/`<input>`/`<label>`). Scoped to `src/portal`, since the admin
  layer legitimately needs dynamic inline styles for values no class can name.
  `src/messages/portal.test.ts` additionally refuses any text that names an account kind
  ("internal"/"external"/"portal"): a visitor is never shown which kind of account they have.
- **Dependency-free contract mock** (`scripts/portal-mock-server.mjs`): a Node `http`-only
  server implementing the four routes for walking the kit end to end before a real backend is in
  front of it — login always 200 (prints the new token to stdout so a walk can read it without a
  mailbox) or 429 over an env-gated per-address limit, verify single-use (410 `link_expired` for a
  used or expired token, 400 `link_invalid` for an unknown one), session, logout. `GET /__walk/state` reports what it has been asked, which is how the walk below proves a call did NOT
  happen.
- **The walk** (`frontend/smoke/scripts/portal-walk.mjs`, `npm run portal-walk`): the kit driven in
  a real browser at 1280 px and 390 px — ask for a link, open the link page (the mock must have
  seen NO verify call), click, land in the shell, reload, log out, open the same link again and get
  the expired screen with the new-link form. It starts the mock and `next dev --webpack` itself,
  photographs every step, and runs only when `CHROMIUM_BIN` or `FIREFOX_BIN` names a browser — it
  never downloads one. Two things it pins about the environment: `next dev` blocks cross-origin
  access to its own dev resources, so over `127.0.0.1` the dev client never boots and the page is
  served but never hydrated (hence `localhost`, and a wait for React to own the DOM before every
  interaction); and `next dev --webpack` does not emit a dependency's non-JS runtime asset the way
  `next build` does, so the root layout's sanitizer 500s on a missing jsdom stylesheet until the
  walk puts it where the compiled code looks.

### Plugging the kit into `LoginOptions`

`LoginOptions` (the one login with an identifier step, then a password or an e-mailed link) takes a
`requestLink` seam. The shapes already fit — one line, no adapter:

```tsx
<LoginOptions requestLink={(email) => requestPortalLink(email)} />
```

`readLinkAnswer` treats a resolved value with no numeric `status` as sent, and any non-2xx `status`
as a refusal: `{ok:true}` shows the "check your mail" step, `{ok:false, status:429}` and every other
refusal show its own failure text, never "sent". A site with a captcha passes the widget's token
(`requestPortalLink(email, { captchaToken: widget.current })`) and draws the widget in
`LoginOptions`' own `linkExtra` slot — the same slot name and shape `PortalLoginForm` already has,
to be added to `LoginOptions` when that branch merges. The link-only `PortalLoginForm` stays for
sites whose portal audience has no password way at all.

### UI element → component table

| UI element | Component | Primitives used |
|---|---|---|
| E-mail field + label | `PortalLoginForm` | `ui/input`, `ui/label` |
| Submit button (disables while sending) | `PortalLoginForm` | `ui/button` |
| Captcha widget slot (`linkExtra`), above the button | `PortalLoginForm` | — (the site's own node) |
| Confirmation / too-many-tries / general-error status region | `PortalLoginForm` | plain `<div role="status" aria-live="polite">` |
| The one "Log in" button, and nothing else before the click | `PortalVerify` | `ui/button` |
| Expired / invalid / failed status | `PortalVerify` | plain `<div role="status">` |
| "Request a new link" heading + the form under it | `PortalVerify` | plain `<h2>` + `PortalLoginForm` |
| Shell header (app name, scope switcher, address, logout) | `PortalShell` | `ui/button` |
| Session state machine | `PortalSessionProvider` / `usePortalSession` | — (no UI) |
| Anonymous-visitor redirect (middleware) | `createPortalProxy` | — (no UI) |

No new `src/ui` primitive was needed — `button`, `input` and `label` already covered every
portal surface.

## Exit criteria (re-verified at close-out)

| Criterion | Where proven |
|---|---|
| `npm test` green (package) | `arcanum/frontend` — 13 files, 121 tests |
| `npm test` green (smoke app's own scaffolds) | `arcanum/frontend/smoke` — 3 files, 24 tests |
| `tsc --noEmit` clean (package + smoke app) | both, no errors |
| `npm run lint` clean | package: 2 pre-existing warnings, 0 errors (unchanged since S3) |
| TS emission deterministic | `TestTSEmissionIsDeterministic` (two generations, byte-identical) |
| G-23 parity (Go accessors vs. TS accessors) | `views-accessors.test.ts` against the shared `arcanum/core/views/fixtures.go` corpus |
| Standalone server boots against a real Go backend | `frontend/smoke/scripts/boot-check.mjs`, reproduced fresh (no leftover process) |
| Admin shell + one CRUD resource render for an authenticated session | boot-check.mjs: sidebar lists `demo_task`, Kanban columns render |
| One CMS page renders against the demo Go app | boot-check.mjs: the seeded `home` page's gallery section body |
| One-React-instance assertion (un-flagged/Turbopack build) | boot-check.mjs: configured `"nl-NL"` present, default `"en-US"` absent |
| Anonymous `/admin` request redirected | boot-check.mjs |
| Container build recipe written (not run — no Docker daemon in this sandbox) | `frontend/smoke/Dockerfile`, `frontend/starter/Dockerfile`; `docs/migration/preflight/FRONTEND-CONTAINER.md` (the P0 gate precedent) |
| Go side unaffected | `go build ./... && go vet ./... && go test ./... && gofmt -l .` — clean |

**This closes P10.**
