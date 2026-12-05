# 07 — Computes (redesign spec)

This is the flagship redesign. **Phase 1 ported the current behavior as-is** (`orm/compute.go` +
the now-retired `populateStoredComputes`) so the ORM worked before this chapter's replacement shipped.
**P12 has now shipped everything this chapter specifies**:

- **S1** (`registry.DepGraph` / `BuildDependencyGraph`, `registry/depgraph.go`) — the static
  dependency graph described in "Dependency graph" below, wired into `arcanum.App`'s Boot as a
  fail-fast check.
- **S2** (`orm/invalidate.go`) — the write-time invalidation algorithm described in "Write-time
  invalidation" below, replacing `populateStoredComputes` entirely (it no longer exists).
- **S3** (`orm/recompute.go`, `examples/demo/models.Playlist.LatestTrackTitle`,
  `examples/demo/recompute.go`) — the backfill engine described in "Backfill CLI" below, and the
  relation-crossing proving-ground compute on `examples/demo`.

The rest of this chapter is written in the present tense as a description of the shipped
mechanism.

## Former behavior (what P12 replaced)

Three disconnected mechanisms, no shared dependency model:

1. **Non-stored computes** — recomputed via reflection on **every read**. `orm` calls
   `ComputeModel(result)` after each query; it walks the struct's compute fields (and every preload
   relation path) calling `MethodByName`. No caching; `GetByType` was a linear scan per relation.
2. **Stored computes** — recomputed **unconditionally on every write** (`PopulateStoredComputedFields`
   ran every stored-compute method regardless of what changed). Correctness silently depended on the
   needed inputs being populated at write time (e.g. `Showtime.ComputeName` needs `Production`
   preloaded, or it wrote a wrong stored value).
3. **`depends:"..."` is dead metadata** — parsed, stored, baked into generated code, and read by
   nothing. It looks like Odoo `@api.depends` but does nothing.

### The manual-recompute jank (the concrete pain)

`Showtime.NextAutoStatus()` derives `sold_out`/`almost_sold_out`/`on_sale` from seat counts but is
**not** a compute field. Every code path that changes ticket counts must manually reload the showtime,
call `NextAutoStatus()`, compare, and persist. This is copy-pasted at three sites:

- `routes/tickets/tickets.go` (purchase)
- `routes/tickets/redeem.go` (voucher redeem)
- `scheduler/expiry.go` (reservation expiry)

…and the source literally carries a `// Refund TODO: call this after marking refunded` note for a
**fourth, missing** site — a latent bug where a refund won't reopen a sold-out showtime. Any new path
touching ticket counts must remember to wire this by hand.

## The shipped design

### Dependency graph (built once at startup) — SHIPPED, P12 S1

The registry builds a static graph from `FieldInfo.Depends` (`registry/depgraph.go`):

- **Nodes**: `(model, field)` for every computed (stored or non-stored) field.
- **Local edge**: `depends:"Price"` on `Ticket.Total` → edge `Ticket.Price → Ticket.Total`.
- **Relation-path edge**: `depends:"Tickets.Status"` on `Showtime.Status` means "when field `Status`
  of a related record reachable via the `Tickets` relation changes, recompute `Showtime.Status` on
  the affected `Showtime` rows." Resolving *which* rows requires walking the FK backwards (the
  child's `foreignKey:` → parent id), which the registry metadata already encodes.
- **Cycle detection** at build time, scoped to the STORED-compute-only induced subgraph: a cycle
  among stored computes is a **startup error** (fail-fast, like a bad migration). A cycle that
  passes only through a non-stored, read-time-only node is not an error — that node's value is
  never diffed or persisted, so it can never itself trigger a write-time recompute.

```go
// registry/depgraph.go
type DepGraph struct { /* ... */ }
func BuildDependencyGraph(r *Registry) (*DepGraph, error)  // errors on a stored-compute cycle
func (g *DepGraph) Nodes() []Node
func (g *DepGraph) Edges() []Edge
func (g *DepGraph) EdgesFrom(model, field string) []Edge
func (g *DepGraph) StoredTopoOrder() []Node
```

`arcanum.App.Boot`'s validate step builds this graph (after `views.ValidateSet` and
`registry.ValidatePreloads`, decision #27's ordering) and hands it to the app's own `orm.Session`
(`Session.SetDepGraph`) for write-time invalidation to reuse rather than rebuild.

### Write-time invalidation — SHIPPED, P12 S2 (`orm/invalidate.go`)

