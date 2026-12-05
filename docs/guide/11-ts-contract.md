# 11 — TS-emitter output contract

**Status: implemented (P10 S1).** Originally the last open item of P2 (`docs/migration/01-MASTER-PLAN.md`
P2, G-23, `docs/migration/00-DECISIONS.md` #12), written so that **P10 could build the TS emitter and
`views-accessors.ts` without making a single new design decision** — every type shape, file path,
and CLI flag below was fixed in advance. P10 S1 implemented it and, per this chapter's own
ground-rule-5 clause, corrected a small number of implementation bugs the spec did not anticipate —
each one is called out inline, below, at the point it applies, rather than silently patched over.
The corrections (S1, `docs/migration/00-DECISIONS.md`):

- **`admin`'s pre-P10 wire shapes didn't match §8.** `ListRequest`/non-generic `ListResponse{Items []map[string]any}` (untyped `Filter []any`) existed instead of `ListParams`/`ListResponse[T any]`; `ValidationErrorResponse`/`ActionInvokeRequest`/`ActionInvokeResponse` did not exist at
  all, and `handleAction` answered with an inline `map[string]any` literal. Reconciled by renaming/
  generalizing in place (`admin/types.go`, new, mirroring `auth/types.go`'s own convention) —
  wire-compatible (same JSON keys/tags throughout), not a behavior change. `ValidationErrorResponse`
  is declared but not yet wired into `write.go`'s failure paths (see `admin/types.go`'s own doc
  comment) — write.go has no per-field-attributable validation logic in any form today, and
  building one is a real admin-layer feature, not a TS-emitter concern; flagged, not solved (ground
  rule 7).
- **`-src` targets one file per package, not a whole package directory**, contrary to §3's own CLI
  examples — see docs/08-codegen.md's own correction note for why (non-wire internal types like
  `views.Set`/`auth.Auth`/`admin.Module` would otherwise be emitted as bogus TS interfaces).
- **`views/fixtures.go` and its Go-side accessor test didn't exist** — §11 assumed a P4 deliverable
  that P4 never actually built. P10 S1 built both, retroactively finishing that P4 gap rather than
  inventing new scope (ground rule 5).
- **`FormItem.WriteOnly`** (decision #68a, added to `views/types.go` after this chapter was
  originally written) is a real field struct mode reads and emits (`write_only?: boolean` /
  `write_only: z.boolean().optional()`) — this chapter's own §7 worked example predates it and is
  corrected below.
- **`FieldType`'s 13-member union does not include `"url"`.** `cms.FieldKindURL = "url"` (P9,
  `cms/sanitize.go`) is exactly the same kind of out-of-band value `"widget"` already is (§4's own
  caveat) — a section type's `Data` field can legitimately hold it, but it is not a member of the
  closed vocabulary this chapter's own named-enum rule emits. A CMS-specific consumer (P10 S3's
  SectionSidebar) must type its own `FormItem.type` locally as `FieldType | "url"` (or narrow with a
  runtime check) rather than this chapter's generated, framework-wide `FieldType` widening to
  include it — the same treatment `"widget"` already gets, stated explicitly here so a future reader
  does not have to rediscover it.
  The `"link"` kind (`cms.FieldKindLink`) is the same case: a section field can hold it, it is not in
  the generated union, and the admin form renders it as a plain text input.

Decision #12: *"generated from the Go types by `arcanum-gen` (a TS emitter alongside the registry
emitter). The hand-maintained 250-line TS mirror and the swagger-erased polymorphic Views both
disappear. Framework wire contracts stop routing through OpenAPI entirely; app routes keep
swag→orval app-side."* G-23 (`docs/migration/05-GRILL-FINDINGS.md` #23): the output contract
replaces only the *type* half of orakel's `frontend/src/config/resources.ts` — the other half is 14
runtime accessor functions at 30 call sites, which stay hand-written with a Go↔TS parity fixture
test.

**Scope boundary**: this chapter covers only *framework*-owned wire surface — views config, model
shapes for registry-registered models, and the framework's own auth/admin/resources
request-response envelopes. App-specific routes and app-specific request/response DTOs (orakel's
`/api/tickets`, `/api/mollie/*`, etc.) are unaffected: they keep the existing
swagger → `orval` → `src/generated/{api,schemas,zod}` pipeline, unchanged, per decision #12's own
last sentence.

Source material for everything below: `backend/resources/types.go` (the future `arcanum/core/views`,
not yet ported — P4), `frontend/src/config/resources.ts` (the hand mirror being replaced),
`backend/models/user.go` + `backend/routes/resources/crud.go` (the future framework request/
response envelopes — P3/P7) in `/home/user/orakel-theater`; `docs/04-models-and-tags.md`,
`docs/05-registry.md`, `docs/06-orm.md` (serialization rules) in this repo.

## 1. Two generation surfaces, one tool

