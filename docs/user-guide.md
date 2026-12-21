[English](user-guide.md) | [简体中文](user-guide.zh-CN.md)

# GoTry User Guide

> One line to start, chat in the browser. The LLM handles understanding you; the math solver handles verdicts and arithmetic — every number carries its evidence source.

## Getting Started (Two Ways)

**npm (recommended, no clone)**:

```bash
npx @danceiny/gotry web
# the LLM key is configured in the dsh host UI; the gotry CLI stays silent
```

> Any npm-compatible registry (npmjs / npmmirror / a company-internal mirror) can run this command; when a mirror's `latest` lags, pin an exact version (e.g. `npx @danceiny/gotry@0.2.0-rc.33 web`). Note: **inside the gotry repo directory**, use the source entry `./gotry web` instead — a bare-name npx inside the repo gets misjudged by npm exec as "already installed locally" and reports `sh: gotry: command not found`.

**Source (developers)**:

```bash
git clone https://github.com/Danceiny/gotry && cd gotry
npm ci && npm --prefix ts ci                     # root/TS pinned closure
node scripts/build-dist.mjs                      # build the source runtime
./gotry web
```

Open **http://127.0.0.1:3080** in your browser (the dsh UI; first cold start takes 6-15 seconds).

**No key yet?** Run `npx @danceiny/gotry demo` (source checkout: `./gotry demo`; fallback `cd ts && npx tsx scripts/gotry-try-demo.ts`): it renders a sample itinerary deck to a temp folder — no LLM key, no dsh, no network. The deck is an explicit offline sample (0 facts, marked unverified); the evidence-boundary statements stay in the page.

## How to Use It: The Conversation Is the Interface

No forms, no navigation — just type as if talking to a person. GoTry first asks about
missing key information most travellers can answer (departure city, dates, budget,
already-booked flights or hotels); it only asks about working hours if you mention
remote work or a time zone. Every open question is a **multiple-choice question with
trade-offs**; write operations always ask you first.

How the web form works: the conversation is driven by the dsh host LLM, steered by the GoTry persona contract (`cordis.gotry-patch.yml`) and the `gotry_*` tools. The deterministic `runTurn`/`interviewNext` interview chain in `ts/src/loop.ts` is a script/test kernel (`replay`, `persona-sim`, …) and is not on the web request path — so how many turns an interview takes, and when a plan appears, depends on the model following the persona contract rather than a fixed turn count.

A new conversation's empty page shows four example prompts above the composer in the UI language. Clicking one only fills that text into the input box so you can edit it before sending — it never submits or calls the model on its own.

### Try It: An Infeasible Dream Gets Caught

```
我想去洱海边发呆,就这周末,我在上海,预算3000,别让我早起。年假了不用办公,还没订任何东西。
```

Expected: the engine rules that "2 days cannot fit an Erhai-style unwind (conflict:
duration)" → Erhai **does not get a no**; it enters the "next departure" list
(go conditions: 5+ days / spring or autumn), and you immediately get **feasible**
alternatives (Qiandao Lake / Taihu Lake) with wake-up time, arrival energy,
door-to-door all-in cost, and the evidence chain.

### Try It: A Multi-Leg Trip with Work Windows

```
7.17周五22:40落地深圳,7.18早上去香港办银行开户;争取当天飞普吉岛,8.10周一凌晨从深圳起飞去迪拜上班前到。请给我做机票和酒店的行程规划。
```

Expected: the engine judges each leg's schedule (work windows take effect; conflicting
flights are excluded with reasons); for red-eye legs it computes "arrival energy"
instead of only looking at ticket price; flights or hotels you already booked are kept
as they are — nothing gets replanned from scratch.

### Try It: A Return Visit (Cross-Session Memory)

Open GoTry a second time and say "想出去走走": it **does not re-ask** the fields you
already answered, like dates, budget or working hours (the profile is already in the system
prompt); if a "next departure" wish you made earlier has its conditions hit, it
mentions at most 1 — and does not disturb you when nothing hits.

