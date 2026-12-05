# 10 — Views

`arcanum/core/views` owns the resource/view configuration types, the builder DSL, marshal/unmarshal, the
accessor helpers, `views.Set`, and the boot-time security-policy functions that turn a `ResourceConfig`
into the mass-assignment and filter allowlists a future (P7) admin CRUD layer enforces. It is the port
of orakel's `backend/resources/` (`docs/migration/02-SURFACE-MAP.md` Group 4, `docs/migration/00-DECISIONS.md`
#10) — 17 files, ~1.1 kLOC, already framework-pure at the type level; only the *instances* (the 14
`*_resource.go` files, every Dutch label, the workflow state data) stay app-side.

**View config IS the mass-assignment allowlist** (`docs/migration/03-RISK-REGISTER.md` R1). A
resource's `FormView` is not a UI description a client merely renders — the admin CRUD layer built on
top of this package walks it to decide which fields a create or update request may write. Treat every
function in this package the same way: a change to how the `FormItem` tree is built, walked, or copied
is a security change, not a formatting concern.

## Package map

```
views/
  types.go       12 data types, the View interface + FormView/ListView/KanbanView, ResourceConfig,
                 MarshalJSON/UnmarshalJSON (UnmarshalView), FieldType's 13-member vocabulary
  dsl.go         the 22-function builder DSL: 7 constructors, 9 options, 3 option constructors,
                 3 filter helpers
  accessors.go   10 accessors: FormViewOf/ListViewOf/KanbanViewOf/IndexViewOf, FormFields,
                 IndexSortBy/IndexReorderField/IndexPageSize, SetIndexPageSize, MapFormFields
  resolve.go     ResolveConfig — workflow states become a status field's select options
  defaults.go    ApplyModelDefaults — a model's default:"..." tag fills FormItem.Default
  set.go         Set — an app's resource-config registry, mirroring registry.Registry's shape
  policy.go      CollectFieldNames, CollectReadOnlyFieldNames, FilterableFieldSet,
                 ResolveReorderField — the mass-assignment/filter security policy functions
  reorderscope.go ResolveReorderScope, ReorderScopeKey, rule (m) below — the optional
                 one-parent scope of the admin reorder (ResourceConfig.ReorderScope, A-05)
  sortby.go      EffectiveListSortBy — rule (f) below
  validate.go    ValidateSet — the boot-time cross-validation, rules (a)-(e) below
```

