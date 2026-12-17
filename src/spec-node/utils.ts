/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as path from 'path';
import * as crypto from 'crypto';
import * as os from 'os';
import type { Options } from 'yargs';

import { ContainerError, toErrorText } from '../spec-common/errors';
import { CLIHost, runCommandNoPty, runCommand, getLocalUsername, PlatformInfo } from '../spec-common/commonUtils';
import { Log, LogLevel, makeLog, nullLog } from '../spec-utils/log';
import { delay } from '../spec-common/async';

import { CommonDevContainerConfig, ContainerProperties, getContainerProperties, LifecycleCommand, ResolverParameters } from '../spec-common/injectHeadless';
import { Workspace } from '../spec-utils/workspaces';
import { URI } from 'vscode-uri';
import { ShellServer } from '../spec-common/shellServer';
import { inspectContainer, inspectContainers, inspectImage, getEvents, listContainers, ContainerDetails, DockerCLIParameters, dockerExecFunction, dockerPtyCLI, dockerPtyExecFunction, toDockerImageName, DockerComposeCLI, ImageDetails, dockerCLI, removeContainer, CLIVariant } from '../spec-shutdown/dockerUtils';
import { DockerEvent } from '../spec-shutdown/dockerCLITypes';
import { getRemoteWorkspaceFolder } from './dockerCompose';
import { findGitRootFolder } from '../spec-common/git';
import { substitute } from '../spec-common/variableSubstitution';
import { parentURI, uriToFsPath } from '../spec-configuration/configurationCommonUtils';
import { DevContainerConfig, DevContainerFromDockerfileConfig, getConfigFilePath, getDockerfilePath } from '../spec-configuration/configuration';
import { StringDecoder } from 'string_decoder';
import { Event } from '../spec-utils/event';
import { Mount, parseMount } from '../spec-configuration/containerFeaturesConfiguration';
import { PackageConfiguration } from '../spec-utils/product';
import { ImageMetadataEntry, MergedDevContainerConfig } from './imageMetadata';
import { getImageIndexEntryForPlatform, getManifest, getRef } from '../spec-configuration/containerCollectionsOCI';
import { createOCIAuthDiagnostics, OCIAuthDiagnostics } from '../spec-common/ociAuth';
import { requestEnsureAuthenticated } from '../spec-configuration/httpOCIRegistry';
import { configFileLabel, findDevContainer, hostFolderLabel } from './singleContainer';
export { getConfigFilePath, getDockerfilePath, isDockerFileConfig } from '../spec-configuration/configuration';
export { uriToFsPath, parentURI } from '../spec-configuration/configurationCommonUtils';


export const dockerArgOption = {
	type: 'string',
	nargs: 1,
	coerce: (arg: string | string[]) => Array.isArray(arg) ? arg : [arg],
	description: 'Global argument for the Docker CLI, inserted before the subcommand of every Docker CLI invocation (including the Docker Compose plugin, but not a separate --docker-compose-path executable). Repeat --docker-arg=VALUE for each argument.',
} satisfies Options;

export type BindMountConsistency = 'consistent' | 'cached' | 'delegated' | undefined;

export type GPUAvailability = 'all' | 'detect' | 'none';

// Generic retry function
export async function retry<T>(fn: () => Promise<T>, options: { retryIntervalMilliseconds: number; maxRetries: number; output: Log }): Promise<T> {
	const { retryIntervalMilliseconds, maxRetries, output } = options;
	let lastError: Error | undefined;
	for (let i = 0; i < maxRetries; i++) {
		try {
			return await fn();
		} catch (err) {
			lastError = err;
			output.write(
			  `Retrying (Attempt ${i}) with error 
			  '${toErrorText(String(err && (err.stack || err.message) || err))}'`,
			  LogLevel.Warning
			);
			await new Promise(resolve => setTimeout(resolve, retryIntervalMilliseconds));
		}
	}
	throw lastError;
}

export async function uriToWSLFsPath(uri: URI, cliHost: CLIHost): Promise<string> {
	if (uri.scheme === 'file' && cliHost.type === 'wsl') {
		// convert local path (e.g. repository-container Dockerfile) to WSL path
		const { stdout } = await runCommandNoPty({
			exec: cliHost.exec,
			cmd: 'wslpath',
			args: ['-u', uri.fsPath],
			output: nullLog,
		});
		const cliHostPath = stdout.toString().trim();
		return cliHostPath;
	}
	return uriToFsPath(uri, cliHost.platform);
}

