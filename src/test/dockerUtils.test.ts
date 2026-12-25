/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { createPlainLog, LogLevel, makeLog, nullLog } from '../spec-utils/log';
import { inspectImageInRegistry, qualifyImageName } from '../spec-node/utils';
import assert from 'assert';
import { CLIVariant, DockerCLIParameters, dockerBuildKitVersion, dockerCLI, dockerEngineVersion, dockerExecFunction, dockerPtyCLI, dockerPtyExecFunction, getEvents, inspectContainer, inspectImage, listContainers, lookupCLIVariant, PartialExecParameters, removeContainer, toExecParameters, toPtyExecParameters } from '../spec-shutdown/dockerUtils';
import { CLIHost, ExecFunction, ExecParameters, PtyExecFunction, runCommandNoPty } from '../spec-common/commonUtils';
import { PassThrough } from 'stream';
import { dockerComposeCLIConfig } from '../spec-node/dockerCompose';
import { execFileSync } from 'child_process';
import * as path from 'path';
import { createDockerParams } from '../spec-node/devContainers';
import { staticProvisionParams } from '../spec-node/featuresCLI/utils';
import { createOCIAuthDiagnostics } from '../spec-common/ociAuth';
import { createCLIParams } from './testUtils';

export const output = makeLog(createPlainLog(text => process.stdout.write(text), () => LogLevel.Trace));

describe('Docker utils', function () {
	this.timeout(20 * 1000);

	it('keeps container environment values out of docker exec argv', async () => {
		let execParams: ExecParameters | undefined;
		const exec: ExecFunction = async params => {
			execParams = params;
			return {
				stdin: new PassThrough(),
				stdout: new PassThrough(),
				stderr: new PassThrough(),
				exit: Promise.resolve({ code: 0, signal: null }),
				terminate: async () => { },
			};
		};
		const params: PartialExecParameters = {
			exec,
			cmd: 'docker',
			env: {
				HOST_VALUE: 'host-value',
				SHARED_VALUE: 'host-value',
				DOCKER_HOST: 'host-docker-host',
				PATH: '/host/path',
			},
			output: nullLog,
		};

		await (await dockerExecFunction(params, 'container', undefined)({
			cmd: 'sh',
			args: ['-c', 'printf %s "$CONTAINER_VALUE"'],
			env: {
				CONTAINER_VALUE: 'DUMMY_CONTAINER_VALUE',
				SHARED_VALUE: 'container-value',
				DOCKER_HOST: 'container-docker-host',
				PATH: '/container/path',
			},
			output: nullLog,
		})).exit;

		assert.deepStrictEqual(execParams?.args, [
			'exec', '-i', '-e', 'CONTAINER_VALUE', '-e', 'SHARED_VALUE', '-e', 'DOCKER_HOST', '-e', 'PATH', 'container', 'sh', '-c', 'printf %s "$CONTAINER_VALUE"'
		]);
		assert.ok(!execParams?.args?.some(arg => arg.includes('DUMMY_CONTAINER_VALUE') || arg.includes('container-docker-host') || arg.includes('/container/path')));
		assert.deepStrictEqual(execParams?.env, {
			HOST_VALUE: 'host-value',
			SHARED_VALUE: 'container-value',
			DOCKER_HOST: 'host-docker-host',
			PATH: '/host/path',
			CONTAINER_VALUE: 'DUMMY_CONTAINER_VALUE',
		});
	});

	it('inspect image in docker.io', async () => {
		const imageName = 'docker.io/library/ubuntu:latest';
		const config = await inspectImageInRegistry(output, { arch: 'amd64', os: 'linux' }, imageName);
		assert.ok(config);
		assert.ok(config.Id);
		assert.ok(config.Config.Cmd);
	});

	it('inspect image in mcr.microsoft.com', async () => {
		const imageName = 'mcr.microsoft.com/devcontainers/rust:1';
		const config = await inspectImageInRegistry(output, { arch: 'amd64', os: 'linux' }, imageName);
		assert.ok(config);
		assert.ok(config.Id);
		assert.ok(config.Config.Cmd);
		const metadataStr = config.Config.Labels?.['devcontainer.metadata'];
		assert.ok(metadataStr);
		const obj = JSON.parse(metadataStr);
		assert.ok(obj && typeof obj === 'object');
	});

	it('inspect image in ghcr.io', async () => {
		const imageName = 'ghcr.io/chrmarti/cache-from-test/images/test-cache:latest';
		const config = await inspectImageInRegistry(output, { arch: 'amd64', os: 'linux' }, imageName);
		assert.ok(config);
		assert.ok(config.Id);
		assert.ok(config.Config.Cmd);
	});

	it('qualifies docker.io shorthands', async () => {
		assert.strictEqual(qualifyImageName('ubuntu'), 'docker.io/library/ubuntu');
		assert.strictEqual(qualifyImageName('docker.io/ubuntu'), 'docker.io/library/ubuntu');
		assert.strictEqual(qualifyImageName('random/image'), 'docker.io/random/image');
		assert.strictEqual(qualifyImageName('foo/random/image'), 'foo/random/image');
	});

	it('protects against concurrent removal', async () => {
		const params = await createCLIParams(__dirname);
		const verboseParams = { ...toExecParameters(params), output: makeLog(output, LogLevel.Info), print: 'continuous' as 'continuous' };
		const { stdout } = await runCommandNoPty({ ...verboseParams, args: [...verboseParams.args || [], 'run', '-d', 'ubuntu:latest', 'sleep', 'inf'] });
		const containerId = stdout.toString().trim();
		const start = Date.now();
		await Promise.all([
			testRemoveContainer(verboseParams, containerId),
			testRemoveContainer(verboseParams, containerId),
			testRemoveContainer(verboseParams, containerId),
		]);
		console.log('removal took', Date.now() - start, 'ms');
	});
});