Dependency: `views → registry` (decision #10 — "views MAY import registry, mirrors orm→registry;
registry stays a leaf"; needed by `ApplyModelDefaults`, `ResolveReorderField`, and `ValidateSet`), plus
`orm/filter` (the `filter.Filter`/`filter.Condition` shapes `HiddenWhen`/`ActionConfig.EnabledWhen`/
`ListFilter` embed) and `workflows` (`ResourceConfig.Workflow`, consumed by `ResolveConfig`), both
already required by the type surface itself (surface map Group 4: "three internal imports only").
`ValidateSet`'s framework-owned-model guard (rule (e)) adds one more: `views → models`, to compare a
resource's registered Go type against arcanum's own `User`/`Role`/`Session`/`File` — see rule (e)
below for why this is a type import, not a hardcoded identifier list. `models` does not import `views`,
so this is not a cycle; it is recorded here because it is new relative to decision #10's original
scope.

## Types

12 data types verbatim from `backend/resources/types.go`, minus three dead fields the surface map
named (`Widget`, `APIPath`, `Children` — never read, or redundant with the frontend's own
`/resource/${identifier}` convention), plus two additions the frontend was found hardcoding instead of
reading from config (`RecordLabel`, `ArchiveField`):

```go
type ResourceConfig struct {
    Identifier, DisplayName, DisplayNameSingular string
    IsMainModel bool
    Icon        string
    RecordLabel  string   // the display-label field; frontend used to hardcode "name" (decision #77)
    ArchiveField string   // the soft-delete boolean field; frontend used to guess "active" (decision #77)
    Views         []View  // polymorphic: FormView, ListView, KanbanView
    DisableCreate, DisableEdit, DisableDelete bool
    Workflow *workflows.WorkflowConfig
    Actions  []ActionConfig
    PublicRead       bool     `json:"-"` // server policy, never on the wire
    FilterableFields []string `json:"-"` // server policy, never on the wire
}
```

`View` is `FormView | ListView | KanbanView`, each stamping a `"type"` JSON discriminator via its own
`MarshalJSON`. The package-level `UnmarshalView` (dispatch on that discriminator) plus
`(*ResourceConfig).UnmarshalJSON` are the missing read side orakel never had — `ResourceConfig` used to
be write-only JSON in Go, which is why swagger rendered `views` as `"items": {}` and the frontend hand-
mirrored 250 lines of types with a `//@ts-expect-error`. `PublicRead`/`FilterableFields` round-trip as
absent in both directions (`json:"-"`): the same "never on the wire" treatment a model field's
`hidden:"true"` tag gets (`docs/11-ts-contract.md` §7).

`workflows.WorkflowConfig`, `StateConfig` and `TransitionConfig` close with swag pins
(`} // @name workflows.StateConfig`, …; decision #354). Swag names an unpinned definition after its
declaring package path, and a consumer's alias pin only covers a direct reference: without the pins
here, orakel's swagger named the two nested types
`github_com_vanwaaijproductions_arcanum_core_workflows.*`. The pins are comments, so
`core/workflows/swagname_test.go` fails when an exported wire struct in the package lacks one.

`FormItem.Type` is `FieldType`, a defined string type with a 15-member closed vocabulary
(`string`/`text`/`html`/`number`/`float`/`date`/`datetime`/`select`/`boolean`/`list`/`reference`/
`image`/`icon`/`color`/`html_preview`) — except a `"widget"`-kind item reuses the same field for its app-registered widget
name, which is *not* a vocabulary member, so `FieldType` stays a defined string rather than a validated
closed enum on purpose (decision #76).

`ListFilter.Slug string` replaces orakel's hand-numbered `ID uint` — a caller-assigned stable
identifier instead of a per-resource 0,1,2,... sequence with no compiler check against collisions.

`ListView.ColumnWidths` (`map[string]ColumnWidth`, JSON `column_widths`, omitted when empty) says how wide a
list column may grow, by field name. `ColumnWidth` is a closed set (`narrow`, `medium`, `wide`, `none`) and not
a length, so the admin maps each value to one fixed utility class. A column that is not listed is `medium`;
`none` puts no limit on the column and does not cut its text. The admin cuts a longer value with an ellipsis
and keeps the full text in the cell's `title` and in the page (docs/15-frontend.md, "The list table cell").

## Builder DSL (`dsl.go`)

```go
Field(name, label string, t FieldType, opts ...OptionFunc) FormItem
Group(title string, fields ...FormItem) FormItem
Divider(title string) FormItem
List(resource, name, referenceField string, fields []string, opts ...OptionFunc) FormItem
Widget(name string, items []FormItem, opts ...OptionFunc) FormItem   // now variadic (was the DSL's
                                                                       // one non-variadic option param)
Items(items ...FormItem) []FormItem
Options(opts ...OptionFunc) []OptionFunc

Required() / ReadOnly() / WriteOnly() / Hidden() / HiddenWhen(...) / ColSpan(n) /
SelectOptions(...) / Reference(resource) / AspectRatio(ratio) / QuickAdd(fieldName) OptionFunc

Opt(value, label) / ColOpt(value, label, color) / DescOpt(value, label, color, description) SelectOption

Filter(slug, label string, conditions ...filter.Condition) ListFilter
Cond(field, op string, value any) filter.Condition
When(conditions ...filter.Condition) *filter.Filter
```

## Accessors (`accessors.go`)

Type-narrowing lookups (`FormViewOf`/`ListViewOf`/`KanbanViewOf`/`IndexViewOf`), index-view
convenience readers (`FormFields`, `IndexSortBy`, `IndexReorderField`, `IndexPageSize`), and two
mutators that return a modified **copy** rather than mutating their argument in place
(`SetIndexPageSize`, `MapFormFields`) — a shared `Set` entry must never be mutated through a caller's
reference to it.

`IndexReorderField` returns the raw JSON/column-name string a resource author writes
(`ListView.ReorderField`); it does **not** resolve it against a model — see `ResolveReorderField` below
for the lookup that does, and why that split exists.

## `ResolveConfig` (`resolve.go`)

Returns a copy of a `ResourceConfig` with derived data applied: when `Workflow` is set, the workflow's
`States` become the workflow field's `SelectOptions`, making the workflow the single source of truth
for state labels/colors/descriptions instead of a resource author duplicating them.

## `ApplyModelDefaults` (`defaults.go`)

The one function that needs `registry` for a genuine reason (not counting `ValidateSet`, added by this
same phase): it copies each field's model-level `default:"..."` tag (`registry.FieldInfo.Default`) into
the matching `FormItem.Default`, so a resource author does not have to repeat a model's default value at
the view layer. A `FormItem.Default` already set explicitly is left alone — the model tag only fills
gaps.

```go
func ApplyModelDefaults(cfg ResourceConfig, reg *registry.Registry, identifier string) ResourceConfig
```

## `Set` (`set.go`)

An app's resource-config registry, replacing the raw `map[string]ResourceConfig` orakel called
`resources.Registry`. Mirrors `registry.Registry`'s shape on purpose — same four operations, same
reasons:

```go
func New() *Set
func (s *Set) Register(cfgs ...ResourceConfig) error   // rejects empty/duplicate Identifier
func (s *Set) Get(identifier string) (ResourceConfig, bool)
func (s *Set) All() iter.Seq2[string, ResourceConfig]   // sorted by identifier — reproducible
```

No package-level `Default` or wrapper functions: unlike `registry.Registry`, generated code never needs
a well-known `Set` to call into, and a shared global would be one more piece of state to retire once the
module system's instance-based registries land (P6).

## Policy functions (`policy.go`) — the mass-assignment / filter security policy

Lifted out of orakel's `routes/resources/crud.go`, where they were entangled with the HTTP handler; here
they are pure config analysis with no HTTP or database dependency, and every bit as security-relevant as
the CRUD handler that will eventually consume them.

```go
func CollectFieldNames(items []FormItem) map[string]bool           // every declared field name, any depth
func CollectReadOnlyFieldNames(items []FormItem) map[string]bool   // the ReadOnly subset
func CollectWriteOnlyFieldNames(items []FormItem) map[string]bool  // the WriteOnly subset (P7)
func FilterableFieldSet(cfg ResourceConfig) []string               // sorted; see below
func ResolveReorderField(rc ResourceConfig, info registry.ModelInfo) (registry.FieldInfo, bool)
func ResolveReorderScope(rc ResourceConfig, info registry.ModelInfo) (registry.FieldInfo, bool)  // reorderscope.go, A-05
```

`FilterableFieldSet`: an explicit `ResourceConfig.FilterableFields` wins outright; otherwise the set is
derived from the form's field names **minus** every `ReadOnly` and every `WriteOnly` field
(`docs/migration/03-RISK-REGISTER.md` R2, AUDIT-2026-21-011): a `ReadOnly` field frequently carries a
server-controlled bearer secret the resource still wants to *display*, and including it in the filter
allowlist enables a prefix-oracle attack (`["code","starts_with","ab"]` leaks one character of every
live token per request). A resource that legitimately needs to filter on a `ReadOnly` column opts in via
an explicit `FilterableFields` entry, bypassing the exclusion deliberately. `WriteOnly` fields are
excluded for the same reason with less room for argument — a field declared write-only is one no caller
may read at all, and `["password","starts_with","$2a$10$ab"]` would walk a bcrypt hash out one character
per request. **An empty result here is
not "allow everything"** — decision #16 made `orm/filter.ValidateFilterFields`/`ValidateOrderByFields`
deny-by-default on an empty/nil allowlist, with an explicit `filter.AllowAll` sentinel for a caller that
means it; nothing in `FilterableFieldSet` special-cases emptiness because the deny-by-default consumer
already treats it correctly.

`ResolveReorderField` fixes orakel's `crud.go:903` leak (decision #77): the ported reorder handler
resolved `IndexReorderField`'s raw string with `reflect.FieldByName` directly against the model struct,
which only worked when the stored config value happened to already be the Go PascalCase field name
(`"Sequence"`) — silently breaking for a resource literal correctly written with the JSON/column
convention every other config value uses. This resolves the value against `info.Fields` by `JSONName`
or `ColumnName`, returning the real `registry.FieldInfo` a reorder handler needs. `arcanum/modules/admin`'s
reorder handler (P7) calls this and nothing else; `examples/demo`'s `demo_track` declares
`ReorderField: "sequence"` — the JSON name — so the end-to-end reorder test would fail against orakel's
version and passes against this one.

### `WriteOnly` — how a secret is written at all (P7, decision #68a)

`orm`'s generic UPDATE deliberately never writes a `hidden:"true"` column, so a mass assignment cannot
clobber a server-managed secret — which also means such a column has no write path through the generic
API. `FormItem.WriteOnly` opens exactly one, and declares the intent in the same place the rest of the
write policy lives:

| | in the mass-assignment allowlist? | in the derived filter allowlist? | serialized in a response? |
|---|---|---|---|
| ordinary field | yes | yes | yes |
| `ReadOnly` | no | no | yes |
| `WriteOnly` | yes | no | **never** (the model tags it `hidden:"true"`) |

The model half is not optional: `ValidateSet` rule (g) refuses a `WriteOnly` declaration over a field
that is not `hidden:"true"`, and refuses a field marked both `ReadOnly` and `WriteOnly`. `arcanum/modules/admin`
binds such a field from the request body explicitly and persists it through
`orm.Session.UpdateColumnsBase` — one narrow, named-column write — then leaves the *consequence* of the
change to the resource's update hook (hashing the value, revoking the account's sessions).

## `ValidateSet` (`validate.go`) — the boot-time cross-validation

```go
func ValidateSet(set *Set, reg *registry.Registry, opts ...ValidateOption) []error
func AllowFrameworkOwnedExposure(identifiers ...string) ValidateOption
```

Runs every rule below over every resource registered in `set`, resolving each against `reg`. Returns
**every** violation found, not just the first — a misconfigured app should see its whole boot report in
one run. `nil` means the set is entirely valid.

**Ordering (decision #27)**: `ValidateSet` must run *after* every module and app has finished
registering both its models (into `reg`) and its resource configs (into `set`). Running it early makes
every not-yet-registered resource look broken rather than simply absent — this is the same ordering
rule the CMS's own boot assertion ("at least one section type registered") depends on, restated here
because getting it backwards produces confusing false positives, not a crash.

### (a) Every declared field exists on the model

Every field name a resource's `Views` declare — form fields (at any depth, via `CollectFieldNames`),
list columns, kanban card/group fields (`GroupBy`/`CardImage`/`CardTitle`/`CardSubtitle`/`FilterField`),
search fields, the reorder field, `ReorderScope`, `RecordLabel`, and `ArchiveField` — must resolve against the
resource's registered model by JSON or column name (the same two-way lookup `ResolveReorderField`
uses). **Deliberately out of scope**: `FormItem.ReferenceField`/`ListItems` (these name fields on a
*different* resource's model, not this one) and filter-chip (`ListFilter.Filter`) condition fields —
checking those would require resolving a second resource's model and is left for a future step if it
turns out to matter in practice.

### (b) Every `SearchField` is filterable

Every `SearchField` on a resource's index view must resolve to a name `FilterableFieldSet(cfg)` allows.
This is decision #81's `TestFilterableFieldSet_SearchFieldsInvariant`, promoted from a function-level
test (which still exists, pinning the underlying invariant) to an automatic check over every registered
resource. A `SearchField` the filter allowlist denies is a search bar that silently returns nothing for
that term once a P7 list handler's H12 filter validation is wired up.

### (c) A writable resource needs a non-empty mass-assignment allowlist — G-1

A resource is "writable" when `DisableCreate` and `DisableEdit` are not *both* set. For a writable
resource, `CollectFieldNames(FormFields(cfg))` minus `CollectReadOnlyFieldNames(...)` must be non-empty.
An empty result — no `FormView` at all, or every declared field marked `ReadOnly` — is a resource that
can be listed but never usefully created or edited, almost always a forgotten `FormView` rather than an
intentional configuration. Pairs with decision #16 the same way (d) does: the allowlist does not fail
open when empty, it fails into "nothing can ever be written", silently, which is exactly the kind of
misconfiguration a boot check exists to catch before it reaches production.

### (g) A `WriteOnly` field must be `hidden:"true"` on the model, and not also `ReadOnly`

`WriteOnly` promises "a request may write this, no response ever carries it". Only the model can keep
the second half of that promise — the serializer reads `registry.Visibility`, not the view config — so
the two are reconciled once, at boot, rather than trusted at every read. A `WriteOnly` declaration over
a visible column would ship a password back out in every list row while looking, in the config, like
the careful option. Declaring a field both `ReadOnly` and `WriteOnly` is a contradiction and is refused
outright. (An unknown field name is reported by rule (a) only — one mistake, one message.)

### (h) A declared `SortBy` must be in `FilterableFieldSet` (P7 close-out)

Rule (b), one field kind across. An index view's `SortBy` names columns the generic list endpoint puts
into an ORDER BY, and `admin/list.go` validates them against `FilterableFieldSet` at request time —
ordering a list by a column too sensitive to filter on is a paging oracle over that column (R2's
rationale applied to sorting rather than filtering). Before this rule a mismatch was a 400 on *every*
list of that resource, discovered when an administrator opened the page: R25's "discovered at click
time" in a different costume, and the failure decision #129 hit on P7's first run.

The check calls `filter.ValidateOrderByFields` — the request-time validator itself, not a
reimplementation — so the boot check and the handler cannot drift about what a name means (a leading
`-` is a direction, not part of the name; the snake_case fallback is the same one). The model's
`DefaultSort` fallback is deliberately **not** checked: it is a registration-time value governing
contexts no view knows about, never request-derived (decision #129). A resource with an index view but
an empty `FilterableFieldSet` is reported by rule (d) alone — one mistake, one message.

The fix at the config layer is the same escape hatch every other rule points at, and is orakel's own
convention (`ticket_voucher_resource.go:28`): a resource that sorts by `created_at` declares
`FilterableFields: []string{…, "created_at"}`.

### (i) `NestedWrites` declarations are well-formed (F8/FR-12, decision #343)

Each `ResourceConfig.NestedWrites` entry needs `Field` and `Resource`; `Field` must name a
one-to-many (`[]Child`/`[]*Child`) relation of the model carrying a `foreignKey` tag, declared
only once; `Resource` must be a declared resource whose model is exactly the relation's element
type and has the foreign-key field. A typo would otherwise surface as a request-time 500, or a
child list written under the wrong allowlist. The admin semantics are in docs/12 "Nested child
writes"; `RejectUnknownNested` needs no rule. Both fields are policy (`json:"-"`), like
`PublicRead`. Test: `TestNestedWrite_ValidateSetRefusesBadDeclarations`.

### (j) `PublicReadOnAdminRoutes` needs `PublicRead` and a public-safe sort (F9/FR-17, decision #347)

`ResourceConfig.PublicReadOnAdminRoutes` (policy, `json:"-"`) lets the admin read pair serve a
non-admin caller the public scope for this resource (docs/12 "Public reads on the admin paths"). It
widens WHERE public reading is served, never WHETHER, so it requires `PublicRead`. And the
resource's effective list order — `IndexSortBy`, else the model's `DefaultSort` — may not name a
field the public scope hides (`hidden:"public"` or `hidden:"true"`): ordering the public rows by a
hidden column leaks that column's order through the visible ones. Only opted-in resources are
checked, so no existing configuration changes meaning. Test: `TestFR17_BootRules`.

### (k) A `color` form field needs a `format:"color"` model field

A `"field"`-kind `FormItem` of type `FieldTypeColor` (`"color"`), at any depth, must name a model
field tagged `format:"color"` (docs/04 "Value formats"). The admin's `ColorField` widget normalises
on the client, but only the tag makes the server check the value; without it a direct API call
could store any string under a field the admin shows as a colour. The other way round is allowed: a
`format:"color"` column shown as a plain `"string"` field is still checked by the server. An unknown
field name is rule (a)'s error, not this one's. Test: `TestValidateSet_ColorFieldNeedsColorColumn`.

### (l) An action carries at most one prompt, and an input prompt must be usable

`ActionConfig.CountPrompt` (a number, posted as `{"count": N}`) and `ActionConfig.InputPrompt` (text,
posted as `{field: value}`) are alternatives: each makes the admin UI send a different body, so an
action that sets both has no single body for its handler to bind. It is a boot error. An
`InputPrompt` also needs a non-empty `Field` (the body key), no negative `MinLength`/`MaxLength`, and
`MinLength` not above `MaxLength` when `MaxLength` is set (0 means no limit). The rule reads the
config only, so it runs even when no model is registered under the identifier. Tests:
`TestValidateSet_ActionWithCountAndInputPromptIsRejected`, `TestValidateSet_ActionInputPromptNeedsAField`,
`TestValidateSet_ActionInputPromptLengthBounds`.
### (m) `ReorderScope` needs a reorder field and a plain parent key (A-05)

`ResourceConfig.ReorderScope` (policy, `json:"-"`) scopes the admin reorder of a child resource to
one parent: it names the parent foreign-key field, by JSON or column name, for example `"page_id"`
(docs/12-admin.md "Scoped reorder"). It is optional; empty means the unscoped reorder. When set:

- the index `ListView` must declare a `ReorderField` (a scope without a reorder is dead config);
- the field must not be the `ReorderField` itself, the primary key, or a relation (name its foreign
  key column, not `"page"`);
- the model field must be an integer or a string, or a pointer to one (a nullable parent key). Two
  rows are in one scope when their values are equal; every nil pointer is one scope of its own.

An unknown name is rule (a)'s error (`ReorderScope` is one of the names rule (a) checks). The admin
handler resolves the scope with `ResolveReorderScope` and reads each row's key with
`ReorderScopeKey`; the type check above and that function share one list of allowed kinds. Test:
`TestValidateSet_ReorderScope`, `TestReorderScopeKey`.

### (n) An `html_preview` field must be `ReadOnly`

A `"field"`-kind `FormItem` of type `FieldTypeHTMLPreview` (`"html_preview"`), at any depth, must be
declared `ReadOnly()`. The admin's `HtmlPreviewField` only displays stored markup (in a sandboxed
frame, docs/15-frontend.md); a writable one would let a request replace the stored copy with
anything the caller sends. Test: `TestValidateSet_HTMLPreviewFieldMustBeReadOnly`.

### (o) A hidden column is never a filter or sort target

A model field tagged `hidden:"true"` is never serialized, so a request that may filter or sort on it
could still read it one probe at a time. It is a boot error to name one in an explicit
`FilterableFields`, in a declared `SortBy`, or in a `SearchFields` entry. The list handler also
removes hidden columns from both allowlists in every scope, so a form that lists one (and so puts it
in the derived allowlist) cannot make it filterable either (docs/12-admin.md). A name that resolves
to no field is rule (a)'s error. Test: `TestValidateSet_HiddenColumnIsNotAFilterOrSortTarget`.

### (p) A column width names a listed column and a known width

Every key of `ListView.ColumnWidths` must be one of the list's `Columns`, and every value one of `narrow`,
`medium`, `wide` or `none`. A width for a column the list does not show, or a value the admin has no class
for, would be dropped without a word, so each is a boot error naming the field and the value. A `KanbanView`
has no columns and no widths. Tests: `TestValidateSet_ColumnWidthOnAColumnTheListDoesNotShowIsRefused`,
`TestValidateSet_AnUnknownColumnWidthIsRefused`.

### (d) A filter-reachable index view needs a non-empty `FilterableFieldSet`

A resource with a `ListView` or `KanbanView` (i.e. `IndexViewOf(cfg) != nil` — "filter-reachable"
through the generic list endpoint every such view is served by) must have a non-empty
`FilterableFieldSet(cfg)`. Decision #16 makes an empty allowlist DENY-ALL downstream, so this silently
disables every predefined filter chip and every search field the view declares — not merely "no ad-hoc
filtering allowed", which would be a legitimate, intentional configuration for a resource with neither.
A resource with an index view but no writable form fields (a read-only browse list) satisfies this via
an explicit `FilterableFields`, the same escape hatch `FilterableFieldSet` itself offers.

### (e) Framework-owned models refuse `PublicRead` and Create/Edit exposure

`PublicRead`, or any Create/Edit exposure (`DisableCreate`/`DisableEdit` not *both* set), on a resource
whose registered model is one of arcanum's own framework-owned base models — `User`, `Role`, `Session`,
`File` — is refused unless the caller passes `AllowFrameworkOwnedExposure` for that specific identifier.
A read-only admin view (`PublicRead=false`, `DisableCreate=true`, `DisableEdit=true`) over a
framework-owned model is unrestricted; this rule only guards write and public-read exposure.

Detection is **by Go type**, not by identifier string or model name: `ValidateSet` looks up the
resource's identifier in `reg`, reads the registered `ModelInfo.Type`, and compares it against
`reflect.TypeOf(models.User{})` etc. — the same "relation identity by type, not name" principle
decisions #36-38 established for the registry's own relation resolution. An app that registers
`models.User{}` under the identifier `"member"` cannot slip past the check by renaming it; only a
different Go type (an app's own re-implementation of a user model) would.

`LoginFailure` is deliberately **not** included, even though it is also a framework-owned base model —
the master plan's P4 wording names `User`/`Session`/`Role`/`File` only, and `LoginFailure` carries no
field more sensitive than a lockout counter and an email address already `hidden:"public"` at the model
level (`docs/migration/00-DECISIONS.md` #59). This is a considered scope match to the plan's own text,
not an oversight.

`AllowFrameworkOwnedExposure` is deliberately **per identifier**, not one global switch: an app that has
a genuine reason to expose, say, self-service user registration through the generic resource endpoint
should not thereby also silently permit public writes to `Session` or `File`.

```go
errs := views.ValidateSet(set, reg, views.AllowFrameworkOwnedExposure("user"))
```

### (f) `ListView.SortBy` reconciled with the model's `DefaultSort` — not a validation rule

Surface map Group 4 flagged that sort is declared twice: `registry.ModelInfo.DefaultSort` and
`ListView`/`KanbanView.SortBy`. Both are independently well-formed — there is no wrong combination to
reject — so this is not part of `ValidateSet`'s error list. Instead, `EffectiveListSortBy` (`sortby.go`)
states the precedence once, and P7's CRUD list handler (`admin/list.go`) is the caller:

```go
func EffectiveListSortBy(cfg ResourceConfig, info registry.ModelInfo) []string
```

**`SortBy` wins when the view sets one.** An admin list is deliberately allowed to sort differently from
a model's data-layer default — `DefaultSort` also governs contexts a `ListView` knows nothing about
(preloaded one-to-many children, R13; any other query with no explicit order), so the two answer
different questions rather than conflicting. When the view declares no `SortBy`, `info.DefaultSort` is
used instead, so a resource author is never required to repeat a model's default sort at the view layer
just to get a deterministic list order. Returns `nil` when neither is set; the caller decides its own
fallback (typically the primary key).

### What `ValidateSet` does *not* check: G-3's handler-wiring rule

The master plan's G-3 additionally requires that `PublicRead=true` on a resource is matched by its
serving handler actually being statically wired to the public scope (`orm.ScopePublic`), not merely
declared in config. **That half of the rule is enforced in `arcanum/modules/admin` (P7), by construction**:
a `PublicRead` resource is served by its own public route pair
(`POST /public/resource/:model/list`, `GET /public/resource/:model/:id`), mounted `module.Public` and
wired to `orm.ScopePublic` as a package-level constant of the handler, while the admin pair is a
different route wired to `orm.ScopeAdmin` behind `module.Admin` (decision #127). Nothing in THIS
package can check it — `ValidateSet` sees config, not routes — and its own doc comment says so, so a
reader who only reads the function signature does not conclude the wiring is already proven.

One consequence of the H12 order-by validation `admin/list.go` performs, worth knowing while writing
a `ListView`: a view-declared `SortBy` is validated against `FilterableFieldSet` at request time, so
a resource that sorts by a column no form field declares (`created_at` is the common one) needs an
explicit `FilterableFields`. The `DefaultSort` fallback above is deliberately NOT validated — it is a
registration-time value, never request-derived (decision #129). Since P7's close-out the same
combination is also a **boot** error — rule (h) above — so the runtime 400 is now unreachable in an app
that starts at all.

## G-37: the preload-ordering regression test

R13 (`docs/migration/03-RISK-REGISTER.md`) — a preloaded one-to-many child used to come back in
insertion order regardless of its model's `DefaultSort` — was fixed in P0 (`orm/preload.go`'s
`fetchWhereIn`) and is regression-tested inside `orm` itself
(`orm/preload_test.go TestPreloadOneToMany_UsesDefaultSort`) against a hand-built `registry.Registry`
with an explicit `registry.WithPreloads` override. `examples/demo` (P4) adds a second, complementary
regression test that proves the same fix **end to end** through the path an app actually uses:
`examples/demo/models.Playlist`/`Track`, with `Track.Sequence` and a `DefaultSort: []string{"sequence"}`
registration, `Preloads` left `nil` so `registry.DerivePreloads` must find the one-to-many relation on
its own, registered via the checked-in `registry_gen.go` `arcanum gen` emits — not a hand-built
`ModelInfo` — and migrated through the same `database.AutoMigrate`/`orm.TableSpecs` path `main.go` uses.
See `examples/demo/preload_order_test.go`.

## Demo app (P4): one resource config per view type

`examples/demo/demomod/views.go` (moved here from `examples/demo/views.go` in P6's module-system
rewire, decision #119 — see `docs/migration/phases/P4-notes.md` for the P4-era path) returns three
`ResourceConfig`s from `demomod.Module.Views()`, one exercising each view type, validated at demo boot
via `ValidateSet` (`arcanum.App.Boot`, called from `examples/demo/main.go`'s `buildDemoApp`) — the P2
promise that the demo app carries "one resource config per view type ... from P4 on":

- `demo_article` — **Form only** (`views.Field`/`Required`/`ReadOnly`): no index view, edited but never
  browsed through a generic admin index. P7 adds `DisableDelete` (articles are revised, never hard
  deleted), which makes it the fixture for `DELETE` answering `405` with `Allow: GET, PUT`.
- `demo_album` — **List only**, no create or edit (`DisableCreate`/`DisableEdit`): an explicit
  `FilterableFields`, the "opt in directly" path, since there is no `FormView` to derive one from.
  Delete stays enabled (P7): `AlbumLock.Album` carries `onDelete:restrict`, which makes this the
  fixture for the `409` a blocked cascade answers with.
- `demo_task` — **Form + Kanban**: `SelectOptions`/`ColOpt`, a predefined Kanban filter chip
  (`Filter`/`Cond`). Before P6, this field's `Default` was filled by `ApplyModelDefaults` pulling
  `Task.Status`'s `default:"todo"` model tag; `module.Module.Views()` takes no registry (a `Module`
  must be constructible without a live app around it), so as a module `demomod` states the same
  `"todo"` default directly instead (decision #119) — `ApplyModelDefaults` itself stays proven
  independently by its own unit tests (`views/defaults_test.go`, item 4 below).

P7 adds four more, each carrying one part of the CRUD layer's policy surface:

- `demo_photo` — the app's one `PublicRead` resource, and the PII canary carrier (G-3's exit criterion).
- `demo_voucher` — the bearer-secret resource: a `ReadOnly` `code` kept out of the derived filter
  allowlist (R2), a `ReadOnly` `issued_by_user_id` that is a *visible* column and therefore only
  protected by H2's snapshot-and-restore, and one declared `ActionConfig` exercising the
  declarative/executable double gate.
- `demo_track` — the reorder fixture, declaring `ReorderField: "sequence"` by JSON name (decision #77).
- `user` — an admin surface over arcanum's **own** `models.User`, which is why
  `examples/demo/main.go` passes `views.AllowFrameworkOwnedExposure` (rule (e)). `role_id` is `ReadOnly`
  per G-4 (the privilege-escalation canary) and `password` is `WriteOnly` (rule (g), decision #68a) —
  together they are what the P7 write-path suites run against.

## Test cases

1. Types: `MarshalJSON`/`UnmarshalView`/`(*ResourceConfig).UnmarshalJSON` round-trip; `PublicRead`/
   `FilterableFields` never resurrected from JSON that never carried them.
2. DSL/accessors: constructors and options produce the expected `FormItem`/`ListFilter`/`SelectOption`
   shapes; `MapFormFields`/`SetIndexPageSize` do not mutate their input.
3. `ResolveConfig`: workflow states become select options; does not mutate the original.
4. `ApplyModelDefaults`: fills gaps from `FieldInfo.Default`; never overrides an explicit
   `FormItem.Default`; unknown identifier is a no-op.
5. Policy functions: `CollectFieldNames`/`CollectReadOnlyFieldNames`/`CollectWriteOnlyFieldNames` walk
   nested groups and do not mutate input; `FilterableFieldSet` excludes `ReadOnly` and `WriteOnly` from
   the derived fallback but not from an explicit override, sorts its result, and returns empty (not
   `AllowAll`) when nothing is eligible; `ResolveReorderField` resolves by JSON/column name and rejects
   a PascalCase Go field name.
6. `Set`: rejects empty/duplicate identifiers; `All()` sorted and reproducible.
7. `ValidateSet`: one test per rule (a)-(e) and (g) proving both the violation and the passing case; a
   multi-resource test proving every violation is reported, not just the first; a happy-path test over a
   fully valid, non-trivial resource; `EffectiveListSortBy` precedence (`SortBy` wins, falls back to
   `DefaultSort`, `nil` when neither is set) tested independently.
8. `examples/demo`: `TestPreloadOrdering_SequenceChildEndToEnd` (G-37, above); `demomod.Module.Views()`
   passes `ValidateSet` at boot (via `arcanum.App.Boot`) as part of `go run ./examples/demo`'s own
   smoke test.
