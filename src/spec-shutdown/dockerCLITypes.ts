/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * The Docker CLI invocations of the Dev Containers CLI and the output it reads from them.
 *
 * These types document the commands, options and fixed option values the Dev Containers CLI currently uses, e.g. for a
 * tool that stands in for the Docker CLI (`--docker-path`) and needs to notice when a new release uses more of it. They
 * are not a stable API: entries are added and changed as the Dev Containers CLI's usage changes. The npm package
 * includes them as `dist/spec-shutdown/dockerCLITypes.d.ts` for type-only imports (see `DockerOptionName`).
 *
 * - The CLI builds every invocation as a `DockerInvocation`, so using a command or option not listed here is a type error.
 * - Each command's options are documented in a table like `DockerRunOptions`, with Docker's spelling of the names and
 *   the values' types (`true` for flags). Fixed values are literal types, values from the configuration are `string`.
 * - The CLI passes options as a list of tuples in order, e.g. `DockerRunOption`: `[name]` for a flag and `[name, value]`
 *   for an option with a value. The value is a separate argument, unless the table says it is passed as `name=value`.
 *   Since the options are tuples rather than object properties, a name not listed is a type error also when the list
 *   is built in a variable.
 * - Arguments from the user's configuration, like `runArgs`, are `UserArgs` and not checked. They are passed between
 *   `options` and `optionsAfterUserArgs`, so they can override the former and the latter override them.
 * - Global arguments from `--docker-arg` are passed before the command.
 * - Not covered yet: Docker Compose (`docker compose ...` or `docker-compose ...`), which only Compose configurations use.
 *
 * @packageDocumentation
 */

/** Arguments from the user's configuration (`runArgs`, `build.options`), passed without checking. */
export type UserArgs = readonly string[] & { readonly __userArgs: true };

/** The options of a table as the CLI passes them: `[name]` for a flag (`true` in the table), `[name, value]` otherwise. */
export type DockerOptionTuple<Options> = {
	[Name in keyof Options & string]: Options[Name] extends true ? readonly [name: Name] : readonly [name: Name, value: Options[Name]];
}[keyof Options & string];

/** `docker -v`: the output is checked for `podman` and `wslc` to detect Podman and WSL containers, otherwise the CLI assumes Docker. */
export interface DockerVersionFlagInvocation {
	readonly command: '-v';
}

/** `docker version`: the first `major.minor.patch` in the output is read as the engine's version. */
export interface DockerVersionInvocation {
	readonly command: 'version';
	readonly options?: readonly DockerVersionOption[];
}

export interface DockerVersionOptions {
	'--format': '{{.Server.Version}}';
}

export type DockerVersionOption = DockerOptionTuple<DockerVersionOptions>;

/** `docker info`. */
export interface DockerInfoInvocation {
	readonly command: 'info';
	readonly options: readonly DockerInfoOption[];
}

export interface DockerInfoOptions {
	/**
	 * - `{{.Runtimes.nvidia}}`: GPUs are supported when the output includes `nvidia-container-runtime`.
	 * - `{{.Host.Security.SELinuxEnabled}}` (Podman only): SELinux is enabled when the output is `true`.
	 */
	'-f': '{{.Runtimes.nvidia}}' | '{{.Host.Security.SELinuxEnabled}}';
}

export type DockerInfoOption = DockerOptionTuple<DockerInfoOptions>;

/** `docker buildx version`: BuildKit is used when this succeeds, the first `major.minor.patch` in the output is read as its version. */
export interface DockerBuildxVersionInvocation {
	readonly command: 'buildx version';
}

/** `docker build`: without BuildKit, and with BuildKit for the image that updates the remote user's UID/GID. */
export interface DockerBuildInvocation {
	readonly command: 'build';
	readonly options?: readonly DockerBuildOption[];
	/** `build.options` of devcontainer.json. */
	readonly userArgs?: UserArgs;
	readonly optionsAfterUserArgs?: readonly DockerBuildOption[];
	/** The build context folder. */
	readonly context: string;
}

export interface DockerBuildOptions {
	/** The Dockerfile. */
	'-f': string;
	/** An image name. */
	'-t': string;
	'--target': string;
	'--platform': string;
	/** `NAME=value`. */
	'--build-arg': string;
	'--cache-from': string;
	/** `name=value`. */
	'--label': string;
	'--no-cache': true;
	'--pull': true;
}

export type DockerBuildOption = DockerOptionTuple<DockerBuildOptions>;

