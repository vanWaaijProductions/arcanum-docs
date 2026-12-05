# 03 — Migrations & Auto-migrate

Two layers, both ported from orakel: a **versioned runner** (explicit Pre/Post SQL steps) and an
**auto-migrate** that diffs the desired schema against the live table. The auto-migrate now consumes
neutral `TableSpec` values (owned by `database`) instead of `registry.ModelInfo`, so `database` has
no upward imports. `orm.TableSpecs(reg)` converts registry metadata → `[]TableSpec` (see 06).

## Neutral schema vocabulary (`schema.go`)

```go
type TableSpec struct {
    Name        string
    Columns     []ColumnSpec
    Indexes     []IndexSpec
    ForeignKeys []ForeignKeySpec
}
type ColumnSpec struct {
    Name, SQLType string
    PrimaryKey, AutoIncrement, Unique, NotNull bool
}
type IndexSpec struct { Name, Column string; Unique bool }
type ForeignKeySpec struct { Column, RefTable, RefColumn string }
```

## Versioned runner (`migrate.go`)

```go
type Migration struct { Version string; Description string; Pre, Post func(*sql.DB) error }
type Migrator struct { Namespace, ModuleVersion string; Migrations []Migration; Tables []TableSpec; Log *slog.Logger }
func (m *Migrator) Run(db *sql.DB) error
func AutoMigrate(db *sql.DB, tables []TableSpec) error
```

