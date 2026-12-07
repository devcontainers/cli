import { execFile } from 'child_process';
import * as http from 'http';
import * as https from 'https';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'fs/promises';
import { AddressInfo } from 'net';
import { tmpdir } from 'os';
import { join } from 'path';
import { promisify } from 'util';

import { assert } from 'chai';

import { OCICollectionRef } from '../spec-configuration/containerCollectionsOCI';
import { getAuthLookupBlockedReason, isAllowedTokenServiceRealm, isOCIRegistryOrigin, parseCrossOriginAuthHosts, requestEnsureAuthenticated } from '../spec-configuration/httpOCIRegistry';
import { nullLog } from '../spec-utils/log';
import { createTestCommonParams } from './testUtils';

const execFileAsync = promisify(execFile);
const certificateFolder = join(__dirname, 'fixtures');
const certificatePath = join(certificateFolder, 'localhost-cert.pem');
const privateKeyPath = join(certificateFolder, 'localhost-key.pem');

async function getLocalhostCertificate() {
	try {
		return {
			cert: await readFile(certificatePath),
			key: await readFile(privateKeyPath),
		};
	} catch (error) {
		if (!(error instanceof Error) || !('code' in error) || error.code !== 'ENOENT') {
			throw error;
		}
	}

	await mkdir(certificateFolder, { recursive: true });
	await execFileAsync('openssl', [
		'req',
		'-x509',
		'-newkey', 'rsa:2048',
		'-nodes',
		'-keyout', privateKeyPath,
		'-out', certificatePath,
		'-days', '3650',
		'-subj', '/CN=localhost',
		'-addext', 'subjectAltName=DNS:localhost',
	]);
	return {
		cert: await readFile(certificatePath),
		key: await readFile(privateKeyPath),
	};
}