`cmd/arcanum-gen` grows two new modes (`-mode=struct`, `-mode=fixtures`) alongside the existing
default (`-mode=models`, today's only behavior). All three read Go source with `go/ast` or, for
`fixtures`, by importing and running real code — see §6. Nothing here changes the *existing*
`-mode=models` behavior (`registry_gen.go` generation, P2) beyond adding one optional flag.

| Mode | Reads | Emits | Runs |
|---|---|---|---|
| `models` (default, extended) | an app's `[]registry.Registration` (existing, P2) | `registry_gen.go` (existing) **+** `<ts-out>.ts`/`.zod.ts` (new, §4) | once per app, and once for arcanum's own framework-owned base models (§7) |
| `struct` (new) | every exported struct/interface type in one or more Go packages, no registration list | one `.ts`/`.zod.ts` pair (§5, §7) | once, inside the arcanum repo, for `arcanum/core/views` + `arcanum/core/workflows` + the framework request/response packages |
| `fixtures` (new) | an exported `map[string]views.ResourceConfig` var, executed for real (not AST-parsed) | one `.json` file per map entry (§8) | once, inside the arcanum repo |

`struct` and `fixtures` output is **generated once, inside this repo, and committed** into
`arcanum/frontend` — it is framework-owned and does not vary per consuming app. `models` mode's
`-ts-out` output is generated **per app** (and once, inside this repo, for the framework's own base
models) — exactly mirroring how `registry_gen.go` itself already works.

## 2. File layout

```
arcanum/                                        (this repo)
  frontend/
    src/
      generated/
        views.ts        views.zod.ts            struct-mode: View union, FormItem, ResourceConfig,
                                                  ListFilter, SelectOption, SearchField, ActionConfig,
                                                  ActionCountPrompt, ActionInputPrompt, WorkflowConfig family (§5, §7)
        api.ts           api.zod.ts              struct-mode: LoginRequest/Response, ListParams,
                                                  ListResponse<T>, action-invoke req/resp,
                                                  ValidationErrorResponse, ErrorResponse (§7)
        models.ts         models.zod.ts          models-mode: framework base models — User, Role,
                                                  Session, File (P3) (§4, §7)
      views-accessors.ts                          HAND-WRITTEN. The 14 runtime accessors. Never
                                                    generated, never overwritten by arcanum-gen (§9)
      views-accessors.test.ts                      Go↔TS parity test, reads the shared fixture corpus
  views/
    fixtures.go                                   HAND-WRITTEN. `var Fixtures = map[string]ResourceConfig{...}`
                                                    — the source `fixtures`-mode executes (§6, §8)
  testdata/
    resource-config-fixtures/
      *.json                                      fixtures-mode output — one file per Fixtures key,
                                                    consumed by BOTH test suites below (§8)

<consuming app>/                                  (e.g. website/, or orakel post-P13)
  models/
    models.go                                      the app's own model structs + []registry.Registration
    registry_gen.go                                 models-mode Go output (existing, P2)
  frontend/
    src/
      generated/
        models.ts         models.zod.ts            models-mode: this app's OWN registered models
```

An app's `frontend/src/generated/models.ts` covers only its own models (e.g. cuetone's `Order`,
`License`). It imports nothing from arcanum's `frontend/package/src/generated/*` — a relation from an app
model to a framework model (e.g. an app's `Photo.UploadedBy *User`) is out of scope until a phase
actually needs it (none does before P13); when one does, that phase adds a cross-package import
rule to `-mode=models`, the same way P6's module system will need one for module-to-module
relations. Not solved here — flagged, per ground rule 7.

## 3. CLI surface

```sh
# models mode (existing behavior + one new flag)
arcanum gen -dir ./core/models -out ./core/models/registry_gen.go -var Models \
            -ts-out ./frontend/package/src/generated/models.ts
# writes registry_gen.go (as today), models.ts, and models.zod.ts (basename with .ts -> .zod.ts)

# struct mode (new) — no registration list; every exported struct/interface in each -src FILE.
# -src names a single .go FILE, not a whole package directory (corrected from this section's
# original text — see docs/08-codegen.md's own note on why: views/workflows/auth/admin each
# declare real, non-wire internal types alongside their wire types, and struct mode's own rule
# would emit every one of them as a bogus TS interface if pointed at the whole directory instead).
arcanum gen -mode=struct -src ./core/views/types.go -src ./core/workflows/types.go \
            -out ./frontend/package/src/generated/views.ts
# writes views.ts and views.zod.ts

arcanum gen -mode=struct -src ./modules/auth/types.go -src ./modules/admin/types.go \
            -out ./frontend/package/src/generated/api.ts
# writes api.ts and api.zod.ts. modules/auth/types.go and modules/admin/types.go are the wire-contract-only files
# P3 (auth) and P10 S1 (admin, reconciling the pre-existing admin package — see this chapter's own
# top-of-file correction note) each maintain for exactly this purpose.

# fixtures mode (new) — executes real code, does not use go/ast
arcanum-gen -mode=fixtures -dir ./views -var Fixtures \
            -out ./testdata/resource-config-fixtures
# writes one <key>.json per entry in views.Fixtures
```

`justfile`'s `gen-ts` recipe runs all four invocations in one command — the canonical source for the
exact, currently-correct commands if this section and that recipe ever disagree.

`-ts-out` is optional on `models` mode (omit it and you get exactly today's P2 behavior — plain
`registry_gen.go`, no TS). `struct` and `fixtures` modes are new top-level modes, not flags on
`models` mode, because their reading strategy is fundamentally different (§6).

Every flag is explicit — no default paths, no hardcoded import lists — matching the "no hardcoded
paths" fix `docs/08-codegen.md` already applied to `models` mode (surface map Group 2).

## 4. `models` mode: model-shape types

For every `registry.ModelInfo` the AST reader already builds (unchanged from P2), `-ts-out` emits
one TS interface plus one zod schema, keyed by `ModelInfo.Name`. Field-level mapping is driven
entirely by `registry.FieldInfo` — the same struct `models` mode already has in hand for
`registry_gen.go` — and mirrors `orm/serialize.go`'s `MarshalMap` exactly, because that is the
function whose output this type must describe:

| `FieldInfo` shape | Wire behavior (`orm/serialize.go`) | TS | zod |
|---|---|---|---|
| `Visibility == HiddenAlways` | never serialized, either scope | **field dropped from the interface entirely** | dropped |
| `Visibility == HiddenPublic` | key present for `ScopeAdmin`, key **absent** for `ScopePublic` | `field?: <mapped>` | `.optional()` around the mapped schema |
| scalar `string`/`bool`/numeric, not `*`, not relation | always present | `field: string \| boolean \| number` | `z.string()`/`z.boolean()`/`z.number()` |
| scalar `time.Time` | RFC3339 string (`renderScalar`) | `field: string` | `z.string()` (not `z.iso.datetime()` — see note below) |
| `*T` scalar, **not** a relation (e.g. `*float64`, `*time.Time`) | key always present; JSON `null` when the pointer is nil (`renderScalar`) | `field: T \| null` | `.nullable()` |
| `*T` relation (many-to-one, `IsRelation && !slice`) | key present only when loaded **and** non-nil; nil/unloaded relation is **omitted**, never `null` (`marshalRelation`'s `Ptr` case) | `field?: <related model's interface>` | `.optional()` |
| `[]T` (scalar slice **or** one-to-many relation) | key always present, value `[]` at minimum — **never** `null`, never omitted (docs/06 NULL-slice rule; `marshalRelation`'s `Slice` case always returns `ok=true`, even over an unloaded/nil relation) | `field: T[]` (never `\| null`, never optional unless also `HiddenPublic`) | `z.array(...)`, required |
| `IsComputed` or `IsStoredComputed` | same mapping as the field's own type; populated on read, never accepted on write (`UnmarshalInto` skips both) | same as above, plus a `// computed, read-only` comment | same schema |

Two axes compose independently and without double-wrapping: a `HiddenPublic` relation is
`field?: T` for one reason already covered by the relation rule, not `field??: T` — optionality
from either cause collapses to the same TS `?:`/zod `.optional()`, since TS cannot distinguish *why*
a key is absent and does not need to.

**Named-enum rule**: a field whose static Go type is a defined `type X string` accompanied by a
`const` block enumerating `X`'s values (in the same package) maps to a TS string-literal union
(`"a" | "b" | "c"`) and `z.enum([...])`, instead of plain `string`/`z.string()`. `FormItem.Kind` and
`ActionConfig.Identifier` are still plain Go `string` and emit as `string`/`z.string()`.
`FormItem.Type` is the one field this rule now actually fires on (P4, decision #76): it is
`views.FieldType`, a defined `type FieldType string` with a 15-member `const` block (the field-type
vocabulary — `"string"`, `"text"`, `"html"`, `"number"`, `"float"`, `"date"`, `"datetime"`,
`"select"`, `"boolean"`, `"list"`, `"reference"`, `"image"`, `"icon"`, `"color"`, `"html_preview"`), closing surface map Group 4's
"field-type vocabulary should become named constants" item as anticipated when this rule was first
written. One caveat the emitter must honour: `FormItem.Type` is reused for a `"widget"`-kind item's
registered widget name, which is *not* a member of the vocabulary — `FieldType` is a defined string
type, not a closed enum, precisely so a widget name is still a legal value in Go. The generated union
is therefore not exhaustive over every value `type` can actually hold at runtime; `struct` mode emits
the 13-member union as specified by this rule regardless (it reads the `const` block, not runtime
data), and a `"widget"` item's `type` value simply won't be one of the union's members — the same way
`ActionConfig.Identifier` or any other open string field already isn't checked. P10 should not treat
this as a bug to route around with a wider type; it is the accepted shape of an intentionally
overloaded field.

**Why `time.Time` doesn't get `z.iso.datetime()`**: Go's `RFC3339` formatting only includes
fractional seconds when they're non-zero, and zod v4's ISO datetime validator defaults to requiring
exact fractional-second precision (`precision: null` loosens it, but still enforces the `T`/`Z`
grammar strictly). Matching would need per-field configuration for no real benefit — every consumer
already parses these with `new Date(value)` (`lib/date.ts`, hand-ported per surface map Group 8), so
the schema validates *shape* (`z.string()`) and leaves temporal parsing where it already lives.

**`ID`/`CreatedAt`/`UpdatedAt`** are not special-cased beyond their own type mapping (`number`/
`string`) — they are ordinary always-present fields in the read-shape this contract describes.
Excluding them (and computed/relation fields) from a *write* request body is a forms/admin-layer
concern, not a second generated type — see §10.

Worked example, against `examples/demo/models.Photo` (already committed, P2's demo app):

```go
type Photo struct {
    ID       uint   `db:"primaryKey"`
    AssetID  uint   `db:"index"`
    Asset    *Asset `db:"foreignKey:AssetID;owns"`
    Caption  string
    AlbumID  *uint  `db:"index"`
    Album    *Album `db:"foreignKey:AlbumID;onDelete:setnull"`
    Tags     []PhotoTag `db:"foreignKey:PhotoID"`
    CreatedAt time.Time
    UpdatedAt time.Time
}
```

```ts
// frontend/src/generated/models.ts
export interface Photo {
  id: number;
  asset_id: number;
  asset?: Asset;             // *T relation — omitted unless loaded & non-nil
  caption: string;
  album_id: number | null;   // *uint scalar, not a relation — null, never omitted
  album?: Album;              // *T relation, onDelete:setnull — omitted unless loaded & non-nil
  tags: PhotoTag[];           // []T relation — always an array, never omitted/null
  created_at: string;
  updated_at: string;
}
```

```ts
// frontend/src/generated/models.zod.ts
export const PhotoSchema = z.object({
  id: z.number(),
  asset_id: z.number(),
  asset: AssetSchema.optional(),
  caption: z.string(),
  album_id: z.number().nullable(),
  album: AlbumSchema.optional(),
  tags: z.array(PhotoTagSchema),
  created_at: z.string(),
  updated_at: z.string(),
});
```

And `demo_voucher`'s `Code string \`db:"unique;index" hidden:"true"\`` confirms the first table row:
`Voucher`'s generated interface has no `code` key at all, in either scope.

## 5. `struct` mode: reading rule

`struct` mode has no registration list — it walks every exported top-level `struct`/`interface`
declaration in each `-src` package and emits one TS/zod pair per type, in one combined output file
per `-out`. Two field-level differences from `models` mode, because `struct`-mode targets are plain
Go structs with real `encoding/json` tags, not registry-driven models (which carry no `json` tags at
all, per docs/04):

- **Naming and optionality come from the literal `json:"..."` tag**, standard `encoding/json`
  semantics: `json:"-"` drops the field entirely (used for policy fields — see §7's `ResourceConfig`
  note); `json:"name,omitempty"` uses `name` and marks the field optional (`?:` / `.optional()`); a
  field with no tag falls back to its Go name, snake_cased (matching `FieldInfo.JSONName`'s
  convention, for consistency, though every `struct`-mode target in scope today tags every field
  explicitly).
- **Discriminated unions**: a Go `interface` with exactly one method, a no-argument method
  returning `string`, whose implementing structs each define that method as a single
  `return "<literal>"` statement, maps to a TS discriminated union keyed on a `type` field — one
  union member per implementing struct, `type`'s literal value taken from the method body. This is
  a mechanical, general rule (not hardcoded to `View`): `arcanum/core/views.View` / `ViewType()` is its
  only instance today, but a future second polymorphic interface following the same convention
  picks up the same treatment for free.

`filter.Filter`/`filter.Condition`/`filter.Or`/`filter.And` (from `orm/filter`) are **never**
emitted by either mode — they are the hand-ported `Filter` type in `arcanum/frontend/package/src/lib/ filter.ts` (surface map Group 8: "a faithful TS port of `orm/filter`", already planned as
hand-owned, zero-import code). Any `struct`-mode field whose Go type resolves to one of those four
imports `Filter` from `lib/filter.ts` in the TS output; the paired zod schema falls back to
`z.any()` at that one leaf (shape validation for filter values is `lib/filter.ts`'s own job, not
zod's — no recursive zod schema is invented for a type this contract does not own).

## 6. `fixtures` mode: reading rule (the one exception to "pure `go/ast`")

`models` and `struct` modes are pure `go/ast`, matching the existing P2 constraint ("works even when
a previously generated file is missing or broken" — docs/08). `fixtures` mode does **not** carry
that constraint, because its source (`views.Fixtures`) has no generated-file dependency to bootstrap
around — `arcanum/core/views` is hand-written, always compilable. `fixtures` mode therefore *imports and
runs* the `-dir` package for real: it resolves the `-var` map (`map[string]views.ResourceConfig`),
and for each entry calls the real `json.Marshal(cfg)` — exercising `ResourceConfig`'s and each
`View`'s actual `MarshalJSON` (the discriminator-emitting one, once P4 lands it), not a
re-implementation — and writes the bytes to `<out-dir>/<key>.json`. This guarantees the fixture
corpus is always byte-real output of the production marshaling code, never hand-typed JSON that
could drift from it.

## 7. Views-config type surface (framework-level, `struct` mode)

Mirrors the future `arcanum/core/views` package (P4; today `backend/resources/types.go` in
`orakel-theater`, ground rule 3's "copy before rewrite" plus the deletions/additions surface map
Group 4 and master plan P4 require). Full type list, TS + zod:

```go
type SelectOption struct {
    Value       string `json:"value"`
    Label       string `json:"label"`
    Color       string `json:"color"`
    Description string `json:"description,omitempty"`
}

type SearchField struct {
    Field string `json:"field"`
    Label string `json:"label"`
}

type ActionCountPrompt struct {
    Label    string `json:"label"`
    MaxField string `json:"max_field"`
}

type ActionInputPrompt struct {
    Field     string `json:"field"`
    Label     string `json:"label"`
    Secret    bool   `json:"secret,omitempty"`
    MinLength int    `json:"min_length,omitempty"`
    MaxLength int    `json:"max_length,omitempty"`
}

type ActionConfig struct {
    Identifier  string             `json:"identifier"`
    Label       string             `json:"label"`
    Confirm     string             `json:"confirm,omitempty"`
    EnabledWhen *filter.Filter     `json:"enabled_when,omitempty"`
    CountPrompt *ActionCountPrompt `json:"count_prompt,omitempty"`
    InputPrompt *ActionInputPrompt `json:"input_prompt,omitempty"` // not with CountPrompt
}

type FieldType string // named enum, 13-member const block — see §4's named-enum rule

type FormItem struct {
    Kind              string         `json:"kind"` // plain string — see §4's named-enum rule
    Name              string         `json:"name,omitempty"`
    Label             string         `json:"label,omitempty"`
    Type              FieldType      `json:"type,omitempty"`
    Required          bool           `json:"required,omitempty"`
    ReadOnly          bool           `json:"read_only,omitempty"`
    WriteOnly         bool           `json:"write_only,omitempty"` // decision #68a, added after this block was first written
    Hidden            bool           `json:"hidden,omitempty"`
    HiddenWhen        *filter.Filter `json:"hidden_when,omitempty"`
    ColSpan           int            `json:"col_span,omitempty"`
    Options           []SelectOption `json:"options,omitempty"`
    Default           any            `json:"default,omitempty"`
    ReferenceResource string         `json:"reference_resource,omitempty"`
    ReferenceField    string         `json:"reference_field,omitempty"`
    AspectRatio       string         `json:"aspect_ratio,omitempty"`
    Title             string         `json:"title,omitempty"`
    Fields            []FormItem     `json:"fields,omitempty"`
    ListItems         []string       `json:"list_items,omitempty"`
    QuickAddField     string         `json:"quick_add_field,omitempty"`
}
```

```ts
export interface SelectOption {
  value: string; label: string; color: string; description?: string;
}
export interface SearchField { field: string; label: string }
export interface ActionCountPrompt { label: string; max_field: string }
export interface ActionInputPrompt {
  field: string; label: string; secret?: boolean; min_length?: number; max_length?: number;
}
export interface ActionConfig {
  identifier: string; label: string; confirm?: string;
  enabled_when?: Filter; count_prompt?: ActionCountPrompt; input_prompt?: ActionInputPrompt;
}
export type FieldType =
  | "string" | "text" | "html" | "number" | "float" | "date" | "datetime"
  | "select" | "boolean" | "list" | "reference" | "image" | "icon" | "color" | "html_preview";
export interface FormItem {
  kind: string; name?: string; label?: string; type?: FieldType;
  required?: boolean; read_only?: boolean; write_only?: boolean;
  hidden?: boolean; hidden_when?: Filter;
  col_span?: number; options?: SelectOption[]; default?: unknown;
  reference_resource?: string; reference_field?: string; aspect_ratio?: string;
  title?: string; fields?: FormItem[]; list_items?: string[]; quick_add_field?: string;
}
```

(`write_only` was added to `views.FormItem` by decision #68a, after this chapter's Go source block
above and its own worked example were first written — struct mode reads the real, current
`views/types.go`, not this illustrative snippet, so the emitted output always carries it; the Go
block and TS block above are both corrected to match, per ground rule 5.)

Note `type?: FieldType` is not exhaustive over every runtime value the field can hold — a
`"widget"`-kind item stores its (app-defined, unenumerated) widget name there too. See §4's caveat.

`FormItem` stays a **single flat interface**, not the four-way discriminated union
(`FieldConfig | GroupConfig | DividerConfig | WidgetConfig`) the current hand-written mirror uses —
that split is exactly the kind of ergonomic narrowing that belongs in the hand-written
`views-accessors.ts` layer (a `isFieldItem(item): item is FormItem & {kind: "field"}` type guard, if
P10 wants one), not the generator: the Go `FormItem` is one struct, and `struct` mode's discriminated
-union rule (§5) only fires for a real Go `interface`, which `FormItem` is not.

The polymorphic `View` union — the master plan's explicit callout:

```go
type View interface{ ViewType() string }

type FormView struct{ Fields []FormItem `json:"fields"` }
func (FormView) ViewType() string { return "form" }

type ListView struct {
    Columns      []string      `json:"columns"`
    SortBy       []string      `json:"sort_by,omitempty"`
    Filters      []ListFilter  `json:"filters,omitempty"`
    ReorderField string        `json:"reorder_field,omitempty"`
    SearchFields []SearchField `json:"search_fields,omitempty"`
    PageSize     int           `json:"page_size,omitempty"`
}
func (ListView) ViewType() string { return "list" }

type KanbanView struct {
    GroupBy      string        `json:"group_by,omitempty"`
    CardImage    string        `json:"card_image,omitempty"`
    CardTitle    string        `json:"card_title,omitempty"`
    CardSubtitle string        `json:"card_subtitle,omitempty"`
    FilterField  string        `json:"filter_field,omitempty"`
    SortBy       []string      `json:"sort_by,omitempty"`
    Filters      []ListFilter  `json:"filters,omitempty"`
    SearchFields []SearchField `json:"search_fields,omitempty"`
    PageSize     int           `json:"page_size,omitempty"`
}
func (KanbanView) ViewType() string { return "kanban" }

type ListFilter struct {
    Slug   string        `json:"slug"`
    Label  string        `json:"label"`
    Filter filter.Filter `json:"filter"`
}
```

```ts
export interface ListFilter { slug: string; label: string; filter: Filter }
export interface FormView { type: "form"; fields: FormItem[] }
export interface ListView {
  type: "list"; columns: string[]; sort_by?: string[]; filters?: ListFilter[];
  reorder_field?: string; search_fields?: SearchField[]; page_size?: number;
}
export interface KanbanView {
  type: "kanban"; group_by?: string; card_image?: string; card_title?: string;
  card_subtitle?: string; filter_field?: string; sort_by?: string[];
  filters?: ListFilter[]; search_fields?: SearchField[]; page_size?: number;
}
export type View = FormView | ListView | KanbanView;
```

```ts
// views.zod.ts
export const FormViewSchema = z.object({ type: z.literal("form"), fields: z.array(FormItemSchema) });
export const ListViewSchema = z.object({
  type: z.literal("list"), columns: z.array(z.string()), sort_by: z.array(z.string()).optional(),
  filters: z.array(ListFilterSchema).optional(), reorder_field: z.string().optional(),
  search_fields: z.array(SearchFieldSchema).optional(), page_size: z.number().optional(),
});
export const KanbanViewSchema = z.object({
  type: z.literal("kanban"), group_by: z.string().optional(), card_image: z.string().optional(),
  card_title: z.string().optional(), card_subtitle: z.string().optional(),
  filter_field: z.string().optional(), sort_by: z.array(z.string()).optional(),
  filters: z.array(ListFilterSchema).optional(), search_fields: z.array(SearchFieldSchema).optional(),
  page_size: z.number().optional(),
});
export const ViewSchema = z.discriminatedUnion("type", [FormViewSchema, ListViewSchema, KanbanViewSchema]);
```

`ResourceConfig` carries the master plan P4 deltas already decided (surface map Group 4): the three
dead fields (`Widget`, `APIPath`, `Children`) are **deleted**, not ported; `RecordLabel` and
`ArchiveField` are **added**; `PublicRead` and `FilterableFields` are server-side policy that must
**not** reach the client payload (Group 4: "split presentation from policy") — P4's `ResourceConfig`
tags them `json:"-"`, the same way a model's `hidden:"true"` field never reaches the wire, so §5's
`json:"-"` rule drops them from the generated TS type automatically, no special-casing needed:

```go
type ResourceConfig struct {
    Identifier          string                    `json:"identifier"`
    DisplayName         string                    `json:"display_name"`
    DisplayNameSingular string                    `json:"display_name_singular"`
    IsMainModel         bool                      `json:"is_main_model"`
    Icon                string                    `json:"icon,omitempty"`
    RecordLabel         string                    `json:"record_label,omitempty"`
    ArchiveField        string                    `json:"archive_field,omitempty"`
    Views               []View                    `json:"views"`
    DisableCreate       bool                      `json:"disable_create,omitempty"`
    DisableEdit         bool                      `json:"disable_edit,omitempty"`
    DisableDelete       bool                      `json:"disable_delete,omitempty"`
    Workflow            *workflows.WorkflowConfig `json:"workflow,omitempty"`
    Actions             []ActionConfig            `json:"actions,omitempty"`
    PublicRead          bool                      `json:"-"` // policy — never reaches the client
    FilterableFields    []string                  `json:"-"` // policy — never reaches the client
}
```

```ts
export interface ResourceConfig {
  identifier: string; display_name: string; display_name_singular: string;
  is_main_model: boolean; icon?: string; record_label?: string; archive_field?: string;
  views: View[]; disable_create?: boolean; disable_edit?: boolean; disable_delete?: boolean;
  workflow?: WorkflowConfig; actions?: ActionConfig[];
  // public_read / filterable_fields intentionally absent — server-side policy, never on the wire
}
```

`WorkflowConfig`/`StateConfig`/`TransitionConfig` are read straight from `arcanum/core/workflows` (P1,
already landed, `workflows/types.go`) — a second `-src` on the same `struct`-mode invocation, no new
rule needed; its JSON tags already match the hand-mirror in `frontend/src/config/resources.ts`
exactly.

## 8. Framework request/response types (`struct` mode, `api.ts`)

Fixed JSON shapes, ported near-verbatim from orakel's proven ones (`models/user.go`,
`routes/resources/crud.go`) per ground rule 3. The Go package path is whichever P3 (auth) / P7
(admin) land these in — see §3's `-src` note; the shape below does not change based on that choice.

**Landed in P3** (`arcanum/modules/auth/types.go`, so `-src ./auth`): `LoginRequest`, `RegisterRequest`,
`LoginResponse` — with two reconciliations the emitter must honour, both recorded as decision #63:

- `LoginResponse.User` is declared `auth.SerializedUser` (a `map[string]any` produced by
  `orm.Session.MarshalMap`), **not** `models.User`. It has to be: field visibility lives in
  `hidden:` tags that only the registry-driven serializer reads, so a handler marshaling a
  `models.User` through `encoding/json` would emit the bcrypt password hash. The wire shape is
  unchanged — `struct` mode emits `user: User` for a field of that named type, exactly as the
  block below shows.
- `StatusResponse{Status string}` joins the list: it is the body of `POST /auth/logout` and of a
  registration that must not reveal whether the address was already taken (`{"status":"ok"}`), a
  shape orakel returned as an untyped `map[string]string`. TS: `export interface StatusResponse { status: string }`.

```go
type LoginRequest struct { Username string `json:"username"`; Password string `json:"password"` }
type RegisterRequest struct {
    Name string `json:"name"`; Email string `json:"email"`; Password string `json:"password"`
}
type LoginResponse struct { Status string `json:"status"`; User User `json:"user"`; CanUseAdmin *bool `json:"can_use_admin,omitempty"` }

type ListParams struct {
    Limit  uint          `json:"limit"`
    Page   uint          `json:"page"`
    Filter filter.Filter `json:"filter"`
}
type ListResponse[T any] struct {
    Items []T  `json:"items"`
    Total int  `json:"total"`
    Page  uint `json:"page"`
}

type ActionInvokeRequest struct { Count *int `json:"count,omitempty"` } // only when CountPrompt is set
// An InputPrompt action posts {Field: value} instead: the key is config-chosen, so there is no struct for it.
type ActionInvokeResponse struct { Result any `json:"result,omitempty"` }
type ErrorResponse struct { Error string `json:"error"` }
type ValidationErrorResponse struct { Errors map[string]string `json:"errors"` }
```

```ts
import type { User } from "./models";
import type { Filter } from "../lib/filter";

export interface LoginRequest { username: string; password: string }
export interface RegisterRequest { name: string; email: string; password: string }
export interface LoginResponse { status: string; user: User; can_use_admin?: boolean } // can_use_admin: F16/A9, only with auth.grants

export interface ListParams { limit: number; page: number; filter: Filter }
export interface ListResponse<T> { items: T[]; total: number; page: number }

export interface ActionInvokeRequest { count?: number }
export interface ActionInvokeResponse { result?: unknown }
export interface ErrorResponse { error: string }
export interface ValidationErrorResponse { errors: Record<string, string> }
```

```ts
export const LoginRequestSchema = z.object({ username: z.string(), password: z.string() });
export const RegisterRequestSchema = z.object({
  name: z.string(), email: z.string(), password: z.string(),
});
export const LoginResponseSchema = z.object({ status: z.string(), user: UserSchema, can_use_admin: z.boolean().optional() });

export const ListParamsSchema = z.object({ limit: z.number(), page: z.number(), filter: z.any() });
export const listResponseSchema = <T extends z.ZodTypeAny>(item: T) =>
  z.object({ items: z.array(item), total: z.number(), page: z.number() });

export const ActionInvokeRequestSchema = z.object({ count: z.number().optional() });
export const ActionInvokeResponseSchema = z.object({ result: z.unknown().optional() });
export const ErrorResponseSchema = z.object({ error: z.string() });
export const ValidationErrorResponseSchema = z.object({ errors: z.record(z.string(), z.string()) });
```

`ListResponse[T any]` is a genuinely generic Go struct — the general rule: a Go generic struct maps
1:1 to a TS generic interface with matching type parameters, and its paired zod schema becomes a
**factory function** taking one zod-schema argument per Go type parameter (`listResponseSchema`
above), since zod v4 has no native generic-schema syntax.

**Explicitly not ported**: orakel's `SearchRequest`/`SearchResult`/`ToResponseInterface` — surface
map Group 6 marks them dead code ("~120 lines... Delete rather than port"); they have no place in
this contract.

`ListFilter.ID uint` — surface map Group 4 flagged it ("hand-numbered 0,1,2,3... reconsider") without
the master plan committing to a change. P4 resolved it: `ListFilter.Slug string` replaces the
hand-numbered `ID`, per `docs/migration/04-ACCEPTED-DEFAULTS.md` #8 and
`docs/migration/00-DECISIONS.md` #76. This file is corrected in the same commit (ground rule 5), not
silently drifted from — see the `slug: string` field in §7's `ListFilter` above.

## 9. Framework base models (`models` mode, once for arcanum itself)

`User`/`Session`/`Role`/`File` (P3) are ordinary registry-registered models — running `models` mode
against wherever P3 places them produces `arcanum/frontend/package/src/generated/models.ts` the exact same
way any app's own models produce their own `models.ts` (§4). No special-casing in the generator.
This chapter does not freeze P3's field list — that is P3's own decision — it only fixes the
*mechanism* (`models` mode, not `struct` mode) and the one shape that `api.ts` depends on:
`LoginResponse.user` is typed as whatever `models` mode emits for `User` (§8's `import type { User } from "./models"`).

## 10. The 14 runtime accessors: hand-written, never emitted

G-23's core fix. `views-accessors.ts` (`arcanum/frontend/package/src/views-accessors.ts`) is committed,
hand-written source — `arcanum-gen` never writes to it and never overwrites it. It imports its types
from `./generated/views` (§7) and implements the 14 functions orakel's
`frontend/src/config/resources.ts` proves are the complete accessor surface (14 exported functions,
30 call sites — the grill finding's own count):

| # | Function | Signature |
|---|---|---|
| 1 | `formView` | `(r: ResourceConfig) => FormView \| undefined` |
| 2 | `listView` | `(r: ResourceConfig) => ListView \| undefined` |
| 3 | `kanbanView` | `(r: ResourceConfig) => KanbanView \| undefined` |
| 4 | `indexView` | `(r: ResourceConfig) => ListView \| KanbanView \| undefined` |
| 5 | `isListView` | `(v: View \| undefined) => v is ListView` |
| 6 | `isKanbanView` | `(v: View \| undefined) => v is KanbanView` |
| 7 | `formFields` | `(r: ResourceConfig) => FormItem[]` |
| 8 | `indexSortBy` | `(r: ResourceConfig) => string[] \| undefined` |
| 9 | `indexFilters` | `(r: ResourceConfig) => ListFilter[] \| undefined` |
| 10 | `indexSearchFields` | `(r: ResourceConfig) => SearchField[] \| undefined` |
| 11 | `indexPageSize` | `(r: ResourceConfig) => number \| undefined` |
| 12 | `indexReorderField` | `(r: ResourceConfig) => string \| undefined` |
| 13 | `makeFieldsReadOnly` | `(items: FormItem[]) => FormItem[]` |
| 14 | `flattenFields` | `(config: ResourceConfig) => FormItem[]` |

These are **not** a 1:1 port of `arcanum/core/views`'s own Go accessors (`FormViewOf`…`MapFormFields`,
surface map Group 4 counts 10) — the two lists overlap but aren't identical: TS additionally needs
pure UI-composition helpers with no Go equivalent (`makeFieldsReadOnly`, `flattenFields`), while Go
has mutation helpers (`SetIndexPageSize`, `MapFormFields`) with no TS equivalent (config mutation is
server-side only). The parity fixture (§11) checks *behavioral* agreement on the accessors that
genuinely overlap, not exhaustive API-surface parity.

## 11. Go↔TS parity fixture corpus

`arcanum/core/views/fixtures.go` (hand-written, always compiled — not `_test.go`, so `fixtures` mode can
import it):

```go
package views

// Fixtures is the shared corpus arcanum-gen's fixtures mode (docs/11) marshals to
// testdata/resource-config-fixtures/<key>.json. Both the Go accessor test suite (P4,
// this package) and the TS accessor test suite (P10, views-accessors.test.ts) assert
// against the same files — see docs/11-ts-contract.md §11.
var Fixtures = map[string]ResourceConfig{
    "form_only":                  {...}, // FormView, no index view
    "form_and_list":              {...}, // FormView + ListView with SortBy, Filters, SearchFields
    "form_and_kanban_grouped":    {...}, // FormView + KanbanView with GroupBy
    "action_with_count_prompt":   {...}, // Actions: one with CountPrompt set
    "action_with_input_prompt":   {...}, // Actions: one with InputPrompt set (secret, length bounds)
    "nested_form_groups":         {...}, // FormView.Fields: group > divider > widget > field nesting
    "list_with_reorder":          {...}, // ListView.ReorderField set
}
```

`arcanum-gen -mode=fixtures -dir ./views -var Fixtures -out ./testdata/resource-config-fixtures`
writes `form_only.json`, `form_and_list.json`, etc. — each the real `json.Marshal` output of the
corresponding `ResourceConfig` value (§6).

**Test contract** (P4 and P10, run independently, never sharing a computed expected value — parity
is caught by review, not by a shared oracle that could itself be wrong in both languages the same
way):

- **Go** (`views` package, P4): for each fixture file, `UnmarshalJSON` it back into a
  `ResourceConfig` and assert each of the 10 Go accessors against hand-written expected values
  recorded in the Go test itself.
- **TS** (`views-accessors.test.ts`, P10): for the same fixture file, `JSON.parse` it and assert the
  corresponding TS accessors (§10) against hand-written expected values recorded in the TS test
  itself.
- **Parity**: both suites' hand-written expectations for the *same* fixture file, for the *same*
  semantic question ("is there a kanban view, and what is its `group_by`"), must agree. A reviewer
  catches drift by reading the same fixture file referenced from two test files side by side.

## 12. Non-goals (explicitly deferred, not silently dropped — ground rule 7)

- **Write/request-body narrowing** for admin Create/Edit forms is not a second generated type per
  model. The read-shape (§4) is the only generated model shape; narrowing it to a resource's
  writable-field set (FormView-driven, per-resource, deny-by-default per decision #16) is
  application/hand-written-layer logic in `views-accessors.ts` or its consumers, composing the
  generated read-shape with the FormView's field list — out of this contract's scope.
- **Cross-package relation imports** for the module system (P6) — model mode's one-file-per-Go-
  package convention (§2) is assumed sufficient until P6 proves it isn't; not solved here.
- **`int64`/`uint64` precision beyond `number`** — no bigint handling. Flagged, not solved; no model
  in scope today needs it.
- **App-owned routes/models** keep `swag` → `orval` → `src/generated/{api,schemas,zod}`, entirely
  unchanged by this chapter (decision #12's own scope line).
- **i18n message bags** (decision #15) are out of scope here — `Label`/`DisplayName`/etc. fields ride
  as plain, already-localized Go strings, mapped as ordinary `string` fields like any other.

## 13. P10 exit criteria

- [x] `models` mode's `-ts-out`, run against `examples/demo/models` (P2's demo app), emits
  `models.ts`/`models.zod.ts` deterministically across two runs (mirrors P2's
  `TestDemoEmitIsDeterministic`) — `TestModelsTS_Demo_Deterministic`
  (`internal/codegen/tsmodels_test.go`).
- [x] `struct` mode, run against `arcanum/core/views/types.go` + `arcanum/core/workflows/types.go` (see this
  chapter's own §3 correction — file-scoped, not directory-scoped), emits `views.ts`/`views.zod.ts`
  with the `View` discriminated union correctly derived via the `ViewType()` rule (§5) — not
  hardcoded to the three known variants —
  `TestStructMode_DiscriminatedUnionIsDerivedNotHardcoded`.
- [x] `fixtures` mode emits the checked-in corpus from `views.Fixtures`, byte-deterministic across two
  runs (`TestFixturesMode_Deterministic`); both halves of the parity test (§11) pass against it
  (`core/views/fixtures_test.go` — Go; `arcanum/frontend/package/src/views-accessors.test.ts` — TS).
- [x] `views-accessors.ts` ships all 14 functions (§10), typed against `./generated/views`, with its
  own unit tests independent of the parity suite (the same `views-accessors.test.ts` file doubles
  as both — the parity assertions and the accessors' own unit coverage are the same 14-fixture
  sweep, since every accessor is exercised against real fixture data either way).
- [x] A CI grep (mirroring the `orm.Default()`-in-framework-packages check from P6, G-20) asserts no
  file under `arcanum/frontend/package/src/**` (excluding `src/generated/`) imports from an app's
  `@/generated` (orval) output — framework wire types never round-trip through OpenAPI (decision
  #12). Landed in **P10 S2** (`arcanum/frontend/package/src/enforcement.test.ts`,
  `TestNoPackageFileImportsAppGeneratedOutput`'s TS analogue): once S2 inverted `src/api/auth.ts`
  off S0's own `@/generated/auth/auth` placeholder (decision #215) onto the real `AdminClient` +
  this chapter's own emitted `api.ts`, the assertion is true and is checked on every `npm test` run
  rather than only by review.
- [ ] A consuming app's own `models` mode invocation (once P4 registers real `ResourceConfig`s against
  `examples/demo`, per P4's "one resource config per view type" scope line) proves the per-app path
  end to end, not just the framework-internal one. **Not S1's own scope** — P4 registering real
  `ResourceConfig`s against `examples/demo` hasn't happened (P4 shipped `views` without wiring it
  into the demo app's own resource set); `TestModelsTS_Demo_Deterministic` above proves the per-app
  `-ts-out` MECHANISM against `examples/demo/models`' real model set, which is the part S1 owns —
  the missing half is a `views.Set` for the demo app, a P4-shaped gap flagged here rather than
  quietly filled by S1.

## Cross-references

- `docs/08-codegen.md` — the existing `models`-mode contract (`registry_gen.go`) this chapter
  extends; see its own cross-reference back to this file.
- `docs/migration/01-MASTER-PLAN.md` — P2 (this spec) and P10 (the implementation), both updated to
  point at this file.
- `docs/migration/00-DECISIONS.md` #12 — the TypeScript-contract decision this chapter makes
  concrete.
- `docs/migration/05-GRILL-FINDINGS.md` #23 — the finding this chapter closes.
- `docs/04-models-and-tags.md`, `docs/05-registry.md`, `docs/06-orm.md` — the Go-side serialization
  rules §4's mapping table mirrors field for field.
