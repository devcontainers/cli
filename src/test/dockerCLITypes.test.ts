/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import type { DockerInvocation, DockerOptionName, DockerOptionValue, DockerRunOption, DockerRunOptions, UserArgs } from '../spec-shutdown/dockerCLITypes';

// Compile-time checks of dockerCLITypes.ts as a tool standing in for the Docker CLI would use them (ts-node type-checks this file).

// `true` when all options are handled, otherwise the unhandled options.
type Covered<All, Handled> = [Exclude<All, Handled>] extends [never] ? true : Exclude<All, Handled>;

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
});