export async function logUMask(params: DockerResolverParameters): Promise<string | undefined> {
	// process.umask() is deprecated: https://nodejs.org/api/process.html#processumask
	const { common } = params;
	const { cliHost, output } = common;
	if (cliHost.platform === 'win32') {
		return undefined;
	}
	try {
		const { stdout } = await runCommandNoPty({
			exec: cliHost.exec,
			cmd: 'umask',
			cwd: cliHost.cwd,
			env: cliHost.env,
			output,
			print: true,
		});
		return stdout.toString().trim();
	} catch {
		return undefined;
	}
}

export function isBuildxCacheToInline(buildxCacheTo: string | undefined): boolean {
	if (!buildxCacheTo) {
		return false;
	}
	return /type\s*=\s*inline/i.test(buildxCacheTo);
}

export type ParsedAuthority = DevContainerAuthority;

export type UpdateRemoteUserUIDDefault = 'never' | 'on' | 'off';

export interface DockerResolverParameters {
	common: ResolverParameters;
	parsedAuthority: ParsedAuthority | undefined;
	dockerCLI: string;
	dockerArgs?: string[];
	cliVariant: CLIVariant;
	dockerComposeCLI: () => Promise<DockerComposeCLI>;
	dockerEnv: NodeJS.ProcessEnv;
	workspaceMountConsistencyDefault: BindMountConsistency;
	gpuAvailability: GPUAvailability;
	mountWorkspaceGitRoot: boolean;
	mountGitWorktreeCommonDir: boolean;
	updateRemoteUserUIDOnMacOS: boolean;
	cacheMount: 'volume' | 'bind' | 'none';
	removeOnStartup?: boolean | string;
	buildNoCache?: boolean;
	expectExistingContainer?: boolean;
	userRepositoryConfigurationPaths: string[];
	additionalMounts: Mount[];
	updateRemoteUserUIDDefault: UpdateRemoteUserUIDDefault;
	additionalCacheFroms: string[];
	buildKitVersion: { versionString: string; versionMatch?: string } | undefined;
	dockerEngineVersion: { versionString: string; versionMatch?: string } | undefined;
	isTTY: boolean;
	noLockfile?: boolean;
	frozenLockfile?: boolean;
	buildxPlatform: string | undefined;
	buildxPush: boolean;
	additionalLabels: string[];
	buildxOutput: string | undefined;
	buildxCacheTo: string | undefined;
	buildPlatformInfo: PlatformInfo;
	targetPlatformInfo: PlatformInfo;
}

export interface ResolverResult {
	params: ResolverParameters;
	properties: ContainerProperties;
	config: CommonDevContainerConfig;
	mergedConfig: MergedDevContainerConfig;
	resolvedAuthority: { extensionHostEnv?: { [key: string]: string | null } };
	tunnelInformation: { environmentTunnels?: { remoteAddress: { port: number; host: string }; localAddress: string }[] };
	isTrusted?: boolean;
	dockerParams: DockerResolverParameters;
	dockerContainerId: string;
	composeProjectName?: string;
}

export interface SubstitutedConfig<T extends DevContainerConfig | ImageMetadataEntry[]> {
	config: T;
	raw: T;
	substitute: SubstituteConfig;
}

export type SubstituteConfig = <U extends DevContainerConfig | ImageMetadataEntry>(value: U) => U;

export function addSubstitution<T extends DevContainerConfig | ImageMetadataEntry[]>(config: SubstitutedConfig<T>, substitute: SubstituteConfig): SubstitutedConfig<T> {
	const substitute0 = config.substitute;
	const subsConfig = config.config;
	return {
		config: (Array.isArray(subsConfig) ? subsConfig.map(substitute) : substitute(subsConfig)) as T,
		raw: config.raw,
		substitute: value => substitute(substitute0(value)),
	};
}

