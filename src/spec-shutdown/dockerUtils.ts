/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { CLIHost, runCommand, runCommandNoPty, ExecFunction, ExecParameters, Exec, PtyExecFunction, PtyExec, PtyExecParameters, plainExecAsPtyExec, PlatformInfo } from '../spec-common/commonUtils';
import { toErrorText } from '../spec-common/errors';
import * as ptyType from 'node-pty';
import { Log, LogLevel, makeLog } from '../spec-utils/log';
import { Event } from '../spec-utils/event';
import { escapeRegExCharacters } from '../spec-utils/strings';
import { delay } from '../spec-common/async';
import { OCIAuthDiagnostics } from '../spec-common/ociAuth';
import { ContainerDetails as DockerContainerDetails, DockerCommand, DockerInvocation, DockerJoinedOption, ImageDetails, UserArgs } from './dockerCLITypes';
import { CheckedInvocation, CheckedOption, commandWhen, optionWhen } from './dockerConditions';

export type { ImageDetails };

/** The container details of `docker inspect` with the published ports. */
export interface ContainerDetails extends DockerContainerDetails {
	/** Computed from `NetworkSettings.Ports`, or from the top-level `Ports` with WSLc. */
	Ports: {
		IP: string;
		PrivatePort: number;
		PublicPort: number;
		Type: string;
	}[];
}

/** WSLc reports the port mappings in a top-level `Ports` instead of `NetworkSettings.Ports`. */
type InspectedContainer = DockerContainerDetails & { readonly Ports?: DockerContainerDetails['NetworkSettings']['Ports'] };

export interface DockerCLIParameters {
	cliHost: CLIHost;
	dockerCLI: string;
	dockerArgs?: string[];
	dockerComposeCLI: () => Promise<DockerComposeCLI>;
	env: NodeJS.ProcessEnv;
	output: Log;
	buildPlatformInfo: PlatformInfo;
	targetPlatformInfo: PlatformInfo;
	allowedCrossOriginAuthHosts?: string[];
	ociAuthHardening?: boolean;
	ociAuthDiagnostics: OCIAuthDiagnostics;
}

export interface PartialExecParameters {
	exec: ExecFunction;
	cmd: string;
	args?: string[];
	env: NodeJS.ProcessEnv;
	output: Log;
	print?: boolean | 'continuous' | 'onerror';
}

export interface PartialPtyExecParameters {
	ptyExec: PtyExecFunction;
	exec: ExecFunction; // for fallback operation
	cmd: string;
	args?: string[];
	env: NodeJS.ProcessEnv;
	output: Log;
	onDidInput?: Event<string>;
}

interface DockerResolverParameters {
	dockerCLI: string;
	dockerArgs?: string[];
	cliVariant: CLIVariant;
	dockerComposeCLI: () => Promise<DockerComposeCLI>;
	dockerEnv: NodeJS.ProcessEnv;
	common: {
		cliHost: CLIHost;
		output: Log;
	};
}

export interface DockerComposeCLI {
	version: string;
	cmd: string;
	args: string[];
}

export async function inspectContainer(params: DockerCLIParameters | PartialExecParameters | DockerResolverParameters, id: string): Promise<ContainerDetails> {
	return (await inspectContainers(params, [id]))[0];
}

export async function inspectContainers(params: DockerCLIParameters | PartialExecParameters | DockerResolverParameters, ids: string[]): Promise<ContainerDetails[]> {
	const results = await inspect<InspectedContainer>(params, 'container', ids);
	return results.map(result => {
		const Ports: ContainerDetails['Ports'] = [];
		const rawPorts = result.NetworkSettings.Ports || result.Ports;
		for (const privatePortAndType in rawPorts) {
			const [PrivatePort, Type] = privatePortAndType.split('/');
			for (const targetPort of rawPorts[privatePortAndType] || []) {
				const { HostIp: IP, HostPort: PublicPort } = targetPort;
				Ports.push({
					IP,
					PrivatePort: parseInt(PrivatePort),
					PublicPort: parseInt(PublicPort),
					Type
				});
			}
		}
		return { ...result, Ports };
	});
}

export async function inspectImage(params: DockerCLIParameters | PartialExecParameters | DockerResolverParameters, id: string): Promise<ImageDetails> {
	const [image] = await inspect<Omit<ImageDetails, 'Config'> & { readonly Config?: ImageDetails['Config'] | null }>(params, 'image', [id]);
	if (image && !image.Config) {
		// WSLc's image config is optional, and Docker with the containerd image store has returned a null config (#992).
		toExecParameters(params).output.write(`The image config of ${id} is missing, continuing without the image's user, environment variables and labels.`, LogLevel.Warning);
		return { ...image, Config: { User: '', Env: null, Labels: null, Entrypoint: null, Cmd: null } };
	}
	return image as ImageDetails;
}

