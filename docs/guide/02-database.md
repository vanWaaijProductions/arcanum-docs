# 02 — Database (libsql)

The `database` package owns the connection, pragmas, transactions, migrations, scan primitives, and
typed errors. It knows nothing about models or the registry.

## DSN construction (`dsn.go`)

go-libsql accepts only three DSN shapes (`:memory:`, `file:...`, `libsql://|http://|https://`).
The mattn-style query parameters are gone (see differences table). Rules:

| Options | DSN / connector |
|---|---|
| `Path == ":memory:"` | `:memory:` passthrough |
| `Path` local file, no `PrimaryURL` | `file:<path>` (reject a `?` in the path — mattn-style params are now a misconfiguration) |
| `PrimaryURL` set, no `Path` | remote: `libsql.NewConnector`-style with `WithAuthToken`; token never placed in a URL/log |
| `PrimaryURL` + local `Path` | embedded replica: `libsql.NewEmbeddedReplicaConnector(path, primaryURL, WithAuthToken, WithSyncInterval)` |

## Pragma strategy (`connector.go`) — the core adaptation

go-libsql's `BeginTx` issues a literal `BEGIN` and rejects `ReadOnly`/non-default isolation, and its
DSN carries no pragma params. So we wrap the driver's `driver.Connector`:

- **`pragmaConnector`** wraps the inner connector. On each new physical connection it runs, one
  statement at a time (values interpolated as ints/keywords — never placeholders, to stay clear of
  the ANTLR param parser and drain any result rows like `journal_mode` returns):
  - `PRAGMA busy_timeout = 5000` (per connection)
  - `PRAGMA foreign_keys = ON` (per connection — must be on for *every* pooled conn)
  - `PRAGMA journal_mode = WAL` (file DBs only; meaningless for `:memory:`/remote)
- **`wrappedConn`** implements `driver.Conn`, `ConnPrepareContext`, `ExecerContext`,
  `QueryerContext` (all delegating) and `ConnBeginTx`: it rejects `opts.ReadOnly`/isolation and
  issues `BEGIN IMMEDIATE` (or `BEGIN` when `TxLock == TxDeferred`) via `ExecContext`. `Commit`/
  `Rollback` exec `COMMIT`/`ROLLBACK`.

This restores orakel's `_txlock=immediate` + `_busy_timeout` + `_foreign_keys` semantics uniformly
across the pool.

## Why BEGIN IMMEDIATE (ported rationale)

Default `DEFERRED` transactions only take a write lock on the first write. Two callers can both
read, both decide to write, and the second gets `SQLITE_BUSY` mid-transaction with no safe retry.
`BEGIN IMMEDIATE` takes a RESERVED lock at BEGIN, so writers serialize cleanly; `busy_timeout=5000`
absorbs short contention.

## Connection management (`database.go`)

Explicit `*database.DB` handle (embeds `*sql.DB`) — no global/mutex dance in `database`.

```go
type Options struct {
    Path         string        // local file path or ":memory:"
    PrimaryURL   string        // libsql://... for remote/replica
    AuthToken    string
    SyncInterval time.Duration // replica only
    BusyTimeout  time.Duration // default 5s
    ForeignKeys  bool          // default true
    WAL          bool          // default true for file DBs; ignored for :memory:/remote
    TxLock       TxLock        // TxImmediate (default) | TxDeferred
    MaxOpenConns int           // default 25; forced to 1 for :memory:
    MaxIdleConns int           // default 5
    CanonicalTime bool         // F11/FR-20, default false: see "Time binding" below
    Synchronous  string        // F11/FR-22: "" (driver default FULL) | OFF | NORMAL | FULL | EXTRA
}

func Open(opts Options) (*DB, error) // build connector → wrap → sql.OpenDB → Ping → set pool
func (db *DB) Close() error          // sql.DB then libsql connector (replica)
func (db *DB) Sync() error           // replica sync passthrough; no-op otherwise
```

Pool: `SetMaxOpenConns(25)`, `SetMaxIdleConns(5)` — but `:memory:` forces `MaxOpenConns(1)` so all
work hits the one in-memory database (each libsql conn from a `:memory:` connector is otherwise its
own empty DB) and tests are deterministic.

The `:memory:`-opener for tests lives outside this package, at
`database/dbtest.Open(t testing.TB) *database.DB` — `database` itself imports no testing package,
so it never links `testing` into production binaries (Group 0). Callers outside `database` use
`dbtest.Open`; `database`'s own `*_test.go` files use a package-private twin (`openTest`) since
`dbtest` importing `database` would make an internal test file importing `dbtest` a cycle.