`populateStoredComputes` no longer exists — this is what replaced it. Three entry points, one per
write primitive that owns a row's own INSERT/UPDATE/DELETE statement, all inside the write's own
transaction:

1. **Insert** (`InsertTx`, `orm/mutations.go`): an insert has no prior row to diff against, so
   every stored field is computed unconditionally, in the graph's topological order restricted to
   the model — docs' original "for insert: all", unchanged from phase 1's own behavior for this
   case. Once the row is written, any relation-crossing edge sourced from it is walked to recompute
   the affected parent row(s).
2. **Update** (`UpdateTx`): loads the row's **current, pre-write snapshot** inside the same
   transaction (`querySingleNoPreloadTx`) — the one query this adds beyond phase 1, a deliberate
   tradeoff — diffs it against the caller's new values to get the **changed field set**, and
   recomputes ONLY the stored fields the graph says depend on one of them, in topological order (a
   local chain, e.g. `Name -> Slug -> Greeting`, settles in one pass). A field whose recomputed
   value doesn't actually differ is not marked changed and does not cascade further. Once the row's
   own UPDATE has run, any relation-crossing edge sourced from a changed field is walked outward.
3. **Delete** (`deleteWithCascadeTx`, `orm/cascade.go`): the row's pre-delete snapshot (already
   loaded for FK/`AfterDelete` purposes) seeds the changed-field set with the record's own field
   values — docs' original "the record's identity, to fire reverse-edge recomputes on parents" — so
   a parent's stored aggregate reopens exactly as it would if the child had never existed.