export async function startEventSeen(params: DockerResolverParameters, labels: Record<string, string>, canceled: Promise<void>, output: Log, trace: boolean) {
	if (params.cliVariant === CLIVariant.Wslc) {
		return startEventSeenPolling(params, labels, canceled, output, trace);
	}
	const eventsProcess = await getEvents(params, params.cliVariant, { event: ['start'] });
	return {
		started: new Promise<void>((resolve, reject) => {
			canceled.catch(err => {
				eventsProcess.terminate();
				reject(err);
			});
			const decoder = new StringDecoder('utf8');
			let startPart = '';
			eventsProcess.stdout.on('data', async chunk => {
				if (chunk) {
					const part = decoder.write(chunk);
					if (trace) {
						output.write(`Log: startEventSeen#data ${part.trim().replace(/\r?\n/g, '\r\n')}\r\n`);
					}
					const lines = (startPart + part).split('\n');
					startPart = lines.pop()!;
					for (const line of lines) {
						if (line.trim()) {
							try {
								const info: DockerEvent = JSON.parse(line);
								// Docker uses 'status', Podman 'Status'. Docker v29.0.0 onwards use 'Action' as 'status' is deprecated. 
								if ((info.status || info.Status || info.Action) === 'start' && await hasLabels(params, info, labels)) {
									eventsProcess.terminate();
									resolve();
								}
							} catch (e) {
								// Ignore invalid JSON.
								console.error(e);
								console.error(line);
							}
						}
					}
				}
			});
		})
	};
}

// Polling-based fallback for runtimes that don't support `events` (e.g., wslc).
function startEventSeenPolling(params: DockerResolverParameters, labels: Record<string, string>, canceled: Promise<void>, output: Log, trace: boolean) {
	let stopped = false;
	canceled.catch(() => { stopped = true; });
	const labelFilters = Object.entries(labels).map(([k, v]) => `${k}=${v}`);
	return {
		started: new Promise<void>((resolve, reject) => {
			canceled.catch(reject);
			const poll = async () => {
				while (!stopped) {
					try {
						const containers = await listContainers(params, false, labelFilters);
						if (trace) {
							output.write(`Log: startEventSeenPolling found ${containers.length} container(s)\r\n`);
						}
						if (containers.length > 0) {
							resolve();
							return;
						}
					} catch (e) {
						// Ignore transient errors during polling.
					}
					await delay(500);
				}
			};
			poll();
		})
	};
}

async function hasLabels(params: DockerResolverParameters, info: DockerEvent, expectedLabels: Record<string, string>) {
	const actualLabels = info.Actor?.Attributes
		// Docker uses 'id', Podman 'ID'.
		|| (await inspectContainer(params, (info.id || info.ID)!)).Config.Labels
		|| {};
	return Object.keys(expectedLabels)
		.every(name => actualLabels[name] === expectedLabels[name]);
}

export async function checkDockerSupportForGPU(params: DockerResolverParameters): Promise<boolean> {
	if (params.gpuAvailability === 'all') {
		return true;
	}
	if (params.gpuAvailability === 'none') {
		return false;
	}
	try {
		const result = await dockerCLI(params, { command: 'info', options: [['-f', '{{.Runtimes.nvidia}}']] });
		return result.stdout.includes('nvidia-container-runtime');
	} catch (err) {
		// Not every Docker-compatible CLI supports this template (e.g. WSLc, Podman).
		params.common.output.write(`Could not detect GPU support: ${err?.message || err}. Use '--gpu-availability all' to enable GPU support.`, LogLevel.Warning);
		return false;
	}
}

export function isBuildKitImagePolicyError(err: any): boolean {
	const imagePolicyErrorString = 'could not resolve image due to policy'; // Seen in Buildkit 0.11.0
	const sourceDeniedString = 'source denied by policy'; // Seen in Buildkit 0.12.0

	const errCmdOutput = err?.cmdOutput;
	const errStderr = err?.stderr;

	return (errCmdOutput && typeof errCmdOutput === 'string' && (errCmdOutput.includes(imagePolicyErrorString) || errCmdOutput.includes(sourceDeniedString)))
		|| (errStderr && typeof errStderr === 'string' && (errStderr.includes(imagePolicyErrorString) || errStderr.includes(sourceDeniedString)));
}

