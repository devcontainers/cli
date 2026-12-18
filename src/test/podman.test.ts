/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { getPodmanRunOptions } from '../spec-node/podman';

describe('getPodmanRunOptions', () => {
	const env = { PODMAN_USERNS: 'keep-id:uid=2000,gid=2100' };
	const getPodmanUserNamespace = (args: string[] | undefined, env: NodeJS.ProcessEnv) => getPodmanRunOptions(args, env).userns;

	it('keeps the effective user separate from mappings and option values', () => {
		assert.deepStrictEqual(getPodmanRunOptions(['--pod=test', '-udev:users', '--label', '--user=root'], {}), { user: 'dev:users', userns: undefined, hasIdMapping: true });
		assert.deepStrictEqual(getPodmanRunOptions(['--env', '-uroot', '--', '-uroot'], {}), { user: undefined, userns: undefined, hasIdMapping: false });
	});

	it('consumes values that look like flags without skipping flags after booleans', () => {
		const expected = { user: 'dev', userns: undefined, hasIdMapping: false };
		assert.deepStrictEqual(getPodmanRunOptions(['-udev', '--cidfile', '--userns=host', '--env-file', '-uroot'], {}), expected);
		assert.deepStrictEqual(getPodmanRunOptions(['--cidfile=-uroot', '--read-only', '--rm', '--init', '--user', 'dev'], {}), expected);
		assert.strictEqual(getPodmanUserNamespace(['--privileged', '--userns=host', '--label', '--userns=auto'], {}), 'host');
	});

	it('stops a short option group at the first flag taking a value', () => {
		for (const args of [['-iudev'], ['-iu', 'dev'], ['-qtiu=dev'], ['-diP', '-udev']]) {
			assert.strictEqual(getPodmanRunOptions(['--user=root', ...args], {}).user, 'dev');
		}
		assert.deepStrictEqual(getPodmanRunOptions(['-il', '-uroot', '-ieuser=dev', '-w', '--pod=app'], {}), { user: undefined, userns: undefined, hasIdMapping: false });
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
		assert.strictEqual(getPodmanRunOptions(['--pod='], {}).hasIdMapping, false);
		assert.strictEqual(getPodmanRunOptions(['--pod=app', '--pod='], {}).hasIdMapping, false);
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
			assert.strictEqual(getPodmanRunOptions([option, value], {}).hasIdMapping, true);
			assert.strictEqual(getPodmanRunOptions([`${option}=${value}`], {}).hasIdMapping, true);
			assert.strictEqual(getPodmanRunOptions([`${option}=`], {}).hasIdMapping, false);
			// ID maps accumulate, while the last value wins for the other options.
			assert.strictEqual(getPodmanRunOptions([option, value, `${option}=`], {}).hasIdMapping, option.endsWith('map'));
		});
	}

	it('defers to a new pod but allows namespace selection with host networking', () => {
		assert.strictEqual(getPodmanRunOptions(['--pod=new:dev'], {}).hasIdMapping, true);
		assert.strictEqual(getPodmanUserNamespace(['--network=host'], {}), undefined);
		assert.strictEqual(getPodmanUserNamespace(['--network=host', '--userns=host'], {}), 'host');
	});

	it('distinguishes mapped IDs from a size limit or a plain namespace selection', () => {
		for (const userns of ['keep-id:uid=1000', 'keep-id:size=8192,gid=1000', 'auto:uidmapping=1000:0:1', 'container:app', 'ns:/run/userns']) {
			assert.strictEqual(getPodmanRunOptions(['--userns', userns], {}).hasIdMapping, true, userns);
		}
		for (const userns of ['keep-id', 'keep-id:size=8192', 'host', '']) {
			assert.strictEqual(getPodmanRunOptions(['--userns', userns], env).hasIdMapping, false, userns);
		}
		assert.strictEqual(getPodmanRunOptions([], env).hasIdMapping, true);
	});

	it('ignores option values, similar names and arguments after --', () => {
		assert.strictEqual(getPodmanRunOptions(['--env', 'EXAMPLE=--uidmap=0:1:1000', '-e', 'X=--gidmap'], {}).hasIdMapping, false);
		assert.strictEqual(getPodmanRunOptions(['--env=NAME=--pod=dev', '-l', '--userns=host', '--annotation', '--gidmap=0:1:1000'], {}).hasIdMapping, false);
		assert.strictEqual(getPodmanUserNamespace(['--env=EXAMPLE=--uidmap', '--userns=auto'], {}), 'auto');
		assert.strictEqual(getPodmanUserNamespace(['--userns-extra=host', '--podman', '--uidmap-file=map', '--', '--userns=auto'], {}), undefined);
	});
});
