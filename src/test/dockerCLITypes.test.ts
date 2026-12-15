/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import type { ContainerDetails, DockerCommand, DockerConditionsOf, DockerEvent, DockerInvocation, DockerJoinedOption, DockerJoinedOptionName, DockerOptionKey, DockerOptionName, DockerOptionValue, DockerRunOption, DockerRunOptions, DockerUsageKey, ImageDetails, UserArgs } from '../spec-shutdown/dockerCLITypes';
import { CheckedInvocation, CheckedOption, commandWhen, DockerEnvironmentConditions, optionWhen } from '../spec-shutdown/dockerConditions';
import { CLIVariant } from '../spec-shutdown/dockerUtils';

// Compile-time checks of dockerCLITypes.ts as a tool standing in for the Docker CLI would use them (`yarn type-check` type-checks this file).

// `true` when all options are handled, otherwise the unhandled options.
type Covered<All, Handled> = [Exclude<All, Handled>] extends [never] ? true : Exclude<All, Handled>;

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;

// Whether the CLI may send a key to a Docker CLI without BuildKit and GPUs, as in the example of DockerConditions.
type Unsupported = 'podman' | 'wslc' | 'buildkit' | 'gpu' | 'featuresTest';
type Sent<Key extends string> = [Extract<DockerConditionsOf<Key>, Unsupported>] extends [never] ? true : false;
type SentOptionName<Command extends DockerCommand> = { [Name in DockerOptionName<Command>]: Sent<`${Command} ${Name}`> extends true ? Name : never }[DockerOptionName<Command>];

describe('Docker CLI types', () => {

	it('name the options a consumer does not handle', () => {
		const allHandled: Covered<DockerOptionName<'run'>, DockerOptionName<'run'>> = true;
		// @ts-expect-error The check fails when an option is not handled.
		const initUnhandled: Covered<DockerOptionName<'run'>, Exclude<DockerOptionName<'run'>, '--init'>> = true;
		// The error names the unhandled option.
		const unhandled: Covered<DockerOptionName<'run'>, Exclude<DockerOptionName<'run'>, '--init'>> = '--init';
		const noOptions: [DockerOptionName<'start'>] extends [never] ? true : false = true;
		// The option tables list the same names, so they work for the check too.
		const tableNames: [Covered<keyof DockerRunOptions, DockerOptionName<'run'>>, Covered<DockerOptionName<'run'>, keyof DockerRunOptions>] = [true, true];
		assert.deepStrictEqual([allHandled, initUnhandled, unhandled, noOptions, tableNames], [true, true, '--init', true, [true, true]]);
	});

	it('list fixed option values', () => {
		const template: DockerOptionValue<'info', '-f'> = '{{.Runtimes.nvidia}}';
		// @ts-expect-error Only the templates the CLI uses are listed.
		const otherTemplate: DockerOptionValue<'info', '-f'> = '{{.Name}}';
		const inspectType: DockerOptionValue<'inspect', '--type'> = 'image';
		// @ts-expect-error The CLI doesn't inspect volumes.
		const volumeType: DockerOptionValue<'inspect', '--type'> = 'volume';
		assert.deepStrictEqual([template, otherTemplate, inspectType, volumeType], ['{{.Runtimes.nvidia}}', '{{.Name}}', 'image', 'volume']);
	});

	it('reject options not listed, also when built in variables', () => {
		const options: DockerRunOption[] = [['--init']];
		// @ts-expect-error Not an option of `docker run` listed for the CLI.
		options.push(['--not-an-option']);
		const strings = ['--init'];
		// @ts-expect-error Plain strings are not options.
		const invocation: DockerInvocation = { command: 'run', options: strings, image: 'image' };
		// @ts-expect-error The user's arguments need to be marked as such.
		const runArgs: UserArgs = ['--network', 'host'];
		assert.deepStrictEqual([options.length, invocation.command, runArgs.length], [2, 'run', 2]);
	});

	it('support mapped types over option names', () => {
		// A consumer's sample values for each option, e.g. to test its argument parsing.
		type OptionSamples<Command extends DockerCommand> = {
			readonly [Name in DockerOptionName<Command>]: [DockerOptionValue<Command, Name>] extends [never] ? true : readonly DockerOptionValue<Command, Name>[];
		};
		type AllSamples = { readonly [Command in DockerCommand]: { readonly args: readonly string[]; readonly options: OptionSamples<Command> } };
		const inspect: AllSamples['inspect'] = { args: ['c1'], options: { '--type': ['container', 'image'] } };
		const rm: AllSamples['rm'] = { args: ['c1'], options: { '-f': true } };
		const start: AllSamples['start'] = { args: ['c1'], options: {} };
		assert.deepStrictEqual([inspect.options['--type'], rm.options['-f'], start.options], [['container', 'image'], true, {}]);
	});

	it('list the options passed as name=value', () => {
		const run: Equal<DockerJoinedOptionName<'run'>, '--sig-proxy' | '--userns'> = true;
		const buildx: Equal<DockerJoinedOptionName<'buildx build'>, never> = true;
		const keys: [DockerJoinedOption] extends [DockerOptionKey] ? true : false = true;
		assert.deepStrictEqual([run, buildx, keys], [true, true, true]);
	});

	it('list when the CLI sends a command, option or value', () => {
		const ofValue: Equal<DockerConditionsOf<'events --format json'>, 'podman' | 'notWslc'> = true;
		const ofCommand: Equal<DockerConditionsOf<'buildx build --load'>, 'buildkit'> = true;
		const always: Equal<DockerConditionsOf<'run -p'>, never> = true;
		const sent: [Sent<'run --init'>, Sent<'run -v'>, Sent<'events --format {{json .}}'>, Sent<'events --format json'>] = [true, false, true, false];
		// The options a Docker CLI without BuildKit and GPUs needs to handle.
		const runOptions: Equal<SentOptionName<'run'>, Exclude<DockerOptionName<'run'>, '-v' | '--userns' | '--gpus'>> = true;
		const buildxOptions: Equal<SentOptionName<'buildx build'>, never> = true;
		// @ts-expect-error The keys are checked, `docker run` has no `--usrns` option.
		const typo: DockerUsageKey = 'run --usrns';
		// @ts-expect-error Only fixed values have keys, the configuration can pass any `--security-opt` value.
		const configured: DockerUsageKey = 'run --security-opt label=disable';
		const fixed: DockerUsageKey[] = ['run -a STDOUT', 'events --filter event=start'];
		assert.deepStrictEqual([ofValue, ofCommand, always, sent, runOptions, buildxOptions, typo, configured, fixed.length], [true, true, true, [true, false, true, false], true, true, 'run --usrns', 'run --security-opt label=disable', 2]);
	});

	it('accept readonly output of a producer', () => {
		const env: readonly string[] = ['PATH=/usr/bin'];
		const labels: Readonly<Record<string, string>> = { project: 'demo' };
		const ports: readonly { readonly HostIp: string; readonly HostPort: string }[] = [{ HostIp: '127.0.0.1', HostPort: '18080' }];
		const command: readonly string[] = ['bash'];
		const container: ContainerDetails = { Id: 'c1', Created: '', State: { Status: 'running', StartedAt: '' }, Config: { User: 'root', Env: env, Labels: labels }, NetworkSettings: { Ports: { '8080/tcp': ports } } };
		const image: ImageDetails = { Architecture: 'arm64', Os: 'linux', Config: { User: 'root', Env: env, Labels: labels, Entrypoint: null, Cmd: command } };
		const event: DockerEvent = { Action: 'start', id: 'c1', Actor: { Attributes: labels } };
		assert.deepStrictEqual([container.Config.Env, image.Config.Cmd, event.Actor?.Attributes], [env, command, labels]);
	});
});

