/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/


import { createContainerProperties, startEventSeen, ResolverResult, getTunnelInformation, getDockerfilePath, getDockerContextPath, DockerResolverParameters, isDockerFileConfig, uriToWSLFsPath, WorkspaceConfiguration, getFolderImageName, inspectDockerImage, logUMask, SubstitutedConfig, checkDockerSupportForGPU, isBuildKitImagePolicyError, isBuildxCacheToInline } from './utils';
import { ContainerProperties, setupInContainer, ResolverProgress, ResolverParameters } from '../spec-common/injectHeadless';
import { ContainerError, toErrorText } from '../spec-common/errors';
import { ContainerDetails, listContainers, DockerCLIParameters, inspectContainers, dockerCLI, dockerPtyCLI, toPtyExecParameters, ImageDetails, toExecParameters, removeContainer, CLIVariant, userArgs } from '../spec-shutdown/dockerUtils';
import { CheckedInvocation, CheckedOption, commandWhen, optionWhen } from '../spec-shutdown/dockerConditions';
import { DevContainerConfig, DevContainerFromDockerfileConfig, DevContainerFromImageConfig } from '../spec-configuration/configuration';
import { LogLevel, Log, makeLog } from '../spec-utils/log';
import { extendImage, getExtendImageBuildInfo, updateRemoteUserUID } from './containerFeatures';
import { getDevcontainerMetadata, getImageBuildInfoFromDockerfile, getImageMetadataFromContainer, ImageMetadataEntry, lifecycleCommandOriginMapFromMetadata, mergeConfiguration, MergedDevContainerConfig } from './imageMetadata';
import { ensureDockerfileHasFinalStageName, generateMountCommand } from './dockerfileUtils';
import { getPodmanRunOptions } from './podman';

export const hostFolderLabel = 'devcontainer.local_folder'; // used to label containers created from a workspace/folder
export const configFileLabel = 'devcontainer.config_file';

export async function openDockerfileDevContainer(params: DockerResolverParameters, configWithRaw: SubstitutedConfig<DevContainerFromDockerfileConfig | DevContainerFromImageConfig>, workspaceConfig: WorkspaceConfiguration, idLabels: string[], additionalFeatures: Record<string, string | boolean | Record<string, string | boolean>>): Promise<ResolverResult> {
	const { common } = params;
	const { config } = configWithRaw;

	let container: ContainerDetails | undefined;
	let containerProperties: ContainerProperties | undefined;

	try {
		container = await findExistingContainer(params, idLabels);
		let imageMetadata: ImageMetadataEntry[];
		let mergedConfig: MergedDevContainerConfig;
		if (container) {

			await startExistingContainer(params, idLabels, container);
			imageMetadata = getImageMetadataFromContainer(container, configWithRaw, undefined, idLabels, common.output).config;
			mergedConfig = mergeConfiguration(config, imageMetadata);
		} else {
			const res = await buildNamedImageAndExtend(params, configWithRaw, additionalFeatures, true);
			imageMetadata = res.imageMetadata.config;
			mergedConfig = mergeConfiguration(config, imageMetadata);
			const { containerUser } = mergedConfig;
			// runArgs follow the -u generated for containerUser.
			const podman = params.cliVariant === CLIVariant.Podman ? getPodmanRunOptions(config.runArgs, params.dockerEnv) : undefined;
			const runUser = (podman ? podman.user : findUserArg(config.runArgs)) || containerUser;
			// Rewriting the account to the host UID can undo an explicit container-side mapping.
			const updatedImageName = podman?.hasIdMapping && !mergedConfig.updateRemoteUserUID
				? res.updatedImageName[0]
				: await updateRemoteUserUID(params, mergedConfig, res.updatedImageName[0], res.imageDetails, runUser);
			try {
				await spawnDevContainer(params, config, mergedConfig, updatedImageName, idLabels, workspaceConfig.workspaceMount, workspaceConfig.additionalMountString, res.imageDetails, containerUser, res.labels || {});
			} finally {
				// In 'finally' because 'docker run' can fail after creating the container.
				// Trying to get it here, so we can offer 'Rebuild Container' as an action later.
				container = await findDevContainer(params, idLabels);
			}
			if (!container) {
				return bailOut(common.output, 'Dev container not found.');
			}
		}

		containerProperties = await createContainerProperties(params, container.Id, workspaceConfig.workspaceFolder, mergedConfig.remoteUser);
		return await setupContainer(container, params, containerProperties, config, mergedConfig, imageMetadata);

	} catch (e) {
		throw createSetupError(e, container, params, containerProperties, config);
	}
}

