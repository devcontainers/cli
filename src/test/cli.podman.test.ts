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

		for (const { title, config, mapped } of [
			{ title: 'starts PID 1 as the image user and runs exec as remoteUser', config: '.devcontainer.json', mapped: false },
			{ title: 'preserves an explicit mapping for both PID 1 and exec', config: 'mapped/devcontainer.json', mapped: true },
		]) {
			it(title, async function () {
				// Keep the caller distinct from the image's startup user. Custom keep-id targets require rootless Podman.
				if (process.platform !== 'linux' || process.getuid!() === 2000 || (mapped && process.getuid!() === 0)) {
					this.skip();
				}
				const uid = process.getuid!();
				const configFile = path.join(__dirname, 'configs', 'podman-startup-user', config);
				const options = `--docker-path podman --config "${configFile}" --mount-workspace-git-root=false`;
				const workspace = await fs.mkdtemp(path.join(__dirname, 'tmp', 'podman-'));
				let containerId: string | undefined;
				try {
					await fs.chmod(workspace, 0o755);
					const up = await devContainerUp(cli, `"${workspace}"`, { extraArgs: options, logLevel: 'debug' });
					containerId = up.containerId;
					const ready = await shellExec(`podman exec ${containerId} cat /home/other/ready`);
					assert.match(ready.stdout, /^Uid:\s+2000\s/m);
					assert.match(ready.stdout, /^Gid:\s+2100\s/m);
					assert.match(ready.stdout, mapped ? /^writable$/m : /^denied$/m);
					if (mapped) {
						assert.doesNotMatch(up.stderr, /--build-arg REMOTE_USER=/);
						const app = await fs.stat(path.join(workspace, 'app'));
						assert.deepStrictEqual([app.uid, app.gid], [uid, process.getgid!()]);
					}

					const tools = await shellExec(`${cli} exec ${options} --workspace-folder "${workspace}" sh -c 'id -un; id -u; if touch tools; then echo writable; else echo denied; fi'`);
					// For a root caller dev keeps UID 1000 and cannot write the root-owned workspace.
					const expectedUID = mapped ? 2000 : uid || 1000;
					assert.deepStrictEqual(tools.stdout.trim().split('\n'), [mapped ? 'other' : 'dev', String(expectedUID), uid ? 'writable' : 'denied']);
					if (uid) {
						const file = await fs.stat(path.join(workspace, 'tools'));
						assert.deepStrictEqual([file.uid, file.gid], [uid, process.getgid!()]);
					}
				} finally {
					await Promise.all([fs.rm(workspace, { recursive: true, force: true }), containerId && shellExec(`podman rm -f -t 0 ${containerId}`)]);
				}
			});
		}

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