describe('Container inspect', () => {
	const bindings = { '8080/tcp': [{ HostIp: '127.0.0.1', HostPort: '18080' }] };
	const container = {
		Id: 'container', Created: '2026-09-11T00:00:00Z', Name: '/container',
		State: { Status: 'running', StartedAt: '', FinishedAt: '' },
		Config: { Image: 'image', User: 'root', Env: ['PATH=/usr/bin'], Labels: { project: 'demo' } },
		Mounts: [{ Type: 'bind', Source: '/workspace', Destination: '/workspaces/demo' }],
		NetworkSettings: { Networks: { bridge: { IPAddress: '172.17.0.2' } } },
	};

	function inspectParams(results: object[], output = nullLog): PartialExecParameters {
		return {
			cmd: 'runtime', env: {}, output,
			exec: async () => {
				const stdout = new PassThrough();
				const stderr = new PassThrough();
				return {
					stdin: new PassThrough(), stdout, stderr,
					exit: new Promise(resolve => setImmediate(() => {
						stdout.end(Buffer.from(JSON.stringify(results)));
						stderr.end();
						resolve({ code: 0, signal: null });
					})),
					terminate: async () => {},
				};
			},
		};
	}

	it('preserves Docker nested port flattening', async () => {
		const raw = { ...container, NetworkSettings: { ...container.NetworkSettings, Ports: bindings } };
		assert.deepStrictEqual(await inspectContainer(inspectParams([raw]), container.Id), {
			...raw, Ports: [{ IP: '127.0.0.1', PrivatePort: 8080, PublicPort: 18080, Type: 'tcp' }],
		});
	});

	it('reads WSLC top-level port mappings', async () => {
		const raw = { ...container, Ports: bindings };
		assert.deepStrictEqual(await inspectContainer(inspectParams([raw]), container.Id), {
			...container, Ports: [{ IP: '127.0.0.1', PrivatePort: 8080, PublicPort: 18080, Type: 'tcp' }],
		});
	});

	it('defaults a missing image config with a warning', async () => {
		const warnings: string[] = [];
		const output = { ...nullLog, write: (text: string, level?: LogLevel) => level === LogLevel.Warning && warnings.push(text) };
		const image = { Id: 'image', Architecture: 'amd64', Os: 'linux' };
		const Config = { User: '', Env: null, Labels: null, Entrypoint: null, Cmd: null };
		assert.deepStrictEqual(await inspectImage(inspectParams([image], output), image.Id), { ...image, Config });
		assert.deepStrictEqual(await inspectImage(inspectParams([{ ...image, Config: null }], output), image.Id), { ...image, Config });
		assert.deepStrictEqual(warnings, Array(2).fill(`The image config of ${image.Id} is missing, continuing without the image's user, environment variables and labels.`));
		assert.deepStrictEqual(await inspectImage(inspectParams([{ ...image, Config }], output), image.Id), { ...image, Config });
		assert.strictEqual(warnings.length, 2);
	});
});