async function inspect<T>(params: DockerCLIParameters | PartialExecParameters | DockerResolverParameters, type: 'container' | 'image', ids: string[]): Promise<T[]> {
	if (!ids.length) {
		return [];
	}
	const result = await dockerCLI(params, { command: 'inspect', options: [['--type', type]], names: ids });
	try {
		return JSON.parse(result.stdout.toString());
	} catch (err) {
		console.error({
			stdout: result.stdout.toString(),
			stderr: result.stderr.toString(),
		});
		throw err;
	}
}

export async function listContainers(params: DockerCLIParameters | PartialExecParameters | DockerResolverParameters, all = false, labels: string[] = []) {
	const options: CheckedOption<'ps'>[] = [['-q']];
	if (all) {
		options.push(['-a']);
	}
	for (const label of labels) {
		options.push(['--filter', `label=${label}`]);
	}
	const result = await dockerCLI(params, { command: 'ps', options });
	return result.stdout
		.toString()
		.split(/\r?\n/)
		.filter(s => !!s);
}

export async function removeContainer(params: DockerCLIParameters | PartialExecParameters | DockerResolverParameters, nameOrId: string) {
	// Docker when unknown, like lookupCLIVariant.
	const variant = 'cliVariant' in params ? params.cliVariant : CLIVariant.Docker;
	let eventsProcess: Exec | undefined;
	let removedSeenP: Promise<void> | undefined;
	try {
		for (let i = 0, n = 7; i < n; i++) {
			try {
				await dockerCLI(params, { command: 'rm', options: [['-f']], container: nameOrId });
				return;
			} catch (err) {
				// https://github.com/microsoft/vscode-remote-release/issues/6509
				const stderr: string = err?.stderr?.toString().toLowerCase() || '';
				if (i === n - 1 || !stderr.includes('already in progress')) {
					throw err;
				}
				if (variant !== CLIVariant.Wslc && !removedSeenP) {
					eventsProcess = await getEvents(params, variant, {
						container: [nameOrId],
						event: ['destroy'],
					});
					removedSeenP = new Promise<void>(resolve => {
						eventsProcess!.stdout.on('data', () => {
							resolve();
							eventsProcess!.terminate();
							removedSeenP = new Promise(() => {}); // safeguard in case we see the 'removal already in progress' error again
						});
					});
				}
				if (removedSeenP) {
					await Promise.race([removedSeenP, delay(1000)]);
				} else {
					await delay(1000);
				}
			}
		}
	} finally {
		if (eventsProcess) {
			eventsProcess.terminate();
		}
	}
}

export interface DockerEventsFilters {
	container?: string[];
	event?: ('start' | 'destroy')[];
}

/** `docker events`, which WSL containers don't support. */
export async function getEvents(params: DockerCLIParameters | PartialExecParameters | DockerResolverParameters, variant: Exclude<CLIVariant, CLIVariant.Wslc>, filters?: DockerEventsFilters) {
	const { exec, cmd, args, env, output } = toExecParameters(params);
	const format = variant === CLIVariant.Podman // https://github.com/containers/libpod/issues/5981
		? optionWhen({ variant }, 'events', ['--format', 'json'])
		: optionWhen({ variant }, 'events', ['--format', '{{json .}}']);
	const options: CheckedOption<'events'>[] = [format];
	for (const container of filters?.container || []) {
		options.push(['--filter', `container=${container}`]);
	}
	for (const event of filters?.event || []) {
		options.push(['--filter', `event=${event}`]);
	}
	const combinedArgs = (args || []).concat(toDockerArgs(commandWhen({ variant }, { command: 'events', options })));

	const p = await exec({
		cmd,
		args: combinedArgs,
		env,
		output,
	});

	const stderr: Buffer[] = [];
	p.stderr.on('data', data => stderr.push(data));

	p.exit.then(({ code, signal }) => {
		if (stderr.length) {
			output.write(toErrorText(Buffer.concat(stderr).toString()));
		}
		if (code || (signal && signal !== 'SIGKILL')) {
			output.write(toErrorText(`Docker events terminated (code: ${code}, signal: ${signal}).`));
		}
	}, err => {
		output.write(toErrorText(err && (err.stack || err.message)));
	});

	return p;
}

