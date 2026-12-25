/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { installDotfiles, quotePath } from '../spec-common/dotfiles';

describe('Dotfiles shell quoting', function () {
	it('quotes a target path containing spaces', () => {
		assert.strictEqual(quotePath('/home/node/My Dotfiles'), "'/home/node/My Dotfiles'");
	});

	it('expands a home-relative target path after quoting it', () => {
		assert.strictEqual(quotePath('~/My Dotfiles'), '"${HOME}/My Dotfiles"');
	});

	it('quotes repository and target path in the clone command', async () => {
		const commands: string[] = [];
		const params = {
			dotfilesConfiguration: {
				repository: 'https://example.invalid/dot files.git',
				installCommand: undefined,
				targetPath: '/home/node/My Dotfiles',
			},
			output: { event: () => undefined },
		} as any;
		const properties = {
			userDataFolder: '/tmp',
			shellServer: {
				exec: async (command: string) => {
					commands.push(command);
					return { stdout: '', stderr: '' };
				},
			},
		} as any;

		await installDotfiles(params, properties, Promise.resolve({}), Promise.resolve({}));

		assert.strictEqual(commands.length, 1);
		assert.match(commands[0], /git clone --depth 1 'https:\/\/example\.invalid\/dot files\.git' '\/home\/node\/My Dotfiles'/);
	});
});
