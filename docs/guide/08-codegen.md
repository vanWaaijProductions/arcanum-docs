# 08 — Codegen

`internal/codegen` (the `arcanum gen` command; the original `cmd/arcanum-gen` binary from P2
remains as a deprecated shim — docs/migration/02-SURFACE-MAP.md Group 2). This chapter
describes what actually ships, not a plan for later.

This chapter covers `-mode=models` (the default, unchanged since P2): AST → `registry.ModelInfo` →
`registry_gen.go`. P10 (S1) added two more modes and one more flag: `-mode=struct`, `-mode=fixtures`,
and a `-ts-out` flag on `-mode=models` — emitting TypeScript types, zod v4 schemas, and a Go↔TS
parity fixture corpus. That output contract is fully specified **and implemented** in
[11-ts-contract.md](11-ts-contract.md); this chapter still only covers `-mode=models`'s own
Go-registry output in detail.

One correction to that contract, made while implementing it (ground rule 5): §3's CLI examples for
`-mode=struct` show a whole package directory as `-src` (`-src ./views`, `-src ./auth`). The real
invocations point at one file per package instead (`-src ./views/types.go`, `-src ./auth/types.go`,
a new `admin/types.go` mirroring `auth/types.go`'s own convention) — `views`, `workflows`, `auth`
and `admin` each declare real, non-wire internal types alongside their wire types (`views.Set`,
`workflows.Registry`, `auth.Auth`/`auth.Config`, `admin.Config`/`admin.Module`), and struct mode's
own rule ("every exported top-level struct/interface declaration") would emit every one of them as
a bogus TS interface if pointed at the whole directory. `arcanum/frontend/package/src/generated/{views,api}.ts`
are the real, committed output of the file-scoped invocations; `justfile`'s `gen-ts` recipe is the
canonical source for the exact commands.

## Analyzer contract

A pure-AST analyzer (`internal/codegen`, fronted by `arcanum gen` — `cmd/arcanum-gen`
remains as a deprecated shim), ported from orakel's `orm/codegen`
(`source_reader.go`'s `lookupTag`/`ParseModelStruct`/`GeneratePreloadsFromSource`,
`codegen.go`'s `generateRegistry`). Constraints:

- **Imports no app packages** — it parses source files with `go/ast`, so it works even when a
  previously generated `registry_gen.go` is missing or broken (a bootstrap requirement).
- Reads the app's model structs and their tags using the **same tag grammar** the runtime uses
  (05, `registry/tags.go`). Tag *values* are extracted with `reflect.StructTag.Get` on the exact
  raw tag text `go/ast` sees — the same stdlib parser `BuildModelInfo` uses on `sf.Tag` — so the
  two readers can only disagree about grammar (how a token is interpreted), never about where a
  key's value starts and ends. The grammar itself (`db:` token parsing, `hidden:`,
  `preload:"skip"`, `depends:`) is a **second, independent implementation**
  (`internal/codegen/taggrammar.go`), deliberately — see Conformance below. The one exception is
  `internal/strcase.ToSnakeCase`: a genuine shared leaf (already used by both `registry` and
  `orm/filter`), imported directly rather than re-implemented, so there is nothing to keep in sync
  there at all.
- Reads the app's registration input — see Input contract — never a resource/view config (that
  idea, floated in the surface map, was rejected: view config would require AST-parsing
  polymorphic `[]View` literals for no benefit `registry.Registration` doesn't already give more
  directly).

## Input contract

The app declares a `[]registry.Registration` variable (default name `Models`, override with
`-var`) in its models package — the explicit app-side mapping decision #39 established as *the*
source of `Identifier`, `TableName`, `DefaultSort`, and an optional `Preloads` override or `Name`
override. Codegen never infers `TableName` from the struct name, and never infers `DefaultSort` at
all:

```go
// models/registration.go
var Models = []registry.Registration{
    {Identifier: "production", Model: Production{}, TableName: "productions", DefaultSort: []string{"-created_at"}},
    {Identifier: "showtime", Model: Showtime{}, TableName: "showtimes"},
}
```

`arcanum-gen` reads this variable via `go/ast` (never by importing the models package), resolves
each `Model: X{}` to the struct `X`'s declaration in the same directory, and builds one
`registry.ModelInfo` per entry from that struct's fields and tags.

## Output

**One generated file**, written wherever `-out` points (typically a sibling of the models package
it was generated from) and declared **in that same package** — so a same-package relation target
needs no import or qualification at all; only a genuinely cross-package relation target (the
module system spreading models across packages) pulls in an extra import, resolved from the
source file's own `import` block.

- `registry.ModelInfo` literals, each with `Type: reflect.TypeOf(X{})` and fully populated
  `Fields` — every `registry.FieldInfo`, including `RelationType: reflect.TypeOf(Y{})` on a
  relation field (G-16's type-identity fix: relations resolve by Go type, not by
  package-unqualified name).
- A `RegisterAll() error` that, per model, derives `Preloads` via `registry.DerivePreloads` when
  the input didn't set one explicitly, then calls `registry.Default.Register(...)` — mirroring
  `registry.Registration`'s own nil-means-derive, non-nil-means-override contract exactly, without
  either duplicating `DerivePreloads`'s depth-capped, back-reference-excluding traversal in AST
  form or paying a second reflection pass at boot to get it (`ModelInfo.Type` is already the
  concrete `reflect.Type` `DerivePreloads` needs).

