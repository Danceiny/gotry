[English](aaas-capacity-baseline.md) | [简体中文](aaas-capacity-baseline.zh-CN.md)

# AaaS Capacity Baseline (Measured)

> Role: what one replica of the multi-tenant tier costs per open tenant, per takeover and per booted planner, measured with the real code against the real MySQL lease binding and an S3-compatible durable store, and which numbers still need a probe on a real node.
> Status: living
> Upstream: [AaaS RFC](../rfc/aaas-rfc.md) §3.4 switch trigger 4 and §4.8; [AaaS security design](../design/aaas-security-design.md) S-17.
> Downstream: the A3 capacity plan and failure drills; the per-replica `maxOpenTenants`, the global turn cap and the planner resource ceilings; whoever weighs the Postgres or MySQL fallback.
> Evidence boundary: one development machine (Apple M4, 10 cores, 32 GiB, a desktop with other work on it and 10 GiB of swap already in use), a `mysql:8.4` container on the same machine, and `moto` as the object store, which does not verify signatures and keeps every object in memory. It sizes the cost of the code on the real bindings and shows what grows with what. It is not a node capacity, a latency promise or A3 evidence.
> Last updated: 2026-12-24

## TL;DR

- **64 concurrent turns is not reachable on a node of this class, and the shipped cap is now 16.** With a warm-up tree on every port (`GOTRY_BOOKING_COPILOT_WARMUP=always`), 16 turns boot in 4.3 s, inside the 5 s planner boot budget; 32 turns do not boot at all (`HARNESS_BOOT_TIMEOUT`, reproduced in three runs and again in §2.6). 64 trees need about 13 GiB (warm-up off) to 16 GiB (`=always`) at their peak, and this host could hand out 11.2 GiB.
- **A replica warms once, not once per port.** The production default starts at most one warm-up tree per replica process, beside the first real port that reaches it, so a burst of 32 turns starts 33 trees instead of 64. On this host all 32 boot with no timeout and no refusal, with or without a gate, where the same burst with a warm-up tree on every port misses the 5 s budget 32 times out of 32. The margin is thin and a busier host makes it thinner: a task tree's handshake used 3.6 to 3.8 s of its 5 s budget on a quieter run and 4.0 to 4.1 s on a busier one. 64 turns also come up behind a gate of `maxConcurrentBoots: 4`, but the last of them queued for 11.5 s on the quieter run and 18.8 s on the busier one — past the planner's default 12 s turn deadline — so 64 is not a safe concurrency for a turn with that deadline (§2.6).
- An idle open tenant still costs about **a quarter of a MiB** and **three file descriptors** on the real stores, flat from 100 to 2000 tenants. What grows with the number of tenants is not memory: it is the **lease renewal rate** (0.3 renewals per second per tenant at the default 10 s lease) and the **drain time** (14.5 s to hand 2000 tenants back).
- Taking a tenant over through the object store is about **5.6 to 6.3 ms per MiB** to publish the final snapshot and **2.3 to 3.3 ms per MiB** to restore, on an object store that is in memory on the same host. A 100 MiB ledger takes 0.6 s to publish and 0.3 s to take over. A store across a network adds what this run cannot see.
- Nothing grew faster than linearly on the real stores. The restore slope rises by 1.5 times from the smallest to the largest ledger and the durable list by 1.2 times from 100 to 2000 tenants; both are inside the spread between repeats on this host, and a node that is not under memory pressure has to settle them.
- `maxOpenTenants` turns the descriptor cliff into a typed refusal: the 101st tenant of a replica capped at 100 was refused with `ReplicaAtCapacityError`, the 100 open tenants kept serving, and all 100 flushed. It is the default now: with no cap of its own a router derives `floor((soft limit − 256) / 3)` from the process's own descriptor limit, and stays uncapped only where that limit cannot be read or is too small for the formula (§2.1, §3).
- **A node of this class serves about 285 turns a minute for as long as it is asked, and the shipped token budget no longer stands in the way.** With a local fake provider at 1,000 ms, 16 turns in flight behind the shipped gate of 4 boot slots: 2,866 turns in 603 s, every one a typed decision, no refusal and no timeout, a median turn of 3.3 s of which 1.4 s is the queue for a boot slot. At the 400,000 tokens an hour that shipped until 2026-12-24 the same node served 29 turns a tenant and was then refused on `llm_tokens` for the rest of the hour, so the quota bound about fifty times before the node did; at the 4,000,000 an hour that ships now a tenant has 287 turns, and a 300 s run at the shipped default served 1,200 turns at 244.9 a minute with no token refusal at all — the limit it met is a tenant's 30 turns a minute, which caps eight tenants at about 240, just under the node's own 285 (§2.8).
- **Nothing a replica hands out grows under that load; the replica's own memory did.** Processes, descriptors, open tenants, live ports, scratch directories and tickets are the same at the end of a 10-minute run as at the start, and the shutdown leaves nothing behind. The replica process itself used to gain about 57 KB of retained heap per turn — one `closingPorts` entry and one `exit` listener per port, plus one planner session per task that never reaches a terminal state — which is about 16 MiB a minute at this rate. All three are bounded now: a 600 s run at the same rate holds 2.7 KB a turn with its `exit` listeners flat from the first sample to the last, and the heap is not flat — about 3.9 MiB that does not depend on the number of turns plus a marginal of about 1.4 KB a turn, of which the probe's own record is about 1.0 KB — and that marginal is located: 363 bytes a turn of it is the quota meter's rolling windows, which reach their top after an hour and hold about 12 MiB at this node's ceiling, and 80 bytes was the probe's own, which it now drops (§2.8).
- The values this argues for are in §3: **16 concurrent turns per node**, **8 per organization**, **2 per tenant**, **a tenant token budget of 4,000,000 tokens an hour**, and **`maxOpenTenants` of 1000 per replica** on a node of this class. The two concurrency caps, the token budget and the boot gate are now what the product ships; `maxOpenTenants` is derived from the process's descriptor limit unless a caller sets it (§2.1). §2.7 measures that default through the production composition root.

## 1. Method

`ts/scripts/tenant-capacity-probe.ts` builds real routers over isolated temporary state roots and reports three dimensions. It has two forms: the local form (a SQLite lease file and a local directory as the durable store, which needs nothing but Node) and `--real`, which measures the MySQL lease binding and the S3-compatible durable binding against a temporary topology that `ts/scripts/tenant-capacity-topology.ts` starts and removes again.

The temporary topology of the run reported here:

- **Leases.** A `mysql:8.4` container on a random loopback port. Under the owner's F-4 decision the privileged role owns the schema: it creates the application role with `SELECT`, `INSERT` and `UPDATE`, applies the tables and the invariant triggers through `ensureSchema()`, and is closed. The probe measures on the application role, and the topology checks that this role is refused a `CREATE TABLE` (`applicationRoleCannotCreate: true` in the run's JSON).
- **Durable copies.** `moto[server]==5.2.7` (with `botocore==1.45.6`) on the host, addressed by path. Every durable call of the run is a real HTTP request with a real body and a real conditional write. moto does not verify the signatures it is sent and keeps every object in memory.
- **Router settings.** The product's own defaults: a 10 s lease, a 2 s margin, background renewal, snapshots at handoff only, eight handoffs at a time on close, `maxOpenTenants` at 2000, and a MySQL pool of 16 connections.

What each dimension measures:

- **Density.** Tenants are opened one after another in one process, at steps of 100, 500, 1000 and 2000. At each step it records resident memory, descriptors held, the time to open (median and p95 of that step's own opens, not of every open so far), the median of 20 list calls against open tenants' prefixes, and the renewals the router has made. After the last step it closes the router (a graceful handoff of every tenant) and records the time, the descriptors left and the tenants that failed to flush. A second router with `maxOpenTenants` at 100 then shows what a replica does at its cap.
- **Takeover.** One replica fills a tenant's ledger to a target size with random data and hands it off, which publishes the final snapshot. A second replica then opens the tenant: lease acquisition, restore from the newest verified copy, and the integrity checks. Each size is run five times; the median and the range of both times are reported. The restored row count must equal what was written.
- **Planner.** Real planner processes are booted with the production route settings (the chat-completions adapter) against an address nothing listens on, so no model call is made. Every port of a step is booted at once, and the tree below the probe is sampled every second until it stops changing: the peak is what a node has to hold while a warm-up tree is still running, the settled figure is what it holds afterwards. `--warmup` takes `off`, `once` (the production default: one warm-up tree per replica process), `always` (one beside every port), `both` (`off` next to the default) and `all`. A step whose projected peak does not fit the memory the host can still hand out is not run, and says so.

The run reported here: 2026-12-23, `v26.3.0`, `darwin/arm64`, Apple M4 with 10 cores and 32 GiB, a descriptor limit of 1,048,576, one run for density, the median of five for takeover, one run per planner step. The host was a desktop with other work on it: 10 GiB of swap was already in use before the probe started, and no planner step left more of it behind. The same steps were then run in the local form on the same host, for comparison.

## 2. Results

### 2.1 Tenants held open

| Tenants | Resident (MiB) | Over baseline (MiB) | Descriptors over baseline | Open, median / p95 (ms) | Durable list (ms) | Renewals so far |
|---:|---:|---:|---:|---:|---:|---:|
| 100 | 162.3 | 33.0 | 300 | 7.9 / 10.6 | 1.44 | 0 |
| 500 | 289.5 | 160.2 | 1,503 | 7.5 / 19.6 | 1.45 | 171 |
| 1000 | 409.2 | 279.8 | 3,005 | 8.3 / 11.6 | 1.65 | 879 |
| 2000 | 655.3 | 526.0 | 6,015 | 9.7 / 18.1 | 1.78 | 5,153 |

Per tenant that is 0.25 MiB and 3.0 descriptors (a database file, its write-ahead log and its shared-memory file), the same as on the local form. Opening a tenant costs 7.9 ms at 100 and 9.7 ms at 2000: one MySQL transaction, one list and one conditional put of the object store, and the ledger itself. Up to the last step no renewal failed and no lease was lost, and every tenant flushed on close, which a lease that lapsed during the drain would have prevented.

Handing all 2000 tenants back took **14.5 s** and every tenant was flushed. That is longer than the 10 s lease, so every lease was renewed through the drain. Fifteen descriptors remained above the starting baseline afterwards; they are the lease pool's sockets rather than tenant handles, which the local form of the same run, having no pool, shows by leaving two. The same drain on the local form took 26.3 s: there the eight handoffs of a lane queue behind the one write lock of the SQLite lease file, which the MySQL pool does not do.

At the cap: a router with `maxOpenTenants: 100` opened 100 tenants, the next one was refused with `ReplicaAtCapacityError` (`GOTRY_TENANT_REPLICA_AT_CAPACITY`), the 100 open tenants kept serving, and closing the router flushed all 100 in 0.6 s.

**What a replica does when its descriptors run out** (measured in a child process under a soft descriptor limit the suite lowers, with the local stores and the real router; `ts/scripts/tenant-router-open-cap-tests.ts` pins every line of it, run-all §115):

- An open needs three free descriptors, a renewal one (the lease store's rollback journal) and a flush three. Below that an open rejects with a bare `SqliteError` (`SQLITE_CANTOPEN`) that is not a `TenantStateError`, so at the HTTP boundary a turn for a new tenant is answered **500 `tenant_seam_failure`** where a capped replica answers the typed 503 `tenant_unavailable`. With nothing free the refusal comes at the lease itself and nothing is touched; with one or two free the lease is taken and handed back, and a local `gotry-state.db` and the epoch's `base.json` are left behind.
- An open tenant keeps reading and writing — its descriptors are already held — but with none free every renewal fails with the same bare `SQLITE_CANTOPEN` (a `renew_failed` event carries that code), and after `ttl − margin` (8 s at the defaults) reads and writes are refused with `FencedError` (`lease_expired_locally`): every tenant on the replica stops serving while `openCount()` still counts them. Past the store's own expiry the renewal is refused for good — before it needs to write anything — and the router drops the tenant, which gives its three descriptors back; the writes since its last snapshot are gone. The shedding is not monotone: the descriptors a dropped tenant returns let any tenant whose lease is still valid renew through them, so a replica at the wall sheds only the tenants whose lease had already expired when descriptors came back — the rest keep renewing on the descriptors of the tenants that went before them.
- `close()` at the wall returns in milliseconds with every tenant unflushed and frees nothing: a handoff's flush cannot write, so the tenant serves again and keeps its lease. `abandon()` gives the three descriptors back at once (and gives up the writes since the last snapshot), and a new tenant then opens. With nothing free a new TCP connection gets no HTTP status at all, while an established one is still answered: 200 for a tenant the replica holds, 500 for a new one, and the typed 503 with `retry-after: 1` once that tenant's lease has expired locally. The process survives all of it.

### 2.2 Taking a tenant over

| Ledger (MiB) | Publish the final snapshot, median (range) (ms) | Restore on the new owner, median (range) (ms) |
|---:|---:|---:|
| 1.1 | 21 (19 to 31) | 18 (17 to 24) |
| 10.1 | 77 (73 to 79) | 39 (37 to 40) |
| 50.5 | 310 (291 to 350) | 150 (132 to 208) |
| 100.8 | 592 (566 to 684) | 317 (281 to 425) |

The slope is about 5.6 to 6.3 ms per MiB to publish and 2.3 to 3.3 ms per MiB to restore. On the same host the local directory gave 21 / 53 / 200 / 639 ms to publish and 13 / 51 / 144 / 479 ms to restore, so the HTTP round trip to an object store that is in memory on the same host costs nothing that this run can see. What a real object store adds is the network and its own storage, and that is not in these numbers.

### 2.3 A booted planner

| Trees | Form | Processes | Resident per tree (MiB) | Peak per tree (MiB) | CPU to boot, all trees (s) | Boot (ms) |
|---:|---|---:|---:|---:|---:|---:|
| 16 | warm-up off | 33 | 237 | 237 | 19.7 | 2,573 |
| 32 | warm-up off | 65 | 206 | 207 | 39.6 | 4,674 |
| 64 | warm-up off | not run: a projected peak of 13,256 MiB does not fit the 11,475 MiB this host could hand out | | | | |
| 16 | `=always` | 33 (39 at the peak) | 241 | 260 | 19.1 | 4,280 |
| 32 | `=always` | did not boot: `HARNESS_BOOT_TIMEOUT` | | | | |
| 64 | `=always` | not run: a projected peak of 16,623 MiB does not fit the 13,033 MiB this host could hand out | | | | |

A tree is the worker and what it starts; at scale that is two processes, because the probe runs the worker from source. A tree costs about 200 to 240 MiB idle, and the second sixteen trees of a step cost 176 MiB each. The default ceiling of 1.5 GiB per tree (`DEFAULT_TENANT_PLANNER_RESOURCE_LIMITS`) is about seven times an idle tree.

Booting costs about 0.15 s per tree when the trees of a step boot at once on this 10-core host (2.6 s for 16, 4.7 s for 32). The planner's own boot budget is 5 s (`PLANNER_BOOT_BUDGET_MS`), so about 33 trees can start at once here. With a warm-up tree on every port that is two trees per turn, which is why 16 turns boot in 4.3 s and 32 turns do not boot at all. No model call was made. The production default is no longer that form: a replica warms once per process, which §2.6 measures.

### 2.4 What one call of each store costs

Nothing else running, median and p95 of 30 calls:

| Call | Median (ms) | p95 (ms) |
|---|---:|---:|
| Lease acquire | 2.57 | 5.97 |
| Lease renew | 2.75 | 3.37 |
| Lease release | 2.83 | 4.70 |
| Durable put (1 KiB, conditional) | 1.21 | 1.62 |
| Durable get | 1.04 | 1.32 |
| Durable list of one tenant's prefix | 2.42 | 3.14 |

A renewal is a transaction of about eight round trips. At the default lease of 10 s the router renews every tenant every 3.3 s, so 2000 tenants are 600 renewals a second, about 1.7 s of database time a second, which a pool of 16 connections absorbs. That, and not memory, is what a replica has to budget per tenant.

### 2.5 What grows with what

| Quantity | Basis | First interval | Last interval | Ratio | Faster than linear |
|---|---|---:|---:|---:|---|
| Resident memory per tenant | marginal per tenant | 0.318 MiB | 0.246 MiB | 0.77 | no |
| Descriptors per tenant | marginal per tenant | 3.007 | 3.010 | 1.00 | no |
| Time to open a tenant | as measured | 7.92 ms | 9.71 ms | 1.23 | no |
| Durable list | as measured | 1.44 ms | 1.78 ms | 1.24 | no |
| Publish the final snapshot | marginal per MiB | 6.27 ms | 5.62 ms | 0.90 | no |
| Restore on the new owner | marginal per MiB | 2.26 ms | 3.32 ms | 1.47 | no |
| Planner memory per tree, warm-up off | marginal per tree | 175.6 MiB | 175.6 MiB | 1.00 | no |

A cost is read as the marginal cost between two neighbouring steps, so a fixed overhead (the connection pool, the HTTP client) is not charged to the first step's tenants. The local form of the same run flagged the publish and the restore slopes as rising (2.4 and 1.6 times), but the spread between repeats at one size there (200 to 463 ms for a 50 MiB publish) is as large as the effect, so this run cannot tell a rising slope from a host that is already swapping. The restore slope on the real stores rises by 1.5 times and the durable list by 1.2 times; both are inside that spread too.

### 2.6 One warm-up tree per replica

`cd ts && npx tsx scripts/planner-boot-warmup-proof.ts`, 2026-12-23, on the same host as §2.3. Real planner ports on the production route settings, pointed at an address nothing listens on, so no model call is made; each state is its own process, and the states run in the order of the table so that the one that pushes a small host into swap runs last. Port 0 of a burst is created first, in the same synchronous loop as the rest, so it is the port that takes the replica's one warm-up attempt.

A port's own time is reported two ways, and they are not the same quantity. The **handshake** is the initialize that the 5 s budget governs (`PLANNER_BOOT_BUDGET_MS`, passed to the runtime as `initializeTimeoutMs`, and what `HARNESS_BOOT_TIMEOUT` is raised against). **Created-to-settled** is the whole time from the port being created to that handshake settling, spawn included, which the budget does not cover.

The first run, with 13,717 MiB reclaimable and 11,907 MiB of swap already in use when it started:

| State | Ports | Gate | Booted | Boot timeouts | Elapsed (ms) | Peak processes | Peak resident (MiB) | First port, handshake / created-to-settled (ms) | Later ports, median, handshake / created-to-settled (ms) | Longest queue (ms) | Left behind |
|---|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| `once` | 32 | none | 32 | 0 | 5,428 | 66 | 7,678 | 3,563 / 3,670 | 3,781 / 4,256 | — | 0 |
| `once` | 32 | `maxConcurrentBoots: 4`, `maxWaitMs: 30 s` | 32 | 0 | 6,289 | 62 | 7,217 | 604 / 702 | 589 / 3,510 | 5,588 | 0 |
| `once` | 64 | `maxConcurrentBoots: 4`, `maxWaitMs: 30 s` | 64 | 0 | 12,647 | 127 | 10,599 | 635 / 744 | 608 / 6,311 | 11,474 | 0 |
| `=always` | 32 | none | 0 | 32 | 8,103 | 128 | 12,765 | — | — | — | 0 |

The coordinator's independent re-run of the same script on the final SHA `4e94f250`, with the host busier — 9,792 MiB reclaimable and 11,763 MiB of swap in use when it started. Every state ran, and the 64-port state left 16,946 MiB of swap in use behind it:

| State | Ports | Gate | Booted | Boot timeouts | Elapsed (ms) | Peak processes | Peak resident (MiB) | First port, handshake / created-to-settled (ms) | Later ports, median, handshake / created-to-settled (ms) | Longest queue (ms) | Left behind |
|---|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| `once` | 32 | none | 32 | 0 | 5,458 | 66 | 6,944 | 4,014 / 4,242 | 4,087 / 4,530 | — | 0 |
| `once` | 32 | `maxConcurrentBoots: 4`, `maxWaitMs: 30 s` | 32 | 0 | 9,580 | 65 | 5,528 | 923 / 1,052 | 921 / 5,543 | 8,287 | 0 |
| `once` | 64 | `maxConcurrentBoots: 4`, `maxWaitMs: 30 s` | 64 | 0 | 20,455 | 128 | 7,800 | 778 / 886 | 1,053 / 10,019 | 18,816 | 0 |
| `=always` | 32 | none | 0 | 32 | 11,040 | 147 | 8,975 | — | — | — | 0 |

A warm-up tree per port missed the 5 s budget on 32 of 32 ports in both runs, exactly as §2.3 measured. Warming once booted 32 of 32 with no gate and 32 of 32 behind one in both runs, with no timeout and no refusal: 33 trees for a 32-port burst instead of 64. Behind the gate a slot was held 697 ms on average at 32 ports in the first run and 1,052 ms in the re-run.

- **The first port is not slowed by its own warm-up tree.** Its handshake took 3,563 ms against a median of 3,781 ms for the ports after it in the first run and 4,014 ms against 4,087 ms in the re-run; behind the gate, 604 ms against 589 ms and 923 ms against 921 ms. In the two ungated pairs the first port was the faster by 218 ms and 73 ms, in the two gated pairs the slower by 15 ms and 2 ms: too small, and too dependent on the host's load, to read as anything but noise.
- **The ports after the first are not measurably faster, and neither run can show why they should be.** The warm-up tree exists to pay for a cold page cache on a freshly deployed host; this host had already read the profile, the patch and the plugins, so there was nothing cold left to warm, and a burst this size is bound by CPU rather than by the page cache. What the numbers do show is what the second tree costs, and that dropping it from 31 of the 32 ports is what turns a burst that cannot start into one that can.
- **The margin is thin, and a busier host makes it thinner.** In the first run a task tree's handshake took 3,563 to 3,781 ms of its 5 s budget; in the re-run 4,014 to 4,087 ms, which is 80 to 82% of it and leaves about 0.9 to 1.0 s. Read against created-to-settled instead, the re-run's first port took 4,242 ms and the ports after it a median of 4,530 ms, which is 0.5 to 0.8 s short of 5 s. Either way the burst boots, and neither reading leaves room to raise the turn cap on this evidence.
- **64 turns come up behind the gate, and that does not make 64 a safe concurrency.** All 64 booted with no timeout in both runs. What differs is the queue: 11,474 ms in the first run, 18,816 ms in the re-run, where a slot was held 1,188 ms on average. The re-run's queue is past the planner's default turn deadline (`turnTimeoutMs` defaults to 12,000 ms), so a real turn with that deadline in the back of a 64-turn burst is refused at its own deadline rather than served; what bounds it is the turn's deadline, not the gate's own 30 s wait budget, which nothing reached. 64 is what this node can start, not what it can serve inside a turn. The re-run also left 16,946 MiB of swap in use behind it, against 11,763 MiB when it started.

### 2.7 The production composition root path

`cd ts && npx tsx scripts/tenant-boot-admission-wiring-proof.ts --tenants 32`, 2026-12-23, on the same host as §2.6. The proof constructs no gate, no planner and no port of its own: it calls `createDshTenantPlannerProvider` the way a deployment does, so each of the 32 tenants gets a real dsh planner, the credential custody is the real broker, the ports are real, and the route points at an address nothing listens on, so no model call is made. Each state is its own process, so the replica state it measures (the gate, the warm-up claim) is its own. The two states are the production default — the gate on at `maxConcurrentBoots: 4` and `maxWaitMs: 8000`, one warm-up tree per replica — and `GOTRY_BOOKING_COPILOT_BOOT_ADMISSION=off`, which is what a replica did before the composition root built a gate.

The first run is this repository's own run on the final SHA; the re-run is an independent run of the same script on the same SHA.

| State | Run | Booted | Boot timeouts | Refused | Longest queue (ms) | Handshake, min / median / max (ms) | Peak processes | Peak resident (MiB) | Left behind |
|---|---|---:|---:|---:|---:|---|---:|---:|---:|
| default | first | 32 | 0 | 0 | 5,923 | 498 / 623 / 767 | 64 | 8,224 | 0 |
| default | re-run | 32 | 0 | 0 | 5,754 | 511 / 625 / 687 | 64 | 8,307 | 0 |
| `off` | first | 32 | 0 | — | — | 3,309 / 3,494 / 4,051 | 66 | 8,202 | 0 |
| `off` | re-run | 32 | 0 | — | — | 3,405 / 3,642 / 3,972 | 66 | 8,176 | 0 |

A `—` is a state with no gate: nothing can be refused and nothing queues. The `off` handshake times come from a caller-supplied `onMetric`, because a replica without a gate is left exactly as it was, hook included; the observer changes nothing about what is started.

- **The default state holds what the composition root promises.** 32 of 32 turns boot in both runs, with no boot timeout and no refusal; the longest queue was 5,923 ms and 5,754 ms, inside the 8,000 ms wait budget, and a handshake took 0.5 to 0.8 s of its 5 s budget.
- **The `off` state booted 32 of 32 in both runs as well, and that is the whole margin.** No boot timed out, and a handshake took 3.3 to 4.1 s of its 5 s budget: 66% to 81% of it across the two runs, 68% to 79% in the re-run. There is no queue to absorb anything, so the burst that the gate serves at 0.6 s a tree sits against its budget without one.
- **The whole burst takes about 12 s, and that is not a boot time.** Every turn waits for a provider that is not listening and ends at its own 12 s deadline; the boot evidence is the handshake, the longest queue and the mean time a slot was held (758 ms in the first run).
- **The peak is the same in both states, because every tree stays alive to the end of its own turn.** 64 to 66 processes and 8.2 to 8.3 GiB resident, whatever the gate did.

**What this run is not.** A development machine (Apple M4, 10 cores, 32 GiB, about 13.5 GiB of swap already in use), not a node capacity and not a promise about a node under a different load: two runs of one script on one host, and §4's list of what is still a human probe stands.

### 2.8 Sustained load on the production path

`cd ts && npx tsx scripts/tenant-sustained-load-probe.ts --duration 600 --tenants 8 --orgs 2 --concurrency 2 --provider-latency-ms 1000`, 2026-12-23, on the same host as §2.7. Every section above booted trees and stopped there; this one runs turns. The probe serves the multi-tenant surface in its own process — `startBookingCopilotServer` over a `BookingTenancy`, the production composition root `createDshTenantPlannerProvider` with an environment that says nothing (so the gate is the shipped 4 / 8000 ms and the replica warms once), the real planner, real ports, the real broker, the real router, the real quotas and the real ledger — and drives real HTTP turns through it. Tenants come from the seam and live under an isolated state root.

What is not real is the upstream. A loopback HTTP stub answers in the dialect the repository's own gateway adapter reads (`dsh-llm-gateway-chat.js`): SSE frames of `data: {...}` closed by `data: [DONE]`, one tool call in `choices[].delta.tool_calls[]`, a `finish_reason`, and a final frame carrying `usage`. It answers one legal typed read-only action, `booking_run_search` with `{"kind":"search.run","input":{},"intent":{"target":"search.results"}}`. No model call, no cloud call, no request leaves the loopback interface and no credential file is read. Its latency is synthetic — 1000 ms here, 0 ms and 3000 ms in two shorter runs — and that is what separates the replica's own fixed cost from the provider's share of a turn; what a deployment's own model adds on top is its own.

The load: 8 tenants in 2 organizations, each keeping 2 turns in flight — the tenant cap, so 16 turns at once, the node cap. A turn is a fresh task over HTTP: the quota admits it, it queues for a boot slot, boots a tree, makes one provider call, gets the typed decision, writes it to its own tenant's ledger and retires the port. One warm-up turn per tenant is measured separately and left out of the numbers below. Two runs of 600 s: the shipped quota, and a lifted one that raises only the rolling turn-rate and LLM budgets (the concurrency caps, the ledger ceilings and the gate stay as shipped), because at the 400,000 tokens an hour then shipped a tenant is refused after about 29 turns and the node's own ceiling is never reached. A third run, on 2026-12-24, is at the shipped default after the owner raised a tenant's token budget from 400,000 to 4,000,000 tokens an hour: 300 s, no other flag changed.

| Run | Turns requested | Served | Refused by a quota | Anything else | Served window | Turns a minute while served | Over the whole load |
|---|---:|---:|---:|---:|---:|---:|---:|
| 600 s, the shipped quota then (400,000 an hour) | 376 | 232 | 144, all `tenant` / `llm_tokens` | 0 | 68.5 s | 203.1 | 25.4 |
| 600 s, lifted | 2,866 | 2,866 | 0 | 0 | 603.3 s | 285.1 | 285.1 |
| 300 s, the shipped quota now (4,000,000 an hour) | 2,000 | 1,200 | 800, all `tenant` / `turn_rate` | 0 | 294.0 s | 244.9 | 244.9 |

**Every turn ended as the typed decision the stub was asked for** — 4,298 of 4,298 across the three runs, `operation` / `search.run` and no error event — and every one of them was one provider call, one ticket, one forwarded request. The gate admitted 240, 2,874 and 1,208 leases and refused none; 228 of 232 and 2,862 of 2,866 turns queued for a slot in the two 600 s runs, and no turn needed a second port in any of the three.

| Run | Total p50 / p95 / p99 (ms) | Queue | Handshake | Provider | Rest |
|---|---|---|---|---|---|
| shipped quota then | 4,586 / 4,981 / 6,058 | 2,274 / 2,612 / 3,350 | 1,001 / 1,143 / 1,266 | 1,002 / 1,005 / 1,010 | 301 / 429 / 466 |
| lifted | 3,344 / 3,630 / 3,756 | 1,384 / 1,597 / 1,704 | 705 / 791 / 837 | 1,002 / 1,005 / 1,009 | 249 / 291 / 321 |
| shipped quota now | 2,129 / 3,430 / 6,838 | 276 / 1,378 / 3,897 | 623 / 803 / 1,585 | 1,002 / 1,004 / 1,006 | 221 / 284 / 430 |

**At the 400,000 tokens an hour that shipped until 2026-12-24, the node is idle after 68.5 seconds.** Each turn carries a prompt of 55,734 bytes, which the stub prices at 13,934 input tokens plus 18 output tokens; a tenant's 400,000 tokens an hour are 29 turns. Every tenant served 29 turns and was then refused with `quota_exceeded` / `tenant` / `llm_tokens` — 418,560 tokens and $0.1847 charged per tenant, 18 refusals each — and stayed refused for the rest of the hour, which is what the 144 refusals of the run are (the probe honours `Retry-After` up to 60 s a time). So the shipped quota serves this node about 8 × 29 = 232 turns an hour, 3.9 a minute, against the 203 a minute the same node serves while the budget lasts. The stub reports no cache hits, which is the conservative case: a gateway with prefix caching bills fewer input tokens, and the partition label the product puts ahead of the tenant's part of the prompt is what makes that possible. The 30 turns a minute a tenant may also ask for was never reached — the token budget binds first.

**At the 4,000,000 tokens an hour that shipped on 2026-12-24, the same load is refused on a tenant's turn rate and on nothing else.** The 300 s run: 2,000 turns requested, 1,200 served and 800 refused, every refusal `quota_exceeded` / `tenant` / `turn_rate` and the first at 45.2 s, 244.9 turns a minute over the whole load, each tenant serving 150 turns at the 30 a minute its own policy allows. The token budget was not touched: 2,106,752 of 4,000,000 tokens and $0.9294 charged per tenant at the end — 151 turns at 13,952 tokens and $0.006155, the warm-up turn included — and the `llm_tokens` and `llm_cost` refusals are zero. So the first limit a sustained load meets is now a tenant's 30 turns a minute, which caps eight tenants at about 240 a minute, just under the 285 the node itself serves; the token budget sits an order of magnitude behind it, 287 turns a tenant an hour being about 38 a minute across the eight tenants, and at 30 turns a minute a tenant spends it in about ten minutes. The gate admitted 1,208 leases with no refusal, a longest wait of 4,475 ms and a mean boot of 764 ms, and the median turn was 2,129 ms of which 276 ms was the queue for a boot slot — a shorter queue than the lifted run's 1,384 ms, because the load is smaller: 244.9 turns a minute against 285.1. Every turn was one provider call, one ticket and one forwarded request (1,208 stub requests, the same 55,734-byte prompt and 13,934 prompt tokens as before), no turn needed a second port, and the run left nothing behind: eight tenants opened, renewed 792 times without a failure and released, one process and 51 descriptors at the start and at the end, one `exit` listener at both ends, the heap 31.2 → 53.4 MiB and the replica's resident set 164 → 234 MiB.

**The node's own ceiling is the boot gate, not the concurrency cap.** A turn is `queue + handshake + provider + rest`, and a node runs out in one of two ways: the 16 permits, which give `16 × 60 s / (handshake + rest + provider)` turns a minute, or the 4 boot slots, which give `4 × 60 s / mean slot hold`. Three runs at three provider latencies put the two against each other:

| Provider latency | Handshake + rest (ms) | 16 permits would give (a minute) | 4 slots would give (a minute) | Measured (a minute) | Median queue (ms) |
|---:|---:|---:|---:|---:|---:|
| 0 ms (120 s) | 960 | 1,000 | 279 | 280.5 | 2,418 |
| 1,000 ms (600 s) | 954 | 491 | 285 | 285.1 | 1,384 |
| 3,000 ms (120 s) | 767 | 255 | 339 | 248.6 | 0 |

At 0 ms and 1,000 ms the gate is what binds and the measured rate is the gate's own arithmetic; at 3,000 ms the permits bind, the queue disappears and the measured rate is the permits'. So at the shipped gate a node of this class serves about **285 turns a minute** whatever the provider does inside a second, and its fixed cost per turn — handshake plus everything else the replica does around the provider call — is **0.8 to 1.0 s**. Past roughly 8 s of provider latency the 12 s turn deadline starts to bite: the median turn at 3,000 ms is already 3.8 s, and the p99 of the shipped-quota run is 6.1 s with a 4.2 s longest queue.

**Nothing that a replica hands out grew; the replica's own memory did.** The lifted run, sampled every 30 s (the run's JSON holds all 22 samples):

| At (s) | Processes | Port trees | Tree RSS (MiB) | Replica RSS (MiB) | Descriptors | Open tenants | Turns in flight | `exit` listeners | Heap (MiB) |
|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 15 (start) | 0 | 0 | 0 | 145 | 46 | 8 | 0 | 10 | 34.3 |
| 45 | 18 | 9 | 1,922 | 229 | 124 | 8 | 16 | 148 | 80.7 |
| 105 | 22 | 11 | 2,301 | 315 | 134 | 8 | 16 | 434 | 165.1 |
| 196 | 23 | 10 | 2,133 | 396 | 139 | 8 | 16 | 875 | 222.0 |
| 286 | 22 | 11 | 2,230 | 394 | 134 | 8 | 16 | 1,306 | 142.2 |
| 376 | 16 | 8 | 1,756 | 633 | 122 | 8 | 16 | 1,735 | 147.0 |
| 466 | 20 | 9 | 1,718 | 655 | 137 | 8 | 16 | 2,175 | 388.9 |
| 557 | 19 | 8 | 1,543 | 684 | 134 | 8 | 16 | 2,602 | 295.0 |
| 617 | 12 | 6 | 1,487 | 827 | 118 | 8 | 6 | 2,876 | 188.2 |
| 632 (end) | 0 | 0 | 0 | 810 | 46 | 8 | 0 | 2,876 | 206.1 |

Processes, port trees, descriptors, open tenants, planner scratch directories and tickets are what they were: 0 / 0 / 46 / 8 / 0 / 0 at the start and at the end, and 16 to 23 processes with 8 to 11 live port trees and 118 to 139 descriptors while the load runs. The shutdown left no planner tree, no ticket (2,874 issued, 0 active), no planner scratch directory and no state root. What grew is the replica process itself: **145 → 810 MiB resident and 34 → 206 MiB of heap over 2,866 turns**, one `exit` listener per turn.

A 120 s run with `--expose-gc` puts a number on it: with a collection before each reading, the heap went 24.6 → 61.0 MiB over 660 turns, **56.7 KB retained per turn** (the replica's resident set grew 101 MiB). The probe's own per-turn record is 628 bytes of that, measured by dropping it, and taking the `exit` listeners off at the end freed 210 bytes each — so the listeners are a second reference to something larger, not the thing itself. Three structures in the product's own code hold one entry per turn and none of them is pruned:

- `createDshEmbeddedBookingPlanner` (`ts/src/booking-surface/dsh-planner.ts`) keeps `closingPorts`, a `Map` from every port it ever closed to that port's close promise; entries are added on close and never deleted, so each one retains the port, its managed worker handle and that handle's buffers.
- `ManagedDshRunPort` (`ts/src/booking-surface/managed-dsh-run-port.ts`) builds a `LocalSubprocessRuntime` per port, whose constructor adds a `process.prependListener('exit', …)` inside a cordis effect that only comes off when its `Context` is disposed — and `close()` terminates the tree without disposing the context.
- The server keeps one planner session per task that is not terminal (`ts/src/booking-surface/server.ts`); every turn here leaves its task in `waiting_receipt`, so that map grows one entry a turn as well.

This run does not separate the shares of the three; it measures their sum. It does say what the sum costs: at 285 turns a minute, a replica of this class gains about 16 MiB of retained heap a minute, and a 24-hour run at that rate would gain about 23 GiB. The per-turn retention is a property of the planner's port lifecycle, not of this probe: the same three structures grow with any turn that boots a port, whatever the upstream is.

**What each of the three held, measured.** A second 120 s run with `--expose-gc` and `--diagnose-retention` fixes one structure at a time and reads the rest. The unmodified tree retains **40.2 KB a turn** (25.5 MiB over 665 turns) and one `exit` listener a turn, and taking the listeners off at the end frees 4 bytes each: they are a second reference, not the thing itself. With `closingPorts` weak the total does not move (39.9 KB a turn), but taking the listeners off at the end then frees **31,974 bytes each** — so `closingPorts` and the listener were two references to one graph of about 32 KB a turn, and neither alone releases it. Disposing the port's own context alone takes the listeners flat and 4.8 KB a turn with them (35.4 KB a turn left, still held by `closingPorts`). Bounding the session table alone moves the total by 0.5 KB a turn, which is inside the spread of three runs of the same configuration (0.4 MiB over 665 turns): that entry is small, and it is bounded anyway. The probe's own record was also pinning a whole 17.6 KB prompt a turn — a label it reads out of the prompt is a V8 sliced string, which keeps the prompt alive — so the 56.7 KB above included 17.6 KB that was never the replica's; the record now keeps a copy of the label.

**What was fixed.** `closingPorts` is a `WeakMap` on the port, so a closed port nothing else reaches is collectable while a port that is still reachable answers `isRetiredPort` exactly as before; `ManagedDshRunPort.close()` disposes the port's own cordis context once its tree is gone, which takes the `exit` listener off, and a port nobody closed keeps its listener because that hook is what terminates the tree when the process exits abnormally; and the server's session table releases a session that has sat unused for `idleMs` (default 10 minutes) and, per tenant, the least recently used sessions beyond `maxPerTenant` (default 64), never one with a turn in flight. A released task is served by a fresh session on its next turn, which costs it a port start and nothing else, because the planner already retires its port after every accepted decision.

**The re-measurement.** Two runs at the shipped gate and the lifted quota, with `--expose-gc`. A 300 s run: 1,640 turns, heap 23.6 → 29.7 MiB, 3.9 KB a turn. A 600 s run: 3,253 turns, heap 23.6 → 31.9 MiB, **2.7 KB a turn**. In both, `exit` listeners are 1 at the start sample and 1 at the end (9 to 13 while the load runs, which is the ports alive at that moment), and after the shutdown 1 listener and an empty session table. **It is not flat.** The per-turn figure falls as the run gets longer — 7.3 KB over 664 turns at 120 s, 3.9 KB over 1,640 turns at 300 s, 2.7 KB over 3,253 turns at 600 s — and the 300 s and 600 s runs together separate the two parts: about 3.9 MiB that does not depend on the number of turns (the compiled code, feedback and hidden classes the run warms, and a session table at its cap) and a marginal of about 1.4 KB a turn, of which the probe's own per-turn record is about 1.0 KB. So the replica's own marginal is about 0.4 KB a turn, which at 285 turns a minute is about 160 MiB a day. That residual is located in the next two paragraphs: it is the quota meter's rolling windows, and they reach their top in an hour.

**What the residual is.** Two runs of this configuration at two lengths, each writing a heap snapshot after the probe dropped its own records, and the two read against each other with `ts/scripts/heap-snapshot-diff.ts`: a 300 s run of 1,627 turns and a 900 s run of 4,866 turns. Their heaps differ by 1,570,336 bytes over the 3,239 turns between them — 485 bytes a turn — and three things account for all of it:

| What | Bytes over the 3,239 turns | A turn | What it is |
|---|---:|---:|---|
| The quota meter | 1,174,888 | 363 B | the rolling windows of `TenantQuotas` (`RollingSum`, `ts/src/tenant-seam/quotas.ts`) |
| The probe's own bookkeeping | 259,152 | 80 B | one 72-byte object a served turn — its `phases` list, which the drop at the end did not drop |
| V8 itself | 136,296 | 42 B | compiled code (64,224) and the `dependent_code` weak lists of a property cell and of hidden classes (68,688) |

It is measured, not inferred. What `TenantQuotas` retains — its dominator subtree, what a collector would free with it — is 723,792 bytes at the end of the 300 s run and 1,898,680 bytes at the end of the 900 s one, and 15,333 of the 15,331 arrays the whole snapshot gained are inside it. A turn adds four entries to windows that last an hour (`tokens` and `costMicro`, for the tenant and for its organization) and two to windows that last a minute (`turns`, both scopes), and an entry is a two-number array of about 74 bytes. The minute-window entries are pruned within a minute but stay in their array until its dead prefix passes 1,024 entries and twice its live count, which is why a tenant's `turns` window still holds all 609 of its turns at the end of the 900 s run while an organization's holds 387. The probe's share was its own: `phases` is `served.map(…)`, one object a turn, built before the report and missing from the list of things the probe drops, and the hidden class of those objects names the six keys of that list (`total`, `queue`, `handshake`, `provider`, `rest`, `planner`); it is dropped now: the probe's own per-turn record is the about 1.0 KB its drop measures plus these 80 bytes.

**The windows reach their top in an hour.** A rolling window is not a leak: an entry goes when it is older than its window, so what is left is bounded by the turns of the last hour. `ts/scripts/quota-window-retention-proof.ts` drives the real `TenantQuotas` with a synthetic clock — one admission and one usage report a turn, nothing else started — and writes a heap snapshot every 20 simulated minutes, so that the same census can read the windows over hours:

| Rate | Simulated time | What the meter retains | Entries in its windows |
|---|---|---:|---:|
| 322 turns a minute, this node's ceiling | 60 min | 5.7 MiB | 81,110 |
| | 120 min | 11.5 MiB | 162,180 |
| | 140 min | 8.3 MiB | 109,170 |
| | 180 min | 11.1 MiB | 155,700 |
| 2,280 turns an hour (38 a minute), the shipped quota's 287 a tenant | 60 min | 0.85 MiB | 11,660 |
| | 120 min | 1.70 MiB | 23,290 |
| | 180 min | 2.21 MiB | 30,356 |
| | 12 h | 1.55 MiB | 18,110 |
| | 32 h | 2.42 MiB | 32,382 |
| | 40 h | 2.24 MiB | 29,484 |

At the ceiling the meter fills for an hour and then saws with a one-hour period between the 5.7 MiB of its live entries and 11.5 MiB: what is on top of the live entries is the dead prefix that `RollingSum` keeps until it passes twice the live count, and a compaction is what drops it back. Nothing grows after the first hour — 120 and 180 minutes are the same band's top — so the about 160 MiB a day the two-point fit extrapolated is a ceiling of about 12 MiB at this node's own rate. At the rate the shipped quota allows now — 2,280 turns an hour, the 287 a tenant that 4,000,000 tokens buy — the meter saws between about 1.5 MiB (18,110 entries at 12 h) and about 2.4 MiB (32,382 entries at 32 h), against about 2 MiB at the 240 turns an hour the 400,000 tokens allowed; its first three hours are the fill before a tenant window's dead prefix reaches the 1,024 entries that trigger a compaction (0.85 MiB at 60 min, 1.70 MiB at 120, 2.21 MiB at 180), and the 40 h reading (2.24 MiB) is inside the same band. A real 4,200 s run at the ceiling — 21,972 turns at 313.7 a minute — ended with the meter retaining 7,051,056 bytes over 94,997 entries, which is where the synthetic curve puts it ten minutes past the first hour at that rate. That run's heap after the probe's drop was 33.1 MiB against 26.8 MiB at 900 s, and the 6.3 MiB between them is the meter's 4.9 MiB, the probe's own list's 1.3 MiB and V8's 0.4 MiB; V8's share falls from 42 bytes a turn between the 300 s and 900 s runs to 22 between the 900 s and 4,200 s ones, which is what a warm-up that is still going looks like, and nothing else in either snapshot grows with the number of turns. What a real run of this length cannot show is the flat total: it ends ten minutes past the first hour, and a second real run past the second hour would be what shows the heap itself standing still.

**What this does not change.** `ts/src/tenant-seam/quotas.ts` keeps every window and every other default as it stands; the one number this section's arithmetic moved is a tenant's token budget, 400,000 → 4,000,000 an hour, and no window moved with it. The windows are bounded as they stand, and what doubles them is the compaction rule inside `RollingSum` (`head > 1024 && head * 2 > entries.length`), which belongs to the quota meter and not to this measurement.

**What this run is not.** The provider is a local fake and its latency is synthetic, so every number here is the replica's own cost plus a delay this probe chose; a real model's latency, its token counts and its cache hits are a deployment's own. The lease store is a SQLite file and the durable store a directory on this host, not the MySQL and S3-compatible bindings of §2.1. The host is the same desktop as §2.6 with 10.8 GiB of swap in use, and another lane's suite was running on it during parts of the runs, which is why the same configuration's handshake moved between 579 ms and 1,001 ms. And a turn here is one user turn of a fresh task: no receipt comes back, so the tasks stay open — which is exactly the load shape the session table's bounds are for.

## 3. What the numbers say

This is arithmetic on the tables above, not a forecast.

- **Turns, not tenants, are what a node runs out of.** An idle tree is about 200 to 240 MiB and 260 MiB at the peak of the production warm-up. At the shipped cap of 16 that is 4.1 GiB. At 64 it would be about 16 GiB at the peak, which is more than this host could hand out, and 64 trees would take about 10 s to boot here, twice the planner's budget.
- **64 turns is unsafe on a node of this class, which is why the shipped cap is 16.** The measurement that fails is not memory but the boot budget: with a warm-up tree on every port, 32 turns did not boot inside 5 s in any of the three runs, and did not in either run of §2.6. A burst of cold turns on a 10-core node therefore fails with a boot timeout instead of a refusal — unless the replica warms once, which is now the default and boots the same burst 32 of 32. 64 of 64 also come up behind a gate, but the last of them queued for 11.5 s on a quieter host and 18.8 s on a busier one, past the default 12 s turn deadline, so 64 is not a concurrency a turn with that deadline is served at.
- **With a boot gate, the same burst becomes a queue or a typed refusal.** `PlannerBootGate` (`ts/src/tenant-seam/boot-admission.ts`, run-all §109) lets a replica start at most `maxConcurrentBoots` planner trees at once; the rest wait first-come-first-served for at most `maxWaitMs`, and the wait is not part of a tree's own boot budget. On this host the 32-port two-state proof (`cd ts && npx tsx scripts/planner-boot-admission-proof.ts`, production warm-up on, no model call, one run on 2026-12-23) measured: without the gate 32 of 32 ports fail their boot budget (`HARNESS_BOOT_TIMEOUT`, 8.5 s, 128 processes and 10,674 MiB at the peak); with `maxConcurrentBoots: 4` and `maxWaitMs: 30 s` 32 of 32 boot and none times out (11.6 s, longest queue wait 10.6 s, a slot held 0.7 s on average, 64 processes and 7,723 MiB at the peak); with `maxWaitMs: 2 s` 6 boot, 26 are turned away with a typed, retryable refusal carrying a retry hint, and none times out. The gate does not raise what the node can start: it turns what the node cannot start at once into waiting, and then into a refusal a caller can act on. §2.7 measures the same burst through the production composition root, which now builds that gate itself.
- **Warming once per replica is what turns the burst.** A port that warms starts two trees; a replica that warms once starts 33 trees for 32 turns instead of 64, and every one of them boots here. The warm-up tree still starts beside the first real port, so the page cache the ports after it read from is still paid for once, and what the replica no longer pays is a second tree on a page cache that is already warm.
- **Tenants are cheap in memory and expensive in renewals.** 0.25 MiB and three descriptors per tenant, flat. At the default lease, 0.3 renewals a second per tenant: 2000 tenants are 600 renewals a second on the lease store, and the store of this run took them without a failure. A node with the common soft limit of 1024 descriptors holds `(1024 − 256) / 3 = 256` tenants; at 65,536 descriptors the same arithmetic gives about 21,000.
- **A rolling deploy is a drain.** Handing 2000 tenants back took 14.5 s, before any network, and up to `drainTimeoutMs` more for each tenant with a call that never returns. A deploy plan has to allow for the drain time of a full replica.
- **Takeover time is a ledger-size question.** A tenant that has not been busy takes over in tens of milliseconds; a 100 MiB ledger takes 0.3 s, and the turn that triggers the takeover waits for it. The default tenant quota of 64 MiB per ledger bounds that wait at about 0.2 s on a store like this one.
- **The token budget is what a sustained load met first, and it is now sized from the measured prompt.** At 400,000 tokens an hour a tenant had 29 turns at the prompt this product sends (55.7 KB, 13,934 tokens as the stub prices it), so a node that can serve 285 turns a minute was told to serve 3.9 by the shipped quota, and the first thing a deployment saw was refusals rather than the node's ceiling (§2.8). The shipped budget is 4,000,000 tokens an hour now: 287 turns a tenant, about 38 a minute across the eight tenants of §2.8. That is far behind what the same load may ask for: the 30 turns a minute of each tenant allow 240 a minute across eight tenants, so the first limit a sustained load meets is now a tenant's turn rate, and the node's own 285 is behind it — the 300 s run of §2.8 served 1,200 turns at 244.9 a minute, refused 800 on `tenant` / `turn_rate` and none on `llm_tokens`, and each tenant spent 2,106,752 of its 4,000,000 tokens. The $2 an hour cost cap of the same window is about 325 turns at the same measured price, so it sits just behind the token budget, and both sit far behind the turn rate. `organization.turns` of 600 a minute is further still from what one node does.
- **The boot gate is the node's ceiling for sustained load, and the concurrency cap only binds behind a slow provider.** 4 slots at a mean 841 ms give 285 turns a minute; 16 permits give 491 at a 1,000 ms provider and 255 at 3,000 ms. Raising `maxConcurrentBoots` is the only knob that raises the sustained rate on a node whose handshake is 0.7 s, and §2.6 already measured what a wider gate costs a burst.
- **A replica no longer leaks per turn.** The 56.7 KB of retained heap per turn the first run measured was `closingPorts` never dropping a closed port, each port's subprocess runtime leaving a `process` `exit` listener behind, and the server keeping a planner session per non-terminal task — and 17.6 KB of it was the probe's own record pinning a prompt. All three are bounded now, and a 600 s run holds 2.7 KB a turn with its `exit` listeners flat from the first sample to the last. The heap itself is not flat: about 3.9 MiB that does not depend on the number of turns plus a marginal of about 1.4 KB a turn, of which the probe's own record is about 1.0 KB and the replica's own about 0.4 KB — the quota meter's rolling windows (363 bytes a turn), which stop growing after an hour and hold about 12 MiB at this node's ceiling, plus the 80 bytes the probe itself kept and now drops. Nothing accumulates per turn (§2.8).
- **The fallback trigger.** Trigger 4 of the RFC compares tenant count times per-file overhead with the replica budget. The per-tenant cost did not change on the real stores, and the budget that binds first is the lease store's renewal rate, which is a property of the deployment's database. These numbers do not argue for the shared-database fallback.

The values this argues for, for a node of this class (10 cores, 32 GiB, the lease store reachable at about 3 ms):

| Value | Shipped | Recommended | Why |
|---|---|---|---|
| `globalConcurrentTurns` | 16 | **16** | with a warm-up tree on every port 16 turns boot in 4.3 s and 32 do not boot; with the default of one warm-up tree per replica 32 do boot here, but a task tree used 80 to 82% of its 5 s budget in the busier ungated run, and the 64 turns that also come up behind a gate queue for 11.5 s to 18.8 s, past the default 12 s turn deadline, so 16 stays the value that leaves a margin |
| `organization.concurrentTurns` | 8 | **8** | half the node's turns, so one organization cannot take all of them |
| `tenant.concurrentTurns` | 2 | **2** | a tenant's own turns are short; the measurement says nothing against the shipped value |
| `tenant.llm.tokens` | 4,000,000 per hour | **4,000,000** | 287 turns a tenant an hour at the measured 13,952-token prompt: ten times the 29 turns of the 400,000 that shipped until 2026-12-24, and now far behind the 30 turns a minute a tenant may ask for, so the first limit a sustained load meets is the turn rate and not the budget (§2.8); the $2 an hour cost cap of the same window is about 325 turns at the measured price, so it stays the backstop behind the budget |
| `organization.turns` | 600 per minute | **what one node can serve** (`16 × 60 s / median turn length`) | 600 per minute is far above what 16 concurrent turns serve at any plausible turn length, so a burst would be refused by a boot timeout instead of by a quota; the median turn length is not measured here |
| `maxOpenTenants` per replica | derived at construction: `floor((soft limit − 256) / 3)`, unset where the limit cannot be read or the result is below 16 | **1000** | half of the measured envelope: 2000 held, drained in 14.5 s and put 600 renewals a second on a store that is not across a network; the shipped default only keeps the descriptor wall of §2.1 from being reached through tenant opens, so a node with a long drain or a small limit still sets its own |
| `maxConcurrentBoots` per replica (boot gate) | 4 (the multi-tenant composition root builds one) | **4** | four trees start at a time; a slot was held 0.7 to 1.1 s on average and all 32 ports were up in 6.3 to 9.6 s with no timeout, and 64 in 12.6 to 20.5 s with an 11.5 to 18.8 s longest queue, while 64 trees at once missed the 5 s budget 32 times out of 32 |
| `maxWaitMs` (boot gate) | 8000 ms | **the deployment's own, inside its turn deadline** (8 s on a 12 s turn) | a queued turn keeps its concurrency permit until the response is over, so the wait is bounded by the turn's own deadline anyway: past it the turn is refused, and a typed refusal with a retry hint is the answer a caller can act on |

For another node, `maxOpenTenants` is the smallest of `(descriptor limit − 256) / 3`, `drain budget / 7.3 ms` and `renewals per second the lease store sustains / 0.3`. With no cap of its own a router now derives the first of the three at construction — `floor((soft limit − 256) / 3)`, read once and synchronously, with at most one child process, and left unset where the limit cannot be read or the result is below 16 tenants — and writes the effective cap and its source on one structured line, while the other two stay the deployment's to apply. The turn cap is the smallest of `boot budget / 0.15 s per tree / trees per turn` and `memory for planners / 260 MiB`, where `trees per turn` is one after the first port of a replica under the default; the first of those was measured on 10 cores only, so a node with more cores has to be probed itself. `maxConcurrentBoots` is the largest number of trees whose simultaneous start stays inside the boot budget on that node, which the proof script measures directly, and `maxWaitMs` is the longest queue the deployment wants to hold inside its turn deadline. Three of these values are now the product's own: `DEFAULT_QUOTA_POLICY` ships 16 turns a node, 8 an organization and a tenant token budget of 4,000,000 tokens an hour, and the multi-tenant composition root (`createDshTenantPlannerProvider`) builds one boot gate per replica at `maxConcurrentBoots: 4` and `maxWaitMs: 8000` unless the environment or the caller says otherwise. `maxOpenTenants` is unset only where the soft descriptor limit cannot be read or is too small for the formula.

## 4. What this does not show, and what is still a human probe

- **A real node.** Linux, the real filesystem and `fsync` cost, the real descriptor limit and the real memory limit of the intranet hosts. The facts F-2 (what each node holds today) and F-3 (conditional writes on the object store) of the RFC are still read-only probes for a person with access.
- **A real object store.** moto answers in memory on the same host and does not verify signatures. The network, the storage behind the objects and the authorization of a deployment's store are not in these numbers.
- **64 trees ungated.** §2.6 ran 64 ports behind the gate in both runs, and they booted in both; it did not run 64 ports without one, and neither did §2.3, because their projected peak did not fit the memory this host could hand out and a swapped-out tree would report a resident size that is not its size. The projections (13 GiB without the warm-up tree, 16 GiB with one on every port, 14 GiB with one per replica) are what the runs have.
- **A cold page cache.** The warm-up tree exists to pay for a profile, patch and plugin page cache that a freshly deployed host has not read yet. This run's host had read them, so §2.6 shows what a warm-up tree costs and that it does not slow its own port down; it does not show what it buys. A host that has just been deployed is the one that has to be measured for that. It also follows that a long-lived replica warms once, at its first port, and does not warm again: a page cache that is evicted hours later is not re-warmed by this default.
- **A quiet host.** The host was a desktop with other work on it, 10 GiB of swap in use and the compressor busy. Resident sizes taken under memory pressure can be lower than on a quiet node, and the spread between repeats of the takeover was wide. The two runs of §2.6 are the same script on the same host at two different loads, and the distance between them is what that load costs: a task tree's handshake went from 3.6 to 3.8 s of its 5 s budget to 4.0 to 4.1 s, a slot behind the gate from 0.7 s to 1.1 s, and the 64-port queue from 11.5 s to 18.8 s. A number from one run of this section is not a promise about a node under a different load.
- **Busy tenants.** The tenants here were idle after opening. Page caches and statements grow with use, so 0.25 MiB is a floor.
- **A turn in progress.** The planner figure is a booted tree that made no model call. A turn that is running, with a long prompt and a long response, will use more.
- **A real provider.** §2.8 measures the replica against a local fake whose latency, token counts and zero cache hits are this probe's own choice; a real model's latency and its prefix-cache hits are not in these numbers, and neither is what a real answer costs in tokens.
- **The MySQL and S3-compatible bindings under sustained load.** §2.8 runs the local stores, so the renewal rate of 8 open tenants (1,512 renewals in 603 s) is the only lease fact it has.
- **What the per-turn retention is made of.** §2.8 separates the three structures and gets the marginal down to about 1.4 KB a turn over a fixed 3.9 MiB, and then accounts for the rest: 363 bytes a turn of quota-meter windows that stop growing after an hour, 80 bytes the probe kept and now drops, and 42 bytes of V8's own compiled code and weak lists. Its turns leave every task open, which a client that sends receipts would not.
- **Variance.** Density and planner are one run each per step. Takeover is the median of five.

## 5. Re-running

```bash
cd ts && npx tsx --expose-gc scripts/tenant-capacity-probe.ts --real --repeats 5 --json /tmp/aaas-capacity.json
```

`--real` starts the temporary topology (a `mysql:8.4` container and moto on this host), measures on it, and removes both; the run's own report says what was left behind. `--smoke` is the regression form: the local stores, small numbers, and it asserts correctness only (everything opened, the handles came back, a restored ledger holds what was written, never a speed); it is part of the full regression as run-all §100 and never starts a container. `--tenants`, `--sizes-mb`, `--repeats`, `--trees`, `--warmup`, `--only` and `--no-planner` change what is measured. The probe uses temporary directories only and never touches a state root.

The sustained load of §2.8 is a third script. Its full form is a manual run and is not part of the regression; `--smoke` is the regression form (run-all §113: a handful of turns, correctness and zero leftovers only, never a speed, no request beyond the loopback interface):

```bash
cd ts && npx tsx scripts/tenant-sustained-load-probe.ts --duration 600 --tenants 8 --orgs 2 --concurrency 2 --provider-latency-ms 1000 --json /tmp/aaas-sustained-load.json
cd ts && npx tsx scripts/tenant-sustained-load-probe.ts --quota lifted --json /tmp/aaas-sustained-load-lifted.json
```

`--quota lifted` raises only the rolling turn-rate and LLM budgets, so that the node's own ceiling can be read — it is still needed, and for two reasons now: a tenant's 30 turns a minute caps eight tenants at about 240 a minute, under the node's own 285, and a tenant that holds 30 turns a minute spends the shipped 4,000,000 tokens in about ten minutes, so a longer run would meet the budget instead of the node; `--smoke` runs 2 tenants × 2 turns. `--duration` is in seconds. The probe samples the host every 30 s, stops and says so if reclaimable memory falls under its floor, and removes its state root, its temporary directory and its stub when it ends. Two more flags ask what a run left in the process, both after the report is built: `--diagnose-retention` takes the `exit` listeners off at the very end and reports what that freed, and `--heap-snapshot <file>` writes a V8 heap snapshot of the same moment. Two snapshots of two runs are read against each other by `ts/scripts/heap-snapshot-diff.ts`, which groups every node by constructor, subtracts one snapshot from the other and says what retains whatever grew; `ts/scripts/quota-window-retention-proof.ts` drives the quota meter alone with a synthetic clock for as many simulated hours as asked. Neither is part of the regression. What §2.8's three structures are, once fixed, is asserted by a fourth script that is part of the regression (run-all §114: a closed port is collectable and gives its `exit` listener back, an unclosed port keeps it, and the session table is bounded).

The burst of §2.6 is a separate script, because its `=always` state is expected to push a small host into swap and is not a regression:

```bash
cd ts && npx tsx scripts/planner-boot-warmup-proof.ts --json /tmp/aaas-warmup-proof.json
```

It runs each state in its own process, stops and says so if the host's reclaimable memory falls under its floor, and never runs a step whose projected peak does not fit what the host can still hand out.
