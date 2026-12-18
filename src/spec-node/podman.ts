/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *--------------------------------------------------------------------------------------------*/

// Even --pod=new:... creates an infra container that owns the user namespace.
const namespaceConflicts = new Set(['--uidmap', '--gidmap', '--subuidname', '--subgidname', '--pod', '--pod-id-file']);

// These options can take a separate value that looks like a flag, e.g. --label --userns=host.
const stringOptions = new Set([
	'-e', '--env', '--env-file', '--env-merge', '-l', '--label', '--label-file', '--annotation',
	'--entrypoint', '--health-cmd', '--health-startup-cmd',
]);

/**
 * Return the last --userns value or PODMAN_USERNS. An empty string also covers
 * mappings from a pod or ID options. Only `undefined` lets the CLI choose a namespace.
 */
export function getPodmanUserNamespace(runArgs: readonly string[] | undefined, env: NodeJS.ProcessEnv): string | undefined {
	const args = runArgs || [];
	// Podman ignores an empty environment default, but honors an explicit --userns=.
	let userns = env.PODMAN_USERNS || undefined;
	let hasPod = false;
	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		if (arg === '--') {
			break;
		}
		if (stringOptions.has(arg)) {
			i++;
			continue;
		}
		const [option] = arg.split('=', 1);
		if (option === '--userns' || namespaceConflicts.has(option)) {
			const value = arg === option ? args[++i] ?? '' : arg.slice(option.length + 1);
			if (option === '--userns') {
				userns = value;
			} else if (option === '--pod') {
				hasPod = !!value;
			} else {
				return '';
			}
		}
	}
	return hasPod ? '' : userns;
}
