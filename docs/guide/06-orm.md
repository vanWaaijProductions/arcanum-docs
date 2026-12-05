# 06 — ORM

The `orm` package sits above `database` + `registry` + `filter`. It collapses orakel's three
overlapping CRUD layers (`crud_generics`, `crud_reflect`, `crud`/`*Base`) plus the parallel
`database.InsertItem*` write path into **one** implementation layer: `Session`.

## Session & generics

```go
type Session struct { /* db *database.DB; reg *registry.Registry */ }
func New(db *database.DB, reg *registry.Registry) *Session
func Init(db *database.DB, reg *registry.Registry)   // sets the package default for generics
func Default() (*Session, error)   // ErrSessionNotInitialized if Init was never called — no nil-deref (docs/00 no-panics)

// Generic API — orakel's shape preserved, but returns errors (no log.Fatal on unknown model):
func GetAll[T any](f filter.Filter) ([]T, error)
func GetAllOpts[T any](f filter.Filter, opts QueryOptions) ([]T, error)
func GetByID[T any](id uint) (*T, error)
func Count[T any](f filter.Filter) (int, error)
func Create[T any](item *T) (*T, error)
func Update[T any](item *T) (*T, error)
func Delete[T any](id uint) error            // = cascade delete (the single delete path)

// Runtime-model-name variants (generic admin handlers), on *Session:
func (s *Session) GetAllBase(info registry.ModelInfo, f filter.Filter) (any, error)
func (s *Session) GetByIDBase(info registry.ModelInfo, id uint) (any, error)
func (s *Session) GetByIDBaseNoPreload(info registry.ModelInfo, id uint) (any, error) // skips relation preload even if info.Preloads is set (R29)
func (s *Session) CreateBase(info registry.ModelInfo, item any) (any, error)
func (s *Session) UpdateBase(info registry.ModelInfo, item any) (any, error)
func (s *Session) DeleteBase(info registry.ModelInfo, id uint) error

// The named-column write: the ONE path that can write a hidden:"true" column
// (P7, decision #68a). Names may be JSON or column names; an unresolvable name,
// a relation, a non-stored compute, id and created_at are all errors, never
// silent skips. updated_at is written automatically.
func (s *Session) UpdateColumnsBase(info registry.ModelInfo, item any, names []string) error
func (s *Session) UpdateColumnsTx(tx *sql.Tx, info registry.ModelInfo, item any, names []string) error

// Tx variants: exported so callers can fold model writes into a transaction
// they control — e.g. orakel's multi-model write routes (ticket purchase,
// voucher redeem, session revocation on user update). The cascade delete path
// (below) is itself built on InsertTx/DeleteTx participating in one outer
// database.WithTransaction call.
func (s *Session) InsertTx(tx *sql.Tx, info registry.ModelInfo, item any) error
func (s *Session) UpdateTx(tx *sql.Tx, info registry.ModelInfo, item any) error
func (s *Session) DeleteTx(tx *sql.Tx, info registry.ModelInfo, id uint) error
```

`QueryOptions{Limit, Offset, OrderBy []string, Preload []string}`.

## Write path (ported from `mutations.go`)

Insert/Update, per record:

1. `PopulateStoredComputedFields` — call each stored-compute method, assign onto the struct
   (phase-1 behavior: recomputes **all** stored fields unconditionally; the dep-graph engine in 07
   replaces this).
