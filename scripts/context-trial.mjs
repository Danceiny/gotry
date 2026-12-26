#!/usr/bin/env node
/**
 * The numbers behind docs/evaluation/context-trial.md: what it cost to ask the owner before every merge,
 * and what changes when a written reason takes the place of the question.
 *
 *   node scripts/context-trial.mjs collect <file>   read GitHub and the local harness ledger into <file>
 *   node scripts/context-trial.mjs report <file>    the table, from <file> alone
 *   node scripts/context-trial.mjs --self-test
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
      '--limit', '300', '--json', 'headSha,createdAt,conclusion']),
    json('gh', ['api', '--paginate', '--slurp', `repos/${REPOSITORY}/commits?since=${since}&per_page=100`]),
    json('harness', ['auth', 'list', '--all', '--everywhere', '--json']),
    json('harness', ['task', 'list', '--all', '--json']),
  ]);
  const prs = allPrs
    .filter((pr) => later(pr.createdAt))
    .map((pr) => ({ number: pr.number, opened: pr.createdAt, merged: pr.mergedAt, closed: pr.closedAt }));
  const checks = allChecks
    .filter((check) => later(check.createdAt))
    .map((check) => ({ sha: check.headSha.slice(0, 8), at: check.createdAt, result: check.conclusion || 'running' }));
  const reverts = allCommits
    .flat()
    .filter((commit) => /^revert\b/i.test(commit.commit.message))
    .map((commit) => ({ sha: commit.sha.slice(0, 8), at: commit.commit.committer.date }));

  const questions = (Array.isArray(ledger) ? ledger : ledger.requests)
    .filter((request) => request.scope === MERGE_SCOPE)
    .map((request) => ({ at: request.created, state: request.state }));
  const tasks = allTasks
    .filter((task) => /(^|\/)gotry(\/|$)/.test(task.root))
    .map((task) => ({
      at: task.created,
      // As harness counts it: a goal that only repeats the title gives no reason.
      reason: [task.goal, task.why_important, task.why_urgent, task.severity_evidence]
        .some((text) => text?.trim() && text.trim() !== task.title.trim()),
    }));
  // The owner's messages are kept by the harness as one append-only file. Only when each was sent and what
  // kind it was filed under are read; the text stays where it is.
  const messages = new Map();
  const home = process.env.HARNESS_HOME || join(homedir(), '.harness');
  for (const line of readFileSync(join(home, 'engineers/default/inbox/inbox.jsonl'), 'utf8').split('\n')) {
    if (!line.trim()) continue;
    const row = JSON.parse(line);
    if (row.ev === 'msg' && /\/gotry(\/|$)/.test(row.dir ?? '')) messages.set(row.id, { at: row.at });
    if (row.ev === 'triage' && messages.has(row.id)) messages.get(row.id).kind = row.kind;
  }

  const collected = new Date().toISOString().replace(/\.\d+Z$/, 'Z');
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

const median = (numbers) => {
  const sorted = [...numbers].sort((a, b) => a - b);
  const middle = sorted.length >> 1;
  return sorted.length === 0 ? null : sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};

const count = (rows, test) => rows.filter(test).length;

/** Whether a time falls in a period; one without an end runs until the data was collected. */
const span = (period, collected) => {
  const [from, to] = [at(period.from), Math.min(at(period.to ?? collected), at(collected))];
  return { days: (to - from) / (24 * HOUR), has: (time) => at(time) >= from && at(time) < to };
};

/** What the private ledger says about one period, in counts. */
function tally({ questions, tasks, messages }, { has }) {
  const [asked, opened] = [questions, tasks].map((rows) => rows.filter((row) => has(row.at)));
  return {
    asked: asked.length,
    answered: count(asked, ({ state }) => ['approved', 'used', 'denied'].includes(state)),
    corrections: count(messages, ({ at: sent, kind }) => has(sent) && ['change', 'feedback', 'stop'].includes(kind)),
    tasks: opened.length,
    tasks_with_reason: count(opened, (task) => task.reason),
  };
}

/** Every number of one period. A pull request belongs to the period it was opened in: by the day it was
 * merged, the ones still waiting would vanish and waiting would look fast. */