Resolving affected parent rows for a relation-crossing edge walks the FK **in the same
transaction**, consulting both the old and new foreign-key value on an update (so reparenting a
child mid-update recomputes both the old and the new parent). A recomputed field that is itself a
dependency of another node — local or relation-crossing — cascades outward (`recomputeAffectedRow`,
`cascadeCrossRelation`), still inside the transaction, still deduplicated per `(field, row id)` so a
diamond in the graph is never recomputed twice. Only values that actually changed are persisted
(`UpdateColumnsTx`'s internal, unguarded core), and only stored fields are ever recomputed and
written — read-time (non-stored) computes are untouched by this whole path.

#### Deliberate exclusions

Two write primitives bypass this entirely, both because they cannot supply what invalidation needs
and both mirroring a pre-existing architectural line rather than introducing a new gap:

- **`UpdateColumnsTx`/`UpdateColumnsBase`** — the narrow, named-column write channel a `WriteOnly`
  admin field (a password hash) uses. Phase 1's own `populateStoredComputes` never ran here either.
  Since silently skipping a real dependency trigger would leave a stored field stale, `UpdateColumnsTx`
  refuses outright to write a column the dependency graph says something depends on, rather than
  accept it and let the dependent value rot.
- **`DeleteTx`/`SessionDeleteTx`** — the cascade-free delete primitive. It has no row load of its
  own (a plain delete never needed one), and cross-relation invalidation needs the pre-delete
  snapshot to resolve which parent to recompute — exactly the load `deleteWithCascadeTx` already
  does before calling this. `DeleteBase`/`Delete[T]` (which route through `deleteWithCascadeTx`) are
  the delete path that does trigger invalidation.

### Read-time computes — mostly unchanged

Non-stored computes are still evaluated on every read via `orm/compute.go`'s reflection walk, exactly
as before P12. **Per-request memoization** (a compute method invoked once per record across a preload
fan-out) is not yet implemented — still a forward-looking item, not part of P12 S1/S2. Stored computes
are never evaluated on read (their column is authoritative).

### Backfill CLI — SHIPPED, P12 S3 (`orm/recompute.go`)

`(*orm.Session).Recompute(RecomputeOptions{Model, Field, BatchSize})` is the engine behind the
`recompute` command every generated site binary offers (`./site recompute [--model X] [--field F] [--batch-size n]`, `core/command.Builtins()`, decision #326), replacing orakel's
`cmd/recomputeall.go`. It exists for the two cases write-time invalidation (P12 S2) cannot help
with, because neither one is itself a write to the affected row: a NEW stored compute was just
added (every existing row's column is empty/wrong until something recomputes it), or an EXISTING
compute method's own logic changed (every already-stored value reflects the old logic until
something recomputes it).

```go
// orm/recompute.go
type RecomputeOptions struct {
    Model     string // registry identifier; empty = every model
    Field     string // Go field name; empty = every field
    BatchSize int    // rows per SELECT page; non-positive = DefaultRecomputeBatchSize (200)
}
type RecomputeResult struct { Model, Field string; Scanned, Changed int }
func (s *Session) Recompute(opts RecomputeOptions) ([]RecomputeResult, error)
```

It walks `DepGraph.StoredTopoOrder()` (optionally filtered to one model and/or field — an
unregistered `--model` is a fail-fast error, not a silent no-op), and for each remaining
`(model, field)` node pages through **every row of that model**, `BatchSize` rows per `SELECT`
(never the whole table at once — the orakel `cmd/recomputeall.go` failure mode this replaces: it
loaded every row of every table with a stored compute into memory up front and `log.Fatal`'d the
whole process on the first row that failed, discarding every successful recompute already done
along with it). Only a value that actually differs from what is currently stored is written, one
transaction per batch (not per row — this is a batch backfill, not a per-write operation).

Processing the graph **one node's entire table before moving to the next node** is what lets a
local chain (e.g. `Author.Slug -> Author.Greeting`) settle correctly across a whole table with no
per-row cascade logic: by the time the engine reaches the downstream node, every row's upstream
column already holds its freshly persisted value from the earlier pass. A relation-crossing node
(e.g. `Playlist.LatestTrackTitle depends:"Tracks.Title"`) needs no special handling either — its
own row load preloads exactly the relation its `depends:` path names (the same `relationsForFields`
helper write-time invalidation's cross-relation cascade uses), so its compute method sees current
child data regardless of which pass produced it. `Recompute` is idempotent: running it again over
already-correct data changes nothing.

`examples/demo` exposes this as a real, flag-invocable command
(`go run ./examples/demo -recompute [-model X] [-field F]`, `examples/demo/recompute.go`): it
seeds a `Playlist` with two `Track`s (so `LatestTrackTitle` — the demo's own
relation-crossing, field-derived stored compute, `depends:"Tracks.Title"`, mirroring the
`Showtime.Status depends:"Tickets.Status"` shape above — comes out correct immediately via
write-time invalidation), then simulates a stale/pre-compute row by writing a wrong value
directly through raw SQL (bypassing `orm`, and therefore write-time invalidation, entirely), runs
`Recompute`, and prints the per-`(model, field)` report.

### Transaction semantics — SHIPPED

All write-triggered recomputes run inside the originating write's transaction, so a failure rolls
back the record change **and** its cascaded recomputes together — no partially-consistent stored
values (`orm.TestSameTransactionRollbackRestoresComputedValue`).

## Test cases (compute phase)

- Graph build: local + relation-path edges resolved; cycle among stored computes → startup error.
  **Shipped**: `registry/depgraph_test.go`.
- Write triggers: changing `Ticket.Status`-shaped fields recomputes the parent only; only changed
  stored values are written; a delete (refund analog) reopens a sold-out parent. **Shipped**:
  `orm/invalidate_test.go` (`Book.Title` → `Author.BookTitles`, a field-derived relation-crossing
  compute, not a bare row count — proving the same field-diff mechanism the `Showtime.Status`
  example above turns on).
- Topological ordering: a chained stored compute (A→B→C) settles in one pass. **Shipped**: graph
  level (`registry/depgraph_test.go`) and write level (`orm.TestInsert_LocalChainSettlesInOnePass`,
  `orm.TestUpdate_ChangedInputRecomputesExactlyTheAffectedFields`).
- Read memoization: a compute method invoked once per record across a preload fan-out. **Not yet
  implemented.**
- Backfill CLI: populates stored fields for existing rows; `--model`/`--field` scoping; batched
  rather than loading a whole table at once; a local chain and a relation-crossing compute both
  settle correctly; idempotent; an unregistered `--model` fails fast. **Shipped**:
  `orm/recompute_test.go` (`orm`-level, reusing the `Author`/`Book` fixture — a stored value
  corrupted directly through raw SQL, simulating a row that predates its compute or reflects an
  old compute method, is what every test corrects); `examples/demo/p12_recompute_test.go` (the
  flag-invocable `-recompute [-model X] [-field F]` command exercised end to end against the real
  composed app, plus `examples/demo`'s own `smokeTestCrossRelationCompute` proving
  `Playlist.LatestTrackTitle`'s write-time cross-relation path — insert/update/delete, and a
  changed-but-undeclared field NOT triggering it — the way `orm/invalidate_test.go`'s
  `Author.BookTitles` proves it at the `orm`-package level).
- Same-transaction rollback: a failure mid-cascade rolls back the whole write. **Shipped**:
  `orm.TestSameTransactionRollbackRestoresComputedValue`.