function createSetupError(originalError: any, container: ContainerDetails | undefined, params: DockerResolverParameters, containerProperties: ContainerProperties | undefined, config: DevContainerConfig | undefined): ContainerError {
	let description = 'An error occurred setting up the container.';

	if (originalError?.cmdOutput?.includes('docker: Error response from daemon: authorization denied by plugin')) {
		description = originalError.cmdOutput;
	}

	const err = originalError instanceof ContainerError ? originalError : new ContainerError({
		description,
		originalError
	});
	if (container) {
		err.manageContainer = true;
		err.params = params.common;
		err.containerId = container.Id;
		err.dockerParams = params;
	}
	if (containerProperties) {
		err.containerProperties = containerProperties;
	}
	if (config) {
		err.config = config;
	}
	return err;
}

async function setupContainer(container: ContainerDetails, params: DockerResolverParameters, containerProperties: ContainerProperties, config: DevContainerFromDockerfileConfig | DevContainerFromImageConfig, mergedConfig: MergedDevContainerConfig, imageMetadata: ImageMetadataEntry[]): Promise<ResolverResult> {
	const { common } = params;
	const {
		remoteEnv: extensionHostEnv,
		updatedConfig,
		updatedMergedConfig,
	} = await setupInContainer(common, containerProperties, config, mergedConfig, lifecycleCommandOriginMapFromMetadata(imageMetadata));

	return {
		params: common,
		properties: containerProperties,
		config: updatedConfig,
		mergedConfig: updatedMergedConfig,
		resolvedAuthority: {
			extensionHostEnv,
		},
		tunnelInformation: common.isLocalContainer ? getTunnelInformation(container) : {},
		dockerParams: params,
		dockerContainerId: container.Id,
	};
}

function getDefaultName(config: DevContainerFromDockerfileConfig | DevContainerFromImageConfig, params: DockerResolverParameters) {
	return 'image' in config && config.image ? config.image : getFolderImageName(params.common);
}
export async function buildNamedImageAndExtend(params: DockerResolverParameters, configWithRaw: SubstitutedConfig<DevContainerFromDockerfileConfig | DevContainerFromImageConfig>, additionalFeatures: Record<string, string | boolean | Record<string, string | boolean>>, canAddLabelsToContainer: boolean, argImageNames?: string[]): Promise<{ updatedImageName: string[]; imageMetadata: SubstitutedConfig<ImageMetadataEntry[]>; imageDetails: () => Promise<ImageDetails>; labels?: Record<string, string> }> {
	const { config } = configWithRaw;
	const imageNames = argImageNames ?? [getDefaultName(config, params)];
	params.common.progress(ResolverProgress.BuildingImage);
	if (isDockerFileConfig(config)) {
		return await buildAndExtendImage(params, configWithRaw as SubstitutedConfig<DevContainerFromDockerfileConfig>, imageNames, params.buildNoCache ?? false, additionalFeatures);
	}
	// image-based dev container - extend
	return await extendImage(params, configWithRaw, imageNames[0], argImageNames || [], additionalFeatures, canAddLabelsToContainer);
}

