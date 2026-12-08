/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Checks at compile time that the CLI only sends the commands, options and values of DockerConditions (dockerCLITypes.ts)
// where its own checks of the environment show their conditions hold. Not part of the published types.

import type { CLIVariant } from './dockerUtils';
import type { DockerCommand, DockerCondition, DockerConditions, DockerConditionsOf, DockerInvocation, DockerOption } from './dockerCLITypes';

/**
 * What the CLI checked about its environment before it sends something listed in DockerConditions. Build it from values
 * its checks narrowed, e.g. `{ variant: params.cliVariant }` after `params.cliVariant !== CLIVariant.Wslc`, so removing the
 * check or changing the conditions is a type error where the CLI assembles the arguments.
 */
export interface DockerEnvironment {
	readonly variant?: CLIVariant;
	/** The platform the Docker CLI runs on. */
	readonly platform?: NodeJS.Platform;
	/** The BuildKit version, set when `docker buildx version` succeeded. */
	readonly buildKit?: object;
	/** Whether SELinux is enabled, see the `selinux` condition. */
	readonly selinux?: boolean;
	/** Whether GPUs are available, see the `gpu` condition. */
	readonly gpu?: boolean;
	/** Whether this is `devcontainer features test`. */
	readonly featuresTest?: boolean;
}

// The environment that shows a condition holds.
type Evidence = Exhaustive<{
	podman: { readonly variant: CLIVariant.Podman };
	notPodman: { readonly variant: Exclude<CLIVariant, CLIVariant.Podman> };
	wslc: { readonly variant: CLIVariant.Wslc };
	notWslc: { readonly variant: Exclude<CLIVariant, CLIVariant.Wslc> };
	linux: { readonly platform: 'linux' };
	selinux: { readonly selinux: true };
	buildkit: { readonly buildKit: object };
	gpu: { readonly gpu: true };
	featuresTest: { readonly featuresTest: true };
}>;

type Exhaustive<T extends { readonly [Condition in DockerCondition]: DockerEnvironment }> = T;

/** The conditions an environment shows to hold. */
export type DockerEnvironmentConditions<Env extends DockerEnvironment> = { [Condition in DockerCondition]: [Env] extends [Evidence[Condition]] ? Condition : never }[DockerCondition];

// The keys of DockerConditions for options and values, without those for commands.
type OptionLevelKey = Exclude<keyof DockerConditions, DockerCommand>;

// The conditions of an option or value itself, without those of its command.
type OptionLevelConditions<Key extends string> = { [Listed in OptionLevelKey]: Key extends Listed | `${Listed} ${string}` ? DockerConditions[Listed] : never }[OptionLevelKey];

type OptionKey<Command extends DockerCommand, Option> = Option extends readonly [infer Name extends string]
	? `${Command} ${Name}`
	: Option extends readonly [infer Name extends string, infer Value extends string] ? `${Command} ${Name} ${Value}` : never;

declare const checkedBrand: unique symbol;

/** Something the CLI only sends when the conditions of DockerConditions hold, marked by `optionWhen` or `commandWhen`. */
export type Checked<T> = T & { readonly [checkedBrand]: true };

type CheckedIf<Conditions, T> = [Conditions] extends [never] ? T : Checked<T>;

// Splits options by value, so a fixed value with conditions needs `optionWhen` while the option's other values don't.
type CheckedOptionOf<Command extends DockerCommand, Option> = Option extends readonly [infer Name extends string]
	? CheckedIf<OptionLevelConditions<`${Command} ${Name}`>, Option>
	: Option extends readonly [infer Name extends string, infer Value extends string]
		? Value extends unknown ? CheckedIf<OptionLevelConditions<`${Command} ${Name} ${Value}`>, readonly [name: Name, value: Value]> : never
		: never;

/** The options of a command the CLI can pass: options with conditions only from `optionWhen`. */
export type CheckedOption<Command extends DockerCommand> = CheckedOptionOf<Command, DockerOption<Command>>;

type WithCheckedOptions<Invocation> = Invocation extends { readonly command: infer Command extends DockerCommand }
	? { readonly [Key in keyof Invocation]: Key extends 'options' | 'optionsAfterUserArgs' ? readonly CheckedOption<Command>[] : Invocation[Key] }
	: never;

type CommandConditions<Command> = Command extends keyof DockerConditions ? DockerConditions[Command] : never;

type CheckedInvocationOf<Invocation> = Invocation extends { readonly command: infer Command }
	? CheckedIf<CommandConditions<Command>, WithCheckedOptions<Invocation>>
	: never;

/** The invocations the CLI can pass: commands and options with conditions only from `commandWhen` and `optionWhen`. */
export type CheckedInvocation = CheckedInvocationOf<DockerInvocation>;

// The commands with conditions, with checked options.
type ConditionalCommandInvocation = { [Command in DockerCommand]: CommandConditions<Command> extends never ? never : WithCheckedOptions<Extract<DockerInvocation, { readonly command: Command }>> }[DockerCommand];

// A type error naming the missing conditions, or that `optionWhen` or `commandWhen` isn't needed.
type ConditionsCheck<Env extends DockerEnvironment, Required extends DockerCondition, Conditional> =
	[Conditional] extends [never] ? { readonly unconditional: 'remove optionWhen or commandWhen' }
	: [Exclude<Required, DockerEnvironmentConditions<Env>>] extends [never] ? unknown
	: { readonly missingConditions: Exclude<Required, DockerEnvironmentConditions<Env>> };

/** Marks an option or value with conditions in DockerConditions as checked in the given environment, see `DockerEnvironment`. */
export function optionWhen<const Env extends DockerEnvironment, Command extends DockerCommand, const Option extends DockerOption<Command>>(_env: Env, _command: Command, option: Option & NoInfer<ConditionsCheck<Env, DockerConditionsOf<OptionKey<Command, Option>>, OptionLevelConditions<OptionKey<Command, Option>>>>): Checked<Option> {
	return option as Checked<Option>;
}

/** Marks a command with conditions in DockerConditions as checked in the given environment, see `DockerEnvironment`. */
export function commandWhen<const Env extends DockerEnvironment, const Invocation extends ConditionalCommandInvocation>(_env: Env, invocation: Invocation & NoInfer<ConditionsCheck<Env, DockerConditionsOf<Invocation['command']>, CommandConditions<Invocation['command']>>>): Extract<CheckedInvocation, { readonly command: Invocation['command'] }> {
	return invocation as unknown as Extract<CheckedInvocation, { readonly command: Invocation['command'] }>;
}