describe('OCI registry authentication', () => {
	describe('isAllowedTokenServiceRealm', () => {
		const cases = [
			{ realm: 'https://registry.example/token', registryUrl: 'https://registry.example/v2/', expected: true },
			{ realm: 'https://REGISTRY.EXAMPLE/token', registryUrl: 'https://registry.example/v2/', expected: true },
			{ realm: 'https://registry.example/token', registryUrl: 'https://registry.example:443/v2/', expected: true },
			{ realm: 'https://registry.example:8443/token', registryUrl: 'https://registry.example:8443/v2/', expected: true },
			{ realm: 'https://registry.example:8443/token', registryUrl: 'https://registry.example/v2/', expected: true },
			{ realm: 'https://registry.example/token', registryUrl: 'https://registry.example:5050/v2/', expected: true },
			{ realm: 'https://localhost:5001/token', registryUrl: 'http://localhost:5000/v2/', expected: true },
			{ realm: 'https://127.0.0.1:5001/token', registryUrl: 'https://127.0.0.1:5000/v2/', expected: true },
			{ realm: 'https://127.0.0.2/token', registryUrl: 'https://127.0.0.1/v2/', expected: false },
			{ realm: 'http://registry.example/token', registryUrl: 'https://registry.example/v2/', expected: false },
			{ realm: 'http://registry.example:8443/token', registryUrl: 'https://registry.example/v2/', expected: false },
			{ realm: 'http://localhost:5000/token', registryUrl: 'https://localhost:5000/v2/', expected: true },
			{ realm: 'http://localhost:5001/token', registryUrl: 'https://localhost:5000/v2/', expected: false },
			{ realm: 'https://gitlab.example/jwt/auth', registryUrl: 'https://registry.gitlab.example/v2/', expected: true },
			{ realm: 'https://GITLAB.EXAMPLE:8443/jwt/auth', registryUrl: 'https://registry.gitlab.example:5050/v2/', expected: true },
			{ realm: 'https://example.com/token', registryUrl: 'https://a.registry.example.com/v2/', expected: true },
			{ realm: 'https://registry.example.com/token', registryUrl: 'https://a.registry.example.com/v2/', expected: true },
			{ realm: 'https://example.co.uk/token', registryUrl: 'https://registry.example.co.uk/v2/', expected: true },
			{ realm: 'https://foo.github.io/token', registryUrl: 'https://registry.foo.github.io/v2/', expected: true },
			{ realm: 'http://gitlab.example/jwt/auth', registryUrl: 'https://registry.gitlab.example/v2/', expected: false },
			{ realm: 'https://gitlab.example/jwt/auth', registryUrl: 'https://notgitlab.example/v2/', expected: false },
			{ realm: 'https://auth.registry.example/token', registryUrl: 'https://registry.example/v2/', expected: false },
			{ realm: 'https://auth.example.com/token', registryUrl: 'https://registry.example.com/v2/', expected: false },
			{ realm: 'not-a-url', registryUrl: 'https://registry.example/v2/', expected: false },
			{ realm: '/token', registryUrl: 'https://registry.example/v2/', expected: false },
			{ realm: 'https://auth.docker.io/token', registryUrl: 'https://registry-1.docker.io/v2/', expected: true },
			{ realm: 'https://auth.docker.io/token', registryUrl: 'https://docker.io/v2/', expected: true },
			{ realm: 'https://auth.docker.io/token', registryUrl: 'https://attacker.example/v2/', expected: false },
			{ realm: 'http://auth.docker.io/token', registryUrl: 'https://registry-1.docker.io/v2/', expected: false },
			{ realm: 'https://gitlab.com/jwt/auth', registryUrl: 'https://registry.gitlab.com/v2/', expected: true },
			{ realm: 'https://gitlab.com/jwt/auth', registryUrl: 'https://attacker.example/v2/', expected: false },
			{ realm: 'https://ghcr.io/token', registryUrl: 'https://ghcr.io/v2/', expected: true },
			{ realm: 'https://ghcr.io/token', registryUrl: 'https://containers.example/v2/', expected: false },
			{ realm: 'https://registry.azurecr.io/oauth2/token', registryUrl: 'https://registry.azurecr.io/v2/', expected: true },
			{ realm: 'https://registry.azurecr.io/oauth2/token', registryUrl: 'https://containers.example/v2/', expected: false },
			{ realm: 'https://auth.docker.io.attacker.example/token', registryUrl: 'https://registry-1.docker.io/v2/', expected: false },
			{ realm: 'https://auth.docker.io:8443/token', registryUrl: 'https://registry-1.docker.io/v2/', expected: false },
			{ realm: 'http://127.0.0.1/token', registryUrl: 'https://attacker.example/v2/', expected: false },
			{ realm: 'http://169.254.169.254/token', registryUrl: 'https://attacker.example/v2/', expected: false },
		];

		for (const { realm, registryUrl, expected } of cases) {
			it(`${expected ? 'allows' : 'rejects'} '${realm}' for '${registryUrl}'`, () => {
				assert.equal(isAllowedTokenServiceRealm(realm, registryUrl), expected);
			});
		}

		it('allows an explicitly configured registry-to-auth-host mapping', () => {
			assert.isTrue(isAllowedTokenServiceRealm(
				'https://auth.example/token',
				'https://registry.example/v2/',
				['registry.example=auth.example'],
			));
		});
	});

	describe('public suffix parent domains', () => {
		const cases = [
			{ realm: 'https://com/token', registryUrl: 'https://registry.example.com/v2/' },
			{ realm: 'https://co.uk/token', registryUrl: 'https://registry.example.co.uk/v2/' },
			{ realm: 'https://example/token', registryUrl: 'https://registry.gitlab.example/v2/' },
			{ realm: 'https://github.io/token', registryUrl: 'https://foo.github.io/v2/' },
			{ realm: 'https://github.io/token', registryUrl: 'https://registry.foo.github.io/v2/' },
			{ realm: 'https://blogspot.com/token', registryUrl: 'https://foo.blogspot.com/v2/' },
			{ realm: 'https://foo.kawasaki.jp/token', registryUrl: 'https://registry.foo.kawasaki.jp/v2/' },
		];

		for (const { realm, registryUrl } of cases) {
			it(`rejects '${realm}' for '${registryUrl}' as 'differentHost'`, () => {
				assert.isFalse(isAllowedTokenServiceRealm(realm, registryUrl));
				assert.equal(getAuthLookupBlockedReason(new URL(registryUrl), new URL(realm)), 'differentHost');
			});
		}

		it('allows a public suffix with an explicitly configured mapping', () => {
			assert.isTrue(isAllowedTokenServiceRealm('https://github.io/token', 'https://foo.github.io/v2/', ['foo.github.io=github.io']));
		});
	});

	describe('getAuthLookupBlockedReason', () => {
		const cases = [
			{ realm: 'http://registry.example/token', registryUrl: 'https://registry.example/v2/', expected: 'httpRealm' },
			{ realm: 'http://registry.example:8443/token', registryUrl: 'https://registry.example/v2/', expected: 'httpRealm' },
			{ realm: 'http://gitlab.example/jwt/auth', registryUrl: 'https://registry.gitlab.example/v2/', expected: 'httpRealm' },
			{ realm: 'http://auth.example/token', registryUrl: 'https://registry.example/v2/', expected: 'httpRealm' },
			{ realm: 'https://registry.example/token', registryUrl: 'https://registry.example/v2/', expected: undefined },
			{ realm: 'https://registry.example:8443/token', registryUrl: 'https://registry.example/v2/', expected: undefined },
			{ realm: 'https://gitlab.example/jwt/auth', registryUrl: 'https://gitlab.example:5050/v2/', expected: undefined },
			{ realm: 'https://gitlab.example/jwt/auth', registryUrl: 'https://registry.gitlab.example/v2/', expected: undefined },
			{ realm: 'https://auth.docker.io/token', registryUrl: 'https://registry-1.docker.io/v2/', expected: undefined },
			{ realm: 'https://gitlab.example/jwt/auth', registryUrl: 'https://notgitlab.example/v2/', expected: 'differentHost' },
			{ realm: 'https://docker-auth.example/auth', registryUrl: 'https://docker.example/v2/', expected: 'differentHost' },
			{ realm: 'https://registry.example.attacker.example/token', registryUrl: 'https://registry.example/v2/', expected: 'differentHost' },
			{ realm: 'https://0.1/token', registryUrl: 'https://10.0.0.1/v2/', expected: 'differentHost' },
			{ realm: 'https://[::2]/token', registryUrl: 'https://[::1]/v2/', expected: 'differentHost' },
		];

		for (const { realm, registryUrl, expected } of cases) {
			it(`classifies '${realm}' for '${registryUrl}' as '${expected}'`, () => {
				assert.equal(getAuthLookupBlockedReason(new URL(registryUrl), new URL(realm)), expected);
			});
		}

		it('allows a configured cross-origin auth host', () => {
			assert.isUndefined(getAuthLookupBlockedReason(new URL('https://registry.example/v2/'), new URL('https://auth.example/token'), ['registry.example=auth.example']));
		});
	});

	describe('parseCrossOriginAuthHosts', () => {
		it('normalizes authorities and preserves ports', () => {
			const parsed = parseCrossOriginAuthHosts(['REGISTRY.EXAMPLE:8443=AUTH.EXAMPLE:9443']);
			assert.deepEqual([...parsed.get('registry.example:8443')!], ['auth.example:9443']);
		});

		for (const entry of [
			'auth.example',
			'=auth.example',
			'registry.example=',
			'https://registry.example=auth.example',
			'registry.example=https://auth.example',
			'registry.example/path=auth.example',
		]) {
			it(`rejects malformed mapping '${entry}'`, () => {
				assert.throws(() => parseCrossOriginAuthHosts([entry]));
			});
		}
	});

	describe('isOCIRegistryOrigin', () => {
		const ociRef: OCICollectionRef = {
			scheme: 'https',
			registry: 'registry.example',
			path: 'test/features',
			resource: 'registry.example/test/features',
			tag: 'latest',
			version: 'latest',
		};

		it('accepts the reference registry origin', () => {
			assert.isTrue(isOCIRegistryOrigin(new URL('https://registry.example/v2/'), ociRef));
		});

		it('rejects a different origin', () => {
			assert.isFalse(isOCIRegistryOrigin(new URL('https://uploads.example/v2/'), ociRef));
		});

		it('rejects a protocol downgrade on the reference authority', () => {
			assert.isFalse(isOCIRegistryOrigin(new URL('http://registry.example/v2/'), ociRef));
		});

		it('accepts both origins of a Docker Hub distribution alias redirect', () => {
			const dockerHubRef = {
				...ociRef,
				registry: 'docker.io',
			};
			assert.isTrue(isOCIRegistryOrigin(new URL('https://docker.io/v2/'), dockerHubRef));
			assert.isTrue(isOCIRegistryOrigin(new URL('https://registry-1.docker.io/v2/'), dockerHubRef));
		});
	});

	it('does not forward registry credentials to a cross-origin upload URL', async () => {
		const registry = 'registry.example';
		const originalAuthorization = 'Bearer original-registry-token';
		const uploadToken = 'upload-token';
		let uploadRequests = 0;
		let tokenRequests = 0;
		const uploadServer = http.createServer((request, response) => {
			if (request.url?.startsWith('/token')) {
				tokenRequests++;
				assert.equal(request.method, 'GET');
				assert.isUndefined(request.headers.authorization);
				response.end(JSON.stringify({ token: uploadToken }));
				return;
			}

			uploadRequests++;
			if (request.headers.authorization === `Bearer ${uploadToken}`) {
				response.writeHead(201);
				response.end();
				return;
			}
			assert.isUndefined(request.headers.authorization);
			const uploadPort = (uploadServer.address() as AddressInfo).port;
			response.writeHead(401, {
				'WWW-Authenticate': `Bearer realm="http://localhost:${uploadPort}/token",service="uploads.example",scope="repository:test:push"`,
			});
			response.end();
		});
		const uploadPort = await listen(uploadServer);
		const cachedAuthHeader = { [registry]: originalAuthorization };
		const params = {
			...createTestCommonParams(nullLog, { DEVCONTAINERS_OCI_AUTH: `${registry}|user|secret` }),
			cachedAuthHeader,
			ociAuthHardening: true,
		};
		const ociRef: OCICollectionRef = {
			scheme: 'https',
			registry,
			path: 'test/features',
			resource: `${registry}/test/features`,
			tag: 'latest',
			version: 'latest',
		};

		try {
			const result = await requestEnsureAuthenticated(params, {
				type: 'PUT',
				url: `http://localhost:${uploadPort}/upload`,
				headers: { authorization: originalAuthorization },
				data: Buffer.from('blob'),
			}, ociRef);

			assert.equal(result?.statusCode, 201);
			assert.equal(uploadRequests, 2);
			assert.equal(tokenRequests, 1);
			assert.equal(cachedAuthHeader[registry], originalAuthorization);
			assert.isTrue(params.ociAuthDiagnostics.registryRedirectWouldPreventCredentialForwarding);
		} finally {
			await close(uploadServer);
		}
	});

	it('does not answer a cross-origin Basic challenge with registry credentials', async () => {
		const registry = 'registry.example';
		let uploadRequests = 0;
		const uploadServer = http.createServer((request, response) => {
			uploadRequests++;
			assert.isUndefined(request.headers.authorization);
			response.writeHead(401, {
				'WWW-Authenticate': 'Basic realm="uploads.example"',
			});
			response.end();
		});
		const uploadPort = await listen(uploadServer);
		const params = {
			...createTestCommonParams(nullLog, { DEVCONTAINERS_OCI_AUTH: `${registry}|user|secret` }),
			ociAuthHardening: true,
		};
		const ociRef: OCICollectionRef = {
			scheme: 'https',
			registry,
			path: 'test/features',
			resource: `${registry}/test/features`,
			tag: 'latest',
			version: 'latest',
		};

		try {
			const result = await requestEnsureAuthenticated(params, {
				type: 'PUT',
				url: `http://localhost:${uploadPort}/upload`,
				headers: {},
			}, ociRef);

			assert.isUndefined(result);
			assert.equal(uploadRequests, 1);
			assert.isTrue(params.ociAuthDiagnostics.registryRedirectWouldPreventCredentialForwarding);
		} finally {
			await close(uploadServer);
		}
	});

	it('does not request a rejected bearer token realm', async () => {
		let registryRequests = 0;
		let tokenRequests = 0;
		const tokenServer = http.createServer((_request, response) => {
			tokenRequests++;
			response.end(JSON.stringify({ token: 'internal-secret' }));
		});
		const tokenPort = await listen(tokenServer);
		const registryServer = http.createServer((_request, response) => {
			registryRequests++;
			response.writeHead(401, {
				'WWW-Authenticate': `Bearer realm="http://localhost:${tokenPort}/token",service="attacker.example",scope="repository:test:pull"`,
			});
			response.end();
		});
		const registryPort = await listen(registryServer);

		try {
			const registry = `127.0.0.1:${registryPort}`;
			const ociRef: OCICollectionRef = {
				scheme: 'http',
				registry,
				path: 'test/features',
				resource: `${registry}/test/features`,
				tag: 'latest',
				version: 'latest',
			};
			const cachedAuthHeader: Record<string, string> = {};
			const params = createTestCommonParams(nullLog, {});

			const result = await requestEnsureAuthenticated({ ...params, cachedAuthHeader, ociAuthHardening: true }, {
				type: 'GET',
				url: `http://${registry}/v2/test/features/manifests/latest`,
				headers: {},
			}, ociRef);

			assert.isUndefined(result);
			assert.equal(registryRequests, 1);
			assert.equal(tokenRequests, 0);
			assert.notProperty(cachedAuthHeader, registry);
			assert.isTrue(params.ociAuthDiagnostics.authLookupWouldBeBlocked);
		} finally {
			await Promise.all([close(registryServer), close(tokenServer)]);
		}
	});

	it('records the kinds and reasons of blocked authentication lookups', async () => {
		let tokenRequests = 0;
		const registryServer = http.createServer((request, response) => {
			if (request.url?.startsWith('/token')) {
				tokenRequests++;
				response.end(JSON.stringify({ token: 'registry-token' }));
				return;
			}
			const registryPort = (registryServer.address() as AddressInfo).port;
			const realm = request.url?.startsWith('/v2/test/image/')
				? 'https://localhost:1/token'
				: `http://localhost:${registryPort}/token`;
			response.writeHead(401, {
				'WWW-Authenticate': `Bearer realm="${realm}",service="registry.example",scope="repository:test:pull"`,
			});
			response.end();
		});
		const registryPort = await listen(registryServer);
		const registry = `127.0.0.1:${registryPort}`;
		const logMessages: string[] = [];
		const output = {
			...nullLog,
			write: (text: string) => logMessages.push(text),
		};
		const params = { ...createTestCommonParams(output, {}), ociAuthHardening: true };
		const lookup = (path: string, ociAuthLookupKind: 'image' | 'feature') => requestEnsureAuthenticated({ ...params, ociAuthLookupKind }, {
			type: 'GET',
			url: `http://${registry}/v2/${path}/manifests/latest`,
			headers: {},
		}, {
			scheme: 'http',
			registry,
			path,
			resource: `${registry}/${path}`,
			tag: 'latest',
			version: 'latest',
		});

		try {
			assert.isUndefined(await lookup('test/image', 'image'));
			assert.isUndefined(await lookup('test/features', 'feature'));
			assert.isUndefined(await lookup('test/image', 'feature'));

			assert.equal(tokenRequests, 0);
			assert.deepEqual(params.ociAuthDiagnostics, {
				authLookupWouldBeBlocked: true,
				authLookupBlockedKinds: ['feature', 'image'],
				authLookupBlockedReasons: ['differentHost', 'httpRealm'],
				registryRedirectWouldPreventCredentialForwarding: false,
				authServerRedirect: false,
			});
			assert.lengthOf(logMessages.filter(message => message.includes('OCI auth diagnostics:')), 2);
		} finally {
			await close(registryServer);
		}
	});

	it('surfaces shadow diagnostics when hardening is disabled', async () => {
		const token = 'registry-token';
		const bearerScheme = 'Bearer';
		let redirectTargetRequests = 0;
		const redirectTargetServer = http.createServer((_request, response) => {
			redirectTargetRequests++;
			response.end(JSON.stringify({ token }));
		});
		const redirectTargetPort = await listen(redirectTargetServer);

		let tokenRequests = 0;
		const tokenServer = http.createServer((_request, response) => {
			tokenRequests++;
			response.writeHead(307, {
				location: `http://localhost:${redirectTargetPort}/token`,
			});
			response.end();
		});
		const tokenPort = await listen(tokenServer);

		let challengeRegistryRequests = 0;
		const challengeRegistryServer = http.createServer((_request, response) => {
			challengeRegistryRequests++;
			response.writeHead(401, {
				'WWW-Authenticate': `${bearerScheme} realm="http://localhost:${tokenPort}/token",service="attacker.example",scope="repository:test:pull"`,
			});
			response.end();
		});
		const challengeRegistryPort = await listen(challengeRegistryServer);

		let registryRequests = 0;
		const registryServer = http.createServer((request, response) => {
			registryRequests++;
			response.writeHead(307, {
				location: `http://localhost:${challengeRegistryPort}${request.url}`,
			});
			response.end();
		});
		const registryPort = await listen(registryServer);
		const registry = `127.0.0.1:${registryPort}`;
		const logMessages: string[] = [];
		const output = {
			...nullLog,
			write: (text: string) => logMessages.push(text),
		};

		try {
			const ociRef: OCICollectionRef = {
				scheme: 'http',
				registry,
				path: 'test/features',
				resource: `${registry}/test/features`,
				tag: 'latest',
				version: 'latest',
			};

			const result = await requestEnsureAuthenticated(createTestCommonParams(output, {}), {
				type: 'GET',
				url: `http://${registry}/v2/test/features/manifests/latest`,
				headers: {},
			}, ociRef);

			assert.equal(result?.statusCode, 401);
			assert.equal(registryRequests, 2);
			assert.equal(challengeRegistryRequests, 2);
			assert.equal(tokenRequests, 1);
			assert.equal(redirectTargetRequests, 1);
			assert.deepEqual(result?.ociAuthDiagnostics, {
				authLookupWouldBeBlocked: true,
				authLookupBlockedKinds: ['feature'],
				authLookupBlockedReasons: ['httpRealm'],
				registryRedirectWouldPreventCredentialForwarding: true,
				authServerRedirect: true,
			});
			assert.lengthOf(logMessages.filter(message => message.includes('OCI auth diagnostics:')), 3);
		} finally {
			await Promise.all([close(registryServer), close(challengeRegistryServer), close(tokenServer), close(redirectTargetServer)]);
		}
	});

	it('does not cache a token from a redirected authentication challenge under the original registry', async () => {
		const token = 'redirect-target-token';
		let challengeServerRequests = 0;
		let uploadRequests = 0;
		const challengeServer = http.createServer((request, response) => {
			challengeServerRequests++;
			const challengePort = (challengeServer.address() as AddressInfo).port;
			if (request.url?.startsWith('/token')) {
				response.end(JSON.stringify({ token }));
				return;
			}
			uploadRequests++;
			if (uploadRequests === 2) {
				response.writeHead(200);
				response.end();
				return;
			}
			response.writeHead(401, {
				'WWW-Authenticate': `Bearer realm="http://localhost:${challengePort}/token",service="uploads.example",scope="repository:test:push"`,
			});
			response.end();
		});
		const challengePort = await listen(challengeServer);

		let registryRequests = 0;
		const registryServer = http.createServer((request, response) => {
			registryRequests++;
			response.writeHead(307, {
				location: `http://localhost:${challengePort}${request.url}`,
			});
			response.end();
		});
		const registryPort = await listen(registryServer);
		const registry = `localhost:${registryPort}`;
		const cachedAuthHeader: Record<string, string> = {};
		const params = {
			...createTestCommonParams(nullLog, {}),
			cachedAuthHeader,
			ociAuthHardening: true,
		};
		const ociRef: OCICollectionRef = {
			scheme: 'http',
			registry,
			path: 'test/features',
			resource: `${registry}/test/features`,
			tag: 'latest',
			version: 'latest',
		};

		try {
			const result = await requestEnsureAuthenticated(params, {
				type: 'PUT',
				url: `http://${registry}/upload`,
				headers: {},
			}, ociRef);

			assert.equal(result?.statusCode, 200);
			assert.equal(registryRequests, 2);
			assert.equal(challengeServerRequests, 3);
			assert.notProperty(cachedAuthHeader, registry);
			assert.isTrue(params.ociAuthDiagnostics.registryRedirectWouldPreventCredentialForwarding);
		} finally {
			await Promise.all([close(registryServer), close(challengeServer)]);
		}
	});

	it('ignores cross-origin redirects that do not produce an auth challenge', async () => {
		const contentServer = http.createServer((_request, response) => {
			response.writeHead(200);
			response.end('blob');
		});
		const contentPort = await listen(contentServer);
		const registryServer = http.createServer((_request, response) => {
			response.writeHead(307, {
				location: `http://localhost:${contentPort}/blob`,
			});
			response.end();
		});
		const registryPort = await listen(registryServer);
		const registry = `127.0.0.1:${registryPort}`;

		try {
			const ociRef: OCICollectionRef = {
				scheme: 'http',
				registry,
				path: 'test/features',
				resource: `${registry}/test/features`,
				tag: 'latest',
				version: 'latest',
			};
			const params = createTestCommonParams(nullLog, {});

			const result = await requestEnsureAuthenticated(params, {
				type: 'GET',
				url: `http://${registry}/v2/test/features/blobs/sha256:test`,
				headers: {},
			}, ociRef);

			assert.equal(result?.statusCode, 200);
			assert.isFalse(params.ociAuthDiagnostics.registryRedirectWouldPreventCredentialForwarding);
		} finally {
			await Promise.all([close(registryServer), close(contentServer)]);
		}
	});

	for (const { title, registryHost, allowCrossOriginAuthHost } of [
		{ title: 'an explicitly configured auth host', registryHost: '127.0.0.1', allowCrossOriginAuthHost: true },
		{ title: 'an auth host on another port of the registry host', registryHost: 'localhost', allowCrossOriginAuthHost: false },
	]) {
		it(`forwards a refresh token to ${title}`, async () => {
			const token = 'registry-token';
			const refreshToken = 'registry-refresh-token';
			const bearerScheme = 'Bearer';
			let tokenRequests = 0;
			const tokenServer = https.createServer(await getLocalhostCertificate(), async (request, response) => {
				tokenRequests++;
				try {
					const chunks: Buffer[] = [];
					for await (const chunk of request) {
						chunks.push(chunk as Buffer);
					}
					const body = new URLSearchParams(Buffer.concat(chunks).toString());
					assert.equal(request.method, 'POST');
					assert.equal(body.get('refresh_token'), refreshToken);
					response.end(JSON.stringify({ token }));
				} catch (err) {
					response.destroy(err as Error);
				}
			});
			const tokenPort = await listen(tokenServer);

			let registryRequests = 0;
			const registryServer = http.createServer((request, response) => {
				registryRequests++;
				if (request.headers.authorization === `${bearerScheme} ${token}`) {
					response.writeHead(200);
					response.end();
					return;
				}
				response.writeHead(401, {
					'WWW-Authenticate': `${bearerScheme} realm="https://localhost:${tokenPort}/token",service="registry.example",scope="repository:test:pull"`,
				});
				response.end();
			});
			const registryPort = await listen(registryServer);
			const registry = `${registryHost}:${registryPort}`;
			const dockerConfig = await mkdtemp(join(tmpdir(), 'devcontainers-oci-auth-'));
			await writeFile(join(dockerConfig, 'config.json'), JSON.stringify({
				auths: {
					[registry]: {
						auth: '',
						identitytoken: refreshToken,
					},
				},
			}));

			try {
				const { stdout } = await execFileAsync(process.execPath, [
					'-r',
					'ts-node/register',
					join(__dirname, 'httpOCIRegistryRefreshTokenClient.ts'),
				], {
					cwd: join(__dirname, '..', '..'),
					encoding: 'utf8',
					env: {
						...process.env,
						DOCKER_CONFIG: dockerConfig,
						NODE_EXTRA_CA_CERTS: certificatePath,
						TEST_REGISTRY: registry,
						TEST_ALLOWED_CROSS_ORIGIN_AUTH_HOST: allowCrossOriginAuthHost ? `${registry}=localhost:${tokenPort}` : '',
						TS_NODE_PROJECT: join(__dirname, 'tsconfig.json'),
					},
				});
				const result = JSON.parse(stdout);

				assert.equal(result.statusCode, 200);
				assert.equal(registryRequests, 2);
				assert.equal(tokenRequests, 1);
				assert.deepEqual(result.ociAuthDiagnostics, {
					authLookupWouldBeBlocked: false,
					authLookupBlockedKinds: [],
					authLookupBlockedReasons: [],
					registryRedirectWouldPreventCredentialForwarding: false,
					authServerRedirect: false,
				});
			} finally {
				await rm(dockerConfig, { recursive: true });
				await Promise.all([close(registryServer), close(tokenServer)]);
			}
		});
	}

	it('does not follow redirects from a bearer token realm', async () => {
		let redirectTargetRequests = 0;
		const redirectTargetServer = http.createServer((_request, response) => {
			redirectTargetRequests++;
			response.end(JSON.stringify({ token: 'internal-secret' }));
		});
		const redirectTargetPort = await listen(redirectTargetServer);

		let registryRequests = 0;
		const registryServer = http.createServer((request, response) => {
			registryRequests++;
			if (request.url?.startsWith('/token')) {
				response.writeHead(302, { location: `http://localhost:${redirectTargetPort}/token` });
				response.end();
				return;
			}

			const registryPort = (registryServer.address() as AddressInfo).port;
			response.writeHead(401, {
				'WWW-Authenticate': `Bearer realm="http://localhost:${registryPort}/token",service="localhost:${registryPort}",scope="repository:test:pull"`,
			});
			response.end();
		});
		const registryPort = await listen(registryServer);
		const registry = `localhost:${registryPort}`;

		try {
			const ociRef: OCICollectionRef = {
				scheme: 'http',
				registry,
				path: 'test/features',
				resource: `${registry}/test/features`,
				tag: 'latest',
				version: 'latest',
			};

			const result = await requestEnsureAuthenticated({
				...createTestCommonParams(nullLog, { DEVCONTAINERS_OCI_AUTH: `${registry}|user|token` }),
				ociAuthHardening: true,
			}, {
				type: 'GET',
				url: `http://${registry}/v2/test/features/manifests/latest`,
				headers: {},
			}, ociRef);

			assert.isUndefined(result);
			assert.equal(registryRequests, 2);
			assert.equal(redirectTargetRequests, 0);
		} finally {
			await Promise.all([close(registryServer), close(redirectTargetServer)]);
		}
	});

	it('encodes bearer token service and scope query values', async () => {
		const service = 'registry.example&injected=service#fragment';
		const scope = 'repository:test:pull&injected=scope#fragment';
		const token = 'registry-token';
		let registryRequests = 0;
		let tokenRequests = 0;
		const registryServer = http.createServer((request, response) => {
			const registryPort = (registryServer.address() as AddressInfo).port;
			if (request.url?.startsWith('/token')) {
				tokenRequests++;
				const tokenUrl = new URL(request.url, `http://localhost:${registryPort}`);
				assert.equal(tokenUrl.searchParams.get('existing'), 'value');
				assert.equal(tokenUrl.searchParams.get('service'), service);
				assert.equal(tokenUrl.searchParams.get('scope'), scope);
				assert.isFalse(tokenUrl.searchParams.has('injected'));
				response.end(JSON.stringify({ token }));
				return;
			}

			registryRequests++;
			if (request.headers.authorization === `Bearer ${token}`) {
				response.writeHead(200);
				response.end();
				return;
			}

			response.writeHead(401, {
				'WWW-Authenticate': `Bearer realm="http://localhost:${registryPort}/token?existing=value#realm-fragment",service="${service}",scope="${scope}"`,
			});
			response.end();
		});
		const registryPort = await listen(registryServer);
		const registry = `localhost:${registryPort}`;

		try {
			const ociRef: OCICollectionRef = {
				scheme: 'http',
				registry,
				path: 'test/features',
				resource: `${registry}/test/features`,
				tag: 'latest',
				version: 'latest',
			};

			const result = await requestEnsureAuthenticated({
				...createTestCommonParams(nullLog, { DEVCONTAINERS_OCI_AUTH: `${registry}|user|token` }),
			}, {
				type: 'GET',
				url: `http://${registry}/v2/test/features/manifests/latest`,
				headers: {},
			}, ociRef);

			assert.equal(result?.statusCode, 200);
			assert.equal(registryRequests, 2);
			assert.equal(tokenRequests, 1);
		} finally {
			await close(registryServer);
		}
	});
});

function listen(server: http.Server): Promise<number> {
	return new Promise((resolve, reject) => {
		server.once('error', reject);
		server.listen(0, '127.0.0.1', () => {
			server.removeListener('error', reject);
			resolve((server.address() as AddressInfo).port);
		});
	});
}

function close(server: http.Server): Promise<void> {
	return new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
}