/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

export type OCIAuthLookupKind = 'image' | 'feature' | 'template';

// Why OCI auth hardening would block a token realm, checked in this order:
// - httpRealm: The realm does not use HTTPS (only allowed on the registry's own localhost authority).
// - differentHost: The realm is neither on the registry's hostname (any port) nor on a parent domain of it below
//   its public suffix (e.g., registry.example.com and example.com, but not github.io for foo.github.io), and no
//   cross-origin auth host mapping allows it.
export type OCIAuthLookupBlockedReason = 'httpRealm' | 'differentHost';

export interface OCIAuthDiagnostics {
	authLookupWouldBeBlocked: boolean;
	authLookupBlockedKinds: OCIAuthLookupKind[];
	authLookupBlockedReasons: OCIAuthLookupBlockedReason[];
	registryRedirectWouldPreventCredentialForwarding: boolean;
	authServerRedirect: boolean;
}

export function createOCIAuthDiagnostics(): OCIAuthDiagnostics {
	return {
		authLookupWouldBeBlocked: false,
		authLookupBlockedKinds: [],
		authLookupBlockedReasons: [],
		registryRedirectWouldPreventCredentialForwarding: false,
		authServerRedirect: false,
	};
}
