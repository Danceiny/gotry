#!/usr/bin/env node
/**
 * The numbers behind docs/evaluation/context-trial.md: what it cost to ask the owner before every merge,
 * and what changes when evidence takes the place of the question.
 *
 *   node scripts/context-trial.mjs collect <file>   read GitHub and the local harness ledger into <file>
 *   node scripts/context-trial.mjs report <file>    the table, from <file> alone
 *   node scripts/context-trial.mjs list <file>      what the merged pull requests of the trial open with, to be read
 *   node scripts/context-trial.mjs --self-test
 *
 * It counts and shows; it does not judge. The page sets the lines, and whoever looks on the last day holds them
 * against the numbers.
 *
 * What GitHub shows to everybody is kept row by row, so anyone can redo the sums. The ledger is private:
 * of it only a count for each period leaves the machine, never a text, a title or the time of a message.
 */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const REPOSITORY = 'Danceiny/gotry';
const MERGE_SCOPE = 'pull-request-merge:danceiny/gotry';
const HOUR = 3_600_000;

const run = promisify(execFile);
const json = async (command, args) => JSON.parse((await run(command, args, { maxBuffer: 1 << 28 })).stdout);
const at = (text) => Date.parse(text);

async function collect(file) {
  const before = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : { periods: [] };
  const since = before.periods[0]?.from;
  if (!since) throw new Error(`${file} must name its periods first: {"periods": [{"id", "from", "to"}]}`);
  const later = (time) => at(time) >= at(since);

  const [allPrs, allChecks, allCommits, ledger, allTasks] = await Promise.all([
    json('gh', ['pr', 'list', '-R', REPOSITORY, '--state', 'all', '--limit', '300',
      '--json', 'number,createdAt,mergedAt,closedAt']),
    json('gh', ['run', 'list', '-R', REPOSITORY, '--branch', 'main', '--workflow', 'CI', '--event', 'push',
      '--limit', '300', '--json', 'databaseId,attempt,headSha,createdAt,conclusion']),
    json('gh', ['api', '--paginate', '--slurp', `repos/${REPOSITORY}/commits?since=${since}&per_page=100`]),
    json('harness', ['auth', 'list', '--all', '--everywhere', '--json']),
    json('harness', ['task', 'list', '--all', '--json']),
  ]);
  const collected = new Date().toISOString().replace(/\.\d+Z$/, 'Z');
  const prs = allPrs
    .filter((pr) => later(pr.createdAt))
    .map((pr) => ({ number: pr.number, opened: pr.createdAt, merged: pr.mergedAt, closed: pr.closedAt }));
  const checks = await Promise.all(allChecks.filter((check) => later(check.createdAt)).map(async (check) => ({
    sha: check.headSha.slice(0, 8), at: check.createdAt, result: check.conclusion || 'running',
    // The list shows only the last attempt. One that failed and was run again until it passed has to be asked for.
    ...(check.attempt > 1 ? { earlier: await Promise.all(Array.from({ length: check.attempt - 1 }, async (_, index) =>
      (await json('gh', ['api', `repos/${REPOSITORY}/actions/runs/${check.databaseId}/attempts/${index + 1}`])).conclusion)) } : {}),
  })));
  const reverts = allCommits
    .flat()
    .filter((commit) => /^revert\b/i.test(commit.commit.message))
    .map((commit) => ({ sha: commit.sha.slice(0, 8), at: commit.commit.committer.date }));

  const home = join(process.env.HARNESS_HOME || join(homedir(), '.harness'), 'engineers/default');
  const taskById = new Map(allTasks.map((task) => [task.id, task]));
  const ours = allTasks.filter((task) => /(^|\/)gotry(\/|$)/.test(task.root));
  const tasks = ours
    // As in harness, a task marked as not important owes nobody a reason.
    .filter((task) => task.important !== false)
    .map((task) => ({ at: task.created, reason: saysWhy(task, taskById) }));
  // Everything put to the owner: what harness stopped to ask, and what a seat sent to them by itself. What a seat
  // sent to the one that coordinates it did not interrupt the owner.
  const questions = [
    ...(Array.isArray(ledger) ? ledger : ledger.requests)
      .filter((request) => request.scope === MERGE_SCOPE || /^(danceiny-)?gotry@/.test(request.project ?? ''))
      .map((request) => ({
        at: request.created,
        merge: request.scope === MERGE_SCOPE,
        // A yes that nobody used in time is on file as expired. It was an answer all the same.
        answered: !['', 'asker'].includes(request.via ?? ''),
      })),
    ...ours
      .map((task) => join(home, 'tasks', task.id, 'asks.json'))
      .filter(existsSync)
      .flatMap((path) => JSON.parse(readFileSync(path, 'utf8')).asks)
      .filter((ask) => ['human', 'notify'].includes(ask.sent?.channel))
      .map((ask) => ({ at: ask.sent.at, merge: false })),
  ];
  // The owner's messages are kept by the harness as one append-only file. Only when each was sent and what
  // kind it was filed under are read; the text stays where it is.
  const messages = new Map();
  for (const line of readFileSync(join(home, 'inbox/inbox.jsonl'), 'utf8').split('\n')) {
    if (!line.trim()) continue;
    const row = JSON.parse(line);
    if (row.ev === 'msg' && /\/gotry(\/|$)/.test(row.dir ?? '')) messages.set(row.id, { at: row.at });
    if (row.ev === 'triage' && messages.has(row.id)) messages.get(row.id).kind = row.kind;
  }

  const byTime = (key) => (a, b) => at(a[key]) - at(b[key]);
  const data = {
    repository: REPOSITORY,
    collected,
    periods: before.periods,
    ledger: before.periods.map((period) => ({
      period: period.id,
      ...tally({ questions, tasks, messages: [...messages.values()] }, span(period, collected)),
    })),
    prs: prs.sort(byTime('opened')),
    checks: checks.sort(byTime('at')),
    reverts: reverts.sort(byTime('at')),
  };
  // One record a line: a later collection then shows what it added.
  const rows = Object.entries(data).map(([key, value]) => {
    const text = Array.isArray(value) && value.length
      ? `[\n${value.map((row) => `    ${JSON.stringify(row)}`).join(',\n')}\n  ]`
      : JSON.stringify(value);
    return `  ${JSON.stringify(key)}: ${text}`;
  });
  writeFileSync(file, `{\n${rows.join(',\n')}\n}\n`);
}