export async function dockerBuildKitVersion(params: DockerCLIParameters | PartialExecParameters | DockerResolverParameters, variant: CLIVariant): Promise<{ versionString: string; versionMatch?: string } | undefined> {
	// WSL containers have no buildx.
	if (variant === CLIVariant.Wslc) {
		return undefined;
	}
	try {
		const execParams = {
			...toExecParameters(params),
			print: true,
		};
		const result = await dockerCLI(execParams, commandWhen({ variant }, { command: 'buildx version' }));
		const versionString = result.stdout.toString();
		const versionMatch = versionString.match(/(?<major>[0-9]+)\.(?<minor>[0-9]+)\.(?<patch>[0-9]+)/);
		if (!versionMatch) {
			return { versionString };
		}
		return { versionString, versionMatch: versionMatch[0] };
	} catch {
		return undefined;
	}
}

export async function dockerEngineVersion(params: DockerCLIParameters | PartialExecParameters | DockerResolverParameters, variant: CLIVariant): Promise<{ versionString: string; versionMatch?: string } | undefined> {
    try {
        const execParams = {
            ...toExecParameters(params),
            print: true,
        };
        const result = await dockerCLI(execParams, variant === CLIVariant.Wslc
            ? { command: 'version' }
            : { command: 'version', options: [optionWhen({ variant }, 'version', ['--format', '{{.Server.Version}}'])] });
        const versionString = result.stdout.toString().trim();
        const versionMatch = versionString.match(/(?<major>[0-9]+)\.(?<minor>[0-9]+)\.(?<patch>[0-9]+)/);
        if (!versionMatch) {
            return { versionString };
        }
        return { versionString, versionMatch: versionMatch[0] };
    } catch {
        return undefined;
    }
}

export async function dockerCLI(params: DockerCLIParameters | PartialExecParameters | DockerResolverParameters, invocation: CheckedInvocation) {
	const partial = toExecParameters(params);
	return runCommandNoPty({
		...partial,
		args: (partial.args || []).concat(toDockerArgs(invocation)),
	});
}

// Exactly the options of DockerJoinedOption: a missing or additional key is a type error.
const joinedOptions: Readonly<Record<DockerJoinedOption, true>> = {
	'run --sig-proxy': true,
	'run --userns': true,
};

/** The arguments of a Docker CLI invocation, without the global arguments of `--docker-arg`. */
export function toDockerArgs(checkedInvocation: CheckedInvocation): string[] {
	const invocation: DockerInvocation = checkedInvocation;
	switch (invocation.command) {
		case '-v':
		case 'buildx version':
			return invocation.command.split(' ');
		case 'version':
		case 'info':
		case 'ps':
		case 'events':
			return [invocation.command, ...toOptionArgs(invocation.command, invocation.options)];
		case 'build':
		case 'buildx build':
			return [...invocation.command.split(' '), ...toOptionArgs(invocation.command, invocation.options), ...invocation.userArgs || [], ...toOptionArgs(invocation.command, invocation.optionsAfterUserArgs), invocation.context];
		case 'run':
			return ['run', ...toOptionArgs(invocation.command, invocation.options), ...invocation.userArgs || [], ...toOptionArgs(invocation.command, invocation.optionsAfterUserArgs), invocation.image, ...invocation.args || []];
		case 'exec':
			return ['exec', ...toOptionArgs(invocation.command, invocation.options), invocation.container, invocation.cmd, ...invocation.args || []];
		case 'inspect':
			return ['inspect', ...toOptionArgs(invocation.command, invocation.options), ...invocation.names];
		case 'start':
			return ['start', invocation.container];
		case 'stop':
		case 'rm':
			return [invocation.command, ...toOptionArgs(invocation.command, invocation.options), invocation.container];
		case 'tag':
			return ['tag', invocation.source, invocation.target];
		case 'pull':
			return ['pull', invocation.image];
		default: {
			const unknownInvocation: never = invocation;
			throw new Error(`Unknown Docker CLI invocation: ${JSON.stringify(unknownInvocation)}`);
		}
	}
}

function toOptionArgs(command: DockerCommand, options: readonly (readonly [name: string, value?: string])[] | undefined) {
	const args: string[] = [];
	for (const [name, value] of options || []) {
		if (value === undefined) {
			args.push(name);
		} else if (Object.prototype.hasOwnProperty.call(joinedOptions, `${command} ${name}`)) {
			args.push(`${name}=${value}`);
		} else {
			args.push(name, value);
		}
	}
	return args;
}

