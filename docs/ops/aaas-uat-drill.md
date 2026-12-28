[English](aaas-uat-drill.md) | [简体中文](aaas-uat-drill.zh-CN.md)

# AaaS UAT drill — multi-replica topology, real MySQL, S3-compatible durable store, five faults

> Role: the drill that exercises the per-tenant state layer under the five faults ADR-27 names, in a container topology with a real network, a real MySQL and a real S3-compatible durable store — and the statement of what such a run is not.
> Status: living
> Upstream: [AaaS RFC](../rfc/aaas-rfc.md) §4.2–§4.4 and §7; ADR-27 ([ADR expansions](../adr-expansions.md) §8.27).
> Downstream: the A3 acceptance run on real nodes, which the deployment side still owes (§7 is its runbook); the S3 binding `ts/src/tenant-state/s3-durable-store.ts` (merged in PR #719); `makeDurableStore()` in `ts/scripts/aaas-uat-durable-store.ts`.
> Evidence boundary: one host, containers standing in for nodes. The network between them, the MySQL they share and the object store they share are real; the hosts are not, and the object store is moto, which does not verify signatures. A run here is not the ADR-27 acceptance evidence. With `--driver ssh` the nodes are real processes on real hosts, and the network faults are forwarder cuts: §7.
> Last updated: 2026-12-27

## TL;DR

- `cd ts && npx tsx scripts/aaas-uat-drill.ts` brings up one MySQL, one S3-compatible server and three replicas as containers, injects the five faults (kill the owner, cut a replica off the network, stop the lease store, stop the object store, restart every replica), has a fresh replica hold every tenant against the replicas' own logs and against the durable lineage, tears the topology down and prints one JSON verdict. The exit code is the verdict.
- Every output of the tool carries the boundary sentence above, including the replicas' own log files and the verdict.
- Nothing the tool says when something fails carries a credential: every message a host driver formats is redacted — a variable whose name contains `PASSWORD`, `SECRET`, `TOKEN`, `KEY` or `CREDENTIAL`, whatever the case, prints as `NAME=<redacted>`, and so does any value the driver itself holds as a secret, wherever it turns up (a command, what a child process printed, an exception). The rest of the command stays readable. What a driver parses instead of reporting (a probe's `true`, `healthy`, `linux/arm64`) is read as printed, so a credential that happens to be one of those words cannot change a decision. A replica log comes back the same way: only the string literals of a JSON line are rewritten, so a log without a credential is returned byte for byte, every line stays parseable, and a credential that coincides with a number or with the structure of a line is left as the log wrote it (rewriting either would make the line unparseable, and the orchestrator drops a line it cannot parse). `cd ts && npx tsx scripts/aaas-uat-credential-redaction-tests.ts` checks all of it without Docker or MySQL.
- The verdicts are the ones run-all §92 uses: `ts/scripts/tenant-drill-verdicts.ts` holds I1–I6, and §92 now calls it, so "epoch consecutive", "one writer per epoch", "no write after the next grant", "the lineage is what the durable copies describe", "a graceful handoff loses nothing, a crash loses a tail" and "two tenants never see each other" mean the same thing in both.
- "Object store down" is the object store stopping: the orchestrator starts moto on this host, the containers reach it at `host.docker.internal:<port>` through `S3DurableStore`, and the fault stops the server from answering for a while and resumes it. moto keeps its objects in memory, so killing and restarting it would destroy the tenant's durable copies — that is a different fault, and the drill reports it as the data loss it is (`AAAS_UAT_STORAGE_FAULT=restart`).
- moto does not verify signatures, so a run here is not evidence that the binding signs correctly; that evidence is the §108 suite (`ts/scripts/s3-durable-store-tests.ts`).
- It is **not** registered in `scripts/run-all-tests.sh`: it needs Docker and takes minutes.
- `--driver ssh` runs the same five phases on real nodes: one replica process per host over ssh, a forwarder on every node through which the replica reaches the lease store and the object store, and shared services the driver does not own. §7 is the runbook.
- A run on real nodes still needs two things this repository cannot supply: fact F-3 (what hotelbyte's S3-compatible store can do), and the BFF assertion-issuing fact of A3.1.

## 1. What runs

| Piece | What it is | Where |
|---|---|---|
| Lease store | MySQL 8.4 in a container. The application role reads and writes the lease rows; the privileged role creates the role, the tables and the invariant triggers (AaaS RFC fact F-4). | `ops/aaas-uat/docker-compose.yml` |
| Replicas | Three containers of `node:24.20.0-bookworm` with a Linux install of `better-sqlite3`, `mysql2` and `tsx` — the host's `node_modules` is never mounted, because `better-sqlite3` is a native module. A replica's id is its container name, so a lease record says where the tenant runs. | `ts/scripts/aaas-uat-replica.ts` |
| Durable store | An S3-compatible server — moto, started by the orchestrator on this host — reached at `host.docker.internal:<port>` through `S3DurableStore`, whose bucket the orchestrator creates with a signed request before any replica exists. `AAAS_UAT_DURABLE_KIND=dir` runs the reference `DirDurableStore` on a shared volume instead; `makeDurableStore()` is the one place that picks. | `ts/scripts/aaas-uat-durable-store.ts` |
| Logs | One structured log file per replica in a shared volume, in the shape `ts/scripts/tenant-state-drill-worker.ts` writes: `start`, `open`, `open-failed`, `ack`, `refused`, `snap-start`, `snap`, `snap-failed`, `event`, `draining`, `closed`. | `ts/scripts/aaas-uat-replica.ts` |
| Orchestrator | Brings the topology up, injects the faults, verifies, tears down, prints the verdict. Every node operation goes through `HostDriver`. | `ts/scripts/aaas-uat-drill.ts` |
| Host driver | `DockerHostDriver`: start, stop, kill, restart, disconnect, reconnect, make the store unreachable, read a log. `SshHostDriver` does the same for one process per host over ssh. | `ts/scripts/aaas-uat-host-driver.ts`, `ts/scripts/aaas-uat-ssh-host-driver.ts` |
| Verifier | Runs inside the drill network, takes every tenant over and holds the restored ledger against the logs and the durable lineage; prints the named assertion of every fault. | `ts/scripts/aaas-uat-verifier.ts` |

A replica keeps trying to own both tenants, writes one numbered event at a time with an idempotent key, and publishes a snapshot every `AAAS_UAT_SNAPSHOT_EVERY_MS`. On SIGTERM it hands every tenant off through the router's own graceful close (drain, final image, lease released) and then lets the process end; it never calls `process.exit`.

## 2. How to run it

```sh
cd ts && npx tsx scripts/aaas-uat-drill.ts
```

It needs Docker, `uvx` (for moto) and a local `node:24.20.0-bookworm` and `mysql:8.4`; it pulls no image. The first run builds the replica image (`aaas-uat-replica:local`), which takes a few minutes, and later runs reuse it. That image is the only thing a run leaves on this host; `docker image rm aaas-uat-replica:local` removes it.

- Every run gets a fresh project name, fresh containers, fresh volumes and therefore a fresh database.
- `--rebuild-image` rebuilds the image; `--keep-on-failure` leaves the topology standing so it can be inspected.
- The tunables are environment variables: `AAAS_UAT_TTL_MS` (5000), `AAAS_UAT_MARGIN_MS` (2000), `AAAS_UAT_SNAPSHOT_EVERY_MS` (500), `AAAS_UAT_MAX_LOST_TAIL` (800), `AAAS_UAT_MIN_GRANTS` (2), `AAAS_UAT_DURABLE_KIND` (`s3` by default, `dir` for the reference store), `AAAS_UAT_STORAGE_FAULT` (`freeze` by default, `restart` to take the store's data away), `AAAS_UAT_DURABLE_TIMEOUT_MS` (3000).
- The run starts moto, creates the bucket and stops the server itself; when it ends, no moto process is left.
- The last line of stdout is one JSON object: the verdict, the phase markers, the named assertions and what was left behind. The exit code is 0 only when every assertion passed and nothing was left behind.
- `--driver ssh` runs the same phases on real nodes instead of containers; it needs ssh (or `local` targets) instead of Docker, and §7 is its runbook.

## 3. The five faults

Each fault is really injected, and each has named assertions the verifier prints with their evidence.

| Fault | How it is injected | What it proves |
|---|---|---|
| Kill the owner | `docker kill` on the replica that holds tenant a | Another replica takes the tenant over, the epoch moves on, the dead epoch lost only the tail after its last snapshot, and every epoch still has exactly one writer. |
| Partition | `docker network disconnect` on the replica that holds tenant b, so it reaches neither MySQL, nor the object store, nor the other replicas (in `dir` mode its mount point is pointed away as well) | The cut-off replica is refused by its own local gate with typed errors, acknowledges nothing under the epoch it lost, pollutes no lineage, and after it is connected again it writes nothing under a stale epoch. |
| Lease store down | MySQL is stopped for ten seconds | Writes are refused with typed codes, no two owners exist at any time, and the replicas serve again once the store answers. |
| Object store down | The S3-compatible server stops answering and answers again after the window; its objects survive | Publishing fails with a typed code, the replicas keep serving inside their leases, publishing resumes afterwards, and not one acknowledged write is missing from the lineage. |
| Recovery | Every replica is restarted | The replicas serve again, and a fresh replica's ledger is exactly the lineage the durable copies describe. |

The last phase stops every replica gracefully and checks that each one handed its tenants off.

## 4. The verdicts

`ts/scripts/tenant-drill-verdicts.ts` holds the six invariants of run-all §92, and both drills call it:

- **I1** the epochs of a tenant are consecutive: no epoch was granted twice or skipped;
- **I2** each epoch has at most one writer;
- **I3** no write is acknowledged after the next owner took the lease;
- **I4** the restored ledger is exactly the lineage the durable copies describe: every pinned snapshot holds exactly the writes acknowledged before it began;
- **I5** a graceful handoff loses nothing, a crash loses only the tail after the last snapshot;
- **I6** the two tenants never see each other's writes.

§92 was changed to call the shared module instead of carrying its own copy; its behaviour and its five-mutation list are unchanged, and `scripts/mutation-check.ts scripts/tenant-state-drill-mutations.json` still kills all five.

## 5. The evidence boundary

This drill runs on one host. Its containers are nodes in the sense that they have their own process, their own state root, their own network identity and their own failures — and they are not machines with their own failure domains, their own network latency and their own clocks.

So a green run here says: the state layer behaves under these five faults when the nodes are containers on one host, over a real network, against a real MySQL and a real S3-compatible server. It does not say that the same holds on several hosts, and it is not the ADR-27 acceptance evidence. The tool says so in every output it produces, in the replicas' own log files and in the verdict.

Two things about the object store of this run are not evidence either. moto does not verify signatures, so nothing here shows that the binding signs correctly — that is the §108 suite. And moto is not the store of the deployment: whether hotelbyte's S3-compatible storage supports the conditional write this binding requires is fact F-3, and it is still open.

## 6. What a run on real nodes still needs

1. **A host driver for real nodes.** It exists: `SshHostDriver` in `ts/scripts/aaas-uat-ssh-host-driver.ts` reaches every node over ssh (or starts a process of this host for a node whose target is `local`), runs the replica and a forwarder there, and injects the network faults by cutting that forwarder. §7 is the runbook. What is still owed is the run itself, on the deployment's nodes.
2. **The store of the deployment, and fact F-3.** The object store of this run is moto. The object store of the deployment is hotelbyte's S3-compatible storage, and fact F-3 (whether it supports the conditional write this binding requires, and whether a dynamic set of tenant files can be copied into epoch-specific paths on it) is not established. The binding's conformance suite has to run against that store before it holds a real copy there.
3. **The BFF assertion-issuing fact.** A3.1's production authenticator is a short-lived signed assertion bound to the request digest, issued per organization at the BFF, and which format the BFF can issue is still an open question in [aaas-security-design](../design/aaas-security-design.md) §6. The drill does not exercise the authenticator at all.

## 7. Running on real nodes — the deployment-side runbook

`cd ts && npx tsx scripts/aaas-uat-drill.ts --driver ssh` runs the same five phases through `SshHostDriver`. What follows is what a node, the orchestrator host and the shared services have to be, and what the run then proves.

**A node.** A host with a non-interactive ssh login by public key (the driver runs `ssh -T -o BatchMode=yes`) and a POSIX shell as its login shell, the gotry checkout of the same commit as the orchestrator at `AAAS_UAT_SSH_REPO`, its `ts/node_modules` installed (`tsx`, `mysql2`, `better-sqlite3`), and Node 20.6 or later. The driver uploads no code and installs nothing; the preflight checks the binary, the checkout, the dependencies and the commit before anything starts, and refuses a node that is at another commit (`AAAS_UAT_SSH_ALLOW_OTHER_COMMIT=1` overrides). `AAAS_UAT_SSH_NODE` names the `node` binary when a non-interactive session has none in its `PATH` — measured on macOS: a zsh session over ssh has `/usr/bin:/bin:/usr/sbin:/sbin` and no `node`. `AAAS_UAT_SSH_NODES` names the drill's three replicas and their targets (`r1=user@host-a,r2=user@host-b,r3=local`); a target of `local` is a process of the orchestrator's host, the equivalent for a machine without sshd, and the verdict says which it was. A run's files are `<AAAS_UAT_SSH_WORK_DIR>/<runId>/<node>` (default `/tmp/aaas-uat`), mode 0700; every step of that path is checked to be a directory the login user owns before a credential is written into it.

**The orchestrator host.** It reaches every node over ssh, and it reaches the lease store and the object store directly: the helper (`aaas-uat-verifier.ts`) runs there, through a forwarder of its own, so the probe fails while the lease store is cut, as it does with a MySQL that is really down. `AAAS_UAT_SSH_OPTIONS` carries extra `ssh` arguments. When the nodes reach the services at another address, `AAAS_UAT_SSH_LEASE_UPSTREAM` (`host:port`) and `AAAS_UAT_SSH_DURABLE_UPSTREAM` (`http://host:port`) name it.

**The shared services.** `AAAS_UAT_SERVICES=external` (the default here) takes the endpoints, the database and the credentials from the environment — `AAAS_UAT_MYSQL_HOST` / `_PORT` / `_USER` / `_PASSWORD` / `_DATABASE`, `AAAS_UAT_DURABLE_ENDPOINT` / `_BUCKET` / `_REGION` / `_ACCESS_KEY_ID` / `_SECRET_ACCESS_KEY` — and only connects. It creates no role, no table and no bucket. Before a replica starts it checks that the bucket exists and is empty (a replica restores whatever lineage it finds there, so a run needs a bucket of its own), that the application role can read the lease table (fact F-4: the schema is the DBA's), and that no lease another run left on one of the drill's two tenants is still unexpired. A database that already carries the drill's leases from an earlier run is fine: the epochs continue, as long as the rows are the ones the store wrote — `lease_log` is the audit trail the verdicts read, and a lease row edited by hand fails the run. `AAAS_UAT_SERVICES=local` starts a `mysql:8.4` container and moto on the orchestrator host for a rehearsal, with `AAAS_UAT_LOCAL_SERVICES_ADDRESS` as the address the nodes use to reach it.

**Credentials.** They come from environment variables and from nowhere else. Everything this driver says about them goes through the same redaction the container driver uses (`ts/scripts/aaas-uat-redaction.ts`): a variable whose name says `PASSWORD`, `SECRET`, `TOKEN`, `KEY` or `CREDENTIAL` prints as `NAME=<redacted>`, every credential value the driver holds is replaced wherever it turns up (its own commands, what a node or a child printed, an exception, a log line, the description of the run it puts into the verdict), and the log it reads back is redacted line by line, so a log without a credential comes back byte for byte and every line stays parseable. What it parses instead of reporting — a forwarder's own answer, a node's version — is read as it was written, so a credential that happens to be one of those words cannot change what the driver decides. A replica's environment travels over the ssh channel's stdin into `replica.env` (mode 0600, in a directory of mode 0700) and the process sources that file, so no credential is an argument of a command line and none can be read from `ps`; the files go with the run. What the same user can still read is the process's own environment (`ps -E`, `/proc/<pid>/environ`) — the exposure every process with credentials in its environment has. Every value the driver knows is redacted from everything it logs, prints and throws.

**The five faults on real nodes.**

| Fault | How it is injected | What it is not |
|---|---|---|
| Kill the owner | SIGKILL to the replica process the run started (its pid file, checked against the command line) | — |
| Partition | the node's forwarder to the lease store and to the object store is cut: every existing connection is reset, new ones are refused | not a network partition: only those two endpoints are out of reach, and the failure is immediate (`ECONNRESET`, `ECONNREFUSED`), not a timeout |
| Lease store down | the forwarder to MySQL is cut on every node and on the orchestrator | not a stopped MySQL: a server this run does not own is never stopped |
| Object store down | the forwarder to the object store is cut on every node | not an outage of the store: it keeps running and its objects survive |
| Recovery | SIGTERM to every replica process (the router hands its tenants off), then a new process | — |

**Evidence, and what the verdict means.** The last line of stdout is one JSON object and the exit code is 0 only when every named assertion passed, nothing failed and nothing was left behind. `topology` names the driver, every node's transport and target, the services, the fault model, how often each forwarder was cut, and where the evidence is. The logs of every node, their stdout and stderr and the forwarder states are collected into `topology.evidence.dir` (`AAAS_UAT_EVIDENCE_DIR`, a directory under the temporary directory by default) before the verifier runs, and stay there after the run.

**What a green run here is not.** It is the multi-replica fault drill of ADR-27 §8.27 on these nodes, and it is not the acceptance evidence while fact F-3 and the BFF assertion fact are open. The network faults are forwarder cuts, not a network that went away and not a service that stopped; a node whose target is `local` is still the orchestrator's host; and a run whose three nodes are one machine says nothing about several machines. The sentence is in every output of the run.

**Open limits.** The forwarder carries plain bytes: an object store that answers only TLS needs a forwarder that terminates it (not built), the replica tool connects to MySQL without TLS, and addressing has to be `path` because a replica reaches the store at `127.0.0.1`.

## 8. Why it is not in run-all

`scripts/run-all-tests.sh` has to stay runnable without Docker, and it measures in seconds, not minutes. The drill is therefore a separate command with its own exit code, and the CI or the operator runs it when the deployment surface is under test. The suites it shares with run-all (§92, the tenant-state suites, the MySQL conformance suite) are still in run-all.

## 9. Files

- `ts/scripts/aaas-uat-drill.ts` — the orchestrator.
- `ts/scripts/aaas-uat-replica.ts` — one replica.
- `ts/scripts/aaas-uat-verifier.ts` — the in-network helper: applies the schema as the privileged role, reads the lease table, verifies.
- `ts/scripts/aaas-uat-host-driver.ts` — `HostDriver` and `DockerHostDriver`.
- `ts/scripts/aaas-uat-ssh-host-driver.ts` — `SshHostDriver`: one process per node over ssh, external or local shared services.
- `ts/scripts/aaas-uat-node-relay.ts` — the forwarder a node runs beside its replica.
- `ts/scripts/aaas-uat-durable-store.ts` — `makeDurableStore()`; `s3` returns the product's `S3DurableStore` (`ts/src/tenant-state/s3-durable-store.ts`), `dir` the reference store.
- `ts/scripts/aaas-uat-boundary.ts` — the evidence boundary sentence every output carries.
- `ts/scripts/aaas-uat-redaction.ts` — what a failure message and a replica log may say: the redaction every host driver formats its output through.
- `ts/scripts/aaas-uat-credential-redaction-tests.ts` — the offline check that no failure message carries a credential (needs neither Docker nor MySQL).
- `ts/scripts/tenant-drill-verdicts.ts` — I1–I6, shared with §92.
- `ops/aaas-uat/docker-compose.yml`, `ops/aaas-uat/Dockerfile`, `ops/aaas-uat/replica-deps/` — the topology.