export async function inspectDockerImage(params: DockerResolverParameters | DockerCLIParameters, imageName: string, pullImageOnError: boolean) {
	try {
		return await inspectImage(params, imageName);
	} catch (inspectErr) {
		const output = 'cliHost' in params ? params.output : params.common.output;
		if (!pullImageOnError) {
			logErrorStdoutStderr(inspectErr, output);
			throw inspectErr;
		}
		try {
			const allowedCrossOriginAuthHosts = 'cliHost' in params ? params.allowedCrossOriginAuthHosts : params.common.allowedCrossOriginAuthHosts;
			const ociAuthHardening = 'cliHost' in params ? params.ociAuthHardening : params.common.ociAuthHardening;
			const ociAuthDiagnostics = 'cliHost' in params ? params.ociAuthDiagnostics : params.common.ociAuthDiagnostics;
			return await inspectImageInRegistry(output, params.targetPlatformInfo, imageName, allowedCrossOriginAuthHosts, ociAuthHardening, ociAuthDiagnostics);
		} catch (inspectErr2) {
			output.write(`Error fetching image details: ${inspectErr2?.message}`, LogLevel.Info);
		}
		try {
			await retry(async () => dockerPtyCLI(params, { command: 'pull', image: imageName }), { maxRetries: 5, retryIntervalMilliseconds: 1000, output });
		} catch (pullErr) {
			logErrorStdoutStderr(inspectErr, output);
			logErrorStdoutStderr(pullErr, output);
			throw pullErr;
		}
		try {
			return await inspectImage(params, imageName);
		} catch (inspectErr3) {
			logErrorStdoutStderr(inspectErr3, output);
			throw inspectErr3;
		}
	}
}

function logErrorStdoutStderr(err: any, output: Log) {
	if (err?.message) {
		output.write(err.message, LogLevel.Error);
	}
	if (err?.stdout) {
		output.write(err.stdout.toString(), LogLevel.Error);
	}
	if (err?.stderr) {
		output.write(toErrorText(err.stderr.toString()), LogLevel.Error);
	}
}

export async function inspectImageInRegistry(output: Log, platformInfo: PlatformInfo, name: string, allowedCrossOriginAuthHosts?: string[], ociAuthHardening?: boolean, ociAuthDiagnostics: OCIAuthDiagnostics = createOCIAuthDiagnostics()): Promise<ImageDetails & { Id: string }> {
	const resourceAndVersion = qualifyImageName(name);
	const params = { output, env: process.env, allowedCrossOriginAuthHosts, ociAuthHardening, ociAuthDiagnostics, ociAuthLookupKind: 'image' as 'image' };
	const ref = getRef(output, resourceAndVersion);
	if (!ref) {
		throw new Error(`Could not parse image name '${name}'`);
	}

	const registryServer = ref.registry === 'docker.io' ? 'registry-1.docker.io' : ref.registry;
	const registryOrigin = `${ref.scheme}://${registryServer}`;
	const manifestUrl = `${registryOrigin}/v2/${ref.path}/manifests/${ref.version}`;
	output.write(`manifest url: ${manifestUrl}`, LogLevel.Trace);

	let targetDigest: string | undefined = undefined;
	const manifest = await getManifest(params, manifestUrl, ref, 'application/vnd.docker.distribution.manifest.v2+json');
	if (manifest?.manifestObj.config) { // Checking for config because the above mime type sometimes returns an image index.
		targetDigest = manifest.manifestObj.config.digest;
	} else {
		// If we couldn't fetch the manifest, perhaps the registry supports querying for the 'Image Index'
		// Spec: https://github.com/opencontainers/image-spec/blob/main/image-index.md
		const imageIndexEntry = await getImageIndexEntryForPlatform(params, manifestUrl, ref, platformInfo);
		if (imageIndexEntry) {
			const manifestUrl = `${registryOrigin}/v2/${ref.path}/manifests/${imageIndexEntry.digest}`;
			const a = await getManifest(params, manifestUrl, ref);
			if (a) {
				targetDigest = a.manifestObj.config.digest;
			}
		}
	}

	if (!targetDigest) {
		throw new Error(`No manifest found for ${resourceAndVersion}.`);
	}

	const blobUrl = `${registryOrigin}/v2/${ref.path}/blobs/${targetDigest}`;
	output.write(`blob url: ${blobUrl}`, LogLevel.Trace);

	const httpOptions = {
		type: 'GET',
		url: blobUrl,
		headers: {}
	};

	const res = await requestEnsureAuthenticated(params, httpOptions, ref);
	if (!res) {
		throw new Error(`Failed to fetch blob for ${resourceAndVersion}.`);
	}
	const blob = res.resBody.toString();
	const obj = JSON.parse(blob);
	return {
		Id: targetDigest,
		Config: obj.config,
		Os: platformInfo.os,
		Variant: platformInfo.variant,
		Architecture: platformInfo.arch,
	};
}