describe('Docker argument prefixes', () => {
	const prefix = ['--context', 'context with spaces', '001', 'a=b', '"literal quotes"', ''];

	function recordingHost(response = '[]') {
		const calls: ExecParameters[] = [];
		const exec: ExecFunction = async params => {
			calls.push(params);
			const stdout = new PassThrough();
			const stderr = new PassThrough();
			return {
				stdin: new PassThrough(), stdout, stderr,
				exit: new Promise(resolve => setImmediate(() => {
					stdout.end(Buffer.from(response));
					stderr.end();
					resolve({ code: 0, signal: null });
				})),
				terminate: async () => {},
			};
		};
		const ptyExec: PtyExecFunction = async params => {
			calls.push(params);
			return {
				onData: () => ({ dispose() {} }),
				resize() {},
				exit: Promise.resolve({ code: 0, signal: undefined }),
				terminate: async () => {},
			};
		};
		const cliHost = { exec, ptyExec } as CLIHost;
		const params: DockerCLIParameters = {
			cliHost, dockerCLI: 'docker', dockerArgs: prefix,
			dockerComposeCLI: dockerComposeCLIConfig({ exec, env: {}, output: nullLog }, 'docker', 'docker-compose'),
			env: {}, output: nullLog,
			buildPlatformInfo: { os: 'linux', arch: 'amd64' },
			targetPlatformInfo: { os: 'linux', arch: 'amd64' },
			ociAuthDiagnostics: createOCIAuthDiagnostics(),
		};
		const resolver = {
			dockerCLI: params.dockerCLI, dockerArgs: prefix, cliVariant: CLIVariant.Docker,
			dockerComposeCLI: params.dockerComposeCLI, dockerEnv: params.env,
			common: { cliHost, output: nullLog },
		};
		return { calls, params, resolver };
	}

	it('converts CLI and resolver parameters without changing partial arguments', () => {
		const { params, resolver } = recordingHost();
		for (const input of [params, resolver]) {
			assert.deepStrictEqual(toExecParameters(input).args, prefix);
			assert.deepStrictEqual(toPtyExecParameters(input).args, prefix);
			const exec = { ...toExecParameters(input), args: [...prefix, 'existing'] };
			const pty = { ...toPtyExecParameters(input), args: [...prefix, 'existing'] };
			assert.deepStrictEqual(toExecParameters(exec), exec);
			assert.deepStrictEqual(toPtyExecParameters(pty), pty);
			assert.deepStrictEqual(toExecParameters({ ...input, dockerArgs: undefined }).args, []);
			assert.deepStrictEqual(toPtyExecParameters({ ...input, dockerArgs: [] }).args, []);
		}
	});

	it('prefixes inspect, events, plain and PTY commands once without mutating arguments', async () => {
		const { calls, params, resolver } = recordingHost();
		const original = prefix.slice();
		await inspectImage(params, 'image');
		await listContainers(resolver);
		const events = await getEvents(resolver, CLIVariant.Docker);
		await events.exit;
		await dockerCLI(toExecParameters(params), { command: 'build', context: '.' });
		await dockerPtyCLI(resolver, { command: 'run', image: 'image' });
		assert.deepStrictEqual(calls.map(call => call.args), [
			[...prefix, 'inspect', '--type', 'image', 'image'],
			[...prefix, 'ps', '-q'],
			[...prefix, 'events', '--format', '{{json .}}'],
			[...prefix, 'build', '.'],
			[...prefix, 'run', 'image'],
		]);
		assert.deepStrictEqual(prefix, original);
	});

	it('prefixes container exec including native PTY and plain fallback', async () => {
		const { calls, params, resolver } = recordingHost();
		const command = { cmd: 'printf', args: ['a b', ''], output: nullLog };
		await (await dockerExecFunction(params, 'container', 'user')(command)).exit;
		const pty = await dockerPtyExecFunction(resolver, 'container', 'user', async <T>() => ({} as T), false);
		await (await pty(command)).exit;
		const fallback = await dockerPtyExecFunction(resolver, 'container', 'user', async () => undefined, false);
		await (await fallback(command)).exit;
		assert.deepStrictEqual(calls.map(call => call.args), [
			[...prefix, 'exec', '-i', '-u', 'user', 'container', 'printf', 'a b', ''],
			[...prefix, 'exec', '-i', '-t', '-u', 'user', 'container', 'printf', 'a b', ''],
			[...prefix, 'exec', '-i', '-u', 'user', 'container', 'printf', 'a b', ''],
		]);
	});

	it('shortens the container exec log line including the prefix', async () => {
		const { calls, params } = recordingHost();
		const lines: string[] = [];
		const log = makeLog(createPlainLog(text => lines.push(text), () => LogLevel.Trace));
		await (await dockerExecFunction(params, 'container', 'user')({ cmd: 'printf', args: ['a b'], output: log })).exit;
		calls[0].output.write(`Run: ${calls[0].cmd} ${calls[0].args!.join(' ')}`);
		assert.strictEqual(lines.length, 1);
		assert.match(lines[0], /Run in container: printf a b\s*$/);
	});

	it('prefixes all Docker version probes', async () => {
		const { calls, params } = recordingHost('Docker 28.0.0');
		assert.strictEqual((await dockerBuildKitVersion(params, CLIVariant.Docker))?.versionMatch, '28.0.0');
		assert.strictEqual((await dockerEngineVersion(params, CLIVariant.Docker))?.versionMatch, '28.0.0');
		assert.strictEqual(await lookupCLIVariant(toExecParameters(params)), CLIVariant.Docker);
		assert.deepStrictEqual(calls.map(call => call.args), [
			[...prefix, 'buildx', 'version'],
			[...prefix, 'version', '--format', '{{.Server.Version}}'],
			[...prefix, '-v'],
		]);
	});

	it('prefixes the Docker Compose plugin but not a standalone Docker Compose executable', async () => {
		function composeHost(v2: boolean) {
			const calls: ExecParameters[] = [];
			const exec: ExecFunction = async params => {
				calls.push(params);
				const stdout = new PassThrough();
				const stderr = new PassThrough();
				const code = params.cmd === 'docker' && !v2 ? 1 : 0;
				return {
					stdin: new PassThrough(), stdout, stderr,
					exit: new Promise(resolve => setImmediate(() => {
						stdout.end(Buffer.from(code ? '' : '2.0.0'));
						stderr.end();
						resolve({ code, signal: null });
					})),
					terminate: async () => {},
				};
			};
			return { calls, compose: dockerComposeCLIConfig({ exec, env: {}, output: nullLog }, 'docker', 'docker-compose', prefix) };
		}

		const plugin = composeHost(true);
		assert.deepStrictEqual(await plugin.compose(), { version: '2.0.0', cmd: 'docker', args: [...prefix, 'compose'] });
		assert.deepStrictEqual(plugin.calls.map(call => [call.cmd, ...call.args || []]), [
			['docker', ...prefix, 'compose', 'version', '--short'],
		]);

		const standalone = composeHost(false);
		assert.deepStrictEqual(await standalone.compose(), { version: '2.0.0', cmd: 'docker-compose', args: [] });
		assert.deepStrictEqual(standalone.calls.map(call => [call.cmd, ...call.args || []]), [
			['docker', ...prefix, 'compose', 'version', '--short'],
			['docker-compose', 'version', '--short'],
		]);
	});

	it('propagates ProvisionOptions through createDockerParams and its probes', async function () {
		this.timeout(20000);
		// Node stands in for Docker; its inline script reports the exact received arguments.
		const dockerArgs = ['-e', 'process.stdout.write("podman " + JSON.stringify(process.argv.slice(1)))', '--', 'prefix value'];
		const disposables: (() => Promise<unknown> | undefined)[] = [];
		try {
			const params = await createDockerParams({
				...staticProvisionParams,
				dockerPath: process.execPath, dockerArgs,
				workspaceFolder: __dirname, persistedFolder: __dirname,
				mountWorkspaceGitRoot: false, mountGitWorktreeCommonDir: false,
				log: () => {}, logLevel: LogLevel.Error,
				remoteEnv: {}, additionalLabels: [],
				skipFeatureAutoMapping: false, skipPersistingCustomizationsFromFeatures: false,
				dotfiles: {},
			}, disposables);
			assert.deepStrictEqual(params.dockerArgs, dockerArgs);
			assert.strictEqual(params.cliVariant, CLIVariant.Podman);
			assert.strictEqual(params.buildKitVersion?.versionString, 'podman ["prefix value","buildx","version"]');
			assert.strictEqual(params.dockerEngineVersion?.versionString, 'podman ["prefix value","version","--format","{{.Server.Version}}"]');
			const result = await dockerCLI(params, { command: 'ps' });
			assert.strictEqual(result.stdout.toString(), 'podman ["prefix value","ps"]');
		} finally {
			await Promise.all(disposables.map(dispose => dispose()));
		}
	});
});

