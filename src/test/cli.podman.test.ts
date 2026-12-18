/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { promises as fs } from 'fs';
import * as path from 'path';
import { devContainerUp, shellExec } from './testUtils';

const pkg = require('../../package.json');

describe('Dev Containers CLI using Podman', function () {
	this.timeout('240s');

	const tmp = path.relative(process.cwd(), path.join(__dirname, 'tmp'));
	const cli = `npx --prefix ${tmp} devcontainer`;

	before('Install', async () => {
		await shellExec(`rm -rf ${tmp}/node_modules`);
		await shellExec(`mkdir -p ${tmp}`);
		await shellExec(`npm --prefix ${tmp} install devcontainers-cli-${pkg.version}.tgz`);
	});

	describe('Command up using Podman', () => {

		it('allows containerUser to create host-owned workspace files in postCreateCommand', async function () {
			if (process.platform !== 'linux' || process.getuid!() === 0) {
				this.skip();
			}
			const workspace = path.join(__dirname, 'configs', 'podman-container-user');
			const marker = path.join(workspace, 'postCreateCommand.testMarker');
			await fs.rm(marker, { force: true });
			const res = await shellExec(`${cli} up --docker-path podman --workspace-folder "${workspace}" --mount-workspace-git-root=false --remove-existing-container`, {}, false, true);
			const { outcome, containerId } = JSON.parse(res.stdout);
			try {
				assert.strictEqual(outcome, 'success', res.stderr);
				assert.ok(containerId);
				assert.strictEqual((await fs.readFile(marker, 'utf8')).trim(), 'node');
				assert.strictEqual((await fs.stat(marker)).uid, process.getuid!());
				const pid1 = await shellExec(`podman exec ${containerId} stat -c %U /proc/1`);
				assert.strictEqual(pid1.stdout.trim(), 'node');
			} finally {
				await fs.rm(marker, { force: true });
				if (containerId) {
					await shellExec(`podman rm -f ${containerId}`);
				}
			}
		});

		it('starts PID 1 as the image user and runs exec as remoteUser', async function () {
			// The rootless host user must be distinct from the image's startup user.
			if (process.platform !== 'linux' || [0, 2000].includes(process.getuid!())) {
				this.skip();
			}
			const workspace = path.join(__dirname, 'configs', 'podman-startup-user');
			const options = '--docker-path podman --mount-workspace-git-root=false';
			const file = `exec-user-${process.pid}.testMarker`;
			const hostFile = path.join(workspace, file);
			const { containerId } = await devContainerUp(cli, `"${workspace}"`, { extraArgs: `${options} --remove-existing-container` });
			try {
				const ready = await shellExec(`podman exec ${containerId} cat /home/other/ready`);
				assert.match(ready.stdout, /^Uid:\s+2000\s/m);
				assert.match(ready.stdout, /^Gid:\s+2100\s/m);

				await shellExec(`${cli} exec ${options} --workspace-folder "${workspace}" sh -c 'id -un > ${file}'`);
				assert.strictEqual((await fs.readFile(hostFile, 'utf8')).trim(), 'dev');
				assert.strictEqual((await fs.stat(hostFile)).uid, process.getuid!());
			} finally {
				await Promise.all([fs.rm(hostFile, { force: true }), shellExec(`podman rm -f -t 0 ${containerId}`)]);
			}
		});

		it('should execute successfully with valid config with features', async () => {
			const res = await shellExec(`${cli} up --docker-path podman --workspace-folder ${__dirname}/configs/image-with-features`);
			const response = JSON.parse(res.stdout);
			assert.equal(response.outcome, 'success');
			const containerId: string = response.containerId;
			assert.ok(containerId, 'Container id not found.');
			await shellExec(`podman rm -f ${containerId}`);
		});

		it('should execute successfully with valid config with features', async () => {
			const res = await shellExec(`${cli} up --docker-path podman --workspace-folder ${__dirname}/configs/dockerfile-with-features`);
			const response = JSON.parse(res.stdout);
			assert.equal(response.outcome, 'success');
			const containerId: string = response.containerId;
			assert.ok(containerId, 'Container id not found.');
			await shellExec(`podman rm -f ${containerId}`);
		});
	});
});
