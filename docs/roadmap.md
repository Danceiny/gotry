[English](roadmap.md) | [简体中文](roadmap.zh-CN.md)

# GoTry Roadmap

> Role: the single authority for milestone order, entry gates, exit evidence, and the current product position.
> Status: living.
> Upstream: product strategy and founder decisions recorded in [`gotry-master-outline.md`](gotry-master-outline.md).
> Downstream: delivery planning, release decisions, and milestone acceptance.
> Evidence discipline: shipped mechanisms, local proofs, real-user evidence, and business authorization are separate claims.

## TL;DR

- M0–M2 established the deterministic planning loop, agent form, and realtime evidence path.
- M3 is current. Per the founder decision of 2026-12-19, UX optimization is brought forward and a real seed/repeat-user cohort is no longer an entry gate — first make the product attractive to users.
- M4 engineering and experience iteration may proceed in parallel without waiting for a real repeat-user cohort; the original M3/M4 exit metrics (finalization rate, NPS, planning-time drop, etc.) remain later evidence items and observation metrics.
- Red lines unchanged: M5 writes stay sealed behind WriteGate, supplier login state never enters the cloud, and M6 still requires founder approval.
- Booking Copilot is an embedded, read-action engineering line. Real four-surface inventory and unavailable-offer recovery remain open as [`architecture.md` §10 D-29](architecture.md#101-open-working-face); the tracker issue was closed as deferred on 2026-10-05 (see §1).
- M5 transaction writes remain sealed behind WriteGate and supply-chain authorization. M6 additionally requires M5 exit, founder approval, and a real pilot.

## 1. Current Position

| Surface | Current position | Authority |
|---|---|---|
| Published package | npm `latest` points to `0.2.0-rc.33`; the compatibility `rc` tag remains on `0.0.1-rc.20`. Source `main` may be ahead of both. | [`release-notes.md`](release-notes.md) and [CHANGELOG](../CHANGELOG.md) |
| Product milestone | Currently at M3, with UX optimization brought forward (founder 2026-12-19). The web product and deterministic scorer exist; a real seed/repeat cohort is no longer an entry gate, while finalization rate, NPS, POI hallucination rate and the other original exit metrics remain later evidence items and observation metrics. | [#22](https://github.com/Danceiny/gotry/issues/22) |
| AaaS service line | Chartered 2026-10-21 as a parallel engineering line: one cloud GoTry service shared by many users. The A0 design (RFC, ADR re-review, threat model) was accepted on 2026-10-28. A1 (the per-tenant state layer) and A2 (identity seam, quotas and execution limits) are on `main` with offline evidence; A3 (deployment) has started: the boundary ADR-27 ([8.27](adr-expansions.md#827-aaas-a3-deployment-boundary)) is accepted (2026-11-19, both founder decisions taken — authenticator form: the signed assertion, implementation gated on the BFF signing-capability fact; Litestream confirmed, import behind fact F-3), and the first slices are in progress. It does not substitute user evidence and does not unseal M5 writes. | [#674](https://github.com/Danceiny/gotry/issues/674), [`rfc/aaas-rfc.md`](rfc/aaas-rfc.md) |
| Evaluation | Deterministic contracts and validators exist. No official external score or uplift is claimed without an admitted, complete cohort. | [`evaluation/evaluation-foundation.md`](evaluation/evaluation-foundation.md) |
| Memory | M4 collectors and scorers are engineering support and observation surfaces; a real `observed_private` repeat cohort with source review is no longer an entry gate and remains a later evidence item and observation metric. | [`architecture.md` §10 D-19](architecture.md#101-open-working-face), [#20](https://github.com/Danceiny/gotry/issues/20) (closed as deferred) |
| Booking Copilot | GoTry can plan typed read actions for an existing booking workspace; `Book` remains owned by Checkout. Real inventory, recovery, Checkout, and order-state evidence remain open. | [`architecture.md` §10 D-29](architecture.md#101-open-working-face), [#142](https://github.com/Danceiny/gotry/issues/142) (closed as deferred) |
| Transactions and B2B | M5 and M6 are not admitted. Offline contracts and fixtures do not unlock supplier writes or prove a pilot. | [`architecture.md` §10 D-22 and D-33](architecture.md#101-open-working-face), [#136](https://github.com/Danceiny/gotry/issues/136) and [#137](https://github.com/Danceiny/gotry/issues/137) (closed as deferred) |

**Tracker state (2026-10-05; updated 2026-12-19).** The founder closed [#20](https://github.com/Danceiny/gotry/issues/20), [#136](https://github.com/Danceiny/gotry/issues/136), [#137](https://github.com/Danceiny/gotry/issues/137), and [#142](https://github.com/Danceiny/gotry/issues/142) as deferred (state: not planned): M4–M6 are not the product's core capability for now, and Booking Copilot acceptance waits for a UAT window. Closing is not acceptance — the remaining gates in §3 and every debt row linked above stay unmet, and the closed issues are history, not trackers.

**Founder decision (2026-12-19):** no longer wait for real repeat users; UX optimization is brought forward so the product first becomes attractive to users. A real seed/repeat cohort is no longer an entry gate, and the original M3/M4 exit metrics remain later evidence items and observation metrics. Red lines unchanged: M5 writes stay sealed behind WriteGate, supplier login state never enters the cloud, and M6 still requires founder approval. To resume a closed item, open a new issue that links the closed one once its trigger exists: M5 needs named supply-agreement values with signing or internal-authorization evidence; M6 needs M5 exit plus a founder P6 decision; Booking Copilot needs an authorized UAT deploy and a logged-in Dida browser window.

Detailed current architecture belongs to [`architecture.md`](architecture.md). Per-tool contracts belong to [`tools.md`](tools.md). Per-change history belongs to git, [CHANGELOG](../CHANGELOG.md), and [`release-notes.md`](release-notes.md), not this roadmap.

## 2. Milestone Sequence

| # | Outcome | Entry | Exit evidence | Status |
|---|---|---|---|---|
| M0 | Deterministic pipeline | Product premise | Reconciled engines and a reproducible data pack | Achieved |
| M1 | Agent form | M0 | A real LLM session asks load-bearing questions and delivers a gated plan without inventing arithmetic | Achieved |
| M2 | Realtime evidence | M1 plus data-source decisions | Realtime-versus-static deltas are measurable and provenance is visible | Achieved |
| M3 | Minimal usable product | M2 plus G1 market lock | Later evidence items and observation metrics (not a gate): finalization ≥40%, NPS ≥40, POI hallucination <1% across the admitted 50–200-user evidence set | Current; UX optimization brought forward |
| M4 | Memory and next departure | M3 engineering line (no user-cohort wait) | Later evidence items and observation metrics (not a gate): repeat planning time drops ≥50% and experience-reflux has a reviewed baseline | Parallel engineering and experience iteration |
| M5 | Transaction loop | Supply-chain authorization (M4 user cohort is not a gate) | Zero booking mis-operation incidents and measured unit economics | Sealed |
| M6 | B2B packaging | M5 exit plus explicit founder approval | Frozen-kernel reuse, real agency-embedding E2E, and a signed pilot | Sealed |

Engineering and UX optimization run in parallel; an offline contract, fixture, or local proof can prepare a later milestone but cannot pose as real-user evidence. M3/M4 user metrics are later evidence items and observation metrics, not entry gates; the M5/M6 sealing and admission red lines stand.

## 3. Active Gates

> Stance (founder 2026-12-19): UX optimization is brought forward, and a real seed/repeat-user cohort is no longer an entry gate; the original M3/M4 exit metrics remain later evidence items and observation metrics. Red lines unchanged: M5 writes stay sealed behind WriteGate, supplier login state never enters the cloud, and M6 still requires founder approval.

### M3 — UX optimization and later evidence

- Tracker: [#22](https://github.com/Danceiny/gotry/issues/22).
- Direction: UX optimization is brought forward so the product first becomes attractive to users; a real seed-user cohort is not an entry gate.
- Later evidence items and observation metrics (not a gate): finalization ≥40%, NPS ≥40, POI hallucination <1% across the admitted, de-identified 50–200-user evidence set.
- Rejected substitute: invitation counts, deterministic fixtures, or implementation coverage alone; they do not count as later evidence either.

### M4 — memory and repeat-user observation

- Tracker: [#20](https://github.com/Danceiny/gotry/issues/20) — closed 2026-10-05 as deferred; the items below are user-evidence items, not entry gates.
- Later evidence items and observation metrics (not a gate): a real `observed_private` repeat cohort, N≥5, paired planning-time comparison, reflux baseline, and manual source-review attestation.
- Rejected substitute: historical wish logs, candidate/synthetic exports, or scorer output without the real cohort.

### M5 — authorized transaction chain

- Tracker: [#136](https://github.com/Danceiny/gotry/issues/136) — closed 2026-10-05 as deferred; the requirements below are unchanged.
- Required before activation: a supply agreement or internal authorization; M4 user-cohort metrics are later evidence items, not gates (founder 2026-12-19).
- Required for exit: the actual WriteGate-controlled booking, payment, change/refund chain; commission disclosure; reconciliation; zero-misoperation and unit-economics evidence.
- Red line: no supplier write is activated by a design document, pure contract, mock CLI, or Booking Copilot read action; supplier login state never enters the cloud.

### M6 — verified B2B reuse

- Tracker: [#137](https://github.com/Danceiny/gotry/issues/137) — closed 2026-10-05 as deferred; the requirements below are unchanged.
- Required before activation: M5 exit and explicit founder approval (red lines unchanged; supplier login state never enters the cloud).
- Required for exit: fixed kernel-set zero diff, runtime and functional-path coverage, a real agency-embedding E2E, and a signed pilot.
- Rejected substitute: a walkthrough, unsigned intent, or loaded-LOC ratio alone.

## 4. Supporting Documents

| Concern | Document |
|---|---|
| Current system, ADRs, and open debt | [`architecture.md`](architecture.md) |
| M4–M6 dependency graph | [`design/milestone-delivery-plan.md`](design/milestone-delivery-plan.md) |
| M5 transaction authority and recovery | [`design/write-gate-production-design.md`](design/write-gate-production-design.md) |
| M6 decision material | [`milestones/m6-b2b-reuse-walkthrough.md`](milestones/m6-b2b-reuse-walkthrough.md) |
| Evaluation admission | [`evaluation/evaluation-foundation.md`](evaluation/evaluation-foundation.md) |

## 5. Legacy Model Mapping

| Legacy model | Canonical mapping |
|---|---|
| Technical Stage 0/1/2/3/4 | M0 / M1 / M2 / M4 / M6; M3 and M5 are product/business intersections |
| Outline Phase 0/1/2/3 | M0–M1 / M1–M3 / M3–M5 / M5–M6 |
| Product M1/M2/M3 | M3 / M4 / M5 |