/** `docker buildx build`, used with BuildKit. */
export interface DockerBuildxBuildInvocation {
	readonly command: 'buildx build';
	readonly options?: readonly DockerBuildxBuildOption[];
	/** `build.options` of devcontainer.json. */
	readonly userArgs?: UserArgs;
	readonly optionsAfterUserArgs?: readonly DockerBuildxBuildOption[];
	/** The build context folder. */
	readonly context: string;
}

export interface DockerBuildxBuildOptions extends DockerBuildOptions {
	/** `name=folder`, the content of the Features. */
	'--build-context': string;
	/** Podman with SELinux. */
	'--security-opt': 'label=disable';
	'--output': string;
	'--cache-to': string;
	'--load': true;
	'--push': true;
}

export type DockerBuildxBuildOption = DockerOptionTuple<DockerBuildxBuildOptions>;

/** `docker run`: starts the dev container in the foreground, the CLI waits for its start event (see `DockerEventsInvocation`). */
export interface DockerRunInvocation {
	readonly command: 'run';
	readonly options?: readonly DockerRunOption[];
	/** `runArgs` of devcontainer.json. */
	readonly userArgs?: UserArgs;
	readonly optionsAfterUserArgs?: readonly DockerRunOption[];
	readonly image: string;
	/** The container's command and its arguments. */
	readonly args?: readonly string[];
}

export interface DockerRunOptions {
	/** Passed as `--sig-proxy=false`. Not used with WSL containers. */
	'--sig-proxy': 'false';
	/** Not used with WSL containers. */
	'-a': 'STDOUT' | 'STDERR';
	'-p': string;
	'--mount': string;
	/** Used instead of `--mount` with WSL containers. */
	'-v': string;
	/** `name=value`. */
	'-l': string;
	/** `NAME=value`. */
	'-e': string;
	'-u': string;
	/** Passed as `--userns=keep-id`. Podman only. */
	'--userns': 'keep-id';
	'--gpus': 'all';
	/** Not used with WSL containers. */
	'--init': true;
	/** Not used with WSL containers. */
	'--privileged': true;
	/** Not used with WSL containers. */
	'--cap-add': string;
	/** `label=disable` for Podman and the configuration's `securityOpt`. Not used with WSL containers. */
	'--security-opt': string;
	'--entrypoint': '/bin/sh';
}

export type DockerRunOption = DockerOptionTuple<DockerRunOptions>;

/** `docker exec`: runs a process in the dev container, with the standard streams attached. */
export interface DockerExecInvocation {
	readonly command: 'exec';
	readonly options?: readonly DockerExecOption[];
	readonly container: string;
	readonly cmd: string;
	readonly args?: readonly string[];
}

export interface DockerExecOptions {
	'-i': true;
	/** When a TTY is available. */
	'-t': true;
	'-u': string;
	/** `NAME=value`. */
	'-e': string;
	'-w': string;
}

export type DockerExecOption = DockerOptionTuple<DockerExecOptions>;

/** `docker inspect`: the output is a JSON array of `ContainerDetails` or `ImageDetails`, in the order of `names`. */
export interface DockerInspectInvocation {
	readonly command: 'inspect';
	readonly options: readonly DockerInspectOption[];
	readonly names: readonly string[];
}

export interface DockerInspectOptions {
	'--type': 'container' | 'image';
}

export type DockerInspectOption = DockerOptionTuple<DockerInspectOptions>;

/** `docker ps`: the output has one container ID per line. */
export interface DockerPsInvocation {
	readonly command: 'ps';
	readonly options?: readonly DockerPsOption[];
}

export interface DockerPsOptions {
	'-q': true;
	'-a': true;
	'--filter': `label=${string}`;
	/** `devcontainer features test` only. */
	'--format': '{{.ID}}';
}

export type DockerPsOption = DockerOptionTuple<DockerPsOptions>;

/** `docker events`: runs until the CLI saw the event it waits for, the output has one `DockerEvent` in JSON per line. */
export interface DockerEventsInvocation {
	readonly command: 'events';
	readonly options: readonly DockerEventsOption[];
}

export interface DockerEventsOptions {
	/** `json` for Podman. */
	'--format': '{{json .}}' | 'json';
	'--filter': `container=${string}` | 'event=start' | 'event=destroy';
}

export type DockerEventsOption = DockerOptionTuple<DockerEventsOptions>;