/** Whether a task says why it is done, as harness counts it: a goal that only repeats the title says nothing,
 * and a part of a whole has the reason of the whole. */
function saysWhy(task, taskById) {
  const seen = new Set();
  for (let step = task; step && !seen.has(step.id); step = step.lineage_kind === 'inquiry' ? null : taskById.get(step.parent)) {
    const goal = (step.goal ?? '').split(/\s+/).filter(Boolean).join(' ');
    if (goal && goal !== step.title.trim()) return true;
    if ([step.why_important, step.why_urgent, step.severity_evidence].some((text) => text?.trim())) return true;
    seen.add(step.id);
  }
  return false;
}

const median = (numbers) => {
  const sorted = [...numbers].sort((a, b) => a - b);
  const middle = sorted.length >> 1;
  return sorted.length === 0 ? null : sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};

const count = (rows, test) => rows.filter(test).length;

/** Whether a time falls in a period; one without an end runs until the data was collected. */
const span = (period, collected) => {
  const [from, to] = [at(period.from), Math.min(at(period.to ?? collected), at(collected))];
  return { days: Math.max(0, to - from) / (24 * HOUR), has: (time) => at(time) >= from && at(time) < to };
};

/** What the private ledger says about one period, in counts. */
function tally({ questions, tasks, messages }, { has }) {
  const [asked, opened] = [questions, tasks].map((rows) => rows.filter((row) => has(row.at)));
  return {
    asked: count(asked, ({ merge }) => merge),
    answered: count(asked, ({ merge, answered }) => merge && answered),
    questions: asked.length,
    corrections: count(messages, ({ at: sent, kind }) => has(sent) && ['change', 'feedback', 'stop'].includes(kind)),
    tasks: opened.length,
    tasks_with_reason: count(opened, (task) => task.reason),
  };
}

