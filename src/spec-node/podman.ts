/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *--------------------------------------------------------------------------------------------*/

// Even --pod=new:... creates an infra container that owns the user namespace.
const namespaceConflicts = new Set(['--uidmap', '--gidmap', '--subuidname', '--subgidname', '--pod', '--pod-id-file']);

// Podman 6 run options (including inherited flags) that don't consume the next argument.
// Other long options can take a value that looks like a flag, e.g. --cidfile --userns=host.
const booleanOptions = new Set([
	'--detach', '--disable-content-trust', '--env-host', '--help', '--http-proxy', '--init', '--interactive',
	'--no-healthcheck', '--no-hostname', '--no-hosts', '--oom-kill-disable', '--passwd', '--privileged',
	'--publish-all', '--quiet', '--read-only', '--read-only-tmpfs', '--replace', '--rm', '--rmi', '--rootfs',
	'--sig-proxy', '--syslog', '--tls-verify', '--trace', '--transient-store', '--tty', '--unsetenv-all',
]);

/**
 * Return the last user and --userns value (defaulting to PODMAN_USERNS), and whether
 * the caller controls the ID mapping independently of the host user's UID and GID.
 */
export function getPodmanRunOptions(runArgs: readonly string[] | undefined, env: NodeJS.ProcessEnv) {
	const args = runArgs || [];
	// Podman ignores an empty environment default, but honors an explicit --userns=.
	let userns = env.PODMAN_USERNS || undefined;
	let user: string | undefined;
	const mappings = new Set<string>();
	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		if (arg === '--') {
			break;
		}
		if (!arg.startsWith('--')) {
			// Short booleans can precede a single value-taking option, e.g. -iudev or -iu dev.
			const short = /^-[diPqt]*([acehlmpuvw])/.exec(arg);
			if (short) {
				const value = arg === short[0] ? args[++i] ?? '' : arg.slice(short[0].length).replace(/^=/, '');
				if (short[1] === 'u') {
					user = value;
				}
			}
			continue;
		}
		const [option] = arg.split('=', 1);
		if (booleanOptions.has(option)) {
			continue;
		}
		const value = arg === option ? args[++i] ?? '' : arg.slice(option.length + 1);
		if (option === '--userns') {
			userns = value;
		} else if (option === '--user') {
			user = value;
		} else if (namespaceConflicts.has(option)) {
			if (value) {
				mappings.add(option);
			} else if (option !== '--uidmap' && option !== '--gidmap') {
				// Only the two repeatable options accumulate ranges instead of replacing them.
				mappings.delete(option);
			}
		}
	}
	// Plain keep-id (including a size limit) still maps the caller to the host IDs.
	// Joining a namespace or specifying target IDs can map the caller to different IDs.
	const hasIdMapping = mappings.size > 0 || /^(container|ns):|[:,][ug]id(mapping)?=/.test(userns || '');
	return { user, userns, hasIdMapping };
}
