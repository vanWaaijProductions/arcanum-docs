# 05 — Registry

The registry is model metadata: one `ModelInfo` per model, each holding `FieldInfo`s. It is a leaf
package — no imports of `database`/`orm`/app code. It restructures orakel's `orm/registry` by
dropping the dual-model fields (`GetModelType`/`GetOriginalType`, the `model`/`originalModel`
`reflect.Type` pair) down to a single `Type`, replacing raw tag strings with structured booleans,
and replacing `ResourceConfig *resources.ResourceConfig` with `DefaultSort []string`.

## Types

```go
type Visibility int
const (
    Visible      Visibility = iota // serialized in all scopes
    HiddenAlways                   // hidden:"true" — never serialized
    HiddenPublic                   // hidden:"public" — redacted for ScopePublic
)

type FieldInfo struct {
    Name, ColumnName, JSONName, Type string   // Type = Go type expr, e.g. "*File", "[]Showtime"
    IsRelation bool
    PrimaryKey, Unique, Index, NotNull bool    // structured — orakel's raw DbTag string retired
    ForeignKey string                          // Go field name from foreignKey:
    OnDelete   string                          // "cascade" | "setnull" | "restrict" | ""
    Owns       bool
    Visibility Visibility
    IsComputed, IsStoredComputed bool
    ComputeMethod string
    Depends []string                           // "Field" or "Relation.Field" — feeds the dep-graph (07)
    Default string
}

type ModelInfo struct {
    Identifier  string        // dot-notation, e.g. "production.showtime"
    Name        string        // struct name, e.g. "Showtime"
    TableName   string
    Fields      []FieldInfo
    Preloads    []string      // relation paths, e.g. "Poster", "Showtimes.Tickets"
    DefaultSort []string      // replaces ResourceConfig-derived sort; e.g. ["-created_at"]
    Type        reflect.Type  // the single struct type
}
func (m ModelInfo) PrimaryKeyColumn() string     // first PrimaryKey field's column, else "id"
func (m ModelInfo) Field(name string) (FieldInfo, bool)
```

## Registry container

```go
type Registry struct { /* models map[string]ModelInfo; byType map[reflect.Type]string */ }
func New() *Registry
func (r *Registry) Register(infos ...ModelInfo) error   // rejects duplicate identifier or type
func (r *Registry) Get(identifier string) (ModelInfo, bool)
func (r *Registry) GetByType(t reflect.Type) (ModelInfo, bool)   // map lookup, not a linear scan
func (r *Registry) All() iter.Seq2[string, ModelInfo]   // sorted by identifier — deterministic for callers that range over every model (TableSpecs, cascade rule application)

var Default = New()                                 // codegen output registers into this
func SetTestOverride(models map[string]ModelInfo)   // test seam (ported from override.go)
func ClearTestOverride()
```

`GetByType` is a map lookup — orakel's `GetModelFromType` was a linear scan of every model per call.

## Tag grammar parser (`tags.go`)

The single source of tag parsing, reused by `BuildModelInfo`. `internal/codegen`'s AST reader (`arcanum gen`) is a
second, independent implementation of the same grammar (08) — deliberately, not a shared
call — kept in agreement by a conformance test. Orakel parsed
tags in **three** places (codegen `lookupTag`, `database.parseDbTag`, `mutations.foreignKeyFromTag`);
this collapses them. It parses `db:`/`hidden:`/`compute:`/`store:`/`depends:`/`default:` per the
grammar in [04](04-models-and-tags.md), snake-cases column/JSON names (`ID → id`,
`ProductionID → production_id`, `URL → url`), and classifies relations (`*T`, `[]T`, `time.Time` is
a scalar not a relation). A **bare struct** field (`Ticket Ticket`) is a many-to-one relation only
when it declares `foreignKey:` (F3, decision #328, `relationFieldTarget`); untagged it stays a
plain column, as before. Before F3 the tagged form silently became a junk `TEXT` column with no FK
(risk R9). The codegen AST reader applies the same rule.

## Runtime builder (`build.go`)

```go
func BuildModelInfo(identifier, tableName string, sample any, opts ...BuildOption) (ModelInfo, error)
```

Reflects over the struct's fields and tags to produce a `ModelInfo`. This lets tests, modules
(which need no codegen — `registry.Registration`/`RegisterModel`, G-19), and apps register models
by hand with one call, using the same tag grammar `internal/codegen` (`arcanum gen`) independently implements.
Options cover `DefaultSort`, explicit `Preloads`, etc. Errors when a relation's `foreignKey:` names a
field that doesn't exist on the struct.

## Generated-file contract (P2, see 08)

Codegen emits `registry_gen.go` in the app: a set of `ModelInfo` literals (with
`Type: reflect.TypeOf(models.X{})`) and a `RegisterAll()` that calls `registry.Default.Register(...)`.
No twin structs, no converters. Orakel's whole consumption becomes **one call** at init:
`models.RegisterAll()` (which internally calls `registry.Default.Register`).

The `/resources` admin metadata endpoint (orakel exposed `GET /resources`) is re-created app-side by
reading from `registry.Default` — the registry is the single source the API call reads from.

## Test cases

1. Tag parser: every `db:` token + `;`/space separators + combined tags → correct booleans/strings.
2. `hidden:"true"`→HiddenAlways, `hidden:"public"`→HiddenPublic; `compute:"M"` alone → IsComputed;
   `+ store:"true"` → IsStoredComputed; `depends:"A, B.C"` → `["A","B.C"]`.
3. `BuildModelInfo`: snake_case names; `*T`/`[]T` relation detection; missing-`foreignKey`-target error.
4. `Register`: duplicate identifier and duplicate type rejected; `Get`/`GetByType` hit;
   `SetTestOverride` precedence and `ClearTestOverride` restore.
5. `All()`: registering out of alphabetical order still iterates sorted by identifier, repeatably
   across calls (accepted-default #5) — this is what makes `orm.TableSpecs` and
   `applyIncomingOnDeleteTx`, both of which range over every model, reproducible.
