/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { PassThrough } from 'stream';
import { URI } from 'vscode-uri';
import { CLIHost } from '../spec-common/cliHost';
import { ExecFunction, PtyExecFunction } from '../spec-common/commonUtils';
import { createNullLifecycleHook, ResolverParameters } from '../spec-common/injectHeadless';
import { createOCIAuthDiagnostics } from '../spec-common/ociAuth';
import { DevContainerFromDockerfileConfig, DevContainerFromImageConfig } from '../spec-configuration/configuration';
import { Mount } from '../spec-configuration/containerFeaturesConfiguration';
import { updateRemoteUserUID } from '../spec-node/containerFeatures';
import { ensureNoDisallowedFeatures } from '../spec-node/disallowedFeatures';
import { MergedDevContainerConfig } from '../spec-node/imageMetadata';
import { buildNamedImageAndExtend, openDockerfileDevContainer, spawnDevContainer } from '../spec-node/singleContainer';
import { checkDockerSupportForGPU, DockerResolverParameters, inspectDockerImage, SubstitutedConfig } from '../spec-node/utils';
import { CLIVariant, DockerCLIParameters, dockerBuildKitVersion, dockerEngineVersion, dockerExecFunction, dockerPtyExecFunction, getEvents, inspectContainer, inspectImage, listContainers, lookupCLIVariant, removeContainer, toExecParameters } from '../spec-shutdown/dockerUtils';
import { ContainerDetails, DockerCondition, DockerConditions, ImageDetails } from '../spec-shutdown/dockerCLITypes';
import { Log, LogLevel, nullLog } from '../spec-utils/log';

// Records the argv of the Docker CLI invocations of representative configurations and compares them with
// dockerArgv.snapshot.json. Set DEVCONTAINERS_UPDATE_ARGV_SNAPSHOT=1 to rewrite the snapshot after an intended change.
// Also checks the argv against DockerConditions.

const snapshotPath = path.join(__dirname, 'dockerArgv.snapshot.json');
const updateSnapshot = !!process.env.DEVCONTAINERS_UPDATE_ARGV_SNAPSHOT;
const repoRoot = path.join(__dirname, '..', '..');

type Responder = (cmd: string, args: string[]) => { stdout?: string; code?: number } | undefined;

const imageDetails: ImageDetails = {
	Architecture: 'arm64',
	Variant: 'v8',
	Os: 'linux',
	Config: {
		User: 'root',
		Env: null,
		Labels: null,
		Entrypoint: ['/docker-entrypoint.sh'],
		Cmd: ['bash', '-l'],
	},
};

function containerDetails(status: string, labels: Record<string, string>): ContainerDetails {
	return {
		Id: 'c1',
		Created: '2026-01-01T00:00:00Z',
		State: { Status: status, StartedAt: '' },
		Config: { User: 'root', Env: null, Labels: labels },
		NetworkSettings: { Ports: {} },
	};
}

// DockerConditions as values, checked at compile time to have the same keys and conditions.
const conditions: { readonly [Key in keyof DockerConditions]: Readonly<Record<DockerConditions[Key], true>> } = {
	'version --format': { notWslc: true },
	'buildx version': { notWslc: true },
	'info -f {{.Host.Security.SELinuxEnabled}}': { podman: true, linux: true, selinux: true, buildkit: true },
	'buildx build': { buildkit: true },
	'buildx build --push': { notPodman: true },
	'buildx build --security-opt': { podman: true, linux: true, selinux: true },
	'build --cache-from': { notWslc: true },
	'run --sig-proxy': { notWslc: true },
	'run -a': { notWslc: true },
	'run -v': { wslc: true },
	'run --userns': { podman: true, linux: true },
	'run --gpus': { gpu: true },
	'run --init': { notWslc: true },
	'run --privileged': { notWslc: true },
	'run --cap-add': { notWslc: true },
	'run --security-opt': { notWslc: true },
	'events': { notWslc: true },
	'events --format {{json .}}': { notPodman: true },
	'events --format json': { podman: true },
	'ps --format': { featuresTest: true },
};

// Whether the arguments after the Docker CLI's path include the command, option or value of a DockerConditions key.
function sends(args: string[], key: string) {
	const start = args.findIndex(arg => dockerCommands.has(arg));
	const length = args[start] === 'buildx' ? 2 : 1;
	const [option, ...value] = key.split(' ').slice(length);
	if (args.slice(start, start + length).join(' ') !== key.split(' ').slice(0, length).join(' ')) {
		return false;
	}
	const rest = args.slice(start + length);
	const joinedValue = value.join(' ');
	return option === undefined
		|| !value.length && rest.some(arg => arg === option || arg.startsWith(`${option}=`))
		|| rest.some((arg, i) => arg === `${option}=${joinedValue}` || arg === option && rest[i + 1] === joinedValue);
}

function labelRecord(labels: string[]) {
	return Object.fromEntries(labels.map(label => label.split('=', 2)));
}