## Time binding (`timefmt.go`, `connector.go`) — F11, decisions #355/#356

SQLite has no time type: a `time.Time` is stored as whatever TEXT the driver writes, and `<`, `>`,
`ORDER BY` compare that text byte by byte. The two drivers write different text for the same value
(libsql-cutover finding 2): mattn `2026-11-12 09:30:15.123456789+00:00`, go-libsql
`2026-11-12T09:30:15.123456789Z` (and `…+01:00` for a CET value). Mixed layouts compare wrongly
(`' '` < `'T'` at offset 10, so on one date every old row is "before" every new parameter).

`Options.CanonicalTime` (config `app.db.canonical_time`, **off by default**) makes the connector
wrapper bind every `time.Time` argument as `FormatTime(t)` = UTC in
`CanonicalTimeLayout = "2006-01-02 15:04:05.000000000+00:00"` — on every path: `Exec`, `Query`,
prepared statements, transactions and `RunAtomic`'s view (database/sql has already reduced
`*time.Time`, `sql.NullTime` and other Valuers to a plain `time.Time`). Rows are wrapped so every
`time.Time` the driver returns comes back in UTC. Why the layout:

- **sorts as text** like the instants: fixed width (nine fraction digits always — go-libsql's
  RFC3339Nano trims trailing zeros, so `…:15Z` sorts after `…:15.5Z`), constant offset. Proven over
  20 000 random times in five zones (`TestFR20_CanonicalLayoutOrdersAsText`);
- **SQLite understands it**: `datetime()`, `strftime()`, `unixepoch` accept a fraction of any length
  and a `+HH:MM` suffix; its `YYYY-MM-DD HH:MM:SS` prefix is what `datetime()` and
  `CURRENT_TIMESTAMP` produce, so comparing against those agrees to the second;
- **minimal rewriting of mattn data**: it IS mattn's layout for a UTC value with nine significant
  fraction digits; other UTC mattn rows differ only in fraction width, and — because `'+'` sorts
  before `'.'` and every digit — they already compare correctly against a canonical parameter for
  every strict inequality (equal instants in different widths compare "less").
- Years outside 0000–9999 widen the year and break the width (SQLite's date functions do not
  support them either).

`ParseTime(s)` accepts every layout either driver wrote or parses (mattn's list incl. a trailing
`Z`, RFC3339Nano, bare `YYYY-MM-DD HH:MM:SS`, `YYYY-MM-DD`) and returns UTC; it is the normaliser's
parser (docs/03). Strings are never touched by the binding — only `time.Time` values.

## Typed errors (`errors.go`) — ported verbatim

`ErrorCode` string enum, 8 codes: `RECORD_NOT_FOUND`, `INVALID_INPUT`, `DATABASE_OPERATION`,
`TYPE_CONVERSION`, `INVALID_MODEL`, `CONNECTION_CLOSED`, `QUERY_EXECUTION`, `SCAN_ERROR`.
`DatabaseError{Code, Message, Details, Underlying}` with `Error()`, `Unwrap()`, and `Is()` matching
by `Code`. Constructors: `NewRecordNotFoundError(table, id)`, `NewInvalidInputError(op, reason)`,
`NewDatabaseOperationError(op, err)`, `NewTypeConversionError(from, to, reason)`,
`NewInvalidModelError(id, reason)`, `NewConnectionClosedError()`, `NewQueryExecutionError(q, err)`,
`NewScanError(field, type, err)`. Predicates: `IsRecordNotFound`, `IsInvalidInput`,
`IsTypeConversionError`, `IsDatabaseOperation`. **Addition:** `errors.Is` sentinel vars (e.g.
`var ErrRecordNotFound = &DatabaseError{Code: ErrCodeRecordNotFound}`) so callers can use stdlib
`errors.Is`.

## Scan primitives (`scan.go`) — ported from orakel query.go, metadata-free

```go
func NullableScanner(t reflect.Type) any        // sql.Null* by kind; slices→NullString(JSON); time→NullTime; ptr unwrap
func AssignScanned(field reflect.Value, scanner any) error  // NULL→zero/nil, ptr handling, JSON-slice unmarshal
```