function measure(data, period) {
  const { days, has } = span(period, data.collected);
  const prs = data.prs.filter((pr) => has(pr.opened));
  const merged = prs.filter((pr) => pr.merged);
  const waiting = prs.filter((pr) => !pr.merged && !pr.closed);
  const checks = data.checks.filter((check) => has(check.at));
  return {
    days,
    opened: prs.length,
    merged: merged.length,
    waiting: waiting.length,
    hours_to_merge: median(merged.map((pr) => (at(pr.merged) - at(pr.opened)) / HOUR)),
    hours_waiting: median(waiting.map((pr) => (at(data.collected) - at(pr.opened)) / HOUR)),
    main_passed: count(checks, (check) => check.result === 'success'),
    main_failed: count(checks, (check) => !['success', 'cancelled', 'skipped', 'running'].includes(check.result)),
    reverts: count(data.reverts, (revert) => has(revert.at)),
    ...data.ledger.find((row) => row.period === period.id),
  };
}

function report(data) {
  const measured = data.periods.map((period) => [period, measure(data, period)]);
  const hours = (value) => (value === null ? '–' : `${value.toFixed(1)} h`);
  const lines = [
    ['Days', (m) => m.days.toFixed(1)],
    ['Pull requests opened / merged / still waiting', (m) => `${m.opened} / ${m.merged} / ${m.waiting}`],
    ['Median time from opened to merged', (m) => hours(m.hours_to_merge)],
    ['Median wait of those still open', (m) => hours(m.hours_waiting)],
    ['Merge questions asked / answered by the owner', (m) => `${m.asked} / ${m.answered}`],
    ['Checks on main passed / failed', (m) => `${m.main_passed} / ${m.main_failed}`],
    ['Reverts', (m) => m.reverts],
    ['Corrections by the owner (change, feedback, stop)', (m) => m.corrections],
    ['Tasks opened / with a written reason', (m) => `${m.tasks} / ${m.tasks_with_reason}`],
  ];
  return [
    `| | ${measured.map(([period]) => period.id).join(' | ')} |`,
    `|---|${measured.map(() => '---|').join('')}`,
    ...lines.map(([name, cell]) => `| ${name} | ${measured.map(([, m]) => cell(m)).join(' | ')} |`),
  ].join('\n');
}

function selfTest() {
  const [first, second] = [
    { id: 'first', from: '2026-01-01T00:00:00Z', to: '2026-01-02T00:00:00Z' },
    { id: 'second', from: '2026-01-02T00:00:00Z' }, // still running
  ];
  const collected = '2026-01-03T00:00:00Z';
  const ledger = {
    questions: [
      { at: '2026-01-02T00:00:00Z', state: 'expired' },
      { at: '2026-01-02T01:00:00Z', state: 'used' },
      { at: '2026-01-02T02:00:00Z', state: 'withdrawn' },
      { at: '2026-01-02T03:00:00Z', state: 'denied' },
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
    ledger: [first, second].map((period) => ({ period: period.id, ...tally(ledger, span(period, collected)) })),
    prs: [
      { number: 1, opened: '2026-01-01T00:00:00Z', merged: '2026-01-01T01:00:00Z' },
      { number: 2, opened: '2026-01-01T02:00:00Z', merged: '2026-01-02T05:00:00Z' }, // merged in the next period
      { number: 3, opened: '2026-01-02T00:00:00Z', merged: null },
      { number: 4, opened: '2026-01-02T00:00:00Z', merged: null, closed: '2026-01-02T01:00:00Z' },
    ],
    checks: [
      { at: '2026-01-01T01:00:00Z', result: 'success' },
      { at: '2026-01-01T02:00:00Z', result: 'cancelled' },
      { at: '2026-01-02T02:00:00Z', result: 'failure' },
      { at: '2026-01-02T03:00:00Z', result: 'timed_out' },
    ],
    reverts: [{ at: '2026-01-02T04:00:00Z' }],
  };
  assert.deepEqual(measure(data, first), {
    days: 1, opened: 2, merged: 2, waiting: 0, hours_to_merge: 14, hours_waiting: null,
    main_passed: 1, main_failed: 0, reverts: 0,
    period: 'first', asked: 0, answered: 0, corrections: 1, tasks: 2, tasks_with_reason: 1,
  });
  assert.deepEqual(measure(data, second), {
    days: 1, opened: 2, merged: 0, waiting: 1, hours_to_merge: null, hours_waiting: 24,
    main_passed: 0, main_failed: 2, reverts: 1,
    period: 'second', asked: 4, answered: 2, corrections: 1, tasks: 0, tasks_with_reason: 0,
  });
  console.log('context-trial self-test: ok');
}

const [action, file] = process.argv.slice(2);
if (action === '--self-test') selfTest();
else if (action === 'collect' && file) await collect(file);
else if (action === 'report' && file) console.log(report(JSON.parse(readFileSync(file, 'utf8'))));
else {
  console.error('usage: node scripts/context-trial.mjs collect|report <file> | --self-test');
  process.exit(2);
}