const dockerCommands = new Set(['-v', 'build', 'buildx', 'events', 'exec', 'info', 'inspect', 'ps', 'pull', 'rm', 'run', 'start', 'stop', 'tag', 'version']);

function defaultResponse(cmd: string, args: string[], labels: Record<string, string>, containerStatus: string): { stdout?: string; code?: number } {
	if (cmd === 'getenforce') {
		return { stdout: 'Enforcing\n' };
	}
	const command = args.find(arg => dockerCommands.has(arg));
	if (command === 'inspect') {
		return { stdout: JSON.stringify([args.includes('container') ? containerDetails(containerStatus, labels) : imageDetails]) };
	}
	if (command === 'ps') {
		return { stdout: 'c1\n' };
	}
	if (command === 'events') {
		return { stdout: JSON.stringify({ status: 'start', id: 'c1', Actor: { Attributes: labels } }) + '\n' };
	}
	if (command === 'info') {
		return { stdout: args.some(arg => arg.includes('nvidia')) ? 'map[nvidia-container-runtime]\n' : 'true\n' };
	}
	if (command === 'buildx') {
		return { stdout: 'github.com/docker/buildx v0.12.1 30feaa1\n' };
	}
	if (command === 'version') {
		return { stdout: '28.0.0\n' };
	}
	if (command === '-v') {
		return { stdout: 'Docker version 28.0.0, build abc\n' };
	}
	return {};
}