const failed = (result) => !['success', 'cancelled', 'skipped', 'running'].includes(result);
/** A check that went red stays counted when a second run of the same commit passes. */
const wentRed = (check) => [...(check.earlier ?? []), check.result].some(failed);

/** Every number of one period. A pull request belongs to the period it was opened in: by the day it was
 * merged, the ones still waiting would vanish and waiting would look fast. */
function measure(data, period) {
  const { days, has } = span(period, data.collected);
  const prs = data.prs.filter((pr) => has(pr.opened));
  const merged = prs.filter((pr) => pr.merged);
  const waiting = prs.filter((pr) => !pr.merged && !pr.closed);
  const checks = data.checks.filter((check) => has(check.at));
  const hoursOpen = (pr) => (at(pr.merged) - at(pr.opened)) / HOUR;
  // One opened a moment ago has not had its hour yet, and one that nobody merged did not make it.
  const hadAnHour = [...merged, ...waiting].filter((pr) => at(data.collected) - at(pr.opened) >= HOUR);
  const ledger = data.ledger.find((row) => row.period === period.id);
  let [inARow, longest] = [0, 0];
  for (const check of checks.filter((check) => wentRed(check) || check.result === 'success')) {
    inARow = wentRed(check) ? inARow + 1 : 0;
    longest = Math.max(longest, inARow);
  }
  return {
    days,
    opened: prs.length,
    merged: merged.length,
    waiting: waiting.length,
    hours_to_merge: median(merged.map(hoursOpen)),
    had_an_hour: hadAnHour.length,
    within_an_hour: count(hadAnHour, (pr) => pr.merged && hoursOpen(pr) <= 1),
    main_passed: count(checks, (check) => check.result === 'success' && !wentRed(check)),
    main_failed: count(checks, wentRed),
    main_cancelled: count(checks, (check) => check.result === 'cancelled' && !wentRed(check)),
    main_failed_in_a_row: longest,
    reverts: count(data.reverts, (revert) => has(revert.at)),
    ...ledger,
    other_questions: ledger.questions - ledger.asked,
  };
}

const hours = (value) => (value === null ? '–' : `${value.toFixed(1)} h`);
const table = (head, rows) => [head, head.map(() => '---'), ...rows].map((cells) => `| ${cells.join(' | ')} |`).join('\n');

function report(data) {
  const measured = data.periods.map((period) => [period, measure(data, period)]);
  const lines = [
    ['Days', (m) => m.days.toFixed(1)],
    ['Pull requests opened / merged / still waiting', (m) => `${m.opened} / ${m.merged} / ${m.waiting}`],
    ['Median time from opened to merged', (m) => hours(m.hours_to_merge)],
    ['Merged within an hour, of those opened at least an hour ago', (m) => `${m.within_an_hour} of ${m.had_an_hour}`],
    ['Merge questions asked / answered by the owner', (m) => `${m.asked} / ${m.answered}`],
    ['Other questions to the owner', (m) => m.other_questions],
    ['Checks on main passed at once / went red / cancelled', (m) => `${m.main_passed} / ${m.main_failed} / ${m.main_cancelled}`],
    ['Most checks on main red in a row', (m) => m.main_failed_in_a_row],
    ['Reverts', (m) => m.reverts],
    ['Corrections by the owner (change, feedback, stop)', (m) => m.corrections],
    ['Tasks opened / with a written reason', (m) => `${m.tasks} / ${m.tasks_with_reason}`],
  ];
  return table(['', ...measured.map(([period]) => period.id)], lines.map(([name, cell]) => [name, ...measured.map(([, m]) => cell(m))]));
}