export function qualifyImageName(name: string) {
	const segments = name.split('/');
	if (segments.length === 1) {
		return `docker.io/library/${name}`;
	} else if (segments.length === 2) {
		if (name.startsWith('docker.io/')) {
			return `docker.io/library/${segments[1]}`;
		} else {
			return `docker.io/${name}`;
		}
	} else {
		return name;
	}
}

export interface DevContainerAuthority {
	hostPath: string; // local path of the folder or workspace file
}

export function isDevContainerAuthority(authority: ParsedAuthority): authority is DevContainerAuthority {
	return (authority as DevContainerAuthority).hostPath !== undefined;
}

export async function getHostMountFolder(cliHost: CLIHost, folderPath: string, mountWorkspaceGitRoot: boolean, output: Log): Promise<string> {
	return mountWorkspaceGitRoot && await findGitRootFolder(cliHost, folderPath, output) || folderPath;
}

export interface WorkspaceConfiguration {
	workspaceMount: string | undefined;
	workspaceFolder: string | undefined;
	additionalMountString: string | undefined;
}

export async function getWorkspaceConfiguration(cliHost: CLIHost, workspace: Workspace | undefined, config: DevContainerConfig, mountWorkspaceGitRoot: boolean, mountGitWorktreeCommonDir: boolean, output: Log, consistency?: BindMountConsistency): Promise<WorkspaceConfiguration> {
	if ('dockerComposeFile' in config) {
		return {
			workspaceFolder: getRemoteWorkspaceFolder(config),
			workspaceMount: undefined,
			additionalMountString: undefined,
		};
	}
	let { workspaceFolder, workspaceMount } = config;
	let additionalMountString: string | undefined;
	if (workspace && (!workspaceFolder || !('workspaceMount' in config) || (mountWorkspaceGitRoot && mountGitWorktreeCommonDir))) {
		const hostMountFolder = await getHostMountFolder(cliHost, workspace.rootFolderPath, mountWorkspaceGitRoot, output);

		// Check if .git is a file (worktree) with a relative gitdir path
		let containerMountFolder = path.posix.join('/workspaces', cliHost.path.basename(hostMountFolder));
		if (mountWorkspaceGitRoot && mountGitWorktreeCommonDir) {
			const dotGitPath = cliHost.path.join(hostMountFolder, '.git');
			if (await cliHost.isFile(dotGitPath)) {
				const dotGitContent = (await cliHost.readFile(dotGitPath)).toString();
				const match = /^gitdir:\s*(.+)$/m.exec(dotGitContent);
				if (match) {
					const gitdir = match[1];
					// Only handle if gitdir is a relative path
					if (!cliHost.path.isAbsolute(gitdir)) {
						// gitdir points to .git/worktrees/<name>/, common dir is .git/ (two levels up)
						const gitCommonDir = cliHost.path.resolve(hostMountFolder, gitdir, '..', '..');
						// Collect path segments from hostMountFolder up to the parent of gitCommonDir
						const segments: string[] = [];
						for (let current = hostMountFolder; !gitCommonDir.startsWith(current + cliHost.path.sep) && current !== cliHost.path.dirname(current); current = cliHost.path.dirname(current)) {
							segments.unshift(cliHost.path.basename(current));
						}
						containerMountFolder = path.posix.join('/workspaces', ...segments);
						// A custom workspaceMount defines where the worktree is mounted in the container; resolve the
						// common dir relative to that (substituted) target so the relative gitdir resolves correctly.
						// additionalMountString is not part of the later substitution pass, so substitute here.
						// Otherwise fall back to the computed containerMountFolder.
						const customMountTarget = 'workspaceMount' in config && config.workspaceMount ?
							substitute({ platform: cliHost.platform, localWorkspaceFolder: workspace.rootFolderPath, env: cliHost.env }, parseMount(config.workspaceMount)).target :
							undefined;
						const worktreeContainerFolder = customMountTarget || containerMountFolder;
						// Calculate where the common dir should be mounted in the container
						const containerGitdir = cliHost.platform === 'win32' ? gitdir.replace(/\\/g, '/') : gitdir;
						const containerGitCommonDir = path.posix.resolve(worktreeContainerFolder, containerGitdir, '..', '..');
						const cons = cliHost.platform !== 'linux' ? `,consistency=${consistency || 'consistent'}` : '';
						const srcQuote = gitCommonDir.indexOf(',') !== -1 ? '"' : '';
						const tgtQuote = containerGitCommonDir.indexOf(',') !== -1 ? '"' : '';
						additionalMountString = `type=bind,${srcQuote}source=${gitCommonDir}${srcQuote},${tgtQuote}target=${containerGitCommonDir}${tgtQuote}${cons}`;
					}
				}
			}
		}

		if (!workspaceFolder) {
			const rel = cliHost.path.relative(hostMountFolder, workspace.rootFolderPath);
			workspaceFolder = path.posix.join(containerMountFolder, cliHost.platform === 'win32' ? rel.replace(/\\/g, '/') : rel);
		}
		if (!('workspaceMount' in config)) {
			const cons = cliHost.platform !== 'linux' ? `,consistency=${consistency || 'consistent'}` : ''; // Podman does not tolerate consistency=
			const srcQuote = hostMountFolder.indexOf(',') !== -1 ? '"' : '';
			const tgtQuote = containerMountFolder.indexOf(',') !== -1 ? '"' : '';
			workspaceMount = `type=bind,${srcQuote}source=${hostMountFolder}${srcQuote},${tgtQuote}target=${containerMountFolder}${tgtQuote}${cons}`;
		}
	}
	return {
		workspaceFolder,
		workspaceMount,
		additionalMountString,
	};
}

