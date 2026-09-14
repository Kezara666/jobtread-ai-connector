# JobTread Schedule API — capability test

**Question:** can Jett move a task and fix its dependencies, or can we only read them?

**Short answer:** we can do all of it. Nothing from the must-have list is missing.
The two things that change the design are that JobTread **cascades downstream
tasks automatically**, and that **writes notify subcontractors by default**.

Tested against **1 Main St. (clone)** `22Patd8xtpTW` — the active job with 2026
dates, rather than the closed "paid" job of the same name. Every change was
reverted; final state verified against a pre-test snapshot.

Run through the JobTread connector directly, not our adapter.

---

## The two answers that matter most

### 1. Writes notify by default, and it is controllable

```
updateTask.notify → { type: boolean, defaultValue: true }
```

Left alone, **every write notifies**. The membership list on this org is real
subs — A State Plumbing, AR Pest Control, Countertop World, Restoration
Roofing — all with live email addresses. Passing `notify: false` suppresses it.
I used it on every write in this test.

> ⚠️ **`createComment` has no `notify` field at all**, but it does accept
> `assignees`. Posting a message to a task may notify with no way to turn it
> off. That needs its own test before Jett posts anything.

### 2. JobTread cascades downstream automatically

```
updateTask.updateDependentTasks → {
  oneOf: { boolean, only: {onlyIds}, skip: {skipIds} },
  defaultValue: true
}
```

I pushed Drywall out three days with **one call**. Roughly 50 downstream tasks
moved, all the way through to Certificate of Occupancy (11-30 → 12-02). Parent
group rollups updated too.

**We do not calculate the ripple ourselves.** We can also scope it (`only` /
`skip` specific ids) or switch it off entirely.

Two details worth knowing:

- It respects **working days**. Tile's span went from 14 to 15 calendar days
  because the shift pushed it across a weekend.
- It follows **links, not dates**. A dependency-free task sitting in the same
  date range did not move.

One reverse write restored all ~50 tasks exactly.

---

## Field coverage

| Field | Read | Write | Notes |
|---|---|---|---|
| Task name | ✅ | ✅ | |
| Start / end date | ✅ | ✅ | also `startTime`/`endTime` and baseline variants |
| Before deps (`taskDependencies`) | ✅ | ✅ | write via `dependsOnTasks`, max 25 |
| After deps (`dependentTaskDependencies`) | ✅ | ✅ | write via `dependentTasks`, max 25 |
| Completed flag | ✅ | ⚠️ | `completed` is **derived** — write `progress: 1` |
| Assignees | ✅ | ✅ | `assignedMembershipIds` or `assignees` |
| Description | ✅ | ✅ | 4096 chars |
| Checklist | ✅ | ✅ | `subtasks: [{name, isComplete}]`, max 50 |
| Files | ✅ | ➖ | read on task; write via `createFile` / `createUploadRequest` |
| Message activity | ✅ | ✅ | `createComment` with `targetType: task` |

---

## Scenario results

| # | Scenario | Result |
|---|---|---|
| 1 | Read a task | ✅ **1 call** — every field, both dependency directions, resolved to names |
| 2 | Move a dep-free task | ✅ 1 call |
| 3 | Move a task with dependents | ✅ **cascades automatically** |
| 4 | Add a dependency | ✅ 1 call |
| 5 | Remove a dependency | ✅ 1 call — pass `dependsOnTasks: []` |
| 6 | Full re-link | ✅ **3 calls** |

### Scenario 1 — read

One call returns everything, and **dependencies come back resolved to task
names, not bare ids**. No N+1.

```json
{"task": {"$": {"id": "…"},
  "name": {}, "startDate": {}, "endDate": {}, "progress": {}, "completed": {},
  "subtasks": {}, "description": {},
  "taskDependencies":          {"nodes": {"offsetAnchor": {}, "offsetIsLocked": {},
                                          "dependsOnTask": {"id": {}, "name": {}, "endDate": {}}}},
  "dependentTaskDependencies": {"nodes": {"offsetAnchor": {}, "offsetIsLocked": {},
                                          "task": {"id": {}, "name": {}, "startDate": {}}}},
  "assignedMemberships": {"nodes": {"user": {"name": {}, "emailAddress": {}}}},
  "files": {"count": {}}, "comments": {"count": {}}}}
```

- `taskDependencies` → predecessors (what this task waits on)
- `dependentTaskDependencies` → successors (what waits on this task)

### Scenario 3 — cascade, measured

Baseline chain:

```
Drywall 07-31→08-20 · Tile 08-21→09-03 · Cabinets 09-04→09-10 · Trim 09-11→09-24
```

After one write moving Drywall's end date +3 days:

| Task | Before | After |
|---|---|---|
| Drywall *(we set this)* | 07-31→08-20 | 07-31→**08-23** |
| Insulation & Drywall *(parent)* | →08-20 | →**08-23** |
| Tile | 08-21→09-03 | **08-24→09-07** |
| Cabinets | 09-04→09-10 | **09-08→09-14** |
| Trim Carpentry | 09-11→09-24 | **09-15→09-28** |
| Paint/Stain | 09-25→10-22 | **09-29→10-26** |
| Certificate of Occupancy | 11-27→11-30 | **12-01→12-02** |

### Scenario 6 — the full re-link, in 3 calls

Cheap because dependency writes use **replace semantics**: setting
`dependsOnTasks` swaps the entire list, so a single write can break one link and
create another at the same time.

```
1. Cabinets.dependsOnTasks = [Drywall]   ← breaks Tile→Cabinets, adds Drywall→Cabinets
2. Tile.dependsOnTasks     = [Trim]      ← breaks Drywall→Tile, adds Trim→Tile
3. Tile.startDate/endDate  = 09-25 → 10-08
```

**Order matters.** Doing step 2 first closes a loop
(Tile → Trim → Cabinets → Tile) and the API rejects the call. Jett has to
sequence re-links so no intermediate state is circular.

---

## Questions

### Are dependencies typed? Is there lag/lead?

Anchored, not classically typed, and **no lag value**:

```
taskDependency { id, task, dependsOnTask, offsetAnchor: start|end, offsetIsLocked }
```

- `offsetAnchor: end` → finish-to-start
- `offsetAnchor: start` → start-to-start
- No finish-to-finish or start-to-finish
- **No lag/lead field.** "Tile starts two days after drywall" has to live in the
  dates, not the link.

`offsetIsLocked` preserves the gap when the predecessor moves.

### Can we batch? What if call three of five fails?

Batching works — alias multiple mutations into one request:

```json
{"a": {"_": "updateTask", "$": {"id": "…", "notify": false}},
 "b": {"_": "updateTask", "$": {"id": "…", "notify": false}},
 "c": {"_": "updateTask", "$": {"id": "…", "notify": false}}}
```

> ⚠️ **Batches are not reliably atomic.** Two different behaviours:
>
> - **Parse errors** (malformed id) → whole request rejected, nothing applies.
> - **Semantic errors** (circular dependency) → **partial application.** I ran
>   a/b/c with a cycle in `b`. The response was **only an error**, yet `a` and
>   `c` both committed. Nothing in the response said which had succeeded.

For multi-task writes: either keep each write independent and re-read to
confirm, or sequence them one at a time. Do not assume all-or-nothing.

### Does JobTread reject circular dependencies?

Yes, server-side, including transitive cycles:

```
A task cannot depend on itself directly or through other task dependencies
```

We don't need our own cycle check for correctness — though pre-checking gives a
better experience than a failed call.

### Does retrying a failed write duplicate anything?

No. Identical writes are idempotent; the dependency count stayed at 1.

> ⚠️ **Link ids are not stable.** Replace semantics deletes and recreates the
> link, so `taskDependency.id` changes on every write. Don't persist them.

### Can we write completed / percent complete?

`progress` (0–1) is writable. Setting `progress: 1` sets `completed: 1`.

`completed`, `started` and `unstarted` are **derived integers, read-only**.

### How do assignees map to contacts?

`assignee` is a `oneOf`:

```
role       { roleId }
membership { membershipId }
user       { emailAddress, name, phoneNumber, accountType }
```

The `user` variant lets us assign by **email address** without knowing an
internal id — that's the join to contacts on our side. Existing memberships
expose `user.emailAddress`, so matching on email works both directions.

---

## Gotchas worth designing around

**Creating a link does not reschedule the task.** After linking Tile → Trim,
Tile stayed at 08-21 — *before* its new predecessor ends on 09-24. The schedule
sat in a state violating its own dependency. Cascade only fires when a
predecessor **moves**. Jett must set dates explicitly after a re-link; the API
will not tidy up.

**`endsAt` is exclusive.** endDate `2026-11-24` → `endsAt 2026-11-25T00:00:00Z`.

**Connection `size` caps at 100.**

---

## Not verified

- **Whether `notify: false` actually suppresses the email/SMS.** I set it on
  every write, but I cannot see a subcontractor's inbox to confirm. Worth
  verifying with a real recipient before trusting it in production.
- `createComment` notification behaviour — no toggle exists on it.

---

## Action item on our side

**Our adapter cannot currently set `notify`.** The option was removed from
`PaveClient` during a refactor. Since the API defaults to `true`, any write
through our wrapper today **would notify subs**.

That needs restoring before we ship any write path: a constructor option on
`PaveClient` plus threading it through `pave_query`.