- `NullableScanner`: pointer → unwrap to element (`*time.Time` → `NullTime`); String→NullString,
  Bool→NullBool, all Int*/Uint*→NullInt64, Float*→NullFloat64, Slice→NullString (JSON),
  `time.Time`→NullTime, other struct → `reflect.New(t)`.
- `AssignScanned`: sets the target from the Null* value; NULL → zero value (non-pointer) or nil
  (pointer); slice fields unmarshal JSON text; uint fields read from `NullInt64.Int64`.

## libsql-vs-mattn differences

| Behavior | mattn/go-sqlite3 | tursodatabase/go-libsql | Arcanum handling |
|---|---|---|---|
| DSN pragma params (`_journal_mode`, `_busy_timeout`, `_foreign_keys`, `_txlock`) | supported | **not supported** — only `:memory:`/`file:`/`libsql://` | pragmas run per-conn via `pragmaConnector` |
| `BeginTx` isolation | honors `_txlock`/options | issues literal `BEGIN`; rejects `ReadOnly`/isolation | `wrappedConn.ConnBeginTx` issues `BEGIN IMMEDIATE` |
| TEXT that looks like a date | returned as string | **eagerly parsed to `time.Time`** against ~10 layouts | see risk below + test 30; rule: date-like values live in `time.Time` fields |
| Statement parsing | SQLite native | ANTLR pre-parse to extract params | keep every Exec single-statement; no placeholders in DDL/PRAGMA |
| `:memory:` | shared per handle | works; each conn is its own DB | force `MaxOpenConns(1)` for `:memory:` |
| `LastInsertId`/`RowsAffected` | native | `libsql_last_insert_rowid`/`libsql_changes` | unchanged |
| Platform | any cgo | cgo, Linux/macOS only (prebuilt static libs) | document in README |

### Top risk: TEXT→time.Time eager parsing

go-libsql decodes any TEXT value that matches a timestamp layout (RFC3339Nano … `2006-01-02`) into
`time.Time` regardless of the column's declared type. A user-entered `"2026-07-16"` in a TEXT column
arrives as `time.Time`; scanning that into `sql.NullString` reformats it to RFC3339Nano — silent
mutation. A characterization test (test 30 in [02 test plan]) pins the exact behavior and is the
decision gate for whether extra mitigation is needed. Working rule: **date-shaped data belongs in
`time.Time` fields, not string fields.**

**F11/FR-21 (decision #357): not fixable in the scan layer, guarded instead.** mattn parsed only
DATE/DATETIME/TIMESTAMP-declared columns; restricting go-libsql the same way needs the declared type,
which its C API does not expose (`libsql.h` has `libsql_column_name`/`_type`, no decltype), and the
original text cannot be rebuilt from the parsed `time.Time` (`…:15.5` and `…:15.500` give the same
value). `TestFR21_GuardGoLibsqlParsesTextByContent` pins: date-like TEXT reads as `time.Time`; into a
Go string it arrives as RFC3339Nano (with `CanonicalTime`, of the UTC instant); `CAST(col AS BLOB)`
returns the stored bytes exactly — the workaround for a query that must see raw text, and how the
normaliser reads. The test fails when a driver upgrade changes this, so this section gets updated.

**`PRAGMA synchronous` (F11/FR-22):** go-libsql's default is FULL (2); the mattn binary ran NORMAL
(1), its WAL default. Unchanged unless `Options.Synchronous` (`app.db.synchronous`) is set; NORMAL in
WAL mode never corrupts the database, but a power loss may drop the last commits. Local files only.

## Test cases

- Connection: `:memory:` round-trip; `MaxOpenConns(1)` determinism + characterization of pooled
  `:memory:` sharing at `MaxOpenConns(2)`; `foreign_keys` enforced (FK violation errors);
  `busy_timeout` reads back 5000; file DB reports `journal_mode=wal`; DSN builder cases
  (passthrough / `file:` prefix / `?`-reject / remote passthrough); file persists across reopen.
- Transactions: commit persists; fn error rolls back; nil fn / nil db → typed errors; **BEGIN
  IMMEDIATE serialization** (two handles on one file: writer B blocks until A commits;
  TxDeferred vs TxImmediate contrast); `ReadOnly` TxOptions via raw BeginTx → surfaced driver error;
  rollback error wrapped as DatabaseOperation.
- Scan: NULL→zero for each scalar kind; NULL→nil for pointers; JSON slice valid/NULL/invalid;
  uint-from-int64, float32-from-float64; **time-guessing characterization**; time.Time round-trip UTC.