// Use the real CLI parser in a child process, replacing only command handlers so no Docker is needed.
describe('Docker argument parsing', function () {
	this.timeout(30000);
	const cli = path.resolve(__dirname, '../spec-node/devContainersSpecCLI.ts');
	const tsRegister = path.resolve(__dirname, '../../build/ts-register.js');
	function parse(args: string[]) {
		const script = `
			require(${JSON.stringify(tsRegister)});
			const yargsPath = ${JSON.stringify(require.resolve('yargs'))};
			const original = require(yargsPath);
			require.cache[yargsPath].exports = (...args) => {
				const y = original(...args);
				const command = y.command;
				y.command = (...args) => {
					if (typeof args[3] === 'function') {
						args[3] = argv => process.stdout.write(JSON.stringify(argv));
					}
					return command.apply(y, args);
				};
				return y;
			};
			process.argv = [process.execPath, ${JSON.stringify(cli)}, ...${JSON.stringify(args)}];
			require(${JSON.stringify(cli)});
		`;
		return JSON.parse(execFileSync(process.execPath, ['-e', script], { encoding: 'utf8', stdio: 'pipe' }));
	}

	const commandArgs: Record<string, string[]> = {
		'up': ['up', '--docker-path', 'custom-docker', '--workspace-folder', __dirname],
		'set-up': ['set-up', '--docker-path', 'custom-docker', '--container-id', 'container'],
		'build': ['build', '--docker-path', 'custom-docker', '--workspace-folder', __dirname],
		'run-user-commands': ['run-user-commands', '--docker-path', 'custom-docker', '--container-id', 'container'],
		'read-configuration': ['read-configuration', '--docker-path', 'custom-docker', '--container-id', 'container'],
		'exec': ['exec', '--docker-path', 'custom-docker', '--container-id', 'container'],
		'upgrade': ['upgrade', '--docker-path', 'custom-docker', '--workspace-folder', __dirname],
	};

	for (const [command, args] of Object.entries(commandArgs)) {
		const withChildCommand = (dockerArgs: string[]) => command === 'exec' ? [...args, ...dockerArgs, 'printf', 'a b'] : [...args, ...dockerArgs];

		it(`preserves repeated exact strings for ${command}`, () => {
			const values = ['--session', 'a b', '001', 'a=b', '"quoted"', "'quoted'", '', '--', 'a\\b', ''];
			assert.deepStrictEqual(parse(withChildCommand(values.map(value => `--docker-arg=${value}`)))['docker-arg'], values);
		});

		it(`normalizes a single empty argument and leaves an omitted option undefined for ${command}`, () => {
			assert.deepStrictEqual(parse(withChildCommand(['--docker-arg=']))['docker-arg'], ['']);
			assert.strictEqual(parse(withChildCommand([]))['docker-arg'], undefined);
		});
	}

	it('preserves literal docker-arg arguments after the public exec child command', () => {
		const command = ['printf', '--docker-arg=container-argument', '--docker-arg', 'a b', ''];
		const parsed = parse(['exec', '--container-id', 'container', ...command]);
		assert.strictEqual(parsed['docker-arg'], undefined);
		assert.deepStrictEqual(parsed._, command);
	});
});

async function testRemoveContainer(params: PartialExecParameters, nameOrId: string) {
	await removeContainer(params, nameOrId);
	const all = await listContainers(params, true);
	if (all.some(shortId => nameOrId.startsWith(shortId))) {
		throw new Error('container still exists');
	}
}
