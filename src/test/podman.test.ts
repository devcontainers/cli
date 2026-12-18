/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { getPodmanRunOptions } from '../spec-node/podman';

describe('getPodmanRunOptions', () => {
	const env = { PODMAN_USERNS: 'keep-id:uid=2000,gid=2100' };
	const getPodmanUserNamespace = (args: string[] | undefined, env: NodeJS.ProcessEnv) => getPodmanRunOptions(args, env).userns;

	it('keeps the effective user separate from mappings and option values', () => {
		assert.deepStrictEqual(getPodmanRunOptions(['--pod=test', '-udev:users', '--label', '--user=root'], env), { user: 'dev:users', userns: '' });
		assert.deepStrictEqual(getPodmanRunOptions(['--env', '-uroot', '--', '-uroot'], {}), { user: undefined, userns: undefined });
	});

	it('uses the last --userns before falling back to PODMAN_USERNS', () => {
		assert.strictEqual(getPodmanUserNamespace(undefined, {}), undefined);
		assert.strictEqual(getPodmanUserNamespace(undefined, env), env.PODMAN_USERNS);
		assert.strictEqual(getPodmanUserNamespace(['--userns=host', '--userns', 'nomap'], env), 'nomap');
		assert.strictEqual(getPodmanUserNamespace(['--userns', 'auto', '--userns=keep-id:size=8192'], env), 'keep-id:size=8192');
		assert.strictEqual(getPodmanUserNamespace(['--userns='], env), '');
		assert.strictEqual(getPodmanUserNamespace(['--userns', ''], env), '');
	});

	it('ignores empty PODMAN_USERNS and --pod values but preserves --userns=', () => {
		const empty = { PODMAN_USERNS: '' };
		assert.strictEqual(getPodmanUserNamespace([], empty), undefined);
		assert.strictEqual(getPodmanUserNamespace(['--pod='], {}), undefined);
		assert.strictEqual(getPodmanUserNamespace(['--pod=app', '--pod='], {}), undefined);
		assert.strictEqual(getPodmanUserNamespace(['--pod', ''], env), env.PODMAN_USERNS);
		assert.strictEqual(getPodmanUserNamespace(['--userns=', '--pod='], empty), '');
	});

	for (const [option, value] of [
		['--uidmap', '0:1:1000'],
		['--gidmap', '0:1:1000'],
		['--subuidname', 'tester'],
		['--subgidname', 'tester'],
		['--pod', 'ns-pod'],
		['--pod-id-file', '/tmp/pod.id'],
	]) {
		it(`defers to ${option} in either form`, () => {
			assert.strictEqual(getPodmanUserNamespace([option, value], {}), '');
			assert.strictEqual(getPodmanUserNamespace([`${option}=${value}`], env), '');
		});
	}

	it('defers to a new pod but allows namespace selection with host networking', () => {
		assert.strictEqual(getPodmanUserNamespace(['--pod=new:dev'], {}), '');
		assert.strictEqual(getPodmanUserNamespace(['--network=host'], {}), undefined);
		assert.strictEqual(getPodmanUserNamespace(['--network=host', '--userns=host'], {}), 'host');
	});

	it('ignores option values, similar names and arguments after --', () => {
		assert.strictEqual(getPodmanUserNamespace(['--env', 'EXAMPLE=--uidmap=0:1:1000', '-e', 'X=--gidmap'], {}), undefined);
		assert.strictEqual(getPodmanUserNamespace(['--env=NAME=--pod=dev', '-l', '--userns=host', '--annotation', '--gidmap=0:1:1000'], {}), undefined);
		assert.strictEqual(getPodmanUserNamespace(['--env=EXAMPLE=--uidmap', '--userns=auto'], {}), 'auto');
		assert.strictEqual(getPodmanUserNamespace(['--userns-extra=host', '--podman', '--uidmap-file=map', '--', '--userns=auto'], {}), undefined);
	});
});
