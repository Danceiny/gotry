[English](aaas-capacity-baseline.md) | [简体中文](aaas-capacity-baseline.zh-CN.md)

# AaaS Capacity Baseline (Measured)

> Role: what one replica of the multi-tenant tier costs per open tenant, per takeover and per booted planner, measured with the real code against the real MySQL lease binding and an S3-compatible durable store, and which numbers still need a probe on a real node.
> Status: living
> Upstream: [AaaS RFC](../rfc/aaas-rfc.md) §3.4 switch trigger 4 and §4.8; [AaaS security design](../design/aaas-security-design.md) S-17.
> Downstream: the A3 capacity plan and failure drills; the per-replica `maxOpenTenants`, the global turn cap and the planner resource ceilings; whoever weighs the Postgres or MySQL fallback.
> Evidence boundary: one development machine (Apple M4, 10 cores, 32 GiB, a desktop with other work on it and 10 GiB of swap already in use), a `mysql:8.4` container on the same machine, and `moto` as the object store, which does not verify signatures and keeps every object in memory. It sizes the cost of the code on the real bindings and shows what grows with what. It is not a node capacity, a latency promise or A3 evidence.
> Last updated: 2026-12-23

## TL;DR

- **The shipped `globalConcurrentTurns: 64` is not reachable on a node of this class.** With the production warm-up tree, 16 turns boot in 4.3 s, inside the 5 s planner boot budget; 32 turns do not boot at all (`HARNESS_BOOT_TIMEOUT`, reproduced in three runs). 64 trees need about 13 GiB (warm-up off) to 16 GiB (production default) at their peak, and this host could hand out 11.2 GiB.
- An idle open tenant still costs about **a quarter of a MiB** and **three file descriptors** on the real stores, flat from 100 to 2000 tenants. What grows with the number of tenants is not memory: it is the **lease renewal rate** (0.3 renewals per second per tenant at the default 10 s lease) and the **drain time** (14.5 s to hand 2000 tenants back).
- Taking a tenant over through the object store is about **5.6 to 6.3 ms per MiB** to publish the final snapshot and **2.3 to 3.3 ms per MiB** to restore, on an object store that is in memory on the same host. A 100 MiB ledger takes 0.6 s to publish and 0.3 s to take over. A store across a network adds what this run cannot see.
- Nothing grew faster than linearly on the real stores. The restore slope rises by 1.5 times from the smallest to the largest ledger and the durable list by 1.2 times from 100 to 2000 tenants; both are inside the spread between repeats on this host, and a node that is not under memory pressure has to settle them.
- `maxOpenTenants` turns the descriptor cliff into a typed refusal: the 101st tenant of a replica capped at 100 was refused with `ReplicaAtCapacityError`, the 100 open tenants kept serving, and all 100 flushed.
- The values this argues for are in §3: **16 concurrent turns per node**, **8 per organization**, **2 per tenant**, and **`maxOpenTenants` of 1000 per replica** on a node of this class.

## 1. Method

`ts/scripts/tenant-capacity-probe.ts` builds real routers over isolated temporary state roots and reports three dimensions. It has two forms: the local form (a SQLite lease file and a local directory as the durable store, which needs nothing but Node) and `--real`, which measures the MySQL lease binding and the S3-compatible durable binding against a temporary topology that `ts/scripts/tenant-capacity-topology.ts` starts and removes again.

The temporary topology of the run reported here:

- **Leases.** A `mysql:8.4` container on a random loopback port. Under the owner's F-4 decision the privileged role owns the schema: it creates the application role with `SELECT`, `INSERT` and `UPDATE`, applies the tables and the invariant triggers through `ensureSchema()`, and is closed. The probe measures on the application role, and the topology checks that this role is refused a `CREATE TABLE` (`applicationRoleCannotCreate: true` in the run's JSON).
- **Durable copies.** `moto[server]==5.2.7` (with `botocore==1.45.6`) on the host, addressed by path. Every durable call of the run is a real HTTP request with a real body and a real conditional write. moto does not verify the signatures it is sent and keeps every object in memory.
- **Router settings.** The product's own defaults: a 10 s lease, a 2 s margin, background renewal, snapshots at handoff only, eight handoffs at a time on close, `maxOpenTenants` at 2000, and a MySQL pool of 16 connections.

What each dimension measures:

- **Density.** Tenants are opened one after another in one process, at steps of 100, 500, 1000 and 2000. At each step it records resident memory, descriptors held, the time to open (median and p95 of that step's own opens, not of every open so far), the median of 20 list calls against open tenants' prefixes, and the renewals the router has made. After the last step it closes the router (a graceful handoff of every tenant) and records the time, the descriptors left and the tenants that failed to flush. A second router with `maxOpenTenants` at 100 then shows what a replica does at its cap.
- **Takeover.** One replica fills a tenant's ledger to a target size with random data and hands it off, which publishes the final snapshot. A second replica then opens the tenant: lease acquisition, restore from the newest verified copy, and the integrity checks. Each size is run five times; the median and the range of both times are reported. The restored row count must equal what was written.
- **Planner.** Real planner processes are booted with the production route settings (the chat-completions adapter) against an address nothing listens on, so no model call is made. Every port of a step is booted at once, and the tree below the probe is sampled every second until it stops changing: the peak is what a node has to hold while the warm-up tree of the production default is still running, the settled figure is what it holds afterwards. A step whose projected peak does not fit the memory the host can still hand out is not run, and says so.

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
| 16 | production default | 33 (39 at the peak) | 241 | 260 | 19.1 | 4,280 |
| 32 | production default | did not boot: `HARNESS_BOOT_TIMEOUT` | | | | |
| 64 | production default | not run: a projected peak of 16,623 MiB does not fit the 13,033 MiB this host could hand out | | | | |

A tree is the worker and what it starts; at scale that is two processes, because the probe runs the worker from source. A tree costs about 200 to 240 MiB idle, and the second sixteen trees of a step cost 176 MiB each. The default ceiling of 1.5 GiB per tree (`DEFAULT_TENANT_PLANNER_RESOURCE_LIMITS`) is about seven times an idle tree.

Booting costs about 0.15 s per tree when the trees of a step boot at once on this 10-core host (2.6 s for 16, 4.7 s for 32). The planner's own boot budget is 5 s (`PLANNER_BOOT_BUDGET_MS`), so about 33 trees can start at once here. With the production warm-up tree that is two trees per turn, which is why 16 turns boot in 4.3 s and 32 turns do not boot at all. No model call was made.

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

## 3. What the numbers say

This is arithmetic on the tables above, not a forecast.

- **Turns, not tenants, are what a node runs out of.** An idle tree is about 200 to 240 MiB and 260 MiB at the peak of the production warm-up. At 16 turns that is 4.1 GiB. At the shipped cap of 64 it would be about 16 GiB at the peak, which is more than this host could hand out, and 64 trees would take about 10 s to boot here, twice the planner's budget.
- **The shipped cap of 64 is unsafe on a node of this class.** The measurement that fails is not memory but the boot budget: with the production warm-up tree, 32 turns did not boot inside 5 s in any of the three runs. A burst of cold turns on a 10-core node therefore fails with a boot timeout instead of a refusal.
- **With a boot gate, the same burst becomes a queue or a typed refusal.** `PlannerBootGate` (`ts/src/tenant-seam/boot-admission.ts`, run-all §109) lets a replica start at most `maxConcurrentBoots` planner trees at once; the rest wait first-come-first-served for at most `maxWaitMs`, and the wait is not part of a tree's own boot budget. On this host the 32-port two-state proof (`cd ts && npx tsx scripts/planner-boot-admission-proof.ts`, production warm-up on, no model call, one run on 2026-12-23) measured: without the gate 32 of 32 ports fail their boot budget (`HARNESS_BOOT_TIMEOUT`, 8.5 s, 128 processes and 10,674 MiB at the peak); with `maxConcurrentBoots: 4` and `maxWaitMs: 30 s` 32 of 32 boot and none times out (11.6 s, longest queue wait 10.6 s, a slot held 0.7 s on average, 64 processes and 7,723 MiB at the peak); with `maxWaitMs: 2 s` 6 boot, 26 are turned away with a typed, retryable refusal carrying a retry hint, and none times out. The gate does not raise what the node can start: it turns what the node cannot start at once into waiting, and then into a refusal a caller can act on.
- **Tenants are cheap in memory and expensive in renewals.** 0.25 MiB and three descriptors per tenant, flat. At the default lease, 0.3 renewals a second per tenant: 2000 tenants are 600 renewals a second on the lease store, and the store of this run took them without a failure. A node with the common soft limit of 1024 descriptors holds `(1024 − 256) / 3 = 256` tenants; at 65,536 descriptors the same arithmetic gives about 21,000.
- **A rolling deploy is a drain.** Handing 2000 tenants back took 14.5 s, before any network, and up to `drainTimeoutMs` more for each tenant with a call that never returns. A deploy plan has to allow for the drain time of a full replica.
- **Takeover time is a ledger-size question.** A tenant that has not been busy takes over in tens of milliseconds; a 100 MiB ledger takes 0.3 s, and the turn that triggers the takeover waits for it. The default tenant quota of 64 MiB per ledger bounds that wait at about 0.2 s on a store like this one.
- **The fallback trigger.** Trigger 4 of the RFC compares tenant count times per-file overhead with the replica budget. The per-tenant cost did not change on the real stores, and the budget that binds first is the lease store's renewal rate, which is a property of the deployment's database. These numbers do not argue for the shared-database fallback.

The values this argues for, for a node of this class (10 cores, 32 GiB, the lease store reachable at about 3 ms):

| Value | Shipped | Recommended | Why |
|---|---|---|---|
| `globalConcurrentTurns` | 64 | **16** | 16 turns with the warm-up tree boot in 4.3 s, inside the 5 s budget; 32 do not boot |
| `organization.concurrentTurns` | 16 | **8** | half the node's turns, so one organization cannot take all of them |
| `tenant.concurrentTurns` | 2 | **2** | a tenant's own turns are short; the measurement says nothing against the shipped value |
| `organization.turns` | 600 per minute | **what one node can serve** (`16 × 60 s / median turn length`) | 600 per minute is far above what 16 concurrent turns serve at any plausible turn length, so a burst would be refused by a boot timeout instead of by a quota; the median turn length is not measured here |
| `maxOpenTenants` per replica | unset | **1000** | half of the measured envelope: 2000 held, drained in 14.5 s and put 600 renewals a second on a store that is not across a network |
| `maxConcurrentBoots` per replica (boot gate) | unset (no gate) | **4** | two ports (two trees each) start at a time; a slot was held 0.7 s on average and all 32 ports were up in 11.6 s, while 64 trees at once missed the 5 s budget 32 times out of 32 |
| `maxWaitMs` (boot gate) | unset (no gate) | **the deployment's own, inside its turn deadline** (8 s on a 12 s turn) | a queued turn keeps its concurrency permit until the response is over, so the wait is bounded by the turn's own deadline anyway: past it the turn is refused, and a typed refusal with a retry hint is the answer a caller can act on |

For another node, `maxOpenTenants` is the smallest of `(descriptor limit − 256) / 3`, `drain budget / 7.3 ms` and `renewals per second the lease store sustains / 0.3`. The turn cap is the smallest of `boot budget / 0.15 s per tree / trees per turn` and `memory for planners / 260 MiB`; the first of those was measured on 10 cores only, so a node with more cores has to be probed itself. `maxConcurrentBoots` is the largest number of trees whose simultaneous start stays inside the boot budget on that node, which the proof script measures directly, and `maxWaitMs` is the longest queue the deployment wants to hold inside its turn deadline. None of these values is set in the product: `DEFAULT_QUOTA_POLICY` is unchanged, `maxOpenTenants` is still unset, and a boot gate is passed in explicitly (`bootAdmission`) and has no default.

## 4. What this does not show, and what is still a human probe

- **A real node.** Linux, the real filesystem and `fsync` cost, the real descriptor limit and the real memory limit of the intranet hosts. The facts F-2 (what each node holds today) and F-3 (conditional writes on the object store) of the RFC are still read-only probes for a person with access.
- **A real object store.** moto answers in memory on the same host and does not verify signatures. The network, the storage behind the objects and the authorization of a deployment's store are not in these numbers.
- **64 trees.** The steps at 64 trees were not run: their projected peak did not fit the memory this host could hand out, and a swapped-out tree would report a resident size that is not its size. The projections (13 GiB without the warm-up tree, 16 GiB with it) are what the run has.
- **A quiet host.** The host was a desktop with other work on it, 10 GiB of swap in use and the compressor busy. Resident sizes taken under memory pressure can be lower than on a quiet node, and the spread between repeats of the takeover was wide.
- **Busy tenants.** The tenants here were idle after opening. Page caches and statements grow with use, so 0.25 MiB is a floor.
- **A turn in progress.** The planner figure is a booted tree that made no model call. A turn that is running, with a long prompt and a long response, will use more.
- **Variance.** Density and planner are one run each per step. Takeover is the median of five.

## 5. Re-running

```bash
cd ts && npx tsx --expose-gc scripts/tenant-capacity-probe.ts --real --repeats 5 --json /tmp/aaas-capacity.json
```

`--real` starts the temporary topology (a `mysql:8.4` container and moto on this host), measures on it, and removes both; the run's own report says what was left behind. `--smoke` is the regression form: the local stores, small numbers, and it asserts correctness only (everything opened, the handles came back, a restored ledger holds what was written, never a speed); it is part of the full regression as run-all §100 and never starts a container. `--tenants`, `--sizes-mb`, `--repeats`, `--trees`, `--warmup`, `--only` and `--no-planner` change what is measured. The probe uses temporary directories only and never touches a state root.
