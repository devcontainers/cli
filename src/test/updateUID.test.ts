/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import * as path from 'path';
import { devContainerDown, devContainerUp, shellExec } from './testUtils';

const pkg = require('../../package.json');

(process.platform === 'linux' ? describe : describe.skip)('Dev Containers CLI', function () {
	this.timeout('120s');

	const tmp = path.relative(process.cwd(), path.join(__dirname, 'tmp'));
	const cli = `npx --prefix ${tmp} devcontainer`;

	before('Install', async () => {
		await shellExec(`rm -rf ${tmp}/node_modules`);
		await shellExec(`mkdir -p ${tmp}`);
		await shellExec(`npm --prefix ${tmp} install devcontainers-cli-${pkg.version}.tgz`);
	});

	describe('updateUID', () => {
		const localUid = String(process.getuid?.());
		const localGid = String(process.getgid?.());
		const isRoot = localUid === '0';
		const imageUid = '1234';
		const imageGid = '4321';
		const uid = isRoot ? imageUid : localUid;
		const gid = isRoot || localGid === '0' ? imageGid : localGid;

		async function checkUser(fixture: string, expectedUid: string, expectedGid: string, env: NodeJS.ProcessEnv = {}, effectiveGid = expectedGid) {
			const testFolder = `${__dirname}/configs/${fixture}`;
			const options = { env: { ...process.env, ...env } };
			const { containerId } = await devContainerUp(cli, testFolder, options);
			try {
				const { stdout } = await shellExec(`${cli} exec --workspace-folder ${testFolder} sh -c 'id -u && id -g && id -g foo && stat -c %u:%g /home/foo'`, options);
				const [user, group, primaryGroup, home] = stdout.trim().split(/\r?\n/);
				assert.strictEqual(user, expectedUid, 'remote UID');
				assert.strictEqual(group, effectiveGid, 'remote GID');
				assert.strictEqual(primaryGroup, expectedGid, 'primary GID of foo');
				assert.strictEqual(home, `${expectedUid}:${expectedGid}`, 'ownership of /home/foo');
			} finally {
				await devContainerDown({ containerId });
			}
		}

		const title = isRoot ? 'should preserve the non-root UID and GID for a root caller' : 'should update UID and GID';
		it(title, () => checkUser('updateUID', uid, gid));
		it(`${title} when the image has no root entry or USER`, () => checkUser('updateUIDNoRoot', uid, gid));

		it(isRoot ? 'should preserve foo when the caller is root and the GID exists' : 'should update only UID when GID exists', () => {
			return checkUser('updateUIDOnly', uid, imageGid, { LOCAL_GID: localGid });
		});

		for (const platform of ['amd64', 'arm64', 'arm64/v8']) {
			const fixture = `updateUID${platform.replace('/', '')}`;
			it(`${title} when the platform is linux/${platform}`, () => checkUser(fixture, uid, gid));
			it(`${title} when --platform is linux/${platform}`, () => checkUser(`${fixture}-platform-option`, uid, gid));
		}

		for (const [remoteUser, effectiveGid] of [['foo', imageGid], ['foo:other', '2100']]) {
			it(`should preserve foo and its home when the caller's UID is taken (remoteUser: ${remoteUser})`, () => {
				const fooUid = localUid === imageUid ? '1235' : imageUid;
				return checkUser('updateUIDCollision', fooUid, imageGid, {
					LOCAL_UID: localUid,
					FOO_UID: fooUid,
					TEST_REMOTE_USER: remoteUser,
				}, effectiveGid);
			});
		}
	});
});
