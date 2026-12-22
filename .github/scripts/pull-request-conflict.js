#!/usr/bin/env node

import { execFileSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';

import { WORKFLOW_BY_BRANCH } from './pull-request-rebase.js';

const READ_INTERVAL_MILLISECONDS = 4096;
const READ_LIMIT = 8;

const readMergeable = async ({ repository, number, runGh, wait }) => {
	for (let count = 1; ; count += 1) {
		const { mergeable } = JSON.parse(runGh(['api', `repos/${repository}/pulls/${number}`]));
		if (mergeable !== null || count === READ_LIMIT) {
			return mergeable;
		}
		await wait(READ_INTERVAL_MILLISECONDS);
	}
};

export const dispatchConflictingUpdates = async ({ repository, defaultBranch, runGh, wait }) => {
	const pages = JSON.parse(
		runGh(['api', '--paginate', '--slurp', `repos/${repository}/pulls?base=${defaultBranch}&per_page=100`]),
	);
	for (const { number, head } of pages.flat()) {
		const workflow = WORKFLOW_BY_BRANCH.get(head.ref);
		if (workflow !== undefined && head.repo?.full_name === repository) {
			const mergeable = await readMergeable({ repository, number, runGh, wait });
			console.log(`#${number} ${head.ref}: mergeable ${mergeable}`);
			if (mergeable === false) {
				runGh(['workflow', 'run', workflow, '--repo', repository, '--ref', defaultBranch]);
			}
		}
	}
};

if (import.meta.filename === process.argv[1]) {
	await dispatchConflictingUpdates({
		repository: process.env.REPOSITORY,
		defaultBranch: process.env.DEFAULT_BRANCH,
		runGh: (args) => execFileSync('gh', args, { encoding: 'utf8' }),
		wait: sleep,
	});
}
