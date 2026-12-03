/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *--------------------------------------------------------------------------------------------*/

// @ts-check

const esbuild = require('esbuild');
const fs = require('fs');
const path = require('path');

const minify = process.argv.indexOf('--production') !== -1;
const watch = process.argv.indexOf('--watch') !== -1;

(async () => {

	/** @type esbuild.Plugin */
	const plugin = {
		name: 'patch up',
		setup(build) {
			// pac-proxy-agent resolves quickjs.wasm in its package folder, which is not part of the bundle. Load it from next to the bundle instead (copied in onEnd).
			build.onLoad({ filter: /node_modules[\/\\]pac-proxy-agent[\/\\]dist[\/\\]index\.js$/ }, async (args) => {
				const text = await fs.promises.readFile(args.path, 'utf8');
				const wasmUrl = `new URL(import.meta.resolve('quickjs-wasi/quickjs.wasm'))`;
				if (!text.includes(wasmUrl)) {
					throw new Error(`Could not patch quickjs.wasm loading in ${args.path}.`);
				}
				return {
					contents: text.replace(wasmUrl, `require('path').join(__dirname, 'quickjs.wasm')`),
					loader: 'js',
				};
			});
			build.onEnd(async result => {
				if (!result.errors.length) {
					await fs.promises.copyFile(require.resolve('quickjs-wasi/quickjs.wasm'), path.join(__dirname, 'dist', 'spec-node', 'quickjs.wasm'));
				}
			});
			build.onLoad({ filter: /node_modules[\/\\]vm2[\/\\]lib[\/\\]vm.js$/ }, async (args) => {
				const text = await fs.promises.readFile(args.path, 'utf8');
				const regex = /fs\.readFileSync\(`\$\{__dirname\}\/([^`]+)`, 'utf8'\)/g;
				const files = await [...new Set(text.matchAll(regex))]
					.reduce(async (prevP, m) => {
						const text = (await fs.promises.readFile(path.join(path.dirname(args.path), m[1]), 'utf8'));
						const prev = await prevP;
						prev[m[1]] = text;
						return prev;
					}, Promise.resolve({}));
				const contents = text.replace(regex, (_sub, file) => {
					return `\`${files[file].replace(/[`$]/g, '\\$&')}\``;
				});
				return {
					contents,
					loader: 'js',
				};
			});
			// Work around https://github.com/TooTallNate/node-pac-proxy-agent/issues/21.
			build.onLoad({ filter: /node_modules[\/\\]ftp[\/\\]lib[\/\\]connection.js$/ }, async (args) => {
				const text = await fs.promises.readFile(args.path, 'utf8');
				return {
					contents: text.replace(/\bnew Buffer\(/g, 'Buffer.from('),
					loader: 'js',
				};
			});
		},
	};

	/** @type {import('esbuild').BuildOptions} */
	const options = {
		bundle: true,
		sourcemap: true,
		minify,
		platform: 'node',
		target: 'node14.17.0',
		mainFields: ['module', 'main'],
		outdir: 'dist',
		plugins: [plugin],
		// The bundle is CommonJS, map import.meta of bundled ES modules to the bundle file.
		define: {
			'import.meta.url': '__importMetaUrl',
			'import.meta.resolve': '__importMetaResolve',
		},
		banner: {
			js: `
/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
const __importMetaUrl = require('url').pathToFileURL(__filename).href;
const __importMetaResolve = (specifier) => require('url').pathToFileURL(require.resolve(specifier)).href;
`.trimStart()
		},
		entryPoints: [
			'./src/spec-node/devContainersSpecCLI.ts',
		],
		tsconfig: 'tsconfig.json',
		outbase: 'src',
	};

	if (watch) {
		(await esbuild.context(options))
			.watch();
	} else {
		await esbuild.build(options);
	}

})().catch(() => process.exit(1));
