/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Runs TypeScript sources without a build step (e.g., `mocha -r ./build/ts-register.js`) using tsx. This does not
// type-check; `yarn type-check` covers the tests. tsx would otherwise read the solution-style tsconfig.json, which
// applies to no files, and use different semantics than the build (e.g., for class fields and strict mode).
process.env.TSX_TSCONFIG_PATH ??= require('path').join(__dirname, '..', 'tsconfig.base.json');
require('tsx/cjs');