/** Marks arguments from the user's configuration to be passed without checking. */
export function userArgs(args: readonly string[] = []): UserArgs {
	return args as UserArgs;
}

export enum CLIVariant {
	Docker = 'docker',
	Podman = 'podman',
	Wslc = 'wslc',
}

export async function lookupCLIVariant(params: PartialExecParameters): Promise<CLIVariant> {
	try {
		const { stdout } = await dockerCLI(params, { command: '-v' });
		const lower = stdout.toString().toLowerCase();
		if (lower.indexOf('wslc') !== -1) {
			return CLIVariant.Wslc;
		}
		if (lower.indexOf('podman') !== -1) {
			return CLIVariant.Podman;
		}
	} catch (_err) {
		// fall through
	}
	return CLIVariant.Docker;
}

export async function dockerPtyCLI(params: PartialPtyExecParameters | DockerResolverParameters | DockerCLIParameters, invocation: CheckedInvocation) {
	const partial = toPtyExecParameters(params);
	return runCommand({
		...partial,
		args: (partial.args || []).concat(toDockerArgs(invocation)),
	});
}

export async function dockerComposeCLI(params: DockerCLIParameters | PartialExecParameters | DockerResolverParameters, ...args: string[]) {
	const partial = toExecParameters(params, 'dockerComposeCLI' in params ? await params.dockerComposeCLI() : undefined);
	return runCommandNoPty({
		...partial,
		args: (partial.args || []).concat(args),
	});
}

export async function dockerComposePtyCLI(params: DockerCLIParameters | PartialPtyExecParameters | DockerResolverParameters, ...args: string[]) {
	const partial = toPtyExecParameters(params, 'dockerComposeCLI' in params ? await params.dockerComposeCLI() : undefined);
	return runCommand({
		...partial,
		args: (partial.args || []).concat(args),
	});
}

export function dockerExecFunction(params: DockerCLIParameters | PartialExecParameters | DockerResolverParameters, containerName: string, user: string | undefined, allocatePtyIfPossible = false): ExecFunction {
	return async function (execParams: ExecParameters): Promise<Exec> {
		const { exec, cmd, args, env } = toExecParameters(params);
		// Spawning without node-pty: `docker exec` only accepts -t if stdin is a TTY. (https://github.com/devcontainers/cli/issues/606)
		const canAllocatePty = allocatePtyIfPossible && process.stdin.isTTY && execParams.stdio?.[0] === 'inherit';
		const { argsPrefix, args: execArgs } = toDockerExecArgs(containerName, user, execParams, canAllocatePty);
		return exec({
			cmd,
			args: (args || []).concat(execArgs),
			// Docker resolves `-e NAME` from the environment of the Docker CLI process.
			// Keep values out of argv so they cannot be exposed through the host process table.
			env: dockerExecEnvironment(env, execParams.env),
			stdio: execParams.stdio,
			output: replacingDockerExecLog(execParams.output, cmd, (args || []).concat(argsPrefix)),
		});
	};
}

export async function dockerPtyExecFunction(params: PartialPtyExecParameters | DockerResolverParameters, containerName: string, user: string | undefined, loadNativeModule: <T>(moduleName: string) => Promise<T | undefined>, allowInheritTTY: boolean): Promise<PtyExecFunction> {
	const pty = await loadNativeModule<typeof ptyType>('node-pty');
	if (!pty) {
		const plain = dockerExecFunction(params, containerName, user, true);
		return plainExecAsPtyExec(plain, allowInheritTTY);
	}

	return async function (execParams: PtyExecParameters): Promise<PtyExec> {
		const { ptyExec, cmd, args, env } = toPtyExecParameters(params);
		const { argsPrefix, args: execArgs } = toDockerExecArgs(containerName, user, execParams, true);
		return ptyExec({
			cmd,
			args: (args || []).concat(execArgs),
			// Docker resolves `-e NAME` from the environment of the Docker CLI process.
			// Keep values out of argv so they cannot be exposed through the host process table.
			env: dockerExecEnvironment(env, execParams.env),
			output: replacingDockerExecLog(execParams.output, cmd, (args || []).concat(argsPrefix)),
		});
	};
}

function replacingDockerExecLog(original: Log, cmd: string, args: string[]) {
	return replacingLog(original, `Run: ${cmd} ${(args || []).join(' ').replace(/\n.*/g, '')}`, 'Run in container:');
}

