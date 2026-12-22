import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';

import { dispatchConflictingUpdates } from './pull-request-conflict.js';

const REPOSITORY = 'example-owner/example';

const createPullRequest = (number, branch, repository = REPOSITORY) => ({
	number,
	head: { ref: branch, repo: { full_name: repository } },
});

const createDispatch = (workflow) => ['workflow', 'run', workflow, '--repo', REPOSITORY, '--ref', 'main'];

const recordRun = async (pullRequests, mergeableReads) => {
	const dispatches = [];
	const waits = [];
	const responses = new Map([[`repos/${REPOSITORY}/pulls?base=main&per_page=100`, [[pullRequests]]]]);
	for (const [number, values] of Object.entries(mergeableReads)) {
		responses.set(
			`repos/${REPOSITORY}/pulls/${number}`,
			values.map((mergeable) => ({ mergeable })),
		);
	}
	await dispatchConflictingUpdates({
		repository: REPOSITORY,
		defaultBranch: 'main',
		runGh: (args) => {
			if (args[0] === 'workflow') {
				dispatches.push(args);
				return '';
			}
			return JSON.stringify(responses.get(args.at(-1)).shift());
		},
		wait: async (milliseconds) => {
			waits.push(milliseconds);
		},
	});
	return { dispatches, waits };
};

describe('dispatchConflictingUpdates', () => {
	let log;

	beforeEach((t) => {
		log = t.mock.method(console, 'log', () => {});
	});

	it('dispatches the paired caller only for the update pull request that conflicts', async () => {
		const { dispatches, waits } = await recordRun(
			[createPullRequest(1, 'chore/sapphire-utils'), createPullRequest(2, 'chore/sapphire-ui')],
			{ 1: [false], 2: [true] },
		);

		assert.deepEqual(dispatches, [createDispatch('node-utils-update.yml')]);
		assert.deepEqual(waits, []);
		assert.deepEqual(
			log.mock.calls.map((call) => call.arguments),
			[['#1 chore/sapphire-utils: mergeable false'], ['#2 chore/sapphire-ui: mergeable true']],
		);
	});

	it('skips a branch outside the table and a pull request from a fork', async () => {
		const { dispatches } = await recordRun(
			[
				createPullRequest(1, 'feature/example'),
				createPullRequest(2, 'chore/sapphire-utils', 'fork-owner/example'),
				createPullRequest(3, 'chore/npm-audit-fix'),
			],
			{ 1: [false], 2: [false], 3: [false] },
		);

		assert.deepEqual(dispatches, [createDispatch('node-audit-fix.yml')]);
	});

	it('reads mergeable again while it is null', async () => {
		const { dispatches, waits } = await recordRun([createPullRequest(1, 'chore/sapphire-ui')], {
			1: [null, null, false],
		});

		assert.deepEqual(waits, [4096, 4096]);
		assert.deepEqual(dispatches, [createDispatch('node-ui-update.yml')]);
	});

	it('moves on to the next pull request after eight null reads', async () => {
		const { dispatches, waits } = await recordRun(
			[createPullRequest(1, 'chore/sapphire-utils'), createPullRequest(2, 'chore/shared-config-update')],
			{ 1: Array(8).fill(null), 2: [false] },
		);

		assert.deepEqual(waits, Array(7).fill(4096));
		assert.deepEqual(dispatches, [createDispatch('node-shared-config-update.yml')]);
	});
});