**Dropped from orakel** (unchanged from the original plan):

- `models/generated.go` twin `XxxModel` structs, and `ToModel()`/`ToOriginal()` converters — gone.
  `FieldInfo.Type` is descriptive metadata (a string), never a real Go type expression, which is
  also why the generated file needs no conditional `"time"` import for a `time.Time` field: there
  is no twin struct field left to declare it on.
- The dot-identifier `Registry` map orakel AST-parsed from `models/models.go` — replaced by the
  `[]registry.Registration` input above.
- `resource_reader.go` (identifier → resource-var lookup) and dead `resourceVarName` — gone
  outright; nothing needs either once `ResourceConfig` leaves `ModelInfo` (Group 4).

**Fixes applied while porting** (docs/migration/02-SURFACE-MAP.md Group 2's required list):

- Deterministic output: models are sorted by `Identifier`; a field's declaration order is used
  as-is (inherently deterministic — `go/ast` never orders struct fields via map iteration); every
  map this package itself ranges over (relation targets, the generated import set) is sorted
  before iteration. Fixes orakel's `codegen.go:109` map-range non-determinism.
- `format.Source()` runs on the emitted bytes before they are written.
- No hardcoded import list or output path: every flag (`-dir`, `-out`, `-var`) is required with no
  default path baked in; the import set is computed from what the models package actually declares
  (`reflect` and `registry` are structural — every literal is built with `reflect.TypeOf`; nothing
  else is added unless a cross-package relation target needs it).

## Conformance (the drift-stopper)

`internal/codegen/conformance_test.go` builds a fixture models package
(`internal/codegen/testdata/fixture`, covering every tag token, both relation shapes, an embedded
field, a bare non-relation struct field, and a cross-package relation) two ways — once through
`ParseModelsPackage` (AST), once through `registry.BuildModelInfo` (reflect) — and asserts the two
`registry.ModelInfo`/`FieldInfo` results are identical field by field. Divergences the surface map
named were reconciled in the reflect implementation's favor:

| Divergence | Resolution |
|---|---|
| `column:` handling | AST reader now parses `column:` in the `db:` tag exactly like `registry.parseDBTag` |
| PrimaryKey/Unique/Index/NotNull booleans | Added to the AST reader (orakel's had none — only a raw `DbTag` string) |
| Bare-struct rejection | A field's declared type is a relation only when it is `*T` or `[]T`/`[]*T` (never a bare, unwrapped struct-kind reference) — matching `registry.relationElemType`, which has no case for `Kind()==Struct`. Orakel's AST reader treated any uppercase bare identifier, and any non-`time.Time` bare qualified type, as a relation; neither is, here |
| `toSnakeCase` early-return | The AST reader imports `internal/strcase.ToSnakeCase` directly rather than a re-implementation, so this can no longer drift at all |
| `omitzero` in `JSONName` | Dropped: `FieldInfo.JSONName` is an unconditional bare snake_case name in both readers — there is no twin-struct JSON tag left for `omitzero` to modify |

One divergence beyond the surface map's list surfaced during the port and was closed the same way:
orakel's AST reader skipped anonymous (embedded) struct fields outright, while `reflect` assigns
an embedded field's `Name` from its base type (and includes it in `NumField()` like any other
field) — the AST reader now does too.

## App consumption

```go
func main() {
    db, _ := database.Open(database.Options{Path: cfg.DBPath, /* ... */})
    models.RegisterAll()                 // generated → registry.Default.Register(...)
    orm.Init(db, registry.Default)
    tables, err := orm.TableSpecs(registry.Default) // ([]database.TableSpec, error)
    if err != nil {
        log.Fatal(err)
    }
    migrator := database.Migrator{Migrations: appMigrations, Tables: tables}
    migrator.Run(db.DB)
    // ... serve
}
```

Generating (or regenerating) `registry_gen.go`:

```sh
go run github.com/vanwaaijproductions/arcanum/cmd/arcanum gen \
    -dir ./core/models -out ./core/models/registry_gen.go
```

## Compute-phase addition

When the compute engine lands (07), codegen also emits (or the registry builds at init) the
dependency graph input from `depends:` tags — already carried through as `FieldInfo.Depends` by
both readers today; `registry.BuildDependencyGraph` will consume it and fail fast on cycles.

## Test cases

- Generated `registry_gen.go` compiles and `RegisterAll()` registers every model without duplicate
  errors (`internal/codegen/emit_test.go TestGeneratedRegistryGenCompilesAndRegisters`, against the
  fixture package).
- Conformance: codegen's `ModelInfo` for a struct equals `BuildModelInfo` for the same struct
  (field names, columns, relations, visibility, compute flags, depends) — see Conformance above.
- No twin structs / converters are emitted (true by construction: the emitter never writes one).
- Determinism: generating the same package twice byte-for-byte matches
  (`TestEmitIsDeterministic`), and the fixture's checked-in `registry_gen.go` is asserted
  up to date with `models.go` (`TestFixtureGoldenFileUpToDate`) so drift is caught in review.