/** What the look at the end goes through: for each pull request merged during the trial the text it opens with, and
 * every comment that puts the conditions of its merge on record. Whether that is what the page asks for, a reader says. */
async function list(data) {
  const trial = data.periods.find((period) => period.trial);
  const { has } = span(trial, data.collected);
  const merged = data.prs.filter((pr) => pr.merged && has(pr.merged));
  const pages = await Promise.all(merged.map(({ number }) => json('gh', ['pr', 'view', `${number}`, '-R', REPOSITORY,
    '--json', 'number,title,url,headRefOid,mergedAt,body,comments'])));
  return pages.map(shown).join('\n\n');
}

function shown({ number, title, url, headRefOid: head, mergedAt, body, comments }) {
  const opening = body.replace(/<!--[\s\S]*?-->/g, '').split(/^#/m)[0].trim();
  const records = comments
    .filter((comment) => /合并前提|merge conditions/i.test(comment.body))
    .map((comment) => `${comment.createdAt}: ${comment.body.trim()}`);
  return [
    `## #${number} ${title}`,
    `${url} — ${head.slice(0, 8)} merged ${mergedAt}`,
    opening || '(nothing before the first heading)',
    ...(records.length ? records : ['(no comment names the conditions of the merge)']),
  ].join('\n\n');
}

function selfTest() {
  const [first, second] = [
    { id: 'first', from: '2026-01-01T00:00:00Z', to: '2026-01-02T00:00:00Z' },
    { id: 'second', from: '2026-01-02T00:00:00Z', trial: true }, // still running
  ];
  const collected = '2026-01-03T00:00:00Z';
  const ledger = {
    questions: [
      { at: '2026-01-01T12:00:00Z', merge: false },
      { at: '2026-01-02T00:00:00Z', merge: true, answered: false },
      { at: '2026-01-02T01:00:00Z', merge: true, answered: true },
      { at: '2026-01-02T02:00:00Z', merge: true, answered: false },
      { at: '2026-01-02T03:00:00Z', merge: true, answered: true },
      { at: '2026-01-02T04:00:00Z', merge: false },
    ],
    tasks: [{ at: '2026-01-01T00:00:00Z', reason: true }, { at: '2026-01-01T23:00:00Z', reason: false }],
    messages: [
      { at: '2026-01-01T04:00:00Z', kind: 'change' },
      { at: '2026-01-01T05:00:00Z', kind: 'question' },
      { at: '2026-01-01T06:00:00Z' }, // not filed yet
      { at: '2026-01-02T04:00:00Z', kind: 'stop' },
    ],
  };
  const data = {
    collected,
    periods: [first, second],
    ledger: [first, second].map((period) => ({ period: period.id, ...tally(ledger, span(period, collected)) })),
    prs: [
      { number: 1, opened: '2026-01-01T00:00:00Z', merged: '2026-01-01T01:00:00Z' },
      { number: 2, opened: '2026-01-01T02:00:00Z', merged: '2026-01-02T05:00:00Z' }, // merged in the next period
      { number: 3, opened: '2026-01-02T00:00:00Z', merged: null },
      { number: 4, opened: '2026-01-02T00:00:00Z', merged: null, closed: '2026-01-02T01:00:00Z' },
      { number: 5, opened: '2026-01-02T23:30:00Z', merged: null }, // has not had its hour yet
      { number: 6, opened: '2026-01-02T23:30:00Z', merged: '2026-01-02T23:45:00Z' }, // nor has this one, fast as it was
    ],
    checks: [
      { at: '2026-01-01T01:00:00Z', result: 'success' },
      { at: '2026-01-01T02:00:00Z', result: 'cancelled' },
      { at: '2026-01-01T03:00:00Z', result: 'success', earlier: ['failure'] }, // green after a second run
      { at: '2026-01-02T02:00:00Z', result: 'failure' },
      { at: '2026-01-02T02:30:00Z', result: 'cancelled' }, // says nothing, so the row goes on
      { at: '2026-01-02T03:00:00Z', result: 'timed_out' },
    ],
    reverts: [{ at: '2026-01-02T04:00:00Z' }],
  };
  assert.deepEqual(measure(data, first), {
    days: 1, opened: 2, merged: 2, waiting: 0, hours_to_merge: 14, had_an_hour: 2, within_an_hour: 1,
    main_passed: 1, main_failed: 1, main_cancelled: 1, main_failed_in_a_row: 1, reverts: 0,
    period: 'first', asked: 0, answered: 0, questions: 1, other_questions: 1, corrections: 1, tasks: 2, tasks_with_reason: 1,
  });
  assert.deepEqual(measure(data, second), {
    days: 1, opened: 4, merged: 1, waiting: 2, hours_to_merge: 0.25, had_an_hour: 1, within_an_hour: 0,
    main_passed: 0, main_failed: 2, main_cancelled: 1, main_failed_in_a_row: 2, reverts: 1,
    period: 'second', asked: 4, answered: 2, questions: 5, other_questions: 1, corrections: 1, tasks: 0, tasks_with_reason: 0,
  });

  // Why a task is done, as harness counts it.
  const tasks = [
    { id: 'whole', title: 'Whole', goal: 'for the seats' },
    { id: 'echo', title: 'Same words', goal: 'Same  words\n' },
    { id: 'part', title: 'Part', goal: '', parent: 'whole' },
    { id: 'later', title: 'Later question', goal: '', parent: 'whole', lineage_kind: 'inquiry' },
    { id: 'urgent', title: 'Urgent', goal: '', why_urgent: 'it is down' },
    { id: 'round', title: 'Round', goal: '', parent: 'round' },
  ];
  const taskById = new Map(tasks.map((task) => [task.id, task]));
  assert.deepEqual(tasks.filter((task) => saysWhy(task, taskById)).map((task) => task.id), ['whole', 'part', 'urgent']);

  // What the reader at the end is given: the page as it is shown, and no verdict.
  const pr = {
    number: 7, title: 'a title', url: 'https://example.test/7', headRefOid: '1a2b3c4d5e6f', mergedAt: '2026-01-02T00:00:00Z',
    body: '<!-- 说明 -->\n**为谁做、改变什么**：\n\n- 给席位\n\n## 为什么改\nlater',
    comments: [
      { createdAt: '2026-01-01T00:00:00Z', body: '合并前提 `1a2b3c4d`：回归 exit 0' },
      { createdAt: '2026-01-01T01:00:00Z', body: 'thanks' },
    ],
  };
  assert.equal(shown(pr), ['## #7 a title', 'https://example.test/7 — 1a2b3c4d merged 2026-01-02T00:00:00Z',
    '**为谁做、改变什么**：\n\n- 给席位', '2026-01-01T00:00:00Z: 合并前提 `1a2b3c4d`：回归 exit 0'].join('\n\n'));
  assert.match(shown({ ...pr, body: '## 为什么改', comments: [] }), /nothing before the first heading[^]*no comment names the conditions/);
  console.log('context-trial self-test: ok');
}

const [action, file] = process.argv.slice(2);
if (action === '--self-test') selfTest();
else if (action === 'collect' && file) await collect(file);
else if (action === 'report' && file) console.log(report(JSON.parse(readFileSync(file, 'utf8'))));
else if (action === 'list' && file) console.log(await list(JSON.parse(readFileSync(file, 'utf8'))));
else {
  console.error('usage: node scripts/context-trial.mjs collect|report|list <file> | --self-test');
  process.exit(2);
}
