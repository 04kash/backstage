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

import { Entry } from 'ldapts';
import { LdapChangeEvent } from '../types';

function asString(value: Entry[string] | undefined): string | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (Array.isArray(value)) {
    const first = value[0];
    if (first === undefined || first === null) {
      return undefined;
    }
    return Buffer.isBuffer(first) ? first.toString('utf8') : String(first);
  }
  return Buffer.isBuffer(value) ? value.toString('utf8') : String(value);
}

function asStringArray(value: Entry[string] | undefined): string[] {
  if (value === undefined || value === null) {
    return [];
  }
  const values = Array.isArray(value) ? value : [value];
  return values.map(v => (Buffer.isBuffer(v) ? v.toString('utf8') : String(v)));
}

function mapOperation(entry: Entry): LdapChangeEvent['operation'] | undefined {
  const objectClasses = asStringArray(entry.objectClass).map(v =>
    v.toLowerCase(),
  );
  const reqType = asString(entry.reqType)?.toLowerCase();

  if (objectClasses.includes('auditadd') || reqType === 'add') {
    return 'add';
  }
  if (objectClasses.includes('auditmodify') || reqType === 'modify') {
    return 'modify';
  }
  if (objectClasses.includes('auditdelete') || reqType === 'delete') {
    return 'delete';
  }
  if (
    objectClasses.includes('auditmodrdn') ||
    reqType === 'modrdn' ||
    reqType === 'moddn'
  ) {
    return 'rename';
  }
  return undefined;
}

function classifyDn(
  dn: string,
  userBaseDns: string[],
  groupBaseDns: string[],
): LdapChangeEvent['objectClass'] {
  const normalized = dn.toLowerCase();
  if (userBaseDns.some(base => normalized.endsWith(base.toLowerCase()))) {
    return 'user';
  }
  if (groupBaseDns.some(base => normalized.endsWith(base.toLowerCase()))) {
    return 'group';
  }
  return 'unknown';
}

/**
 * Builds the post-rename DN from OpenLDAP accesslog modrdn fields.
 *
 * OpenLDAP records the pre-rename DN in `reqDN`, the new RDN in `reqNewRDN`,
 * and an optional new parent in `reqNewSuperior`.
 *
 * @internal
 */
export function computeRenamedDn(
  previousDn: string,
  newRdn: string,
  newSuperior?: string,
): string {
  if (newSuperior) {
    return `${newRdn},${newSuperior}`;
  }
  const comma = previousDn.indexOf(',');
  if (comma < 0) {
    return newRdn;
  }
  return `${newRdn}${previousDn.slice(comma)}`;
}

/**
 * Maps an OpenLDAP accesslog audit entry into a catalog change hint.
 *
 * @public
 */
export function mapAccesslogEntry(
  entry: Entry,
  options: {
    providerId: string;
    userBaseDns?: string[];
    groupBaseDns?: string[];
  },
): LdapChangeEvent | undefined {
  const reqResult = asString(entry.reqResult);
  if (reqResult !== undefined && reqResult !== '0') {
    return undefined;
  }

  const operation = mapOperation(entry);
  const reqDn = asString(entry.reqDN);
  if (!operation || !reqDn) {
    return undefined;
  }

  let dn = reqDn;
  let previousDn: string | undefined;
  if (operation === 'rename') {
    const newRdn = asString(entry.reqNewRDN);
    if (!newRdn) {
      return undefined;
    }
    previousDn = reqDn;
    dn = computeRenamedDn(reqDn, newRdn, asString(entry.reqNewSuperior));
  }

  return {
    operation,
    providerId: options.providerId,
    dn,
    previousDn,
    entryId: asString(entry.reqEntryUUID) ?? asString(entry.entryUUID),
    objectClass: classifyDn(
      dn,
      options.userBaseDns ?? [],
      options.groupBaseDns ?? [],
    ),
    reqStart: asString(entry.reqStart),
  };
}