// The CLI's own check that it only sends the keys of DockerConditions where its checks of the environment show they hold.
describe('Docker CLI conditions where the CLI assembles arguments', () => {

	it('require optionWhen and commandWhen for options, values and commands with conditions', () => {
		// @ts-expect-error `--init` is not sent to WSL containers.
		const init: CheckedOption<'run'> = ['--init'];
		const checkedInit: CheckedOption<'run'> = optionWhen({ variant: CLIVariant.Docker }, 'run', ['--init']);
		const port: CheckedOption<'run'> = ['-p', '8080'];
		const nvidia: CheckedOption<'info'> = ['-f', '{{.Runtimes.nvidia}}'];
		// @ts-expect-error Only this value of `info -f` has conditions.
		const selinux: CheckedOption<'info'> = ['-f', '{{.Host.Security.SELinuxEnabled}}'];
		// @ts-expect-error `buildx build` is only sent with BuildKit.
		const buildx: CheckedInvocation = { command: 'buildx build', context: '.' };
		const checkedBuildx: CheckedInvocation = commandWhen({ buildKit: {} }, { command: 'buildx build', context: '.' });
		assert.deepStrictEqual([init, checkedInit, port, nvidia, selinux, buildx.command, checkedBuildx.command], [['--init'], ['--init'], ['-p', '8080'], ['-f', '{{.Runtimes.nvidia}}'], ['-f', '{{.Host.Security.SELinuxEnabled}}'], 'buildx build', 'buildx build']);
	});

	it('check the environment against DockerConditions', () => {
		const notWslc: Equal<DockerEnvironmentConditions<{ variant: CLIVariant.Docker | CLIVariant.Podman }>, 'notWslc'> = true;
		const podmanOnLinux: Equal<DockerEnvironmentConditions<{ variant: CLIVariant.Podman; platform: 'linux' }>, 'podman' | 'notWslc' | 'linux'> = true;
		const unknown: Equal<DockerEnvironmentConditions<{ variant: CLIVariant; platform: NodeJS.Platform; gpu: boolean }>, never> = true;
		// @ts-expect-error WSL containers don't get `--init`.
		const wslcInit = optionWhen({ variant: CLIVariant.Wslc }, 'run', ['--init']);
		// @ts-expect-error `--userns` also needs Linux.
		const userns = optionWhen({ variant: CLIVariant.Podman }, 'run', ['--userns', 'keep-id']);
		const linuxUserns = optionWhen({ variant: CLIVariant.Podman, platform: 'linux' }, 'run', ['--userns', 'keep-id']);
		// @ts-expect-error The conditions of the command apply too: `--format json` also needs an environment without WSL containers.
		const format = optionWhen({ variant: CLIVariant.Podman as CLIVariant.Podman | CLIVariant.Wslc }, 'events', ['--format', 'json']);
		// @ts-expect-error `-p` has no conditions, so `optionWhen` isn't needed.
		const unconditional = optionWhen({ variant: CLIVariant.Docker }, 'run', ['-p', '8080']);
		assert.deepStrictEqual([notWslc, podmanOnLinux, unknown, wslcInit, userns, linuxUserns, format, unconditional], [true, true, true, ['--init'], ['--userns', 'keep-id'], ['--userns', 'keep-id'], ['--format', 'json'], ['-p', '8080']]);
	});
});
