# 04 — Models & Tag grammar

Models are plain Go structs. No `json` tags are needed — serialization derives names and visibility
from the registry (see 05, 06). The old generated `XxxModel` twin structs are gone.

```go
type Production struct {
    ID        uint       `db:"primaryKey"`
    Slug      string     `compute:"ComputeSlug" store:"true" depends:"Name"`
    Name      string
    Status    string     `default:"draft"`
    PosterID  *uint      `db:"index"`
    Poster    *File      `db:"foreignKey:PosterID"`          // many-to-one
    Showtimes []Showtime `db:"foreignKey:ProductionID"`      // one-to-many
    Price     *float64
    CreatedAt time.Time
    UpdatedAt time.Time
}
func (p *Production) ComputeSlug() string { return Slugify(p.Name) }
```

## `db:` tag tokens

The tag value is split on `;` and whitespace. `not null` is a two-token form normalized to a single
`not null` token. Tokens containing `:` (like `foreignKey:X`) are kept whole.

| Token | Meaning |
|---|---|
| `primaryKey` | PK; emitted as `PRIMARY KEY AUTOINCREMENT` |
| `index` | create a non-unique single-column index |
| `unique` | UNIQUE column + a unique index |
| `not null` / `notnull` | `NOT NULL` |
| `foreignKey:<GoField>` | on a relation field: names the FK scalar field on *this* struct |
| `onDelete:cascade` / `setnull` / `restrict` | cascade behavior applied when the *referenced* row is deleted (see 06) |
| `owns` | on a many-to-one relation: deleting this row also deletes the FK target (see 06) |
| `column:<name>` | legacy explicit column name (present in old data; column names are otherwise snake_case of the field) |

## Other tags

- `compute:"Method"` — computed field. With `store:"true"` it is a **stored** compute (real DB
  column, computed on write). Without, it is a **non-stored** compute (`db:"-"` equivalent, no
  column, evaluated on read).
- `depends:"A,B.C"` — dependency list for the compute. Parsed into `FieldInfo.Depends`. In orakel
  this was **dead metadata** (zero readers); the compute redesign (07) is what finally consumes it.
- `default:"..."` — form/admin default. **Not** a SQL DEFAULT; also used by required-field
  validation (a field with a default is not treated as required).
- `hidden:"true"` — never serialized in or out (secrets: passwords, tokens). Replaces the old
  `json:"-"` convention.
- `hidden:"public"` — visible to admin/authenticated reads, redacted for unauthenticated
  (`ScopePublic`) reads.
- `format:"color"` — the value of a string column must have a fixed shape. See "Value formats"
  below. `color` is the only format today.

## Value formats (`format:` tag)

A `format:` tag on a `string` or `*string` field makes the ORM check and normalise the value on
every write. It is parsed into `FieldInfo.Format` (lowercased, trimmed). An unknown value, or the
tag on any other field type, is a boot error: `BuildModelInfo` and `Registry.Register` both refuse
it, so the reflect path and a generated `registry_gen.go` hold the same rule.

### `format:"color"` — hex colour

```go
type Label struct {
    ID    uint   `db:"primaryKey"`
    Name  string `db:"not null"`
    Color string `format:"color"`
}
```

- Stored form: lowercase `#rrggbb`.
- Accepted input: `#rrggbb` or `#rgb`, any letter case, spaces around it are trimmed. `#rgb` is
  expanded (`#F80` becomes `#ff8800`).
- Refused: everything else — colour names (`red`), `rgb(...)`, alpha (`#rrggbbaa`), no `#`.
- Empty string means "no colour" and is allowed. A nil `*string` stays NULL. A `not null` colour
  column without a `default:` still needs a value (required-field validation runs after
  normalising, so `"  "` counts as empty).