2. Validate type + required fields (see 04).
3. Build the query directly against the model struct via registry metadata (no dual-struct
   conversion):
   - Skip `ID`, relations, computed fields, and the managed timestamps in the main loop.
   - Zero-valued FK uint → `NULL` (`shouldNullZeroUint`); a `*uint` FK field unwraps to its
     pointee first, so both a nil pointer and a non-nil pointer-to-zero write `NULL`, not the
     literal `0`.
   - Slice fields → JSON text.
   - **UPDATE** additionally skips `HiddenAlways` fields (the qr_token/secret preservation rule;
     orakel keyed this on `JsonTag == "-"`). This is why a password change is not an ordinary
     resource update: `UpdateColumnsBase` is the explicit, named-column escape hatch, and
     `views.FormItem.WriteOnly` + `arcanum/modules/admin`'s write path are its only framework consumer
     (decision #68a, `docs/10-views.md`).
   - Append `created_at` (insert) / `updated_at` columns explicitly with `time.Now()`.
4. Exec; on insert set `ID` from `LastInsertId` and the timestamps; on update, `RowsAffected == 0`
   → `RecordNotFound`, `ID == 0` → `InvalidInput`, bump `UpdatedAt`.

`Create`/`Update` wrap the insert/update **and** child upsert in a single `WithTransaction`.

## Children upsert (ported from `crud/children.go`)

`upsertChildRelations` walks each `[]Child` relation field carrying a `foreignKey:`:

- Sets the child's FK field to the parent's `ID`.
- Looks up the child model in the registry by type.
- `child.ID == 0` → insert; else → update. Recurses into the child's own children.
- A pointer-cycle guard (`visited` set keyed by pointer) terminates parent↔child cycles.
- It does **not** delete children missing from the slice (upsert only).

### Parent + children in the caller's transaction (F8/FR-12, decision #343)

`upsertChildren` cannot delete, cannot check ownership and opens no transaction of its own the
caller can extend. For a parent-with-children write in ONE transaction (admin's nested child
writes are the first caller) `orm` exports four small primitives:

| Function | Does |
|---|---|
| `(*Session).ChildrenOf(q, childInfo, foreignKey, parentID) ([]any, error)` | the parent's children (`*T`), `DefaultSort`, **no preloads**, own computes only; `q` is the pool or a `*sql.Tx` |
| `(*Session).DeleteCascadeTx(tx, info, id) (afterCommit func(), error)` | `DeleteBase`'s cascade + invalidation inside the caller's tx; call `afterCommit` (AfterDelete side effects) only after a successful commit |
| `orm.SetForeignKey(item, field, id)` | force a child's FK to the parent |
| `orm.IDOf(item)` | the `ID` field |

With `InsertTx`/`UpdateTx` and `database.WithTransaction` that is the whole write. Test coverage is
through the admin layer (`core/f8_fr12_nested_test.go`).

## Cascade delete (ported from `crud/cascade.go`)

`DeleteWithCascade(modelName, id)` — the single delete path (`Delete[T]` routes here). The whole
operation, including every nested step below, runs inside **one** `database.WithTransaction` call
(`deleteWithCascadeTx`, using `InsertTx`/`DeleteTx` for participation): a `restrict` discovered
anywhere in the tree — including after an earlier `cascade`/`setnull` step in the same delete has
already run — rolls the entire tree back together, not just the step that failed (G-38/R12):

1. Load the row (no preload, read through the transaction) for FK values + the `AfterDelete`
   receiver.
2. Collect `owns` targets: relation fields with `owns` + a set FK → `{targetModel, fkValue}`.
3. Apply **incoming** on-delete, against the same transaction: for every *other* model whose
   relation targets this model's type and carries `onDelete:`:
   - `setnull` → `UPDATE other SET fk = NULL WHERE fk = ?`
   - `cascade` → select referencing ids, recurse the cascade worker on each (same transaction)
   - `restrict` → if any referencing rows exist, return `ErrCascadeRestrict` (wrapped with context;
     HTTP layer maps to 4xx) and abort — the whole transaction rolls back, so the parent (and
     everything else touched so far in this delete) survives.
4. Delete this row.
5. Record the deleted value for its `AfterDelete` step (see below) if it implements `AfterDeleter`.
6. Recurse into the collected `owns` targets (same transaction).

Once the transaction has **committed**, `AfterDelete()` is invoked (e.g. File removes its JPEG) for
every row collected in step 5, in delete order. Side effects are deferred until after commit on
purpose: firing them mid-transaction would leave a filesystem change the database no longer agrees
with if a later step in the same delete rolls everything back.

`AfterDeleter interface { AfterDelete() }`; `ErrCascadeRestrict` is a sentinel (`errors.Is`).

## Change events (decision #437)

A `Session` made with `orm.Options.Changes` set to a `*changes.Bus` announces what it writes. A session
without a bus (`New`, every session in the existing tests) does nothing: no list, no lookup, no log.

Each row write notes a `changes.Change{Resource, Op, ID, Fields}` right after its SQL succeeded. The
resource is the model identifier (`page`, `nav_link`). There are five places, and every
other write reaches one of them:

| Place | Change |
|---|---|
| `InsertTx` (also `Create`, `CreateBase`, nested child inserts) | `insert`, the new id |
| `UpdateTx` (also `Update`, `UpdateBase`, nested child updates) | `update`, the id, and the JSON names of the columns that changed |
| `updateColumnsTx` (`UpdateColumnsBase/Tx`, recomputed parent rows, `Recompute`) | `update`, the id, the columns named |
| `deleteRowTx` (`DeleteTx`, and every row of a cascade delete) | `delete`, the id |
| the cascade "set null" update | `update`, id `0`, the foreign-key column; only if it reached a row |

`Fields` leaves out `hidden:"true"` columns (the generic update never writes them) and the managed
timestamps. An `update` with nothing in `Fields` means a row was written and no column differed.

The notes sit on a list that belongs to the transaction. When the transaction commits the list is
published as one batch, in write order; when it rolls back, nothing is published. So a cascade delete is
one batch, and a "restrict" that fails the delete publishes nothing. Above 10,000 changes the list is
cut down to one change per resource and operation, with id `0`, and the batch is marked `Truncated`.

Only a transaction opened by `database.WithTransaction` can be followed. A write on any other
`*sql.Tx` still works, but its changes are dropped and one warning per call site is logged.

How a module subscribes, what a handler may do, shutdown, and what is not seen (raw SQL, a session
without a bus) are in `docs/18-change-events.md`.

## Query path (ported from `query.go`)

`QueryAllWithFilter` / `QuerySingle` / `QuerySingleNoPreload` / `QueryWithOptions` / `CountWithFilter`.
Differences from orakel: default sort comes from `ModelInfo.DefaultSort` (not `ResourceConfig`);
scans target the model struct directly via `orm/scan.go` (composing `database.NullableScanner` +
`AssignScanned` per `FieldInfo`, plus the `created_at`/`updated_at` convention columns); on-read
computes run via `orm/compute.go` (07).

Query options: `LIMIT n` when `Limit > 0`; offset-only queries emit `LIMIT -1 OFFSET n` (SQLite
requires a LIMIT with OFFSET); `-field` in `OrderBy` → `field DESC`; `OrderBy` field names resolve
via the field→column map (both Go name and column name accepted).

`DefaultSort` applies everywhere a model's rows are fetched without an explicit `OrderBy`,
including inside preload: `orm/preload.go fetchWhereIn` (the one-to-many batch-`IN` query behind
`preloadOneToMany`) passes `info.DefaultSort` the same way `queryAll` does, so e.g. `page.section`'s
`DefaultSort ["sequence"]` orders a preloaded `Page.Sections` slice, not just a top-level
`GetAll[Section]` (R13).

**Every configured preload path runs, and sibling paths compose (F7, decision #334).** The
preload list (`QueryOptions.Preload`, else `ModelInfo.Preloads`) is folded into a **tree** before
anything is fetched (`buildPreloadTree`: first-seen order, exact duplicates collapse, empty
segments skipped). Each relation is fetched ONCE per level and every requested sub-relation is
loaded onto that one fetched set: `["Sections", "Sections.Page", "Sections.Production", "Sections.Production.Poster"]` gives every section its `Page` AND its `Production` AND the
production's `Poster`. Before F7 each path re-fetched `Sections` and overwrote the parent's
field, so only the last path's sub-relations survived (the regression B2a found: the old
orakel-side line had fixed it in `ce71d77`, never merged to main). A many-to-one relation
recurses through the **pointer** set, so a bare-struct relation's nested relations reach the
value that is assigned (they used to land on copies). Two mechanisms bound the walk: the tree is
finite (each recursive step descends one level, so a cyclic relation graph is followed exactly as
far as the paths ask) and the **depth cap** (`maxPreloadDepth` = 5 hops). The P3 `visited` set
(decision #58) is gone: the tree makes duplicates impossible. Guarded by
`core/orm/preload_tree_test.go`, `TestPreload_PathsSharingAHeadHopAllRun`,
`TestPreload_CycleTerminates`.

**Computed fields run once, over the finished graph (F7, decision #334).** `fetchWhereIn` does not
compute rows as they are scanned (the old line's `3f2d5bb`). After preloading, `computeGraph`
walks the SAME tree the read loaded — never a related model's own declared `Preloads`, which
nobody loaded — and computes children before parents (a parent compute may read a relation's
computed field), each in-memory row exactly once even when several parents share one fetched
pointer. An unloaded bare-struct relation (zero FK) stays the zero value: computing it would turn
a zero `File` into one with `url: "/uploads/"`, defeating `omitzero`. `GetByIDBaseNoPreload`
computes the row's own fields only.

**A nil or unbound `*Session` returns `database.ErrConnectionClosed`** from every exported method
and session-bound generic (F7/FR-9, decision #337) instead of panicking; `DB()`/`Registry()`
return nil and `SetDepGraph` is a no-op on a nil receiver.

A `NULL` slice column scans to an **empty non-nil slice** (`AssignScanned`'s `*sql.NullString`
branch, invalid/empty text → `reflect.MakeSlice(t, 0, 0)`), not `nil` — the one deliberate exception
to "NULL → zero value (non-pointer) or nil (pointer)" elsewhere in this file and in `docs/02`. A
non-pointer slice field has no pointer to be nil *into*, so it follows the "zero value" branch of
that rule instead — for a slice, the zero value most callers actually want is "empty", not "unset";
`[]byte` JSON-marshaling and range loops both treat nil and empty slices identically, so nothing
downstream distinguishes them. This is accepted-default #29's "document the deliberate choice"
branch, not a bug.

## Filter DSL (`orm/filter`, near-verbatim from orakel)

- `Condition [3]any{field, op, value}`; `Filter []any`; `Or []any`; `And []any`. Raw `[3]any` is
  accepted as a `Condition`.
- 11 operators: `=`, `!=`, `>`, `<`, `>=`, `<=`, `in`, `not_in`, `contains`, `is_nil`, `is_not_nil`.
- `BuildClause(filter) (sql, args)`: field names → snake_case + quoted; `in`/`not_in` expand
  placeholders (empty slice → clause dropped); `contains` → `LIKE %v%`; `is_nil`/`is_not_nil` take no
  args; nested `Or`/`And` parenthesized.
- `FilterSlice[T](items, filter)`: in-memory evaluation with matching semantics (numeric-aware
  compare, case-insensitive contains, zero-value is_nil).
- `ValidateFilterFields(allowed, filter)` / `ValidateOrderByFields(allowed, orderBy)`: allowlists,
  **deny-by-default (decision #16, migration `00-DECISIONS.md` #16)**. A nil or empty `allowed`
  slice means every referenced field fails validation — not "validation disabled" as arcanum
  originally (and orakel still) has it. A filter/order-by with no field references at all still
  passes trivially (there is nothing to deny). Callers that genuinely want every field to pass
  must say so explicitly with the `filter.AllowAll` sentinel. Both camelCase and snake_case
  accepted; qualified `table.field` checks the last segment.
- `ParseFilterJSON(str)`: `[["field","op",value], {"or":[...]}, {"and":[...]}]`; empty string → nil;
  malformed → error. The internal operators `ieq`/`in_select` (any spelling, any depth) → error
  ("not allowed in a request filter"); every other operator parses exactly as before (F12/A2).
- **`BuildClause` is fail-open** and must never build an authorization predicate: an empty
  `in`/`not_in`, an unknown operator (the internal ones included) and a non-string field are
  *dropped*, and a filter whose every condition is dropped yields `""` — every row. Request
  filters keep that (unchanged semantics; `TestBuildClauseFailOpenIsUnchanged`).
- **`BuildStrict(filter) (sql, args, error)`** (F12/A2, design FR-21) is the fail-closed builder a
  row policy compiles to: unknown operator, malformed condition or element → `ErrStrictFilter`;
  `in []` → `0`, `not_in []` → `1`; empty `Or` → `(0)`, empty `And`/`Filter` → `1` (never `""`);
  `contains` escapes `% _ \` (`LIKE ? ESCAPE '\'`); plus the internal operators
  `ieq` (`LOWER(col) = LOWER(?)`, string value) and `in_select` (`col IN (<filter.Subquery.SQL>)`,
  a Go-only value type no JSON can produce).
- **ORM read path (F13/A5, decision #391):** a caller filter that uses an internal operator
  anywhere (`filter.UsesInternalOps`) is compiled by `BuildStrict` in `GetAll*`/`GetByID*`/count/
  preload/`ChildrenOf` (one helper, `whereClause`); a strict refusal is an error, never "every
  row". Every other filter still compiles through `BuildClause`, unchanged
  (`TestA5InternalOperatorsCompileStrictInTheORM`).

## Authorization policies (F12/A3 declared and validated; F14/A6 reads and A7 writes enforced)

- `core/authorization` (stdlib-only leaf): `Principal` (`Anonymous` = zero value, `System(reason)`,
  `Internal(userID, admin, grants)`, `Portal(userID, normalizedEmail)` — never admin, never
  grants — and `Capability(name, scope)`; constructors panic on invariant violations), the closed
  `Rule` set (`Deny`, `Anyone`, `Grant`, `PortalOwner`, `OwnerID`, `Cap`, `Through`, `Where`,
  `AnyOf`, `AllOf`, `Member`) and `Policy{Read, Create, Update, Delete, Fields}` — an unset row
  rule denies, an unset `FieldRule.Read`/`Write` inherits the row Read/Update rule.
- `registry.Registration.Policy` → `ModelInfo.Policy` (a clone). Boot step 3 runs
  `Registry.ValidatePolicies(grants)` with the grants declared by `GrantDeclarer` modules; it
  refuses unknown/mistyped columns, undeclared grants, `Through`/`PortalOwner` in `Create`,
  `Through` parents that are unregistered, policy-less or cyclic, `Where` outside an `AllOf` with
  a principal-bound sibling or with a non-public operator, empty combinators, field rules on
  unknown or `hidden:"true"` fields, `Cap`'s dotted path form (until read enforcement resolves it), and `Member`'s
  own list below.
- **No rule may name a STORED compute column** (`compute:"…" store:"true"`), on the model itself or
  as one of a `Member` membership's columns. Such a column exists in the table, so it used to pass
  the "unknown column" check — but a write is judged BEFORE the computes run and the compute then
  overwrites the column (`orm.checkCreate`/`checkUpdate` versus
  `applyStoredComputesInsert`/`Update`), so the row that is stored is not the row the rule judged: a
  caller could supply a scope it is a member of, pass `Create`, and have the compute store a scope
  it is not a member of. Boot refuses the declaration and names the model, the column and the
  compute method. A field rule *on* a stored compute is still fine (a stored compute is never
  written by a caller; hiding it from some principals is an ordinary read rule).
- **Models without a `Policy` — every model today — are untouched** by everything below, for
  every principal and for unbound sessions alike (no predicate, no field check, no serializer
  change).

### The `Member` rule (decision #430)

A `Through` chain only ever walks from a child to a parent it already has a foreign key to; it
cannot say "this row belongs to a scope in which the caller holds some *membership*, recorded in a
third table." `Member` adds exactly that, as a fifth principal-bound rule next to `PortalOwner` and
`Through`:

```go
authorization.Member("production_id", authorization.Membership{
    Model:   "stage_contact", // identifier of the membership model (a registered model)
    Subject: "email",         // membership column matched to the portal principal's e-mail, case-insensitive
    Scope:   "production_id", // membership column holding the scope the membership grants
    Level:   "access",        // membership column holding the level (string)
    Active:  "active",        // optional bool column that must be true; "" = no such column
    Levels:  []string{"viewer", "editor", "manager"}, // least privileged FIRST; any other value grants nothing
}, "editor") // minimum level for THIS rule
```

The first argument is the column of the protected row that names the scope (`production_id` on a
child row; `id` on the scope model itself — see the production/todo/note worked example in
`core/orm/policy_member_test.go`). The row is admitted for a **Portal** principal with a non-empty
e-mail when that column's value is in `SELECT <Scope> FROM <Model> WHERE <Subject> matches the principal's e-mail (case-insensitive, the same`ieq` operator `PortalOwner`uses) AND <Active> is true (if given) AND <Level> is at or above the minimum`. Internal (non-admin), anonymous and
capability principals are always denied; admin and System keep the implicit bypass like every rule.

- **Compiles like `Through`.** Reads (list, count, `GetByID`, caller-filter checks) compile to
  `column IN (SELECT ...)` with `filter.BuildStrict` and `quoteIdent` — never string concatenation.
  Unlike `Through`, the subquery is a **fixed, principal-bound predicate against the membership
  table directly**, not the membership model's own (policy-filtered) Read rule: the membership
  table's own policy, if it has one, is never consulted for this lookup. That is safe because the
  predicate is bound to the caller's own e-mail and only ever yields scope ids — and it is exactly
  what makes `Member` safe to use on `Create` (unlike `Through`/`PortalOwner`, which boot refuses
  there): nothing the caller writes into the new row can influence which rows the membership
  subquery matches.
- **Writes use `rowAdmits`** with a per-row `COUNT(*)` query on the same `queryer`, so it sees the
  write's own transaction — again the same shape `Through` already uses. `Update` is judged before
  AND after the change (moving a row into a scope the caller is not a member of is refused); field
  Read/Write rules and marshal gating go through the same function, so a field whose `Member`
  minimum the caller does not meet is simply absent from JSON. The other half of a `Member` field
  rule, which is easy to be surprised by: an **`ORDER BY` on that field is refused with
  `ErrFieldNotReadable` for EVERY portal caller**, including one who exceeds the minimum. A `Member`
  field rule compiles to a predicate, and an order-by needs a field readable on *every* row
  (`checkCallerFields`), so a portal list cannot be sorted by such a column at all. A *filter* on it
  is allowed: the field rule's own predicate is ANDed in, so the filter can only match rows where
  the field is readable.
- **The serializer memoises the membership lookup per request.** The row rule and every field rule
  are evaluated per row, so a list of N rows with a row rule and two member-gated fields used to
  cost 3N `COUNT(*)` queries whose answers were identical (measured: 108 queries for 36 rows). They
  are now answered from a memo that belongs to ONE `Session` — one principal, and one request in a
  handler, since the admin and the cms render routes bind a Session per request with `Session.As` —
  keyed by the whole query with its bound values. So the count is constant in the number of rows
  (2 for that example, whatever N is), a membership revoked between two requests is seen by the
  next one, and an answer is never reused for another principal. The deliberate limit: a membership
  revoked *in the middle of* serializing one response is not seen by the rest of that response. The
  write path never consults the memo — `rowAdmits` queries every row against the write's own
  transaction, as before — and neither does `Through`, whose per-row `COUNT(*)` is unchanged.
- **Zero and NULL never match, on either side.** `NULL IN (...)` is never true, and a `NULL` scope
  in the membership table fails the subquery's own `Scope > 0` condition. A zero *foreign key* is
  stored as NULL only when the field's name ends in `ID` and the model declares a relation field
  whose `foreignKey:` tag names it (`orm.shouldNullZeroUint`); a scope column with no such relation
  — a lean membership or child model — stores the literal `0`, which an administrator produces by
  saving a membership without picking a scope. The rule therefore excludes `0` explicitly and in
  both directions: the compiled subquery takes only membership rows whose `Scope` is `> 0`, and the
  in-memory row check refuses a protected row whose own scope column is `0` before it queries the
  membership table at all. Read and write agree, so no row a list returns is refused by the
  serializer afterwards (`TestEveryListedRowSurvivesTheMarshalGate`).
- **The ORDER of `Levels` is the hierarchy** — stated here once, because the code cannot state it
  for you. `Levels[0]` is the LEAST privileged level, and a rule's `minimum` admits that level plus
  every level declared *after* it (`orm.memberLevelsAtOrAbove`). Write the list least-privileged
  first; a list written the other way round (`manager, editor, viewer` with `minimum: "editor"`)
  inverts the hierarchy and lets a viewer satisfy an editor rule. Boot refuses what it can see: a
  level that is not in its stored normal form — lower-case, no surrounding whitespace, no control
  character, because the membership column is compared exactly and any other spelling silently
  matches nothing — and **two different orders for one membership model**, which is two hierarchies
  over one table. The direction of a single declaration is not checkable, so declare the
  `Membership` value ONCE (a package-level value, as the worked example below does) and share it:
  that makes the order a single fact instead of something each rule repeats.
- **Case folding is ASCII-only** (SQLite's `LOWER`, the same limit `PortalOwner` already has): an
  e-mail that differs only in non-ASCII casing may not match. Documented, not fixed, by design.
- **Composition.** `Member` counts as principal-bound, so a `Where` sibling is accepted directly
  inside the same `AllOf`; it composes inside `AnyOf`/`AllOf` next to any other rule, and a
  `Through` chain's parent may have a `Member` Read rule (a child reached through a scoped parent).
- **Boot validation** (`registry.ValidatePolicies`) refuses: an unregistered membership model; a
  missing, unknown or mistyped `Subject`/`Level` (string), `Scope` (integer) or `Active` (bool,
  only checked when given) column; any of those columns being a stored compute; empty or duplicate
  `Levels`; a level outside its stored normal form; two orders of one membership model's `Levels`;
  a minimum outside `Levels`; and the protected row's own scope column unknown, non-integer or a
  stored compute — independently of each other, so a single bad rule can report several violations
  at once. A model whose Read rule is `Member` and whose Create/Update/Delete are left unset keeps
  the ordinary deny-by-default.

Worked example (generic names, the shape `core/orm/policy_member_test.go` tests): a `stage`
repository has a scope model (`production`), a membership model (`contact`: `email`, `access`,
`active`, `production_id`), a child scoped by the same column (`todo`), and a note reached
`Through` the todo:

```go
membership := authorization.Membership{
    Model: "contact", Subject: "email", Scope: "production_id", Level: "access", Active: "active",
    Levels: []string{"viewer", "editor", "manager"},
}
productionPolicy := &authorization.Policy{Read: authorization.Member("id", membership, "viewer")}
todoPolicy := &authorization.Policy{
    Read:   authorization.Member("production_id", membership, "viewer"),
    Create: authorization.Member("production_id", membership, "editor"),
    Update: authorization.Member("production_id", membership, "editor"),
    Delete: authorization.Member("production_id", membership, "manager"),
}
// A child that CASCADES with its parent needs its own Delete rule: an unset
// rule denies, and every cascaded row is checked against its own model's
// Delete rule, so with Read alone a manager's delete of a todo is refused as
// soon as one note hangs off it (and the whole transaction rolls back).
notePolicy := &authorization.Policy{
    Read:   authorization.Through("todo_id", "todo"),
    Delete: authorization.Through("todo_id", "todo"),
}
```

`core/orm/policy_member_test.go` has both halves: its own `member_note` fixture deliberately leaves
`Delete` unset, to prove that the cascade really is refused
(`TestMemberDeleteNeedsManagerAndCascades`), and `TestMemberCascadeChildNeedsItsOwnDeleteRule` runs the
policy printed above and shows the manager's delete going through.

### Principal-bound sessions and READ enforcement (F14/A6, decisions #395–#398)

- **Session split.** `Session` is a small value over a shared core (dependency graph, unbound
  mode, logger). `s.As(p)` returns a new Session bound to exactly `p`; the parent is unchanged.
  `s.Principal()` reports `(p, bound)`. `New`, `NewWithOptions`, `Default()` and the module root
  session every `Init` receives are **unbound**.
- **Unbound sessions on a policy model.** `Options.UnboundPrincipal` / config.json
  `app.orm.unbound_principal`: `deny` (default; also `""` and any unknown value passed to
  `NewWithOptions`) answers `ErrNoPrincipal` on every entry point; `warn` logs one WARN line per
  (model, operation, caller file:line) and proceeds as System. `core.New` refuses an unknown value.
  The package generics (`GetAll`, `Create`, …) run on `Default()`, which is always deny.
- **Reads.** `GetAll*`, `GetByID*` (incl. `NoPreload`), `Count*`, `ChildrenOf`, preloads and the
  `Session*` generics AND the compiled `Policy.Read` into the query. Rules compile to
  all / none / a predicate built ONLY with `filter.BuildStrict` (`PortalOwner` → `ieq`,
  `Through` → `in_select` over the parent's Read rule, `Where` → its condition; an empty `IN` is
  no row). System and an internal admin (`Principal.IsAdmin`, i.e. `Role.AdminAccess`) pass
  every rule. An unreadable row reads as `RecordNotFound`, exactly like a missing one; `count`
  equals `len(list)` under every principal.
- **Caller filter / order-by fields.** For every principal but System a filter or order-by may
  name only fields the principal may read (a filter is a read oracle), else
  `ErrFieldNotReadable`: `hidden:"true"` is never readable (admin included), `hidden:"public"`
  only for internal principals, a `FieldRule.Read` narrows. A row-dependent field rule (e.g.
  `PortalOwner`) is ANDed into a filter that names the field; an order-by needs the field
  readable on every row. Unknown columns and columns qualified with another table are refused.
  Framework-built conditions (id lookups, FK preloads, `ChildrenOf`) are not field-checked.
- **Preloads.** A serializable relation to a policy model is loaded under the same principal,
  so unreadable rows are absent from the graph. A `hidden:"true"` relation is a **compute input**:
  it and everything beneath it load as System and are never serialized, so a compute such as
  available seats is identical under every principal. The preload cache is keyed by principal
  scope, so a System-loaded compute input is never served to a filtered relation.
- **Compute-input boot rule** (part of `ValidatePolicies`): a computed field whose `depends:`
  path reaches a policy model through a SERIALIZABLE relation refuses boot (it would vary by who
  asks). Tag the relation `hidden:"true"` and add a separate relation if the rows must be shown.
- **Serializer.** `MarshalMap`/`MarshalToJSON` refuse an unreadable top-level row
  (`ErrNotReadable`), drop unreadable nested rows, and emit a field only if its field Read rule
  admits the principal for that row (evaluated in memory; `Through` checks the parent row under
  the parent's Read rule with one `COUNT` query; uncertain values evaluate to "no", rules are
  monotone so that fails closed). `hidden:"true"` is never emitted; `hidden:"public"` only to
  internal principals.
- **Writes (A7, decisions #399–#400).** Every write entry point (`InsertTx`, `UpdateTx`,
  `DeleteTx`, `UpdateColumns*`, `CreateBase`/`UpdateBase`/`DeleteBase`, `DeleteCascadeTx`, the
  generics) refuses an unbound session on a policy model (`ErrNoPrincipal`). For any other
  principal but System and an internal admin:
  - **Create**: the `Create` rule on the new row, and the field `Write` rule of every field the
    row sets (non-zero), in memory (`Through` in a field rule is evaluated against the database
    inside the write's transaction, under the parent's Read rule).
  - **Update / UpdateColumns**: the before-row is read under the principal first: unreadable →
    `RecordNotFound` (404, no existence oracle); then the `Update` rule must admit the row
    BEFORE and AFTER the change (moving a row out of scope is `ErrForbidden`), and every changed
    field (the named columns for `UpdateColumns*`) with a field `Write` rule must pass it before
    and after. Readable but refused → `ErrForbidden` (403). For `UpdateColumns*` the "after" row
    is the before-row with ONLY the named columns taken from the item, i.e. the row that will be
    stored (F15, decision #405; before that the item itself was judged, and crafted unwritten
    fields could move the stored row out of scope).
  - **Delete**: unreadable addressed row → `RecordNotFound`; then the `Delete` rule on every row
    the cascade deletes (the addressed row, `onDelete:cascade` referrers, `owns` targets) and the
    referrer's `Update` rule (plus its FK field's `Write` rule) on every row `onDelete:setnull`
    detaches. One refusal fails the whole transaction: never a partial cascade.
  - **Nested writes** (`CreateBase`/`UpdateBase` children, admin's F8 nested child writes): each
    child is checked against its own policy with the SAME principal; a refused child rolls the
    parent back.
  - The write itself and its internal reads (before-row, invalidation, cascade) run as a System
    copy of the session whose `origin` is the caller, so derived data is never computed from a
    filtered view. `Recompute` always runs as System.
- **`MayRead(info)`** (F15/A8): whether the bound principal could read ANY row (its Read rule does
  not compile to "no row"; a predicate counts even if it matches nothing). Reads no rows; unbound
  on a policy model is `ErrNoPrincipal`. The admin module's `GET /resources` filters on it.
- **`MayWriteField(info, jsonName)`** (F16/A9): whether the bound principal could change that
  field on ANY row: false when the row Update rule or the field's Write rule compiles to "no
  row", and for `hidden:"true"` and computed fields (except System). A relation field (a child
  list, a join-model list, a pointer or bare-struct relation) follows the same rule as a plain
  field; the child rows are judged by the child model's own policy when they are written.
  Conservative like `MayRead`; reads no rows; unbound on a policy model is `ErrNoPrincipal`. It
  feeds the admin's per-principal `read_only`; the write itself is still judged row by row.
- **`MayWrite(info, op)` and `MayWriteRow(info, op, row)`** (G9; `op` is `orm.WriteCreate`,
  `WriteUpdate` or `WriteDelete`): whether the op's row rule can admit SOME row for the bound
  principal (reads no rows; conservative like `MayRead`), and whether it admits THIS row (in
  memory, like A7; only a `Through` rule reads). Row rule only: field Write rules and the after-row
  are judged by the write. A policy-less model, an admin and System may; unbound on a policy model
  is `ErrNoPrincipal`; an unknown op or a row of another type is an error. The admin module asks
  them before it runs a grant-safe hook or row action (docs/12).
- **Grants in principals** (F16/A9): with `auth.grants.enabled` every internal gate publishes
  `Internal(user, admin, grants)` with the role's declared grants, so `authorization.Grant(name)` rules
  admit grant holders. Without it no principal holds a grant.
- **`require_policies`** (F16/A10): `core.Config.RequirePolicies` makes boot refuse every
  registered model without a `Policy` (auth's identity tables exempt by type; others via
  `PolicyExempt` with a reason). Recommended with the default `unbound_principal: deny` for new
  sites; the staged path for existing sites is in docs/01-config.md.
- **Request principals** (F15/A8): every route mode publishes one (`docs/09-modules.md`), so a
  handler binds `session.As(middlewares.PrincipalFrom(c))`; a handler that ran after a refusal
  holds `Anonymous()` (or the ungranted principal its gate published) and gets nothing more.
- **Coverage gate.** `core/orm/entrypoints_a6_test.go` parses the package and fails when an
  exported `*Session` method or package function is missing from its policy table; every read
  entry point runs in the per-principal matrix of `policy_a6_test.go`.

## Serialization (registry-driven, new — replaces dual-model JSON)

See 06-serialize below; details also in this section's test list. `ApplyUpdate[M]` (partial pointer
merge) and `ToResponse`/`ToResponseSlice` (explicit DTO mapping) port from orakel
`orm/request.go`/`response.go`, with one change: `toResponseType`/`toResponseSliceType` panicked on
a nil/non-pointer model, a pointer to a non-struct, or a non-slice/non-struct-element input; per
docs/00's no-panics rule those are now returned errors, so `ToResponse[M, R](*M) (R, error)` and
`ToResponseSlice[M, R]([]M) ([]R, error)` both gained an error return (Group 0, R27).

### Serializer

```go
type Scope int // ScopeAdmin (sees hidden:"public"), ScopePublic (redacts it)
func (s *Session) MarshalMap(item any, scope Scope) (map[string]any, error)
func (s *Session) MarshalToJSON(item any, scope Scope) ([]byte, error)
func (s *Session) UnmarshalInto(data []byte, item any) error
```

- Keys are the registry `JSONName` (snake_case). No `json` tags on models.
- **Addressability (F8/FR-11).** A `[]T` relation's elements are rendered through their address,
  and a struct passed to `MarshalMap` by value is copied into an addressable value first. Before
  F8 an element (or by-value struct) holding a bare-struct relation (orakel's `Section.Page`,
  `PhotoPerson.Photo`) panicked in `reflect.Value.Addr`, which admin get/list turned into a 500.
  Tests: `core/orm/serialize_addressable_test.go`, `core/f8_fr11_marshal_test.go`.
- `HiddenAlways` fields are never emitted; `HiddenPublic` fields are emitted for `ScopeAdmin`,
  omitted for `ScopePublic`.
- Computed fields are included (values already populated on read).
- Relations recurse using the *related* model's own visibility; nil pointer relations are omitted;
  `time.Time` → RFC3339.
- `UnmarshalInto` maps snake_case → field; `HiddenAlways` and computed fields are never settable from
  input; unknown keys ignored; type mismatch → error.

### ApplyUpdate

`ApplyUpdate[M](model *M, update any)` copies each **non-nil pointer** field of `update` onto the
matching model field, with numeric conversion and pointer-target handling. Nil pointers are skipped
(partial update).

## Test cases

- **filter**: each operator → SQL+args (in/not_in expansion, empty-slice drop, contains→LIKE, is_nil
  no-args); Or/And nesting parenthesization; snake_case + qualified quoting; `FilterSlice` parity per
  operator; allowlist (nil/empty denies every referenced field, `AllowAll` sentinel disables
  validation, camel+snake, qualified last-segment); ParseFilterJSON
  (conditions/or/and/nested/empty/malformed **top-level JSON, and malformed *elements* inside an
  otherwise-valid array — wrong arity, non-string field/op, unknown group key, non-array group value —
  each errors rather than being silently dropped, accepted-default #26**).
- **CRUD/query**: Create sets ID+timestamps; GetByID round-trip; GetAll+Count consistency; Update
  RowsAffected-0→NotFound, ID-0→InvalidInput, UpdatedAt bump, HiddenAlways not clobbered; zero-FK→NULL
  + `is_nil` finds it (**both a bare `uint` FK and a `*uint` FK — nil pointer and non-nil
  pointer-to-zero — accepted-default #28**); limit/offset(LIMIT -1)/`-field` DESC/DefaultSort;
  children upsert (new/mixed/cycle-guard); stored computes on write + non-stored on read +
  missing-method error; Tx variants roll back with the outer tx; **the generic API
  (`GetAll`/`GetByID`/`Count`/`Create`/`Update`/`Delete`, and `Default()` itself) returns
  `ErrSessionNotInitialized` instead of nil-dereferencing when `Init` was never called
  (accepted-default #27)**.
- **cascade**: `owns` deleted after parent (nil/zero FK skipped); two independent setnull referrers
  nulled, rows survive; cascade child deleted; restrict → `ErrCascadeRestrict` + parent survives, owns
  never starts; **restrict discovered after a cascade step already committed rolls the whole delete
  back — parent, the already-cascaded sibling, and every setnull all restored (G-38/R12)**;
  `AfterDeleter` invoked once per row, only after commit, and never on a rolled-back delete.
- **serializer**: snake_case keys with zero json tags; hidden:"true" never emitted, hidden:"public"
  admin-only; computed fields present; relation recursion honors related visibility, nil ptr omitted;
  UnmarshalInto ignores hidden/computed/unknown, errors on type mismatch; ApplyUpdate pointer-merge;
  ToResponse port.
- **preload**: m2o ptr hydrated (list+single, missing row→nil); o2m batch-IN, nested `"A.B"`; depth-5
  stop, circular config terminates, **every configured path runs — a prefix + its extension, and two
  siblings under one head hop, all hydrate (decision #58)**, request-cache hit; **o2m batch-IN honors the child model's
  `DefaultSort` (a `page.section`-shaped fixture with a `sequence` column, inserted out of order,
  preloads in sequence order — R13, via both the single-record and list preload paths)**.