## Where Your Data Lives (Visible, Exportable, Deletable)

The data directory depends on how you run it: a normal source run lands in `ts/dsh-runtime/gotry-state/`; an npm-package run lands in `gotry-state/` under the invoking directory; benchmark opt-in uses an isolated invoking directory to avoid writing shared state. The authoritative write surface is the `gotry-state.db` SQLite ledger in the same directory; the JSON/JSONL files below are export views for compatibility with the old form, convenient for viewing and backup — **they never flow back into the ledger**.

| View/file | Contents |
|---|---|
| `motivation-profile.json` | Motivation profile (weights/hard constraints, each entry carrying evidence in your own words) |
| `wish-pool.json` | The "next departure" list (with go conditions; muted = dormant, not deleted) |
| `memory-utility.jsonl` | Wish utility events (recall/confirmation; attribution only counts what you said yourself) |

For troubleshooting or backup, developers can use the in-repo ledger CLI (all examples use an isolated root):

```bash
cd ts
npx tsx scripts/state-cli.ts stats --state-root <root>
npx tsx scripts/state-cli.ts export --state-root <root>       # local only: DB → legacy views
npx tsx scripts/state-cli.ts forget --state-root <root> wish <wish_id>
```

`--tenant <tenant>` is only a ledger scope parameter, not authentication or authorization. The three commands `tick` / `export` / `whatif` only support `--tenant local`: `tick` invokes the local async settlement path, `export` writes shared legacy filenames, and `whatif` is a whole-database admin snapshot rather than a tenant export; passing anything other than local is refused before creating directories, opening the database, solving, or writing files.

To delete a wish / companion / motivation profile, prefer `state-cli forget` or ask GoTry to clean up in conversation; do not treat hand-editing a legacy view as a ledger update.

**To view generated files (itinerary md, work-order deliverables) you don't have to dig through directories** — two paths:

1. In Web, open the right workbench → **New tab → GoTry artifacts**. Search or page through saved itineraries, work-order deliveries, and workspace files; click a file to open its native preview. Refresh updates the list without sending a conversation message. Newly rendered itineraries also appear as native file delivery cards below the assistant's closing message. You can still say "看看我生成的行程 / 打开上次的规划" for a clickable list and line-numbered source view with a content version. Source reading is limited to GoTry's state root and the session workspace, excludes `node_modules`/`.git`, and rejects unsupported types, files over 2 MB, and escaped paths. HTML source remains inert text; opening an HTML preview may run the document's scripts in the native sandbox;
2. **The dsh web sidebar workbench** (dsh-better-sidebar, the first UI component of dsh-market): expand the workbench on the right side of the `gotry web` page and click an itinerary md / work-order deliverable in the file tree to see product-grade rendering (tables/charts/PDF all supported). Install: `npx @danceiny/gotry doctor --fix` (the doctor report `gotry-state/doctor-report.md` is also previewed in this workbench); not installing it does not affect path 1.

## Optional Data Sources

Run `npx @danceiny/gotry doctor` to check optional channels. For Stai Travel Bridge, installation and connection are separate: doctor checks browser profiles and the existing local bridge. An installed extension or staged local files alone do not prove that account-session search is ready. If the connection is unconfirmed, open the browser where you installed the extension and enable it at `chrome://extensions`. Start GoTry Web, request an account-session search, and follow the consent prompt to start the connection. Keep that session running while checking again; starting Web alone does not start the bridge.