export function getTunnelInformation(container: ContainerDetails) /*: vscode.TunnelInformation */ {
	return {
		environmentTunnels: container.Ports.filter(staticPort => !!staticPort.PublicPort)
			.map((port) => {
				return {
					remoteAddress: {
						port: port.PrivatePort,
						host: port.IP
					},
					localAddress: port.IP + ':' + port.PublicPort
				};
			})
	};
}

export function getDockerContextPath(cliHost: { platform: NodeJS.Platform }, config: DevContainerFromDockerfileConfig) {
	const context = 'dockerFile' in config ? config.context : config.build.context;
	if (context) {
		return getConfigFilePath(cliHost, config, context);
	}
	return parentURI(getDockerfilePath(cliHost, config));
}

export async function createContainerProperties(params: DockerResolverParameters, containerId: string, remoteWorkspaceFolder: string | undefined, remoteUser: string | undefined, rootShellServer?: ShellServer) {
	const { common } = params;
	const inspecting = 'Inspecting container';
	const start = common.output.start(inspecting);
	const containerInfo = await inspectContainer(params, containerId);
	common.output.stop(inspecting, start);
	const containerUser = remoteUser || containerInfo.Config.User || 'root';
	const [, user, , group] = /([^:]*)(:(.*))?/.exec(containerUser) as (string | undefined)[];
	const containerEnv = envListToObj(containerInfo.Config.Env);
	const remoteExec = dockerExecFunction(params, containerId, containerUser);
	const remotePtyExec = await dockerPtyExecFunction(params, containerId, containerUser, common.loadNativeModule, common.allowInheritTTY);
	const remoteExecAsRoot = dockerExecFunction(params, containerId, 'root');
	return getContainerProperties({
		params: common,
		createdAt: containerInfo.Created,
		startedAt: containerInfo.State.StartedAt,
		remoteWorkspaceFolder,
		containerUser: user === '0' ? 'root' : user,
		containerGroup: group,
		containerEnv,
		remoteExec,
		remotePtyExec,
		remoteExecAsRoot,
		rootShellServer,
	});
}

export function envListToObj(list: readonly string[] | null | undefined) {
	// Handle Env is null (https://github.com/microsoft/vscode-remote-release/issues/2058).
	return (list || []).reduce((obj, pair) => {
		const i = pair.indexOf('=');
		if (i !== -1) {
			obj[pair.substring(0, i)] = pair.substring(i + 1);
		}
		return obj;
	}, {} as Record<string, string>);
}

