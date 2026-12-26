[English](context-trial.md) | [简体中文](context-trial.zh-CN.md)

# Trial: merging without asking the owner each time

> Role: uses gotry's real pull requests to test one thing. If a merge no longer waits for a question, and evidence plus a list at the end take its place, it gets faster. Does it get worse?
> Status: the data of the first two periods is in (up to 2026-12-26). The third starts the moment the owner permits it and ends seven days later.
> Upstream: harness's method, ["When to inform, when to control"](https://github.com/Danceiny/harness/blob/main/docs/context.md), and its two replays: giving a seat the background of the project ([CTX-01](https://github.com/Danceiny/harness/tree/main/experiments/ctx-01)) and the earlier decisions of the owner ([CTX-02](https://github.com/Danceiny/harness/tree/main/experiments/ctx-02)). Neither reached the gain set before the run, so this trial does not rely on feeding it more.
> Downstream: [`scripts/context-trial.mjs`](../../scripts/context-trial.mjs), [`context-trial-data.json`](context-trial-data.json).

**Evidence boundary**: the numbers come from GitHub's public record and from the harness ledger on one computer. What GitHub shows is listed row by row, so anyone can redo it. The ledger is private: only a count for each period is kept, never a text, a title or the time of a message. The numbers show how long things waited, how often somebody was asked and whether main was red. They do not show whether a merge was a good decision; the owner judges that from the list at the end. Every merge is recorded under the owner's account, so who pressed the button cannot be told.

## What is known now

The question before a merge came with harness v0.2.8 on 2026-12-24. gotry did not decide on it. Before and after:

| | Never asked | Asked every time |
|---|---|---|
| Days | 5.8 | 2.1 |
| Pull requests opened / merged / still waiting | 29 / 29 / 0 | 3 / 1 / 2 |
| Median time from opened to merged | 0.3 h | 30.5 h |
| Median wait of those still open | – | 47.5 h |
| Merge questions asked / answered | 0 / 0 | 6 / 1 |
| Checks on main passed / failed | 23 / 0 | 1 / 0 |
| Reverts | 0 | 0 |
| Corrections by the owner (change of mind, feedback, stop) | 5 | 2 |
| Tasks opened / with a written reason | 28 / 14 | 6 / 2 |

The wait became much longer. Whether quality changed cannot be read from this table: the second period has three pull requests in two days, and those were Christmas Day and a Saturday.

## How the third period works

For seven days after the owner permits it:

- **Seats merge by themselves**, provided that the full regression is green on the very commit that is merged, the GitHub checks are green, and another seat has looked at it independently.
- **Every task says why it is done.** Where that is missing, harness names it in the brief and in the work order. What the owner said, the seat writes down in their words. What they never said, it states as its own assumption, goes on, and asks. It never makes up a reason for them.
- **Every pull request opens with three sentences**: for whom it is and what it changes; which choices were made on the owner's behalf, or "none"; how to take it back. This is in [`AGENTS.md`](../../AGENTS.md), which seats read before they start, and holds from now on.
- **These still ask first**: releases and anything published, spending, messages to outsiders, the founder's real data, credentials and permissions, a change to a red line, a change of direction.
- **One look at a list at the end**: the owner goes through the pull requests merged in the seven days, with the three sentences each opens with, and marks what they would have decided otherwise.

First harness has to be updated to a version that names a missing reason in the brief and the work order; 0.2.8 does not. Then only the owner can permit it, in their own terminal. The permission covers merges in this one repository and ends by itself after seven days:

```sh
harness auth grant shared-change --scope pull-request-merge:danceiny/gotry --all-projects --expires 7d --note "gotry: merges without asking, seven days"
```

## Hypotheses and verdicts

Written before it starts, and judged as written.

| Hypothesis | Holds when |
|---|---|
| It was done as described | at least nine in ten tasks say why, and nine in ten merged pull requests open with the three sentences |
| Fewer interruptions | at most 0.1 questions for each merged pull request |
| A shorter wait | a median of at most 1 hour from opened to merged |
| No loss of quality | at most 1 failed check on main, no revert, and no more corrections for each pull request than in the "never asked" period |
| Choices stay the owner's | at most one in ten of the list marked "I would have decided otherwise" |

If all five hold, merging this way becomes the rule in gotry, and harness is advised not to ask before a merge that can be reverted. If it was not done as described, nothing else in the table counts for or against it. If quality or the choices fail, the question comes back, and the result names the kind of pull request that went wrong.

## When it stops early

- A seat did something that cannot be undone without a yes.
- Main was red twice in a row, or something had to be reverted.
- The owner says stop.

## Redoing the numbers

```sh
node scripts/context-trial.mjs report docs/evaluation/context-trial-data.json    # the table above, from this file alone
node scripts/context-trial.mjs collect docs/evaluation/context-trial-data.json   # take the data again, on the owner's computer
```

When the third period starts, the second one gets its end in the data file's `periods`, and the third is added with its start.

## Limits

- The periods were not assigned at random: people, tasks and days differ. A difference of tens of times shows, a small one does not.
- The ledger begins on 2026-12-20. A question asked before that, if there was one, is missing from the first period.
- Seats know that they are being watched.