- Where it runs: `InsertTx`, `UpdateTx` and `UpdateColumnsTx` — so every create and update path,
  nested child writes, the admin write routes, reorder, and the stored-compute recompute writes.
  It runs before the computes (a compute reads the stored form) and again after them (a stored
  compute's own output is held to the same rule). The value on the caller's item is rewritten in
  place, so the caller sees what was stored.
- A refused value is an invalid-input error (`database.IsInvalidInput` is true). The chain holds an
  `*orm.FieldFormatError{Model, Field, Format, Err}` with `Err == registry.ErrInvalidColor`. Its
  message names the field by JSON name and never contains the rejected value:
  `field "color": must be a hex colour like #rrggbb or #rgb`. The admin turns it into a 400 with
  that text (docs/12).
- Old rows: a row that already holds a bad value cannot be updated until the value is fixed, because
  `UpdateTx` writes every column. Fix old data with a migration before adding the tag to a column
  that has data.
- `registry.NormalizeColor(s)` is the same rule as a plain function, for app code.
- The admin widget for it is `ColorField` (form field type `views.FieldTypeColor`, docs/10 and
  docs/15).

## Relations

- `*T` + `db:"foreignKey:XxxID"` — many-to-one. The FK scalar (`XxxID *uint` or `uint`) lives on the
  same struct; the pointer-to-struct field is hydrated by preload.
- `[]T` + `db:"foreignKey:ParentID"` — one-to-many; the FK named lives on the child `T`.
- **No native many-to-many.** Join tables are modeled as their own explicit models
  (e.g. a `PhotoPerson` struct).

## Conventions

- `ID uint` is the primary key.
- `CreatedAt` / `UpdatedAt time.Time` are managed by the ORM: set on insert, `UpdatedAt` bumped on
  update. They are excluded from the generic field loop and appended explicitly (`created_at`,
  `updated_at` columns).
- Scalar slices are stored as JSON text.
- **Zero-valued FK → NULL**: an insert/update writes `NULL` for a `...ID` uint field whose value is
  0 *when that field is named by some relation's `foreignKey:`* (`shouldNullZeroUint`). This keeps
  optional relations nullable instead of pointing at row 0.
- **Hidden fields excluded from generic UPDATE**: a `hidden:"true"` field (orakel: `json:"-"`) is
  skipped by the generic UPDATE builder, so a round-tripped zero value can't clobber a server-managed
  secret like `qr_token` (and can't break a UNIQUE constraint on the second row). Inserts use a
  separate builder and are unaffected; auth flows that legitimately rotate secrets use raw SQL.

## Framework-owned base models (`arcanum/core/models`)

Five models ship with the framework. An app registers them at boot — directly today, through the
auth module (P6's always-on core module, renamed in the repo reorganization) — and gets the auth,
upload and lockout tables migrated like any other:

```go
if err := models.Register(registry.Default); err != nil { return err }
```

`models.Registrations()` returns the same `[]registry.Registration` entries if an app wants to
adjust one (an explicit `Preloads` override, say) before registering it itself. `Preloads` is left
nil, so `registry.DerivePreloads` derives it — the base models carry no generated code, which is
what lets a module ship models without codegen (G-19).

| Model | Table | Notes |
|---|---|---|
| `User` | `user` | `Password` is a bcrypt hash, `hidden:"true"`. `RoleID` has **no** `default:` — see below |
| `Role` | `role` | `AdminAccess` is the one admin predicate. No `Permissions` field: `Permission` is not ported (decision #11) |
| `Session` | `session` | Stores only `TokenHash` (`hidden:"true"`, unique index), never the cookie's token |
| `File` | `file` | `URL` computed on read through the injected `FileStore`; `Name` a stored compute of `Filename` |
| `LoginFailure` | `login_failure` | Real registered model, not a lazily created table (R24) |

**One admin predicate.** `user.HasAdminAccess()` (→ `role.HasAdminAccess()` → `Role.AdminAccess`) is
the only authorization question these models answer, and it fails closed: a nil user, an unloaded
`Role`, and a role merely *named* `"admin"` without the flag all report false. Never compare
`Role.Name` (R6).

**Two injected dependencies.** A model compute runs with no arguments and no config access, so the
app installs what `File` needs at init:

```go
models.SetFileStore(models.LocalFileStore{BaseURL: cfg.GetBasePath(), Root: cfg.UploadsRoot})
models.SetDefaultRoleName(cfg.DefaultRoleName) // resolved BY NAME, never a seeded row id
```

`FileStore` is `URL(storageName) string` + `Remove(storageName) error`. `LocalFileStore` is the
default (root-relative URLs under `/api/uploads/`, objects under `uploads/`); it percent-encodes the
storage name into the URL and refuses any storage name that is not a plain filename, so a
`../`-bearing row can never delete outside the uploads directory. `File.AfterDelete` removes the
object through the store **after the delete transaction commits** (decision #28), logging and
swallowing failures — the row is the source of truth.

## Required-field validation (`orm/validate.go`, ported)

On insert/update, a field is required (must be non-empty) when its `db:` tag has `not null` **and**
it has no `default:`. Relations, computed fields, `ID`, `CreatedAt`, `UpdatedAt` are exempt. "Empty"
= nil for pointer/slice/map, len 0 for string, zero `time.Time`; numerics/bools are never considered
missing.

## Test cases (registry side, see 05)

Every token parses; `hidden`/`compute`/`store`/`depends`/`default`/`format` map to the right
`FieldInfo` fields; snake_case column naming (`ProductionID → production_id`); `*T`/`[]T` detected as
relations. Format: `core/registry/format_test.go` (normaliser, tag, bad tag on build and on Register),
`core/orm/format_test.go` (every write path), `internal/codegen` `TestFormatTag` + `TestConformance`
(the AST reader agrees).