export async function runInitializeCommand(params: DockerResolverParameters, userCommand: LifecycleCommand | undefined, onDidInput?: Event<string>) {
	if (!userCommand) {
		return;
	}

	let hasCommand = false;
	if (typeof userCommand === 'string') {
		hasCommand = userCommand.trim().length > 0;
	} else if (Array.isArray(userCommand)) {
		hasCommand = userCommand.length > 0;
	} else if (typeof userCommand === 'object') {
		hasCommand = Object.keys(userCommand).length > 0;
	}

	if (!hasCommand) {
		return;
	}

	const { common, dockerEnv } = params;
	const { cliHost, output } = common;
	const hookName = 'initializeCommand';
	const isWindows = cliHost.platform === 'win32';
	const shell = isWindows ? [cliHost.env.ComSpec || 'cmd.exe', '/c'] : ['/bin/sh', '-c'];

	const infoOutput = makeLog(output, LogLevel.Info);

	try {
		// Runs a command.
		// Useful for the object syntax, where >1 command can be specified to run in parallel.
		async function runSingleCommand(command: string | string[], name?: string) {
			const updatedCommand = isWindows && Array.isArray(command) && command.length ?
				[(command[0] || '').replace(/\//g, '\\'), ...command.slice(1)] :
				command;
			const args = typeof updatedCommand === 'string' ? [...shell, updatedCommand] : updatedCommand;
			if (!args.length) {
				return;
			}

			// 'name' is set when parallel execution syntax is used.
			if (name) {
				infoOutput.raw(`\x1b[1mRunning '${name}' from ${hookName}...\x1b[0m\r\n\r\n`);
			} else {
				infoOutput.raw(`\x1b[1mRunning the ${hookName} from devcontainer.json...\x1b[0m\r\n\r\n`);
			}

			// If we have a command name then the command is running in parallel and
			// we need to hold output until the command is done so that the output
			// doesn't get interleaved with the output of other commands.
			const print = name ? 'end' : 'continuous';

		await runCommand({
			ptyExec: cliHost.ptyExec,
			cmd: args[0],
			args: args.slice(1),
			env: dockerEnv,
			output: infoOutput,
			onDidInput,
			print,
		});
		infoOutput.raw('\r\n');
		}

		let commands;
		if (typeof userCommand === 'string' || Array.isArray(userCommand)) {
			commands = [runSingleCommand(userCommand)];
		} else {
			commands = Object.keys(userCommand).map(name => {
				const command = userCommand[name];
				return runSingleCommand(command, name);
			});
		}
		await Promise.all(commands);

	} catch (err) {
		if (err && (err.code === 130 || err.signal === 2)) { // SIGINT seen on darwin as code === 130, would also make sense as signal === 2.
			infoOutput.raw(`\r\n\x1b[1m${hookName} interrupted.\x1b[0m\r\n\r\n`);
		} else {
			throw new ContainerError({
				description: `The ${hookName} in the devcontainer.json failed.`,
				originalError: err,
			});
		}
	}

}

export function getFolderImageName(params: ResolverParameters | DockerCLIParameters) {
	const { cwd } = 'cwd' in params ? params : params.cliHost;
	const folderHash = getFolderHash(cwd);
	const baseName = path.basename(cwd);
	return toDockerImageName(`vsc-${baseName}-${folderHash}`);
}

export function getFolderHash(fsPath: string): string {
	return crypto.createHash('sha256').update(fsPath).digest('hex');
}

export async function createFeaturesTempFolder(params: { cliHost: CLIHost; package: PackageConfiguration }): Promise<string> {
	const { cliHost } = params;
	const { version } = params.package;
	// Create temp folder
	const tmpFolder: string = cliHost.path.join(await getCacheFolder(cliHost), 'container-features', `${version}-${Date.now()}`);
	await cliHost.mkdirp(tmpFolder);
	return tmpFolder;
}

export async function getCacheFolder(cliHost: CLIHost): Promise<string> {
	return cliHost.path.join(await cliHost.tmpdir(), cliHost.platform === 'linux' ? `devcontainercli-${await cliHost.getUsername()}` : 'devcontainercli');
}

export async function getLocalCacheFolder() {
	return path.join(os.tmpdir(), process.platform === 'linux' ? `devcontainercli-${await getLocalUsername()}` : 'devcontainercli');
}

export function getEmptyContextFolder(common: ResolverParameters) {
	return common.cliHost.path.join(common.persistedFolder, 'empty-folder');
}

export function normalizeDevContainerLabelPath(platform: NodeJS.Platform, value: string): string {
	if (platform !== 'win32') {
		return value;
	}

	// Normalize separators and dot segments, then explicitly lowercase the drive
	// letter because devcontainer.local_folder / devcontainer.config_file labels
	// should compare case-insensitively on Windows.
	const normalized = path.win32.normalize(value);
	if (normalized.length >= 2 && normalized[1] === ':') {
		return normalized[0].toLowerCase() + normalized.slice(1);
	}

	return normalized;
}

async function findDevContainerByNormalizedLabels(params: DockerResolverParameters | DockerCLIParameters, normalizedWorkspaceFolder: string, normalizedConfigFile: string) {
	if (process.platform !== 'win32') {
		return undefined;
	}

	const ids = await listContainers(params, true, [hostFolderLabel]);
	if (!ids.length) {
		return undefined;
	}

	const details = await inspectContainers(params, ids);
	return details
		.filter(container => container.State.Status !== 'removing')
		.find(container => {
			const labels = container.Config.Labels || {};
			const containerWorkspaceFolder = labels[hostFolderLabel];
			const normalizedContainerWorkspaceFolder = containerWorkspaceFolder && normalizeDevContainerLabelPath('win32', containerWorkspaceFolder);
			if (!normalizedContainerWorkspaceFolder || normalizedContainerWorkspaceFolder !== normalizedWorkspaceFolder) {
				return false;
			}

			const containerConfigFile = labels[configFileLabel];
			const normalizedContainerConfigFile = containerConfigFile && normalizeDevContainerLabelPath('win32', containerConfigFile);
			return !!normalizedContainerConfigFile
				&& normalizedContainerConfigFile === normalizedConfigFile;
		});
}

async function findLegacyDevContainerByNormalizedWorkspaceFolder(params: DockerResolverParameters | DockerCLIParameters, normalizedWorkspaceFolder: string) {
	if (process.platform !== 'win32') {
		return undefined;
	}

	const ids = await listContainers(params, true, [hostFolderLabel]);
	if (!ids.length) {
		return undefined;
	}

	const details = await inspectContainers(params, ids);
	return details
		.filter(container => container.State.Status !== 'removing')
		.find(container => {
			const labels = container.Config.Labels || {};
			const containerWorkspaceFolder = labels[hostFolderLabel];
			const normalizedContainerWorkspaceFolder = containerWorkspaceFolder && normalizeDevContainerLabelPath('win32', containerWorkspaceFolder);
			return normalizedContainerWorkspaceFolder === normalizedWorkspaceFolder;
		});
}

export async function findContainerAndIdLabels(params: DockerResolverParameters | DockerCLIParameters, containerId: string | undefined, providedIdLabels: string[] | undefined, workspaceFolder: string | undefined, configFile: string | undefined, removeContainerWithOldLabels?: boolean | string) {
	if (providedIdLabels) {
		return {
			container: containerId ? await inspectContainer(params, containerId) : await findDevContainer(params, providedIdLabels),
			idLabels: providedIdLabels,
		};
	}

	const normalizedWorkspaceFolder = workspaceFolder ? normalizeDevContainerLabelPath(process.platform, workspaceFolder) : workspaceFolder;
	const normalizedConfigFile = configFile ? normalizeDevContainerLabelPath(process.platform, configFile) : configFile;
	const oldLabels = [`${hostFolderLabel}=${normalizedWorkspaceFolder}`];
	const newLabels = [...oldLabels, `${configFileLabel}=${normalizedConfigFile}`];

	let container: ContainerDetails | undefined;
	if (containerId) {
		container = await inspectContainer(params, containerId);
	} else if (normalizedWorkspaceFolder && normalizedConfigFile) {
		container = await findDevContainer(params, newLabels);
		if (!container) {
			container = await findDevContainerByNormalizedLabels(params, normalizedWorkspaceFolder, normalizedConfigFile);
		}
		if (!container) {
			// Fall back to old labels.
			container = await findDevContainer(params, oldLabels);
			if (!container) {
				container = await findLegacyDevContainerByNormalizedWorkspaceFolder(params, normalizedWorkspaceFolder);
			}
			if (container) {
				if (container.Config.Labels?.[configFileLabel]) {
					// But ignore containers with new labels.
					container = undefined;
				} else if (removeContainerWithOldLabels === true || removeContainerWithOldLabels === container.Id) {
					// Remove container, so it will be rebuilt with new labels.
					await removeContainer(params, container.Id);
					container = undefined;
				}
			}
		}
	} else {
		throw new Error(`Either containerId or workspaceFolder and configFile must be provided.`);
	}
	return {
		container,
		idLabels: !container || container.Config.Labels?.[configFileLabel] ? newLabels : oldLabels,
	};
}

export function runAsyncHandler(handler: () => Promise<void>) {
	(async () => {
		try {
			await handler();
		} catch (err) {
			console.error(err);
			process.exit(1);
		}
	})();
}
