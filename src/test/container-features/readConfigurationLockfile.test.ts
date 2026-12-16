/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { execFile } from 'child_process';
import { createHash } from 'crypto';
import { once } from 'events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'fs/promises';
import { createServer } from 'http';
import { AddressInfo } from 'net';
import { tmpdir, userInfo } from 'os';
import * as path from 'path';
import { create } from 'tar';
import { promisify } from 'util';

describe('Feature lockfile in read-configuration and upgrade', function () {
	this.timeout('20s');

	const cli = path.resolve(__dirname, '../../../devcontainer.js');
	const repository = 'test/features/example';
	const run = promisify(execFile);
	const responses = new Map<string, Buffer>();
	const server = createServer((request, response) => {
		const body = responses.get(request.url || '');
		response.writeHead(body ? 200 : 404).end(body);
	});
	let workspace: string;
	let docker: string;
	let resource: string;
	let feature: string;
	let lockfile: string;
	let originalLockfile: string;
	let taggedEntry: { version: string; resolved: string; integrity: string };

	function digest(body: Buffer) {
		return `sha256:${createHash('sha256').update(body).digest('hex')}`;
	}

	async function publish(reference: string, version: string, capability: string) {
		const metadata = JSON.stringify({ id: 'example', name: 'Example', version, capAdd: [capability] });
		await writeFile(path.join(workspace, 'devcontainer-feature.json'), metadata);
		const tarball = path.join(workspace, 'feature.tar');
		await create({ cwd: workspace, file: tarball }, ['devcontainer-feature.json']);
		const layer = await readFile(tarball);
		const layerDigest = digest(layer);
		const manifest = Buffer.from(JSON.stringify({
			schemaVersion: 2,
			mediaType: 'application/vnd.oci.image.manifest.v1+json',
			config: { mediaType: 'application/vnd.devcontainers', digest: digest(Buffer.from('{}')), size: 2 },
			layers: [{ mediaType: 'application/vnd.devcontainers.layer.v1+tar', digest: layerDigest, size: layer.length }],
			annotations: { 'dev.containers.metadata': metadata },
		}));
		const integrity = digest(manifest);
		responses.set(`/v2/${repository}/blobs/${layerDigest}`, layer);
		responses.set(`/v2/${repository}/manifests/${integrity}`, manifest);
		responses.set(`/v2/${repository}/manifests/${reference}`, manifest);
		return { version, resolved: `${resource}@${integrity}`, integrity };
	}

	async function runCLI(command: string, ...args: string[]) {
		return run(process.execPath, [cli, command, '--workspace-folder', workspace,
			'--docker-path', process.execPath, `--docker-arg=${docker}`, ...args,
		], { env: { ...process.env, TMPDIR: workspace, TEMP: workspace, TMP: workspace, NO_PROXY: 'localhost', no_proxy: 'localhost' } });
	}

	async function readConfiguration(flag: string) {
		const { stdout } = await runCLI('read-configuration', flag);
		return JSON.parse(stdout);
	}

	before(async () => {
		workspace = await mkdtemp(path.join(tmpdir(), 'devcontainer-lockfile-test-'));
		const cache = path.join(workspace, process.platform === 'linux' ? `devcontainercli-${userInfo().username}` : 'devcontainercli');
		// Seed the advisory cache so feature resolution only contacts the local registry.
		await mkdir(cache);
		await writeFile(path.join(cache, 'control-manifest.json'), '{}');
		docker = path.join(workspace, 'docker.js');
		await writeFile(docker, `
const [command, type, kind] = process.argv.slice(2);
if (command === 'inspect' && type === '--type' && kind === 'image') {
	console.log(JSON.stringify([{ Config: {} }]));
} else if (command !== 'ps') {
	process.exit(1);
}
`);
		server.listen(0, '127.0.0.1');
		await once(server, 'listening');
		resource = `localhost:${(server.address() as AddressInfo).port}/${repository}`;
		feature = `${resource}:1`;
		const pinnedEntry = await publish('1.0.0', '1.0.0', 'NET_ADMIN');
		taggedEntry = await publish('1', '1.1.0', 'SYS_PTRACE');
		const configDir = path.join(workspace, '.devcontainer');
		await mkdir(configDir);
		await writeFile(path.join(configDir, 'devcontainer.json'), JSON.stringify({ image: 'example', features: { [feature]: true } }));
		lockfile = path.join(configDir, 'devcontainer-lock.json');
		// An obsolete entry makes a lockfile rewrite observable even if the active feature stays pinned.
		originalLockfile = JSON.stringify({ features: { [feature]: pinnedEntry, [`${feature}-obsolete`]: pinnedEntry } });
	});

	beforeEach(async () => {
		await writeFile(lockfile, originalLockfile);
	});

	after(async () => {
		try {
			if (server.listening) {
				await promisify(server.close.bind(server))();
			}
		} finally {
			if (workspace) {
				await rm(workspace, { recursive: true, force: true });
			}
		}
	});

	it('reads the pinned feature without updating the existing lockfile', async () => {
		const result = await readConfiguration('--include-features-configuration');
		assert.strictEqual(result.featuresConfiguration.featureSets[0].features[0].version, '1.0.0');
		assert.strictEqual(await readFile(lockfile, 'utf8'), originalLockfile);
	});

	it('merges metadata from the pinned feature when there is no container', async () => {
		const result = await readConfiguration('--include-merged-configuration');
		assert.deepStrictEqual(result.mergedConfiguration.capAdd, ['NET_ADMIN']);
		assert.strictEqual(await readFile(lockfile, 'utf8'), originalLockfile);
	});

	it('reads the tagged feature without creating a missing lockfile', async () => {
		await rm(lockfile);
		const result = await readConfiguration('--include-features-configuration');
		assert.strictEqual(result.featuresConfiguration.featureSets[0].features[0].version, '1.1.0');
		await assert.rejects(readFile(lockfile), { code: 'ENOENT' });
	});

	it('upgrade replaces the old lock with the current tagged feature', async () => {
		await runCLI('upgrade');
		assert.deepStrictEqual(JSON.parse(await readFile(lockfile, 'utf8')), { features: { [feature]: taggedEntry } });
	});
});
