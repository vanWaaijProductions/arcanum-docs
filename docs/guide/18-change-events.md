# 18 — Change events

A site often has to react to a write without the writer knowing about it: clear a cache, tell
another service, refresh a search index. The framework announces every row the ORM writes, once
the transaction that wrote it has committed, to whoever subscribed. A subscriber can be slow,
broken or stuck; the write never waits for it and never fails because of it.

Decision #437 records how it works and what was rejected. The packages are `core/changes` (the bus,
standard library only), `core/database` (`OnTxEnd`, the transaction-end hook), and `core/orm`
(the recording).

## What an event holds

```go
type Change struct {
    Resource string   // the model identifier, e.g. "page"
    Op       Op       // changes.Insert, changes.Update or changes.Delete
    ID       uint     // the row id; 0 when the rows are not known one by one
    Fields   []string // updates only: JSON names of the columns that changed; nil when not known
}

type Batch struct {
    Changes   []Change // every change of one committed transaction, in write order
    Truncated bool     // the publisher cut a very large batch down; see below
    Lost      int      // batches dropped for this subscriber since the last one it got
}
```

A change names a model, an operation and an id. It never holds a column value, a user or a time,
so no personal data passes through the bus.

## Subscribing

A module subscribes from its `Setup`, through the module context. Subscribing needs no database,
so `Setup` is the right place:

```go
func Setup(ctx *compose.Context) (module.Module, error) {
    sink := newSink(ctx.Logger())
    if err := ctx.Changes().Subscribe("my-module", sink); err != nil {
        return nil, err
    }
    return &Module{sink: sink}, nil
}

// Handle receives the batches of this subscriber, one at a time.
func (s *sink) Handle(b changes.Batch) {
    if b.Lost > 0 || b.Truncated {
        s.clearEverything()
        return
    }
    for _, c := range b.Changes {
        s.clear(c.Resource)
    }
}
```

All modules of one site share one bus. A hand-wired app has its own, reached through
`app.Changes()`; subscribe before the app serves. `Subscribe` returns an error for an empty or
duplicate name, a nil handler, or a closed bus. A handler that also has a `Close(ctx)` method (with
or without an error result) is called at shutdown, after its queue is drained, so it can flush
what it holds.

## When a batch is published

The ORM keeps a list of changes for each transaction. After the transaction commits, the list is
published as one batch. If it rolls back, or the commit fails, nothing is published.

- A cascade delete of a page and its twelve sections is one batch of thirteen changes, in the
  order the rows were deleted.
- A write that fails halfway through a cascade (a `restrict` that trips) rolls the whole tree
  back, so it publishes nothing.
- Above 10,000 changes the batch is cut down to one change per resource and operation, with
  `ID` 0, and `Truncated` is set. Treat it as "these kinds of rows changed".
- Order inside a batch is write order. Between batches it is usually commit order, but two commits
  that finish at nearly the same moment may publish in either order, so a handler must not depend
  on it.

## What a handler may do

- Each subscriber has its own queue (256 batches) and its own goroutine. Publishing only appends
  to the queues; it never blocks. A handler is never called twice at once.
- If a queue is full, the new batch is dropped for that subscriber and counted. The next batch
  delivered to it has `Lost` greater than zero. React to that by redoing everything you might have
  missed, for example by clearing a whole cache.
- A panic in a handler is caught and logged with the subscriber's name, never with the batch. The
  subscriber and all others carry on.
- A handler runs outside any transaction and may read the database. It should not write rows: a
  write publishes new batches and could loop. A handler that must write has to ignore its own
  resource.
- Treat the batch as read-only. Every subscriber gets the same slices.

## Shutdown

`App.Close` stops the scheduler (if `Serve` started it), then closes the bus, then closes the
database. Closing the bus stops accepting batches and gives each subscriber up to five seconds to
handle what is queued. The generated site `main` defers `app.Close()` for serving and for commands,
so the writes of a command such as an import are delivered before the process exits.

A subscriber that is still busy after five seconds is abandoned: the rest of its queue is dropped,
its `Close` is not called and one warning names it. `App.Close` still succeeds, because a handler
must not be able to fail a shutdown.

## What it sees, and what it does not

Seen: every write through an `orm.Session` that has the app's bus, which is the session every
module's `Init` receives and the one every route handler gets, plus sessions derived from them
with `As`. That covers requests, jobs, commands, seeds, webhooks, nested child writes, cascade
deletes, stored-compute updates of parent rows and `Recompute`. No module code changes for this.

Not seen:

- Raw SQL: migrations, table rebuilds, text normalisation at boot, and any module that writes with
  `database/sql` directly.
- Direct edits of the database file and restored backups.
- A write on a transaction that `database.WithTransaction` did not open (one from `db.Begin()`).
  The write works, its changes are dropped, and one warning per call site is logged.
- A write through a session that has no bus: an `orm.New` session, and the package-default session
  that `orm.Init` installs for the generic `orm.Create[T]`, `orm.Update[T]` and `orm.Delete[T]`.
  Write through the app's session (`app.ORM()`, or the one a module's `Init` receives) when the
  write must be announced.
- A crash between the commit and the publish: the batches live in memory.

A module that makes such a write can announce it by hand, after its own commit:

```go
bus.Publish(changes.Batch{Changes: []changes.Change{{Resource: "page", Op: changes.Update}}})
```

Because events can be lost (a crash, a full queue, a write nobody announces), a subscriber should
not be the only thing keeping data correct. A cache clear, for example, should also have a time
limit, and be repeated at start-up.

## Cost on a write

One lookup and one append per row written, one hook per transaction, and one non-blocking append
per subscriber at commit. There is no input or output on the write path. An app with no
subscribers does the same bookkeeping and nothing else. A session without a bus does nothing at all.
