#!/usr/bin/env node
/**
 * Refuse to deploy from a working tree that CI has never seen.
 *
 * Normal deploys are automatic: a push to `master` is built and promoted by
 * Vercel's Git integration, so what is live is always a pushed commit. A manual
 * `pnpm deploy` bypasses that, and Vercel uploads whatever is on disk — so a
 * dirty tree can put uncommitted, un-reviewed code into production, which is
 * exactly how the 2026-10-20 build ended up live without ever running in CI.
 *
 * This guard is wired to `predeploy`, so it runs before `vercel deploy --prod`.
 * It fails closed: no git, no branch, no remote or no parity all abort.
 */

import { execSync } from 'node:child_process';

function git(args) {
  return execSync(`git ${args}`, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function fail(reason, detail) {
  console.error(`\n\u2716 Refusing to deploy: ${reason}.`);
  if (detail) console.error(`\n${detail}\n`);
  console.error('Push to origin/master and let Vercel deploy the pushed commit,');
  console.error('or fetch and reset so HEAD matches origin/master.\n');
  process.exit(1);
}

let status;
try {
  status = git('status --porcelain');
} catch (error) {
  fail('git is not available', String(error?.message ?? error));
}

if (status) {
  const lines = status.split('\n').slice(0, 20);
  fail(
    'the working tree is not clean',
    lines.map((line) => `  ${line}`).join('\n') +
      (status.split('\n').length > lines.length ? '\n  …' : '')
  );
}

let branch;
try {
  branch = git('rev-parse --abbrev-ref HEAD');
} catch (error) {
  fail('the current branch cannot be determined', String(error?.message ?? error));
}

if (branch !== 'master') {
  fail(`the current branch is "${branch}", not "master"`);
}

let head;
let remote;
try {
  head = git('rev-parse HEAD');
  remote = git('rev-parse origin/master');
} catch (error) {
  fail(
    'origin/master cannot be read',
    `Run "git fetch origin" first.\n${String(error?.message ?? error)}`
  );
}

if (head !== remote) {
  fail(
    'HEAD and origin/master differ',
    `HEAD          ${head.slice(0, 7)}\n` +
      `origin/master ${remote.slice(0, 7)}\n\n` +
      'A deploy must be of a commit a reviewer and CI have seen.'
  );
}

console.log(`\u2714 Clean tree, ${branch} @ ${head.slice(0, 7)} is pushed to origin/master.`);