function replacingLog(original: Log, search: string, replace: string) {
	const searchR = new RegExp(escapeRegExCharacters(search), 'g');
	const wrapped = makeLog({
		...original,
		get dimensions() {
			return original.dimensions;
		},
		event: e => original.event('text' in e ? {
			...e,
			text: e.text.replace(searchR, replace),
		} : e),
	});
	return wrapped;
}

function toDockerExecArgs(containerName: string, user: string | undefined, params: ExecParameters | PtyExecParameters, pty: boolean) {
	const { env, cwd, cmd, args } = params;
	const options: CheckedOption<'exec'>[] = [['-i']];
	if (pty) {
		options.push(['-t']);
	}
	if (user) {
		options.push(['-u', user]);
	}
	if (env) {
		Object.keys(env)
			.forEach(key => options.push(['-e', key]));
	}
	if (cwd) {
		options.push(['-w', cwd]);
	}
	const execArgs = toDockerArgs({ command: 'exec', options, container: containerName, cmd, args });
	// Up to the container name.
	const argsPrefix = execArgs.slice(0, execArgs.length - 1 - (args?.length || 0));
	return { argsPrefix, args: execArgs };
}

// These variables configure the Docker CLI itself. Letting a container environment
// override them would redirect the host command or change how it locates its files.
const dockerCLIEnvironmentVariables = new Set([
	'PATH', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'XDG_CONFIG_HOME',
	'TMPDIR', 'TEMP', 'TMP', 'BUILDKIT_HOST', 'DOCKER_HOST', 'DOCKER_CONTEXT',
	'DOCKER_CONFIG', 'DOCKER_CERT_PATH', 'DOCKER_TLS_VERIFY', 'DOCKER_API_VERSION',
	'DOCKER_DEFAULT_PLATFORM', 'DOCKER_CONTENT_TRUST', 'DOCKER_CONTENT_TRUST_SERVER',
	'DOCKER_CUSTOM_HEADERS', 'DOCKER_CLI_EXPERIMENTAL', 'DOCKER_HIDE_LEGACY_COMMANDS',
	'DOCKER_SCAN_SUGGEST', 'DOCKER_CLI_HINTS'
]);

function isDockerCLIEnvironmentVariable(key: string) {
	return dockerCLIEnvironmentVariables.has(key.toUpperCase());
}

function dockerExecEnvironment(hostEnv: NodeJS.ProcessEnv, containerEnv?: NodeJS.ProcessEnv) {
	const env = { ...hostEnv };
	for (const [key, value] of Object.entries(containerEnv || {})) {
		if (!isDockerCLIEnvironmentVariable(key)) {
			env[key] = value;
		}
	}
	return env;
}

export function toExecParameters(params: DockerCLIParameters | PartialExecParameters | DockerResolverParameters, compose?: DockerComposeCLI): PartialExecParameters {
	return 'dockerEnv' in params ? {
		exec: params.common.cliHost.exec,
		cmd: compose ? compose.cmd : params.dockerCLI,
		args: compose ? compose.args : params.dockerArgs || [],
		env: params.dockerEnv,
		output: params.common.output,
	} : 'cliHost' in params ? {
		exec: params.cliHost.exec,
		cmd: compose ? compose.cmd : params.dockerCLI,
		args: compose ? compose.args : params.dockerArgs || [],
		env: params.env,
		output: params.output,
	} : {
		...params,
		env: params.env,
	};
}

export function toPtyExecParameters(params: DockerCLIParameters | PartialPtyExecParameters | DockerResolverParameters, compose?: DockerComposeCLI): PartialPtyExecParameters {
	return 'dockerEnv' in params ? {
		ptyExec: params.common.cliHost.ptyExec,
		exec: params.common.cliHost.exec,
		cmd: compose ? compose.cmd : params.dockerCLI,
		args: compose ? compose.args : params.dockerArgs || [],
		env: params.dockerEnv,
		output: params.common.output,
	} : 'cliHost' in params ? {
		ptyExec: params.cliHost.ptyExec,
		exec: params.cliHost.exec,
		cmd: compose ? compose.cmd : params.dockerCLI,
		args: compose ? compose.args : params.dockerArgs || [],
		env: params.env,
		output: params.output,
	} : {
		...params,
		env: params.env,
	};
}

export function toDockerImageName(name: string) {
	// https://docs.docker.com/engine/reference/commandline/tag/#extended-description
	return name
		.toLowerCase()
		.replace(/[^a-z0-9\._-]+/g, '')
		.replace(/(\.[\._-]|_[\.-]|__[\._-]|-+[\._])[\._-]*/g, (_, a) => a.substr(0, a.length - 1));
}