async function buildAndExtendImage(buildParams: DockerResolverParameters, configWithRaw: SubstitutedConfig<DevContainerFromDockerfileConfig>, baseImageNames: string[], noCache: boolean, additionalFeatures: Record<string, string | boolean | Record<string, string | boolean>>) {
	const { cliHost, output } = buildParams.common;
	const { config } = configWithRaw;
	const dockerfileUri = getDockerfilePath(cliHost, config);
	const dockerfilePath = await uriToWSLFsPath(dockerfileUri, cliHost);
	if (!cliHost.isFile(dockerfilePath)) {
		throw new ContainerError({ description: `Dockerfile (${dockerfilePath}) not found.` });
	}

	let dockerfile = (await cliHost.readFile(dockerfilePath)).toString();
	const originalDockerfile = dockerfile;
	let baseName = 'dev_container_auto_added_stage_label';
	if (config.build?.target) {
		// Explictly set build target for the dev container build features on that
		baseName = config.build.target;
	} else {
		// Use the last stage in the Dockerfile
		// Find the last line that starts with "FROM" (possibly preceeded by white-space)
		const { lastStageName, modifiedDockerfile } = ensureDockerfileHasFinalStageName(dockerfile, baseName);
		baseName = lastStageName;
		if (modifiedDockerfile) {
			dockerfile = modifiedDockerfile;
		}
	}

	const imageBuildInfo = await getImageBuildInfoFromDockerfile(buildParams, originalDockerfile, config.build?.args || {}, config.build?.target, configWithRaw.substitute);
	const extendImageBuildInfo = await getExtendImageBuildInfo(buildParams, configWithRaw, baseName, imageBuildInfo, undefined, additionalFeatures, false);

	let finalDockerfilePath = dockerfilePath;
	const featureBuildContexts: CheckedOption<'buildx build'>[] = [];
	const featureBuildArgs: CheckedOption<'build'>[] = [];
	const featureSecurityOptions: CheckedOption<'buildx build'>[] = [];
	if (extendImageBuildInfo?.featureBuildInfo) {
		const { featureBuildInfo } = extendImageBuildInfo;
		// We add a '# syntax' line at the start, so strip out any existing line
		const syntaxMatch = dockerfile.match(/^\s*#\s*syntax\s*=.*[\r\n]/g);
		if (syntaxMatch) {
			dockerfile = dockerfile.slice(syntaxMatch[0].length);
		}
		let finalDockerfileContent = `${featureBuildInfo.dockerfilePrefixContent}${dockerfile}\n${featureBuildInfo.dockerfileContent}`;
		finalDockerfilePath = cliHost.path.join(featureBuildInfo?.dstFolder, 'Dockerfile-with-features');
		await cliHost.writeFile(finalDockerfilePath, Buffer.from(finalDockerfileContent));

		// track additional build args to include below
		for (const buildContext in featureBuildInfo.buildKitContexts) {
			featureBuildContexts.push(['--build-context', `${buildContext}=${featureBuildInfo.buildKitContexts[buildContext]}`]);
		}
		for (const buildArg in featureBuildInfo.buildArgs) {
			featureBuildArgs.push(['--build-arg', `${buildArg}=${featureBuildInfo.buildArgs[buildArg]}`]);
		}

		featureSecurityOptions.push(...featureBuildInfo.securityOptions);
	}

	if (!buildParams.buildKitVersion &&
		(buildParams.buildxPlatform || buildParams.buildxPush)) {
		throw new ContainerError({ description: '--platform or --push require BuildKit enabled.', data: { fileWithError: dockerfilePath } });
	}
	const buildxOptions: CheckedOption<'buildx build'>[] = [];
	if (buildParams.buildKitVersion) {
		if (buildParams.buildxPlatform) {
			output.write('Setting BuildKit platform(s): ' + buildParams.buildxPlatform, LogLevel.Trace);
			buildxOptions.push(['--platform', buildParams.buildxPlatform]);
		}
		if (buildParams.buildxPush) {
			const variant = buildParams.cliVariant;
			if (variant === CLIVariant.Podman) {
				throw new ContainerError({ description: `--push is not supported with Podman, push the image with 'podman push' instead.`, data: { fileWithError: dockerfilePath } });
			}
			buildxOptions.push(optionWhen({ variant, buildKit: buildParams.buildKitVersion }, 'buildx build', ['--push']));
		} else {
			if (buildParams.buildxOutput) { 
				buildxOptions.push(['--output', buildParams.buildxOutput]);
			} else {
				buildxOptions.push(['--load']); // (short for --output=docker, i.e. load into normal 'docker images' collection)
			}
		}
		if (buildParams.buildxCacheTo) {
			buildxOptions.push(['--cache-to', buildParams.buildxCacheTo]);
		}
		if (!isBuildxCacheToInline(buildParams.buildxCacheTo)) {
			buildxOptions.push(['--build-arg', 'BUILDKIT_INLINE_CACHE=1']);
		}
	}
	const options: CheckedOption<'build'>[] = [['-f', finalDockerfilePath]];

	baseImageNames.map(imageName => options.push(['-t', imageName]));

	const target = extendImageBuildInfo?.featureBuildInfo ? extendImageBuildInfo.featureBuildInfo.overrideTarget : config.build?.target;
	if (target) {
		options.push(['--target', target]);
	}
	if (noCache) {
		options.push(['--no-cache']);
		// `docker build --pull` pulls local image: https://github.com/devcontainers/cli/issues/60
		if (buildParams.buildKitVersion || !extendImageBuildInfo) {
			options.push(['--pull']);
		}
	} else {
		const configCacheFrom = config.build?.cacheFrom;
		const cacheFroms = [...buildParams.additionalCacheFroms, ...(typeof configCacheFrom === 'string' ? (configCacheFrom ? [configCacheFrom] : []) : configCacheFrom || [])];
		if (cacheFroms.length) {
			const variant = buildParams.cliVariant;
			if (variant !== CLIVariant.Wslc) {
				await logUMask(buildParams);
				cacheFroms.forEach(cacheFrom => options.push(optionWhen({ variant }, 'build', ['--cache-from', cacheFrom])));
			} else {
				output.write('Ignoring the cache images, WSL containers do not support --cache-from.', LogLevel.Warning);
			}
		}
	}
	const buildArgs = config.build?.args;
	if (buildArgs) {
		for (const key in buildArgs) {
			options.push(['--build-arg', `${key}=${buildArgs[key]}`]);
		}
	}
	const buildOptions = userArgs(config.build?.options);
	const context = await uriToWSLFsPath(getDockerContextPath(cliHost, config), cliHost);
	// Features only have build contexts and security options with BuildKit.
	const invocation: CheckedInvocation = buildParams.buildKitVersion
		? commandWhen({ buildKit: buildParams.buildKitVersion }, { command: 'buildx build', options: [...buildxOptions, ...options], userArgs: buildOptions, optionsAfterUserArgs: [...featureBuildContexts, ...featureBuildArgs, ...featureSecurityOptions], context })
		: { command: 'build', options, userArgs: buildOptions, optionsAfterUserArgs: featureBuildArgs, context };
	try {
		if (buildParams.isTTY) {
			const infoParams = { ...toPtyExecParameters(buildParams), output: makeLog(output, LogLevel.Info) };
			await dockerPtyCLI(infoParams, invocation);
		} else {
			const infoParams = { ...toExecParameters(buildParams), output: makeLog(output, LogLevel.Info), print: 'continuous' as 'continuous' };
			await dockerCLI(infoParams, invocation);
		}
	} catch (err) {
		if (isBuildKitImagePolicyError(err)) {
			throw new ContainerError({ description: 'Could not resolve image due to policy.', originalError: err, data: { fileWithError: dockerfilePath } });
		}

		throw new ContainerError({ description: 'An error occurred building the image.', originalError: err, data: { fileWithError: dockerfilePath } });
	}

	let cachedDetails: Promise<ImageDetails> | undefined;
	const imageDetails = () => cachedDetails ??= inspectDockerImage(buildParams, baseImageNames[0], false);

	return {
		updatedImageName: baseImageNames,
		imageMetadata: getDevcontainerMetadata(imageBuildInfo.metadata, configWithRaw, extendImageBuildInfo?.featuresConfig),
		imageDetails
	};
}

export function findUserArg(runArgs: string[] = []) {
	for (let i = runArgs.length - 1; i >= 0; i--) {
		const runArg = runArgs[i];
		if ((runArg === '-u' || runArg === '--user') && i + 1 < runArgs.length) {
			return runArgs[i + 1];
		}
		if (runArg.startsWith('-u=') || runArg.startsWith('--user=')) {
			return runArg.slice(runArg.indexOf('=') + 1);
		}
	}
	return undefined;
}

export async function findExistingContainer(params: DockerResolverParameters, labels: string[]) {
	const { common } = params;
	let container = await findDevContainer(params, labels);
	if (params.expectExistingContainer && !container) {
		throw new ContainerError({ description: 'The expected container does not exist.' });
	}
	if (container && (params.removeOnStartup === true || params.removeOnStartup === container.Id)) {
		const text = 'Removing Existing Container';
		const start = common.output.start(text);
		await removeContainer(params, container.Id);
		common.output.stop(text, start);
		container = undefined;
	}
	return container;
}

async function startExistingContainer(params: DockerResolverParameters, labels: string[], container: ContainerDetails) {
	const { common } = params;
	const start = container.State.Status !== 'running';
	if (start) {
		const starting = 'Starting container';
		const start = common.output.start(starting);
		const infoParams = { ...toExecParameters(params), output: makeLog(common.output, LogLevel.Info), print: 'continuous' as 'continuous' };
		await dockerCLI(infoParams, { command: 'start', container: container.Id });
		common.output.stop(starting, start);
		let startedContainer = await findDevContainer(params, labels);
		if (!startedContainer) {
			bailOut(common.output, 'Dev container not found.');
		}
	}
	return start;
}

export async function findDevContainer(params: DockerCLIParameters | DockerResolverParameters, labels: string[]): Promise<ContainerDetails | undefined> {
	const ids = await listContainers(params, true, labels);
	const details = await inspectContainers(params, ids);
	return details.filter(container => container.State.Status !== 'removing')[0];
}

export async function extraRunArgs(common: ResolverParameters, params: DockerResolverParameters, config: DevContainerFromDockerfileConfig | DevContainerFromImageConfig) {
	const extraArguments: CheckedOption<'run'>[] = [];
	if (config.hostRequirements?.gpu) {
		const gpu = await checkDockerSupportForGPU(params);
		if (gpu) {
			common.output.write(`GPU support found, add GPU flags to docker call.`);
			extraArguments.push(optionWhen({ gpu }, 'run', ['--gpus', 'all']));
		} else {
			if (config.hostRequirements?.gpu !== 'optional') {
				common.output.write('No GPU support found yet a GPU was required - consider marking it as "optional"', LogLevel.Warning);
			}
		}
	}
	return extraArguments;
}

export async function spawnDevContainer(params: DockerResolverParameters, config: DevContainerFromDockerfileConfig | DevContainerFromImageConfig, mergedConfig: MergedDevContainerConfig, imageName: string, labels: string[], workspaceMount: string | undefined, additionalMountString: string | undefined, imageDetails: () => Promise<ImageDetails>, containerUser: string | undefined, extraLabels: Record<string, string>) {
	const { common } = params;
	common.progress(ResolverProgress.StartingContainer);

	const appPort = config.appPort;
	const exposedPorts = typeof appPort === 'number' || typeof appPort === 'string' ? [appPort] : appPort || [];
	const exposed = exposedPorts.map((port): CheckedOption<'run'> => ['-p', typeof port === 'number' ? `127.0.0.1:${port}:${port}` : port]);

	const cwdMount: CheckedOption<'run'>[] = workspaceMount ? [params.cliVariant === CLIVariant.Wslc ? convertMountToVolume({ variant: params.cliVariant }, common.output, workspaceMount) : ['--mount', workspaceMount]] : [];
	const additionalMount: CheckedOption<'run'>[] = additionalMountString ? [params.cliVariant === CLIVariant.Wslc ? convertMountToVolume({ variant: params.cliVariant }, common.output, additionalMountString) : ['--mount', additionalMountString]] : [];

	const envObj = mergedConfig.containerEnv || {};
	const containerEnv = Object.keys(envObj)
		.map((key): CheckedOption<'run'> => ['-e', `${key}=${envObj[key]}`]);

	const containerUserArgs: CheckedOption<'run'>[] = containerUser ? [['-u', containerUser]] : [];

	const notWslc = params.cliVariant !== CLIVariant.Wslc ? { variant: params.cliVariant } : undefined;
	const featureArgs: CheckedOption<'run'>[] = [];
	// wslc does not support --init, --privileged, --cap-add, or --security-opt
	if (notWslc) {
		if (mergedConfig.init) {
			featureArgs.push(optionWhen(notWslc, 'run', ['--init']));
		}
		if (mergedConfig.privileged) {
			featureArgs.push(optionWhen(notWslc, 'run', ['--privileged']));
		}
		for (const cap of mergedConfig.capAdd || []) {
			featureArgs.push(optionWhen(notWslc, 'run', ['--cap-add', cap]));
		}
		for (const securityOpt of mergedConfig.securityOpt || []) {
			featureArgs.push(optionWhen(notWslc, 'run', ['--security-opt', securityOpt]));
		}
	}

	const featureMounts = [
		...mergedConfig.mounts || [],
		...params.additionalMounts,
	].map((m): CheckedOption<'run'> => {
		const mountOption = generateMountCommand(m);
		return params.cliVariant === CLIVariant.Wslc ? convertMountToVolume({ variant: params.cliVariant }, common.output, mountOption[1]) : mountOption;
	});

	const customEntrypoints = mergedConfig.entrypoints || [];
	const entrypoint: CheckedOption<'run'> = ['--entrypoint', '/bin/sh'];
	const cmd = ['-c', `echo Container started
trap "exit 0" 15
${customEntrypoints.join('\n')}
exec "$@"
while sleep 1 & wait $!; do :; done`, '-']; // `wait $!` allows for the `trap` to run (synchronous `sleep` would not).
	const overrideCommand = mergedConfig.overrideCommand;
	if (overrideCommand === false) {
		const details = await imageDetails();
		cmd.push(...details.Config.Entrypoint || []);
		cmd.push(...details.Config.Cmd || []);
	}

	const invocation: CheckedInvocation = {
		command: 'run',
		options: [
			...(notWslc ? [optionWhen(notWslc, 'run', ['--sig-proxy', 'false']), optionWhen(notWslc, 'run', ['-a', 'STDOUT']), optionWhen(notWslc, 'run', ['-a', 'STDERR'])] : []),
			...exposed,
			...cwdMount,
			...additionalMount,
			...featureMounts,
			...getLabels(labels),
			...containerEnv,
			...containerUserArgs,
			...await getPodmanArgs(params, config, mergedConfig, imageDetails, containerUser),
		],
		// runArgs can override the options above, the options below override runArgs.
		userArgs: userArgs(config.runArgs),
		optionsAfterUserArgs: [
			...(await extraRunArgs(common, params, config) || []),
			...featureArgs,
			entrypoint,
			...Object.keys(extraLabels).map((key): CheckedOption<'run'> => ['-l', `${key}=${extraLabels[key]}`]),
		],
		image: imageName,
		args: cmd,
	};

	let cancel: () => void;
	const canceled = new Promise<void>((_, reject) => cancel = reject);
	const { started } = await startEventSeen(params, getLabelsAsRecord(labels), canceled, common.output, common.getLogLevel() === LogLevel.Trace);

	const text = 'Starting container';
	const start = common.output.start(text);

	const infoParams = { ...toPtyExecParameters(params), output: makeLog(params.common.output, LogLevel.Info) };
	const result = dockerPtyCLI(infoParams, invocation);
	result.then(cancel!, cancel!);

	await started;
	common.output.stop(text, start);
}

async function getPodmanArgs(params: DockerResolverParameters, config: DevContainerFromDockerfileConfig | DevContainerFromImageConfig, mergedConfig: MergedDevContainerConfig, imageDetails: () => Promise<ImageDetails>, containerUser = mergedConfig.containerUser): Promise<CheckedOption<'run'>[]> {
	if (params.cliVariant === CLIVariant.Podman && params.common.cliHost.platform === 'linux') {
		const podmanOnLinux = { variant: params.cliVariant, platform: params.common.cliHost.platform };
		const options: CheckedOption<'run'>[] = [optionWhen(podmanOnLinux, 'run', ['--security-opt', 'label=disable'])];
		const { user: runUser, userns, hasIdMapping } = getPodmanRunOptions(config.runArgs, params.dockerEnv);
		if (userns === undefined && !hasIdMapping) {
			const remoteUser = mergedConfig.remoteUser || runUser || containerUser || (await imageDetails()).Config.User || 'root';
			const user = remoteUser.split(':', 1)[0];
			if (user !== 'root' && !/^[+-]?0+$/.test(user)) {
				options.push(optionWhen(podmanOnLinux, 'run', ['--userns', 'keep-id']));
				// Since Podman 6.2, keep-id overrides the image's USER unless --user is explicit.
				if (!containerUser && runUser === undefined) {
					// An image without USER defaults to UID 0, even if /etc/passwd has no root entry.
					options.push(['-u', (await imageDetails()).Config.User || '0']);
				}
			}
		}
		return options;
	}
	return [];
}

// Convert a --mount string (e.g., "type=bind,source=/a,target=/b,consistency=cached") to -v syntax for wslc.
function convertMountToVolume(wslc: { readonly variant: CLIVariant.Wslc }, output: Log, mountStr: string): CheckedOption<'run'> {
	// Parse like Docker: keys are case-insensitive and later fields override earlier ones.
	let source = '';
	let target = '';
	let readonly = false;
	for (const field of splitMountFields(mountStr)) {
		const eq = field.indexOf('=');
		const key = (eq === -1 ? field : field.substring(0, eq)).toLowerCase();
		const value = eq === -1 ? undefined : field.substring(eq + 1);
		switch (key) {
			case 'source':
			case 'src':
				source = value || '';
				break;
			case 'target':
			case 'dst':
			case 'destination':
				target = value || '';
				break;
			case 'readonly':
			case 'ro':
				readonly = value === undefined || parseGoBool(key, value, mountStr);
				break;
		}
	}
	if (source && target) {
		return optionWhen(wslc, 'run', ['-v', `${source}:${target}${readonly ? ':ro' : ''}`]);
	}
	if (target) {
		if (readonly) {
			// -v can't make a volume without a source read-only. It is a new volume private to this container, so writable exposes no host or shared data.
			output.write(`Mounting writable, WSL containers do not support read-only mounts without a source: ${mountStr}`, LogLevel.Warning);
		}
		return optionWhen(wslc, 'run', ['-v', target]);
	}
	// Fallback: pass as --mount and let the runtime handle it.
	return ['--mount', mountStr];
}

// Like Go's encoding/csv, which Docker uses to split --mount values into fields.
function splitMountFields(mountStr: string) {
	const malformed = () => new ContainerError({ description: `Malformed quotes in mount: ${mountStr}` });
	const fields: string[] = [];
	let i = 0;
	while (true) {
		let field = '';
		if (mountStr[i] === '"') {
			i++;
			while (true) {
				const quote = mountStr.indexOf('"', i);
				if (quote === -1) {
					throw malformed();
				}
				field += mountStr.substring(i, quote);
				i = quote + 1;
				if (mountStr[i] !== '"') {
					break;
				}
				field += '"';
				i++;
			}
			if (i < mountStr.length && mountStr[i] !== ',') {
				throw malformed();
			}
		} else {
			const comma = mountStr.indexOf(',', i);
			const end = comma === -1 ? mountStr.length : comma;
			field = mountStr.substring(i, end);
			if (field.includes('"')) {
				throw malformed();
			}
			i = end;
		}
		fields.push(field);
		if (i >= mountStr.length) {
			return fields;
		}
		i++;
	}
}

// Like Go's strconv.ParseBool, which Docker uses for --mount values.
function parseGoBool(key: string, value: string, mountStr: string) {
	if (['1', 't', 'T', 'true', 'TRUE', 'True'].includes(value)) {
		return true;
	}
	if (['0', 'f', 'F', 'false', 'FALSE', 'False'].includes(value)) {
		return false;
	}
	throw new ContainerError({ description: `Invalid value for ${key}: '${value}' in mount: ${mountStr}` });
}

function getLabels(labels: string[]): CheckedOption<'run'>[] {
	return labels.map(each => ['-l', each]);
}

function getLabelsAsRecord(labels: string[]): Record<string, string> {
	let result: Record<string, string> = {};
	labels.forEach(each => {
		let pair = each.split('=');
		result[pair[0]] = pair[1];
	});
	return result;
}

export function bailOut(output: Log, message: string): never {
	output.write(toErrorText(message));
	throw new Error(message);
}
