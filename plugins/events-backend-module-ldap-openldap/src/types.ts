/*
 * Copyright 2026 The Backstage Authors
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

/**
 * Topic published by the OpenLDAP accesslog poller and consumed by the LDAP
 * catalog provider. Treat payloads as change hints, not full entity state.
 *
 * @public
 */
export const LDAP_CHANGE_TOPIC = 'ldap.change';

/**
 * Normalized LDAP change hint.
 *
 * @public
 */
export type LdapChangeEvent = {
  operation: 'add' | 'modify' | 'delete' | 'rename';
  /** LDAP provider config id that should handle this event. */
  providerId: string;
  /** Target DN of the changed entry. */
  dn: string;
  /** Previous DN when operation is rename, if known. */
  previousDn?: string;
  /** Optional stable UUID/GUID when present on the audit entry. */
  entryId?: string;
  /** Best-effort classification for consumers. */
  objectClass?: 'user' | 'group' | 'unknown';
  /** Accesslog reqStart watermark for this change. */
  reqStart?: string;
};
