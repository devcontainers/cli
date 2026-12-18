/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { execFileSync } from 'child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

(process.platform === 'win32' ? describe.skip : describe)('updateUID.Dockerfile', () => {
	const passwd = [
		'root:x:0:0:root:/root:/bin/sh',
		'sync:x:5:0:sync:/sbin:/bin/sync', // Alpine has other accounts with primary GID 0.
		'other:x:2000:2100::/home/other:/bin/sh',
		'builddev:x:3000:2000::/home/builddev:/bin/sh',
		'dev:x:1000:1000::/home/dev:/bin/sh',
	].join('\n') + '\n';
	const group = 'root:x:0:\nshared:x:2000:\nother:x:2100:\ndev:x:1000:\n';
	const unchanged = { passwd, group, chown: [] };

	// Run the actual shell instruction against temporary account files and record chown without needing root.
	const dockerfile = readFileSync(join(__dirname, '../../scripts/updateUID.Dockerfile'), 'utf8');
	const run = /^RUN (.+)$/m.exec(dockerfile.replace(/\\\r?\n/g, ''));
	assert.ok(run);
	const script = `chown() { printf '%s\\n' "$@" >> chown; }\n${run[1].replaceAll('/etc/', './')}`;

	function update(user: string, uid: number | string, gid: number, users = passwd) {
		const dir = mkdtempSync(join(tmpdir(), 'devcontainers-update-uid-'));
		try {
			writeFileSync(join(dir, 'passwd'), users);
			writeFileSync(join(dir, 'group'), group);
			writeFileSync(join(dir, 'chown'), '');
			execFileSync('/bin/sh', ['-c', script], {
				cwd: dir,
				env: { REMOTE_USER: user, NEW_UID: String(uid), NEW_GID: String(gid) },
			});
			const read = (name: string) => readFileSync(join(dir, name), 'utf8');
			return { passwd: read('passwd'), group: read('group'), chown: read('chown').split('\n').slice(0, -1) };
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}

	it('keeps dev at UID 1000 when targeting UID 0 with Alpine passwd entries', () => {
		assert.deepStrictEqual(update('dev', 0, 0), unchanged);
	});

	it('never assigns UID 0 even if it is absent from passwd', () => {
		const users = passwd.replace(/^root:.*\n/, '');
		assert.deepStrictEqual(update('dev', 0, 4000, users), { ...unchanged, passwd: users });
		assert.deepStrictEqual(update('dev', '00', 4000, users), { ...unchanged, passwd: users });
	});

	it('keeps an explicitly selected root account', () => {
		assert.deepStrictEqual(update('root', 0, 0), unchanged);
	});

	it('skips a missing remote user', () => {
		assert.deepStrictEqual(update('missing', 4000, 4000), unchanged);
	});

	it('respects a UID collision even when another account has that GID', () => {
		assert.deepStrictEqual(update('dev', 2000, 4000), unchanged);
	});

	it('updates only the named account when the new UID is used solely as a GID', () => {
		assert.deepStrictEqual(update('dev', 2100, 4000), {
			passwd: passwd.replace(':1000:1000:', ':2100:4000:'),
			group: group.replace(':1000:', ':4000:'),
			chown: ['-R', '2100:4000', '/home/dev'],
		});
	});

	it('updates only the UID when the new GID is occupied', () => {
		assert.deepStrictEqual(update('dev', 4000, 2100), {
			passwd: passwd.replace(':1000:1000:', ':4000:1000:'),
			group,
			chown: ['-R', '4000:1000', '/home/dev'],
		});
	});

	it('treats the account name and home directory literally', () => {
		const home = '/home/dev work $HOME';
		const users = passwd + `d.v:x:1234:1000::${home}:/bin/sh\n`;
		assert.deepStrictEqual(update('d.v', 4000, 1000, users), {
			passwd: users.replace(':1234:1000:', ':4000:1000:'),
			group,
			chown: ['-R', '4000:1000', home],
		});
	});
});