**Versions are canonical SEMVER strings since P14** (decision #306, the Odoo model): `Version` is
`"1.2.0"` — no `"v"` prefix, no build metadata, full triple; prereleases (`"1.2.0-rc.1"`) sort
before their release. Comparison delegates to `golang.org/x/mod/semver` via `database/semver.go`.
A `Migrator`'s step list must be strictly ascending; an invalid, duplicate or descending version —
or a step ahead of `ModuleVersion` — refuses the whole run before anything touches the database.

**`ModuleVersion`** is the deployed module's manifest version (`arcanum-module.json`), fed in by
`(*arcanum.App).UseVersioned` on the config-driven path. When set: pending = steps strictly between
the ledger-recorded version and `ModuleVersion`; the ledger advances to `ModuleVersion` even when
no step ran (so a no-migration release still moves the window); and a ledger recorded AHEAD of
`ModuleVersion` **refuses to boot** — downgrades are unsupported, deploy a binary at or above the
recorded version. Empty `ModuleVersion` is the legacy, hand-wired mode: pending = every step above
the recorded version, the ledger records the highest applied step, no downgrade check.

**Per-namespace ledger** (decision #17, amended #26, semver since #306): `schema_migrations( namespace TEXT, version TEXT)`. Each `Migrator` tracks its own version sequence under `Namespace`
(empty defaults to `"app"`, the application's own namespace) — this is what lets a module
contribute its own `Migrations` (decision #11) without racing the app's version counter or anyone
else's module.

`Run` semantics, adapted from orakel `runMigrations`:

1. **Unconditional bootstrap** (`bootstrapLedger`, run at the top of every `Run`, not a
   `Migration`): `CREATE TABLE IF NOT EXISTS schema_migrations (namespace TEXT NOT NULL, version TEXT NOT NULL DEFAULT '0.0.0')`, so a fresh database gets the current shape directly. Two
   one-time in-place upgrades are recognized: the pre-namespace single-row shape (`version INTEGER`, no `namespace` column) gains the column with its sole row backfilled to
   `namespace = 'app'`; and the P6-era namespaced-but-INTEGER shape is rebuilt with a TEXT
   version column, every integer `N` mapped to `"0.N.0"` (decision #306 — the pre-semver era
   lives under major 0). A `UNIQUE INDEX` on `namespace` is (re-)ensured every run. Detecting
   whether an upgrade is pending requires reading the new shape, so neither can be a `Migration`
   (chicken-and-egg) — plain bootstrap code before the pending loop below.
2. Read the `version` row for this `Migrator`'s namespace; if none, insert `"0.0.0"`. A recorded
   value that is not canonical semver fails loud, naming the value (decision #314) — x/mod/semver
   would otherwise silently order it below everything and re-run every step.
3. Refuse a downgrade (`ModuleVersion` set and recorded > `ModuleVersion`).
4. Pending = migrations with `Version > currentVersion` (semver order).
5. Run every pending `Pre` (raw SQL, before ORM touches tables).
6. **Auto-migrate all `Tables`.**
7. Run every pending `Post` (may use higher-level types).
8. Advance this namespace's `version` to max(highest applied step, `ModuleVersion`) (single
   `UPDATE ... WHERE namespace = ?`) — every other namespace's row is untouched.

**R9 warning (F3, decision #330).** When step 1 is about to convert a legacy integer ledger (either
old shape) it logs a WARN through `Migrator.Log` — the rebuild is one-way, only a file backup rolls
it back, and it has not been rehearsed on a production database — and one more after the rebuild.
A fresh or already-converted database logs nothing. It warns; it does not refuse.

A `Pre`/`Post` failure aborts with the version **unchanged** (no partial version bump).

**Module-contributed app migrations (F2, decision #327).** The `app` namespace's step list is
`Config.Migrations` plus the `AppMigrations()` of every Use'd module implementing
`core.AppMigrator`, merged and sorted by version (a version contributed twice, or one with neither
`Pre` nor `Post`, refuses Boot naming the contributor). This is how a config-composed site — which
cannot set `Config.Migrations` — runs **pre-framework steps**. Ordering guarantee: Boot step 2
runs the `app` namespace FIRST, so every pending app `Pre` (ascending), then the app's own
AutoMigrate (no tables on the `Assemble` path), then every pending app `Post`, all run before ANY
module namespace's Pre/AutoMigrate/Post — auth's included, wherever the contributing module sits
in Use order. A Post therefore must not assume module tables exist in their current shape. The
legacy-ledger conversion (step 1) happens before them, so a re-keyed history (`0.1.0..0.N.0`) is
already "applied" and only later versions run. Worked case (`core/appmigrations_test.go`): an
orakel-shaped database whose `login_failure(username TEXT PRIMARY KEY)` makes auth's AutoMigrate
fail (`ALTER TABLE "login_failure" ADD COLUMN "id" INTEGER PRIMARY KEY AUTOINCREMENT`) boots once a
site module contributes a `0.6.0` step whose Pre drops the table.

Orakel's v0001–v0005 migrations stay app-side, run on **orakel's own current migration runner**
(orakel is not on arcanum until P13 — decision #26), and are not namespaced; the namespaced
ledger's first consumers are its own tests (a `"mod"` namespace migrating independently while
`"app"` sits at a higher version).

## Dry-run / report mode (`plan.go`)

```go
type ChangeKind string // CREATE_TABLE | ADD_COLUMN | DROP_COLUMN | CREATE_INDEX | REBUILD_TABLE
type Change struct { Kind ChangeKind; Table, Detail string }
func MigrationPlan(db *sql.DB, tables []TableSpec) ([]Change, error)
```

Reports the changes `AutoMigrate` would make for `tables` against the live schema in `db`,
executing nothing (G-11). It shares its diff logic with the executing path via `diffColumns` and
`diffIndexes` — the same functions `migrateTable`/`ensureIndexes` use to decide what to do — so the
report can never drift from what `AutoMigrate` actually does. FK drift reports one
`REBUILD_TABLE` change (mirroring `migrateTable`'s own priority: a rebuild reconciles columns too,
so it is never accompanied by `ADD_COLUMN`/`DROP_COLUMN` entries for that table).

## Timestamp normaliser (`normalize.go`) — F11, decision #356

```go
func NormalizeTimestamps(db *sql.DB, opts NormalizeOptions) (NormalizeReport, error)
func NormalizeTimestampsMigration(version string, opts NormalizeOptions) Migration // Pre step
type NormalizeOptions struct { DryRun bool; Tables []string; Report func(NormalizeReport) }
```

The content migration for a database whose time columns hold mixed layouts (orakel's, after years
of mattn plus the libsql cut-over; docs/02 "Time binding"). For every DATE/DATETIME/TIMESTAMP-declared
column (case-insensitive, mattn's rule) of every ordinary table — never views, virtual tables,
`sqlite_*`, or a TEXT/other-typed column — it rewrites each TEXT value `ParseTime` accepts into
`CanonicalTimeLayout` (offsets converted to UTC), in ONE transaction:

- already-canonical values are not written; a second run rewrites **0 rows**;
- NULL, `''` and non-TEXT values (integers, reals, blobs) are untouched and counted;
- TEXT that does not parse is **left as it is** and listed (value, row count, up to 10 rowids);
- values are read through `CAST(… AS BLOB)` (so go-libsql's content parsing never sees them) and
  rewritten by exact byte match, one `UPDATE` per distinct value;
- `DryRun` reads the same and writes nothing; `NormalizeReport.String()` prints one line per
  `table.column` (rewritten / canonical / empty / null / non-text / unparsed) and one per unparsed value;
- the report says whether the handle binds canonically (`BindingCanonical`).

Run it as a migration step, e.g. from a site module's `AppMigrations()` (F2 seam), together with
`app.db.canonical_time` and `app.atomic_migrations`:

```go
func (m *Module) AppMigrations() []database.Migration {
    return []database.Migration{database.NormalizeTimestampsMigration("0.9.0", database.NormalizeOptions{})}
}
```

Under `atomic_migrations` its transaction is a SAVEPOINT of the boot's transaction, so any later
failure leaves the file byte-identical (`TestF11_LaterFailureRollsNormaliserBack`, and on a real
binary `TestBuild_F11NormaliserThroughAppMigrator`). The step refuses a dry run (the ledger would
record it as applied) and a handle without canonical binding (new writes would undo it). It logs
the report at INFO (WARN with unparsed values). Caveats: distinct texts of one instant become equal,
so a UNIQUE index over such a column can refuse (the run then rolls back); triggers fire as for any
UPDATE.

## Auto-migrate diffing (`automigrate.go`) — ported from `migrateModel`

For each `TableSpec`:

**Table does not exist** → `CREATE TABLE` with all columns + inline `FOREIGN KEY (...) REFERENCES ...` constraints, then create indexes.

**Table exists** → diff:

- **Missing columns** (in spec, not in `PRAGMA table_info`) → `ALTER TABLE ADD COLUMN`.
- **Extra columns** (in table, not in spec) → dropped. First drop any index referencing a
  to-be-dropped column (SQLite errors otherwise), then `ALTER TABLE DROP COLUMN`.
- **Foreign-key drift** → if the desired FK set (from `PRAGMA foreign_key_list`) differs by count or
  membership (`{Column, RefTable, RefColumn}` equality), **rebuild the whole table**:
  create `<table>_new` with the correct schema, `INSERT ... SELECT` the intersection of
  spec-columns ∩ existing-columns, `DROP TABLE <table>`, `ALTER TABLE <table>_new RENAME TO <table>`, re-create indexes — all inside one transaction. FK drift takes priority; when a rebuild
  happens, column add/drop for that table is skipped (the rebuild already reconciles columns).
- **Indexes** → ensure each desired index exists. Index existence is matched by **column + uniqueness**
  (single-column), not by name, so a differently-named equivalent index is not duplicated. Names:
  `idx_<table>_<col>` (non-unique), `uidx_<table>_<col>` (unique).

Identifiers are always quoted (`"..."`, embedded `"` doubled).

## Go → SQL type map (`getSQLType`)

Applied when building `ColumnSpec.SQLType` from a field's Go type string (leading `*` stripped):

| Go type | SQL |
|---|---|
| `int`/`int8..64`, `uint`/`uint8..64`, `bool` | `INTEGER` |
| `string` | `TEXT` |
| `float32`/`float64` | `REAL` |
| `time.Time` | `TIMESTAMP` |
| `[]T` (slice) | `TEXT` (JSON) |
| anything else | `TEXT` |

The `default:` tag is **not** emitted as a SQL DEFAULT — it feeds admin form defaults only (see 04).

## Test cases

1. Create-from-spec (columns, PK AUTOINCREMENT, UNIQUE, NOT NULL); idempotent second run is a no-op.
2. Missing column → ADD COLUMN; data in other columns preserved.
3. Extra column dropped; a referencing index is dropped first.
4. Index `idx_/uidx_` naming; an equivalent index with a different name is not duplicated.
5. FK drift (added / removed / changed RefTable) → full rebuild; row count and values identical after.
6. Versioned runner: fresh DB runs all Pre/Post in order, version → max; DB at "0.3.0" runs only
   4..N; a Pre failure aborts with version unchanged.
7. `PRAGMA table_info` scans correctly under libsql (guards the ANTLR/pragma behavior).
8. Ledger bootstrap: a pre-namespace DB (`version` row, no `namespace` column) comes out of the
   first `Run` as `(namespace='app', version=<old value>)` with no data loss; a fresh DB creates
   the namespaced shape directly and never passes through the old one.
9. Namespace isolation: a `"mod"`-namespaced `Migrator` runs its own v1→v3 while `"app"` already
   sits at a higher version; each namespace's version row is unaffected by the other's `Run`.
10. `MigrationPlan` against a live schema: reports `CREATE_TABLE`/`ADD_COLUMN`/`DROP_COLUMN`/
    `CREATE_INDEX`/`REBUILD_TABLE` without executing anything; re-running it after the equivalent
    `AutoMigrate` call reports zero remaining changes.