/** `docker start`. */
export interface DockerStartInvocation {
	readonly command: 'start';
	readonly container: string;
}

/** `docker stop`. */
export interface DockerStopInvocation {
	readonly command: 'stop';
	readonly options: readonly DockerStopOption[];
	readonly container: string;
}

export interface DockerStopOptions {
	'-t': '0';
}

export type DockerStopOption = DockerOptionTuple<DockerStopOptions>;

/** `docker rm`. */
export interface DockerRmInvocation {
	readonly command: 'rm';
	readonly options: readonly DockerRmOption[];
	readonly container: string;
}

export interface DockerRmOptions {
	'-f': true;
}

export type DockerRmOption = DockerOptionTuple<DockerRmOptions>;

/** `docker tag`. */
export interface DockerTagInvocation {
	readonly command: 'tag';
	readonly source: string;
	readonly target: string;
}

/** `docker pull`, when an image can't be inspected locally or in its registry. */
export interface DockerPullInvocation {
	readonly command: 'pull';
	readonly image: string;
}

/** A Docker CLI invocation of the Dev Containers CLI, see the comment at the top of the file. */
export type DockerInvocation =
	| DockerVersionFlagInvocation
	| DockerVersionInvocation
	| DockerInfoInvocation
	| DockerBuildxVersionInvocation
	| DockerBuildInvocation
	| DockerBuildxBuildInvocation
	| DockerRunInvocation
	| DockerExecInvocation
	| DockerInspectInvocation
	| DockerPsInvocation
	| DockerEventsInvocation
	| DockerStartInvocation
	| DockerStopInvocation
	| DockerRmInvocation
	| DockerTagInvocation
	| DockerPullInvocation;

/** A command, with its subcommand separated by a space, e.g. `buildx build`. */
export type DockerCommand = DockerInvocation['command'];

/** The options of a command as the CLI passes them. */
export type DockerOption<Command extends DockerCommand> = InvocationOption<Extract<DockerInvocation, { readonly command: Command }>>;

type InvocationOption<Invocation> = Invocation extends { readonly options?: readonly (infer Option)[] }
	? 'options' extends keyof Invocation ? Option : never
	: never;

/**
 * The option names of a command. A tool can check that it handles all of them:
 * ```ts
 * type Unhandled = Exclude<DockerOptionName<'run'>, '--sig-proxy' | '-a' | ...>;
 * const allHandled: [Unhandled] extends [never] ? true : Unhandled = true; // Fails to compile, naming any unhandled option.
 * ```
 */
export type DockerOptionName<Command extends DockerCommand> = OptionName<DockerOption<Command>>;

type OptionName<Option> = Option extends readonly [infer Name, ...unknown[]] ? Name : never;

/** The values of an option, e.g. the `-f` templates of `docker info`. */
export type DockerOptionValue<Command extends DockerCommand, Name extends DockerOptionName<Command>> = Extract<DockerOption<Command>, readonly [Name, string]>[1];

/** A container of `docker inspect --type container`, as far as the CLI reads it. */
export interface ContainerDetails {
	Id: string;
	Created: string;
	Name: string;
	State: {
		Status: string;
		StartedAt: string;
		FinishedAt: string;
	};
	Config: {
		Image: string;
		User: string;
		Env: string[] | null;
		Labels: Record<string, string | undefined> | null;
	};
	Mounts: {
		Type: string;
		Name?: string;
		Source: string;
		Destination: string;
	}[];
	NetworkSettings: {
		Ports: Record<string, {
			HostIp: string;
			HostPort: string;
		}[] | null>;
	};
}

/** An image of `docker inspect --type image`, as far as the CLI reads it. */
export interface ImageDetails {
	Id: string;
	Architecture: string;
	Variant?: string;
	Os: string;
	Config: {
		User: string;
		Env: string[] | null;
		Labels: Record<string, string | undefined> | null;
		Entrypoint: string[] | null;
		Cmd: string[] | null;
	};
}

/** An event of `docker events`, as far as the CLI reads it. */
export interface DockerEvent {
	/** The event, e.g. `start`. Docker before v29. */
	status?: string;
	/** The event. Podman. */
	Status?: string;
	/** The event. Docker v29 and later. */
	Action?: string;
	/** The container ID. Docker. */
	id?: string;
	/** The container ID. Podman. */
	ID?: string;
	Actor?: {
		/** The container's labels. When missing, the CLI inspects the container. */
		Attributes?: Record<string, string | undefined>;
	};
}