For FlyAI, open **Plugins → GoTry → FlyAI** in Web: follow the console link, paste the key into the password field, and select **Verify and save**. The page shows the effective source and verification state; a rejected or cancelled candidate leaves the previous key in place. Web and `npx @danceiny/gotry setup flyai` share the official local configuration. You can refresh the state or clear the local key from the same page. An environment-provided key makes the page read-only. Interactive `npx @danceiny/gotry doctor --fix` also offers terminal setup after dependency repair; declining leaves credentials unchanged. CI and non-interactive runs never prompt for a key. See [credential acquisition and status commands](tokens.md#fliggy-flyai-飞猪-official-agent-channel-anonymous-trial-quota-is-a-shared-pool-easily-exhausted-2026-09-02-erratum).

In the source checkout, HotelByte uses the same **Plugins → GoTry** page; this addition awaits a confirmed npm release. Follow the sandbox application link, enter App Key and App Secret, and select **Verify and save**. The page separates a completed hotel query from an account that has no enabled suppliers. See [HotelByte configuration details](capability-onboarding.md#22-hotelbyte-sandbox-credentials).

## First-Run Onboarding (`gotry web`, issues #258/#267)

The first time `npx @danceiny/gotry web` starts on an interactive TTY, if the startup doctor finds optional capabilities that gotry *can* auto-install (the `hbcli` binary / Agent-Reach `.venv` / dsh-better-sidebar), gotry asks **exactly once**: "configure now? (y/N)". Answering `y` reuses the existing idempotent `doctor --fix` installer (no second installer is built); answering `n` continues to web immediately. Each gap is reported in one of three classes with a concrete reason — `installed` (auto-installed on this machine), `needs-user-action` (Chrome Web Store extension, `hbcli` login, FlyAI key, `dsh-calendar` profile config — never faked as automated), or `unavailable` (e.g. a bundled plugin missing → reinstall gotry). Partial failure does not block web; a later run does not reinstall already-healthy items. The retry command is `npx @danceiny/gotry doctor --fix`.

**Zero-prompt, zero-install, web still starts** under: CI, benchmark, non-TTY, fully healthy environments, `GOTRY_SETUP_SKIP=1`, the onboarding-specific opt-out `GOTRY_ONBOARDING_SKIP=1` (or `--no-onboarding`). gotry never installs during `postinstall` or in a detached background task. This is an M4 UX proof backed by deterministic isolated tests; per the founder decision of 2026-12-19, UX optimization is brought forward and #20 real repeat-cohort evidence is no longer an entry gate, remaining a later evidence item and observation metric. Full coverage including conditions and three-class results: [`docs/tools.md`](tools.md#web-startup-onboarding-258267).

## Advanced: Headless One-Shot Q&A

```bash
npx @danceiny/gotry "我想从深圳休整两天,预算3000,别早起"   # stdout gets the verdict + evidence chain
npx @danceiny/gotry help
```

## Every Number You See

| What you see | Source | Meaning |
|---|---|---|
| ¥850/person | Solver | Door-to-door all-in cost (ticket + transfers + lodging + local) |
| 06:35 wake-up | Engine computation | Home→hub + early check-in + schedule back-calculation |
| Arrival energy 84% | Energy model | 100 − wake-up penalty − transfer drain (a formula, not a guess) |
| [实时API:open-meteo] | Open-Meteo | Weather/climate, always checked before a verdict |
| [骨架:openflights] | OpenFlights | Three-valued route reachability verification (negative ≠ falsified) |
| [静态包:估算] | Manual research | Prices are estimates; verify before booking |

Flight numbers / schedules / airports / prices / policies in itinerary artifacts have an additional pre-delivery gate: before delivering an artifact containing such "bookable facts", the agent must reconcile them with `gotry_fact_gate` — each one must trace back to an **exact-date retrieval** tool result (what was found, and on which day something was not found, all go on the ledger). A schedule that cannot be found is marked "unconfirmed / currently not sellable, recheck at D-xx" — historical schedules or adjacent dates are never used to fill the gap; if the gate does not pass, the agent must not claim a "verified plan".

## Known Limitations

- Chinese first (the launch scenario is China outbound travel); an English UI comes in a later version
- Flight prices are explicitly labeled when they are estimates; real-time fares come in a later milestone
- Running many solves in a row can occasionally hit a z3 WASM memory error (just retry; registered as a known issue)
- When you hit a bug: `gotry-state/incidents.jsonl` contains incident evidence — attach it when filing an issue