describe('Docker argv snapshot', function () {
	this.timeout(60 * 1000);

	let root: string;
	let workspace: string;
	const actual: Record<string, string[][]> = {};
	let expected: Record<string, string[][]> = {};
	// The conditions that hold for the parameters of the current scenario.
	let environment = new Set<DockerCondition>();
	const sent = new Set<keyof DockerConditions>();

	before(async () => {
		// Forward slashes keep the paths valid on Windows when joined with path.posix by the fake Linux host.
		root = (await fs.mkdtemp(path.join(os.tmpdir(), 'devcontainers-argv-'))).replace(/\\/g, '/');
		workspace = `${root}/workspace`;
		await fs.mkdir(`${workspace}/.devcontainer/local-feature`, { recursive: true });
		await fs.writeFile(`${workspace}/.devcontainer/Dockerfile`, 'FROM ubuntu:latest AS dev\nRUN echo hello\n');
		await fs.writeFile(`${workspace}/.devcontainer/local-feature/devcontainer-feature.json`, JSON.stringify({ id: 'local-feature', version: '1.0.0', options: { flavor: { type: 'string', default: 'plain' } } }));
		await fs.writeFile(`${workspace}/.devcontainer/local-feature/install.sh`, '#!/bin/sh\necho installed\n');
		const cacheFolder = `${root}/tmp/devcontainercli-user`;
		await fs.mkdir(cacheFolder, { recursive: true });
		await fs.writeFile(`${cacheFolder}/control-manifest.json`, JSON.stringify({ disallowedFeatures: [{ featureIdPrefix: 'ghcr.io/example/disallowed' }], featureAdvisories: [] }));
		expected = updateSnapshot ? {} : JSON.parse(await fs.readFile(snapshotPath, 'utf8'));
	});

	after(async () => {
		if (root) {
			await fs.rm(root, { recursive: true, force: true });
		}
		if (updateSnapshot) {
			const entries = Object.keys(actual).sort().map(name => `\t${JSON.stringify(name)}: [\n${actual[name].map(argv => `\t\t${JSON.stringify(argv)}`).join(',\n')}\n\t]`);
			await fs.writeFile(snapshotPath, `{\n${entries.join(',\n')}\n}\n`);
		}
	});

	function normalize(value: string) {
		const escapedRoot = root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
		return value
			.replace(new RegExp(escapedRoot, 'gi'), '<root>')
			.replace(/container-features\/([^/\s]+)-\d+/g, 'container-features/$1-<time>')
			.replace(/[0-9a-f]{64}/g, '<hash>');
	}

	function createHost(options: { respond?: Responder; labels?: string[]; containerStatus?: string } = {}) {
		const calls: string[][] = [];
		const labels = labelRecord(options.labels || []);
		const respond = (cmd: string, args: string[]) => options.respond?.(cmd, args) || defaultResponse(cmd, args, labels, options.containerStatus || 'running');
		const exec: ExecFunction = async params => {
			const args = params.args || [];
			calls.push(['exec', params.cmd, ...args]);
			const { stdout = '', code = 0 } = respond(params.cmd, args);
			const out = new PassThrough();
			const err = new PassThrough();
			return {
				stdin: new PassThrough(), stdout: out, stderr: err,
				exit: new Promise(resolve => setImmediate(() => {
					out.end(Buffer.from(stdout));
					err.end();
					resolve({ code, signal: null });
				})),
				terminate: async () => { },
			};
		};
		const ptyExec: PtyExecFunction = async params => {
			const args = params.args || [];
			calls.push(['pty', params.cmd, ...args]);
			const { code = 0 } = respond(params.cmd, args);
			return {
				onData: () => ({ dispose() { } }),
				resize() { },
				exit: new Promise(resolve => setImmediate(() => resolve({ code, signal: undefined }))),
				terminate: async () => { },
			};
		};
		const cliHost: CLIHost = {
			type: 'local',
			platform: 'linux',
			arch: 'x64',
			exec,
			ptyExec,
			cwd: workspace,
			env: {},
			path: path.posix,
			homedir: async () => `${root}/home`,
			tmpdir: async () => `${root}/tmp`,
			isFile: async filepath => (await fs.stat(filepath).catch(() => undefined))?.isFile() || false,
			isFolder: async filepath => (await fs.stat(filepath).catch(() => undefined))?.isDirectory() || false,
			readFile: filepath => fs.readFile(filepath),
			writeFile: (filepath, content) => fs.writeFile(filepath, content),
			rename: (oldPath, newPath) => fs.rename(oldPath, newPath),
			mkdirp: async dirpath => { await fs.mkdir(dirpath, { recursive: true }); },
			readDir: dirpath => fs.readdir(dirpath),
			getUsername: async () => 'user',
			getuid: async () => 1000,
			getgid: async () => 1001,
			toCommonURI: async filepath => URI.file(filepath),
			connect: () => { throw new Error('Not implemented.'); },
		};
		return { calls, cliHost };
	}

	function createParams(cliHost: CLIHost, overrides: Partial<DockerResolverParameters> = {}): DockerResolverParameters {
		const common: ResolverParameters = {
			computeExtensionHostEnv: false,
			package: { name: '@devcontainers/cli', version: '0.0.0' },
			containerDataFolder: undefined,
			containerSystemDataFolder: undefined,
			appRoot: undefined,
			extensionPath: repoRoot,
			sessionId: 'session',
			sessionStart: new Date(0),
			cliHost,
			env: {},
			cwd: workspace,
			isLocalContainer: false,
			dotfilesConfiguration: { repository: undefined, installCommand: undefined, targetPath: '' },
			progress: () => { },
			output: nullLog,
			allowSystemConfigChange: false,
			defaultUserEnvProbe: 'none',
			lifecycleHook: createNullLifecycleHook(false, false, nullLog),
			getLogLevel: () => LogLevel.Info,
			onDidChangeLogLevel: () => ({ dispose() { } }),
			loadNativeModule: async () => undefined,
			allowInheritTTY: false,
			shutdowns: [],
			backgroundTasks: [],
			persistedFolder: `${root}/persisted`,
			remoteEnv: {},
			buildxPlatform: undefined,
			buildxPush: false,
			buildxOutput: undefined,
			buildxCacheTo: undefined,
			skipFeatureAutoMapping: false,
			skipPostAttach: false,
			skipPersistingCustomizationsFromFeatures: false,
			ociAuthDiagnostics: createOCIAuthDiagnostics(),
		};
		const params: DockerResolverParameters = {
			common,
			parsedAuthority: undefined,
			dockerCLI: 'docker',
			cliVariant: CLIVariant.Docker,
			dockerComposeCLI: async () => { throw new Error('Not implemented.'); },
			dockerEnv: {},
			workspaceMountConsistencyDefault: 'cached',
			gpuAvailability: 'none',
			mountWorkspaceGitRoot: false,
			mountGitWorktreeCommonDir: false,
			updateRemoteUserUIDOnMacOS: false,
			cacheMount: 'none',
			userRepositoryConfigurationPaths: [],
			additionalMounts: [],
			updateRemoteUserUIDDefault: 'on',
			additionalCacheFroms: [],
			buildKitVersion: undefined,
			dockerEngineVersion: { versionString: '28.0.0', versionMatch: '28.0.0' },
			isTTY: false,
			noLockfile: true,
			buildxPlatform: undefined,
			buildxPush: false,
			additionalLabels: [],
			buildxOutput: undefined,
			buildxCacheTo: undefined,
			buildPlatformInfo: { os: 'linux', arch: 'amd64' },
			targetPlatformInfo: { os: 'linux', arch: 'amd64' },
			...overrides,
		};
		// The fake host runs Linux with SELinux enabled, and reports an nvidia runtime for GPU detection.
		environment.add('linux').add('selinux')
			.add(params.cliVariant === CLIVariant.Podman ? 'podman' : 'notPodman')
			.add(params.cliVariant === CLIVariant.Wslc ? 'wslc' : 'notWslc');
		if (params.buildKitVersion) {
			environment.add('buildkit');
		}
		if (params.gpuAvailability !== 'none') {
			environment.add('gpu');
		}
		return params;
	}

	function toCLIParams(params: DockerResolverParameters): DockerCLIParameters {
		return {
			cliHost: params.common.cliHost,
			dockerCLI: params.dockerCLI,
			dockerArgs: params.dockerArgs,
			dockerComposeCLI: params.dockerComposeCLI,
			env: params.dockerEnv,
			output: params.common.output,
			buildPlatformInfo: params.buildPlatformInfo,
			targetPlatformInfo: params.targetPlatformInfo,
			ociAuthDiagnostics: params.common.ociAuthDiagnostics,
		};
	}

	function substituted<T extends DevContainerFromImageConfig | DevContainerFromDockerfileConfig>(config: T): SubstitutedConfig<T> {
		return { config, raw: config, substitute: value => value };
	}

	function configFilePath() {
		return URI.file(`${workspace}/.devcontainer/devcontainer.json`);
	}

	const buildKit = { buildKitVersion: { versionString: 'github.com/docker/buildx v0.12.1 30feaa1', versionMatch: '0.12.1' } };

	function check(name: string, calls: string[][]) {
		const normalized = calls.map(argv => argv.map(normalize));
		actual[name] = normalized;
		if (!updateSnapshot) {
			assert.deepStrictEqual(normalized, expected[name], `Docker argv of '${name}' changed. Set DEVCONTAINERS_UPDATE_ARGV_SNAPSHOT=1 to update the snapshot if intended.`);
		}
		for (const [, cmd, ...args] of calls) {
			for (const key of Object.keys(conditions) as (keyof DockerConditions)[]) {
				if (cmd === 'docker' && sends(args, key)) {
					sent.add(key);
					const missing = Object.keys(conditions[key]).filter(condition => !environment.has(condition as DockerCondition));
					assert.deepStrictEqual(missing, [], `'${name}' sends '${key}' although these conditions don't hold.`);
				}
			}
		}
	}

	function run(name: string, fn: () => Promise<string[][]>) {
		it(name, async () => {
			environment = new Set();
			check(name, await fn());
		});
	}

	run('dockerUtils queries', async () => {
		const { calls, cliHost } = createHost();
		const params = createParams(cliHost);
		await inspectContainer(params, 'c1');
		await inspectImage(params, 'image');
		await listContainers(params);
		await listContainers(params, true, ['a=b', 'c=d']);
		await removeContainer(params, 'c1');
		await (await getEvents(params, CLIVariant.Docker, { container: ['c1'], event: ['destroy'] })).exit;
		await (await getEvents(createParams(cliHost, { cliVariant: CLIVariant.Podman }), CLIVariant.Podman, { event: ['start'] })).exit;
		await dockerBuildKitVersion(params, CLIVariant.Docker);
		assert.strictEqual(await dockerBuildKitVersion(params, CLIVariant.Wslc), undefined);
		await dockerEngineVersion(params, CLIVariant.Docker);
		await dockerEngineVersion(params, CLIVariant.Wslc);
		await lookupCLIVariant(toExecParameters(params));
		return calls;
	});

	run('dockerUtils with --docker-arg prefix', async () => {
		const { calls, cliHost } = createHost();
		const params = createParams(cliHost, { dockerArgs: ['--context', 'remote'] });
		await listContainers(params, true, ['a=b']);
		await inspectImage(params, 'image');
		await removeContainer(params, 'c1');
		return calls;
	});

	run('exec', async () => {
		const { calls, cliHost } = createHost();
		const params = createParams(cliHost);
		const command = { cmd: 'sh', args: ['-c', 'echo "$A"', ''], env: { A: 'a b', B: '' }, cwd: '/workspaces/project', output: nullLog };
		await (await dockerExecFunction(params, 'c1', 'vscode')(command)).exit;
		await (await dockerExecFunction(params, 'c1', undefined)({ cmd: 'id', output: nullLog })).exit;
		const pty = await dockerPtyExecFunction(params, 'c1', 'root', async <T>() => ({} as T), false);
		await (await pty(command)).exit;
		const fallback = await dockerPtyExecFunction(params, 'c1', 'root', async () => undefined, false);
		await (await fallback(command)).exit;
		return calls;
	});

	const runLabels = ['devcontainer.local_folder=/home/user/project', 'devcontainer.config_file=/home/user/project/.devcontainer/devcontainer.json'];
	const runMounts: Mount[] = [{ type: 'bind', source: '/host/cache', target: '/cache' }];

	function runConfig(runArgs: string[]): DevContainerFromImageConfig {
		return {
			image: 'ubuntu',
			configFilePath: configFilePath(),
			appPort: [3000, '127.0.0.1:4000:4000'],
			runArgs,
			hostRequirements: { gpu: 'optional' },
		};
	}

	function mergedRunConfig(overrideCommand: boolean, mounts: (Mount | string)[] = [{ type: 'volume', source: 'cache-volume', target: '/volume' }, 'type=bind,source=/host/data,target=/data']) {
		return {
			containerEnv: { LANG: 'C.UTF-8', GREETING: 'hello world' },
			init: true,
			privileged: true,
			capAdd: ['SYS_PTRACE'],
			securityOpt: ['seccomp=unconfined'],
			mounts,
			entrypoints: ['/usr/local/share/docker-init.sh'],
			overrideCommand,
			remoteUser: 'vscode',
		} as MergedDevContainerConfig;
	}

	async function spawn(cliVariant: CLIVariant, runArgs: string[], overrideCommand: boolean, gpuAvailability: 'detect' | 'none', mounts?: (Mount | string)[], output = nullLog) {
		const { calls, cliHost } = createHost({ labels: runLabels });
		const params = createParams(cliHost, { cliVariant, gpuAvailability, additionalMounts: runMounts });
		params.common.output = output;
		await spawnDevContainer(params, runConfig(runArgs), mergedRunConfig(overrideCommand, mounts), 'vsc-project-image', runLabels,
			'type=bind,source=/home/user/project,target=/workspaces/project,consistency=cached',
			'type=bind,source=/home/user/.gitconfig,target=/etc/gitconfig',
			async () => imageDetails, 'node', { 'devcontainer.metadata': '[{"remoteUser":"vscode"}]' });
		return calls;
	}

	run('run Docker', () => spawn(CLIVariant.Docker, ['--network=host', '-u', 'runuser'], true, 'none'));
	run('run Docker with GPU detection and image command', () => spawn(CLIVariant.Docker, [], false, 'detect'));
	run('run Podman', () => spawn(CLIVariant.Podman, ['--cpus', '2'], true, 'none'));
	run('run Podman with ID mapping', () => spawn(CLIVariant.Podman, ['--uidmap=0:1:1000'], true, 'none'));

	it('adds keep-id only when Podman has no namespace override and preserves runArgs', async () => {
		for (const { runArgs, dockerEnv = {}, defaults = [] } of [
			{ runArgs: ['--network=host', '--env', 'EXAMPLE=--uidmap=0:1:1000'], defaults: ['--userns=keep-id'] },
			{ runArgs: ['--network=host', '--userns', 'auto'] },
			{ runArgs: ['--userns=host', '--userns=nomap'] },
			{ runArgs: ['--userns='] },
			{ runArgs: ['--pod', 'ns-pod'] },
			{ runArgs: ['--pod=new:dev'] },
			{ runArgs: ['--pod='], defaults: ['--userns=keep-id'] },
			{ runArgs: ['--subgidname=tester'] },
			{ runArgs: [], dockerEnv: { PODMAN_USERNS: '' }, defaults: ['--userns=keep-id'] },
			{ runArgs: [], dockerEnv: { PODMAN_USERNS: 'keep-id:uid=2000,gid=2100' } },
		]) {
			const expected = ['--security-opt', 'label=disable', ...defaults, ...runArgs];
			const { calls, cliHost } = createHost({ labels: runLabels });
			const params = createParams(cliHost, { cliVariant: CLIVariant.Podman, dockerEnv });
			await spawnDevContainer(params, runConfig(runArgs), mergedRunConfig(true), 'ubuntu', runLabels, undefined, undefined, async () => imageDetails, 'node', {});
			const argv = calls.find(call => call[2] === 'run');
			assert.ok(argv);
			assert.deepStrictEqual(argv.slice(argv.indexOf('--security-opt'), argv.indexOf('--init')), expected);
		}
	});

	run('run WSLc', () => spawn(CLIVariant.Wslc, ['--cpus', '2'], true, 'none'));
	run('run WSLc with read-only mounts', () => spawn(CLIVariant.Wslc, [], true, 'none', [
		'type=bind,source=/host/a,target=/a,readonly',
		'type=bind,src=/host/b,dst=/b,ro=true',
		'type=volume,source=vol,target=/c,readonly=false',
		'type=bind,Source=/host/d,Target=/d,ReadOnly=TRUE',
		'type=bind,source=/host/e,target=/e,readonly=false,ro=1',
		'type=bind,source=/host/f,target=/f,ro,readonly=0',
		'type=bind,"source=/host/g,h",target=/g,"readonly"',
		'type=bind,"source=/host/""i""",target=/i',
		'type=volume,target=/data,readonly',
	]));

	it('warns when a WSLc read-only mount without a source becomes writable', async () => {
		const warnings: string[] = [];
		const output: Log = { ...nullLog, write: (text, level) => level === LogLevel.Warning && warnings.push(text) };
		const anonymous = 'type=volume,target=/data,readonly';
		await spawn(CLIVariant.Wslc, [], true, 'none', [anonymous], output);
		assert.deepStrictEqual(warnings, [`Mounting writable, WSL containers do not support read-only mounts without a source: ${anonymous}`]);
	});

	it('rejects invalid WSLc mounts', async () => {
		const invalid = 'type=bind,source=/host/a,target=/a,readonly=tru';
		await assert.rejects(spawn(CLIVariant.Wslc, [], true, 'none', [invalid]), { description: `Invalid value for readonly: 'tru' in mount: ${invalid}` });
		for (const malformed of ['type=bind,source=/host/a,target=/a,read"only', 'type=bind,source=/host/a,target=/a,"readonly', 'type=bind,source=/host/a,target=/a,"readonly"x']) {
			await assert.rejects(spawn(CLIVariant.Wslc, [], true, 'none', [malformed]), { description: `Malformed quotes in mount: ${malformed}` });
		}
	});

	async function podmanStartup(imageUser: string, { remoteUser, ...options }: Pick<DevContainerFromImageConfig, 'remoteUser' | 'containerUser' | 'runArgs' | 'overrideCommand'>) {
		const { calls, cliHost } = createHost();
		const params = createParams(cliHost, { cliVariant: CLIVariant.Podman });
		const config = { image: 'app', ...options };
		const mergedConfig = { ...config, remoteUser, entrypoints: ['/usr/local/share/docker-init.sh'] };
		const details = { ...imageDetails, Config: { ...imageDetails.Config, User: imageUser } };
		await spawnDevContainer(params, config, mergedConfig, config.image, [], undefined, undefined, async () => details, config.containerUser, {});
		return calls;
	}

	run('run Podman with image user and command', () => podmanStartup('other:staff', { remoteUser: 'dev', overrideCommand: false }));
	run('run Podman with image user only', () => podmanStartup('2000:2100', {}));
	run('run Podman with root image user and remoteUser from metadata', () => podmanStartup('root', { remoteUser: 'vscode' }));
	run('run Podman without image USER', () => podmanStartup('', { remoteUser: 'dev' }));
	run('run Podman with explicit containerUser', () => podmanStartup('other', { remoteUser: 'dev', containerUser: 'root' }));
	run('run Podman with explicit --user', () => podmanStartup('other', { remoteUser: 'dev', runArgs: ['--user', 'app:staff'] }));
	run('run Podman with explicit --userns', () => podmanStartup('other', { remoteUser: 'dev', runArgs: ['--userns', 'keep-id'] }));
	run('run Podman with explicit --userns=host', () => podmanStartup('other', { remoteUser: 'dev', runArgs: ['--userns=host'] }));

	it('assumes no GPU when GPU detection fails', async () => {
		// WSLc only supports json and table formats.
		const { calls, cliHost } = createHost({ respond: (_cmd, args) => args[0] === 'info' ? { code: 1 } : undefined });
		assert.strictEqual(await checkDockerSupportForGPU(createParams(cliHost, { cliVariant: CLIVariant.Wslc, gpuAvailability: 'detect' })), false);
		assert.deepStrictEqual(calls, [['exec', 'docker', 'info', '-f', '{{.Runtimes.nvidia}}']]);
	});

	function dockerfileConfig(features?: Record<string, {}>): DevContainerFromDockerfileConfig {
		return {
			configFilePath: configFilePath(),
			build: {
				dockerfile: 'Dockerfile',
				context: '..',
				target: 'dev',
				args: { VARIANT: 'jammy', EMPTY: '' },
				cacheFrom: ['ghcr.io/example/cache:1', 'ghcr.io/example/cache:2'],
				options: ['--add-host=host.docker.internal:host-gateway', '--network', 'host'],
			},
			features,
		};
	}

	async function buildDockerfile(overrides: Partial<DockerResolverParameters>, config = dockerfileConfig(), imageNames?: string[]) {
		const { calls, cliHost } = createHost();
		const params = createParams(cliHost, overrides);
		await buildNamedImageAndExtend(params, substituted(config), {}, false, imageNames);
		return calls;
	}

	run('build Dockerfile', () => buildDockerfile({ additionalCacheFroms: ['ghcr.io/example/extra-cache'] }));
	run('build Dockerfile without cache', () => buildDockerfile({ buildNoCache: true }));
	run('build Dockerfile with TTY', () => buildDockerfile({ isTTY: true }, { configFilePath: configFilePath(), dockerFile: 'Dockerfile' }));
	run('build Dockerfile with BuildKit', () => buildDockerfile({ ...buildKit, additionalCacheFroms: ['ghcr.io/example/extra-cache'], buildxPlatform: 'linux/amd64,linux/arm64', buildxCacheTo: 'type=registry,ref=ghcr.io/example/cache:new' }, dockerfileConfig(), ['image-a', 'image-b']));
	run('build Dockerfile with BuildKit push', () => buildDockerfile({ ...buildKit, buildxPush: true, buildxCacheTo: 'type=inline' }));
	run('build Dockerfile with BuildKit output', () => buildDockerfile({ ...buildKit, buildxOutput: 'type=oci,dest=/tmp/image.tar', buildNoCache: true }));
	run('build Dockerfile with Feature', () => buildDockerfile({}, dockerfileConfig({ './local-feature': {} })));
	run('build Dockerfile with Feature and BuildKit', () => buildDockerfile(buildKit, dockerfileConfig({ './local-feature': {} })));
	run('build Dockerfile with Feature and BuildKit on Podman', () => buildDockerfile({ ...buildKit, cliVariant: CLIVariant.Podman }, dockerfileConfig({ './local-feature': {} })));
	run('build Dockerfile on WSLc', () => buildDockerfile({ cliVariant: CLIVariant.Wslc, additionalCacheFroms: ['ghcr.io/example/extra-cache'] }));

	function imageConfig(features?: Record<string, {}>): DevContainerFromImageConfig {
		return { configFilePath: configFilePath(), image: 'mcr.microsoft.com/devcontainers/base:ubuntu', features };
	}

	async function extend(overrides: Partial<DockerResolverParameters>, config: DevContainerFromImageConfig, canAddLabelsToContainer: boolean, imageNames?: string[]) {
		const { calls, cliHost } = createHost();
		const params = createParams(cliHost, overrides);
		await buildNamedImageAndExtend(params, substituted(config), {}, canAddLabelsToContainer, imageNames);
		return calls;
	}

	run('tag image', () => extend({}, imageConfig(), true, ['image-a', 'image-b']));
	run('tag image with TTY', () => extend({ isTTY: true }, imageConfig(), true, ['image-a']));
	run('extend image', () => extend({ additionalLabels: ['a=b'], buildNoCache: true }, imageConfig(), false));
	run('extend image with BuildKit', () => extend({ ...buildKit, additionalCacheFroms: ['ghcr.io/example/extra-cache'], buildxPlatform: 'linux/arm64', buildxCacheTo: 'type=local,dest=/tmp/cache' }, imageConfig(), false, ['image-a', 'image-b']));
	run('extend image with BuildKit push', () => extend({ ...buildKit, buildxPush: true, buildNoCache: true, isTTY: true }, imageConfig(), false));
	run('extend image with BuildKit output', () => extend({ ...buildKit, buildxOutput: 'type=docker' }, imageConfig(), false));
	run('extend image with Feature', () => extend({}, imageConfig({ './local-feature': {} }), true));
	run('extend image with Feature and BuildKit', () => extend(buildKit, imageConfig({ './local-feature': {} }), true));

	it('rejects --push with Podman', async () => {
		const podmanPush = { ...buildKit, cliVariant: CLIVariant.Podman, buildxPush: true };
		const description = `--push is not supported with Podman, push the image with 'podman push' instead.`;
		await assert.rejects(buildDockerfile(podmanPush), { description });
		await assert.rejects(extend(podmanPush, imageConfig(), false), { description });
	});

	async function updateUID(cliVariant: CLIVariant, imageName: string, isTTY: boolean) {
		const { calls, cliHost } = createHost();
		const params = createParams(cliHost, { cliVariant, isTTY });
		await updateRemoteUserUID(params, { remoteUser: 'vscode' } as MergedDevContainerConfig, imageName, async () => imageDetails, undefined);
		return calls;
	}

	run('update UID', () => updateUID(CLIVariant.Docker, 'vsc-project-image', false));
	run('update UID on Podman with TTY', () => updateUID(CLIVariant.Podman, 'vsc-project-image', true));

	async function checkUserOptions(config: DevContainerFromImageConfig, imageUser: string, expected: { keepId: boolean; updateUser?: string }, { cliVariant = CLIVariant.Podman, uid = 1000, dockerEnv = {} } = {}) {
		const { calls, cliHost } = createHost({
			respond: (_cmd, args) => {
				// Leave the container list empty to stop after 'run', before connecting to the container.
				if (args[0] === 'ps') {
					return { stdout: '' };
				}
				if (args[0] === 'inspect') {
					return { stdout: JSON.stringify([{ ...imageDetails, Config: { ...imageDetails.Config, User: imageUser } }]) };
				}
				return undefined;
			},
		});
		const params = createParams({ ...cliHost, getuid: async () => uid }, { cliVariant, dockerEnv });
		const workspaceConfig = { workspaceFolder: undefined, workspaceMount: undefined, additionalMountString: undefined };
		await assert.rejects(openDockerfileDevContainer(params, substituted({ ...imageConfig(), ...config }), workspaceConfig, [], {}), /Dev container not found/);
		const run = calls.find(call => call[2] === 'run');
		const build = calls.find(call => call[2] === 'build');
		const message = JSON.stringify({ imageUser, ...config });
		assert.ok(run, message);
		assert.strictEqual(run.includes('--userns=keep-id'), expected.keepId, message);
		assert.deepStrictEqual(build?.filter(arg => arg.startsWith('REMOTE_USER=')), expected.updateUser ? [`REMOTE_USER=${expected.updateUser}`] : undefined, message);
		if (config.containerUser) {
			assert.ok(sends(run, `run -u ${config.containerUser}`), message);
		}
	}

	it('uses the same user for Podman keep-id and UID updates', async () => {
		await checkUserOptions({}, '', { keepId: false });
		await checkUserOptions({}, 'dev', { keepId: true, updateUser: 'dev' });
		await checkUserOptions({ containerUser: 'node' }, 'root', { keepId: true, updateUser: 'node' });
		await checkUserOptions({ containerUser: 'root' }, 'dev', { keepId: false });
		await checkUserOptions({ containerUser: 'dev', runArgs: ['-udev', '-u', 'root:users'] }, 'dev', { keepId: false });
		await checkUserOptions({ remoteUser: 'dev', runArgs: ['--user=root'] }, 'root', { keepId: true, updateUser: 'dev' });
		for (const remoteUser of ['root', '0', 'root:root', '0:0', '00:00', '+0', '-0']) {
			await checkUserOptions({ remoteUser, containerUser: 'dev' }, 'dev', { keepId: false });
		}
		await checkUserOptions({ containerUser: '0:users' }, 'dev', { keepId: false });
		await checkUserOptions({}, '0:0', { keepId: false });
		await checkUserOptions({ containerUser: '1000:0' }, 'root', { keepId: true });
		await checkUserOptions({ containerUser: 'dev:users' }, 'root', { keepId: true, updateUser: 'dev' });
		await checkUserOptions({ remoteUser: 'other:other' }, 'root', { keepId: true, updateUser: 'other' });
		await checkUserOptions({ runArgs: ['--label', '-udev'] }, 'root', { keepId: false });
		await checkUserOptions({ runArgs: ['--cidfile', '-udev'] }, 'root', { keepId: false });
		await checkUserOptions({ remoteUser: 'dev', runArgs: ['--cidfile', '--userns=host'] }, 'root', { keepId: true, updateUser: 'dev' });
	});

	it('uses the last user in Podman runArgs, including attached short options', async () => {
		for (const args of [['-udev'], ['-u', 'dev'], ['-u=dev'], ['--user', 'dev'], ['--user=dev'], ['-iudev'], ['-iu', 'dev']]) {
			await checkUserOptions({ containerUser: 'root', runArgs: ['--user=root', ...args] }, 'root', { keepId: true, updateUser: 'dev' });
		}
		await checkUserOptions({ runArgs: ['-udev'] }, 'root', { keepId: false }, { cliVariant: CLIVariant.Docker });
	});

	it('skips Podman UID updates when the caller is root', async () => {
		await checkUserOptions({ remoteUser: 'dev:other' }, 'root', { keepId: true }, { uid: 0 });
		await checkUserOptions({ containerUser: 'dev:dev', updateRemoteUserUID: true }, 'root', { keepId: true }, { uid: 0 });
		await checkUserOptions({}, 'dev', { keepId: true }, { uid: 0 });
	});

	it('preserves accounts in custom Podman mappings unless a UID update is requested', async () => {
		const mapped = 'keep-id:uid=1000,gid=1000';
		const host = { uid: 1005 };
		for (const runArgs of [['-udev', `--userns=${mapped}`], ['-u', 'dev', '--uidmap=1000:0:1'], ['-udev', '--pod', 'app']]) {
			await checkUserOptions({ runArgs }, 'root', { keepId: false }, host);
			await checkUserOptions({ runArgs, updateRemoteUserUID: true }, 'root', { keepId: false, updateUser: 'dev' }, host);
		}
		const env = { ...host, dockerEnv: { PODMAN_USERNS: mapped } };
		await checkUserOptions({ remoteUser: 'dev:dev' }, 'root', { keepId: false }, env);
		for (const userns of ['keep-id', 'keep-id:size=8192']) {
			await checkUserOptions({ runArgs: ['--userns', userns] }, 'dev', { keepId: false, updateUser: 'dev' }, env);
		}
		await checkUserOptions({ runArgs: ['--userns=container:app'] }, 'dev', { keepId: false, updateUser: 'dev' }, { cliVariant: CLIVariant.Docker });
	});

	run('pull image', async () => {
		const { calls, cliHost } = createHost({
			respond: (_cmd, args) => args[0] === 'inspect' && !calls.some(call => call[2] === 'pull') ? { code: 1 } : undefined,
		});
		// The image name can't be parsed, so the registry is not contacted before pulling.
		await inspectDockerImage(createParams(cliHost), 'Not A Valid Image', true);
		return calls;
	});

	run('start existing container', async () => {
		const labels = ['devcontainer.local_folder=/home/user/project'];
		const { calls, cliHost } = createHost({
			labels,
			containerStatus: 'exited',
			respond: (_cmd, args) => args[0] === 'exec' ? { code: 1 } : undefined,
		});
		const params = createParams(cliHost);
		const config = imageConfig();
		await assert.rejects(openDockerfileDevContainer(params, substituted(config), { workspaceFolder: '/workspaces/project', workspaceMount: undefined, additionalMountString: undefined }, labels, {}));
		return calls;
	});

	run('stop container with disallowed Feature', async () => {
		const labels = ['devcontainer.local_folder=/home/user/project'];
		const { calls, cliHost } = createHost({ labels });
		const params = toCLIParams(createParams(cliHost));
		await assert.rejects(ensureNoDisallowedFeatures(params, imageConfig({ 'ghcr.io/example/disallowed:1': {} }), {}, labels));
		return calls;
	});

	it('sends each conditional command, option and value in some scenario', () => {
		const featuresTestOnly = (Object.keys(conditions) as (keyof DockerConditions)[]).filter(key => 'featuresTest' in conditions[key]);
		assert.deepStrictEqual(Object.keys(conditions).filter(key => !sent.has(key as keyof DockerConditions)), featuresTestOnly);
	});
});
