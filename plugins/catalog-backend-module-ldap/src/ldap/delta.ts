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

import { GroupEntity, UserEntity } from '@backstage/catalog-model';
import { Entry } from 'ldapts';
import { GroupConfig, UserConfig, VendorConfig } from './config';
import { LDAP_DN_ANNOTATION } from './constants';
import { LdapClient } from './client';
import { defaultGroupTransformer, defaultUserTransformer } from './read';
import { GroupTransformer, UserTransformer } from './types';
import { LdapVendor } from './vendors';

/** @internal */
export type DeltaEntryUpdate = {
  dn: string;
  kind: 'User' | 'Group';
  entity: UserEntity | GroupEntity;
  userMemberOf?: string[];
  groupMemberOf?: string[];
  groupMembers?: string[];
};

/** @internal */
export function rdnValue(dn: string): string {
  const first = dn.split(',')[0] ?? dn;
  const eq = first.indexOf('=');
  return decodeURIComponent(eq >= 0 ? first.slice(eq + 1) : first).trim();
}

function dnMatchesBase(dn: string, baseDn: string): boolean {
  const normalizedDn = dn.toLowerCase();
  const normalizedBase = baseDn.toLowerCase();
  return (
    normalizedDn === normalizedBase ||
    normalizedDn.endsWith(`,${normalizedBase}`)
  );
}

function findUserConfig(
  dn: string,
  configs: UserConfig[],
): UserConfig | undefined {
  return configs.find(cfg => dnMatchesBase(dn, cfg.dn));
}

function findGroupConfig(
  dn: string,
  configs: GroupConfig[],
): GroupConfig | undefined {
  return configs.find(cfg => dnMatchesBase(dn, cfg.dn));
}

async function resolveVendor(
  client: LdapClient,
  vendorConfig: VendorConfig | undefined,
): Promise<LdapVendor> {
  const vendorDefaults = await client.getVendor();
  return {
    dnAttributeName:
      vendorConfig?.dnAttributeName ?? vendorDefaults.dnAttributeName,
    uuidAttributeName:
      vendorConfig?.uuidAttributeName ?? vendorDefaults.uuidAttributeName,
    decodeStringAttribute: vendorDefaults.decodeStringAttribute,
  };
}

function searchFilter(filter: UserConfig['options']['filter']): string {
  if (typeof filter === 'string' && filter.length > 0) {
    return filter;
  }
  return '(objectClass=*)';
}

function searchAttributes(
  attributes: UserConfig['options']['attributes'],
): string[] | undefined {
  if (!attributes || attributes === '*') {
    return undefined;
  }
  if (Array.isArray(attributes)) {
    return attributes.length > 0 ? attributes.map(String) : undefined;
  }
  return [String(attributes)];
}

async function searchConfiguredEntry(
  client: LdapClient,
  dn: string,
  options: UserConfig['options'] | GroupConfig['options'],
): Promise<Entry | undefined> {
  const { searchEntries } = await client.search(dn, {
    scope: 'base',
    filter: searchFilter(options.filter),
    attributes: searchAttributes(options.attributes),
  });
  return searchEntries[0];
}

/**
 * Reads one LDAP DN with configured filters/attributes for a catalog delta.
 *
 * Returns a mirror update (relations empty on the entity; raw edges separate)
 * or `missing: true` when the entry is absent or excluded by filter.
 *
 * @internal
 */
export async function readLdapDeltaEntry(
  client: LdapClient,
  dn: string,
  options: {
    users: UserConfig[];
    groups: GroupConfig[];
    vendor?: VendorConfig;
    userTransformer?: UserTransformer;
    groupTransformer?: GroupTransformer;
    kindHint?: 'user' | 'group' | 'unknown';
  },
): Promise<{ missing: true } | { missing: false; update: DeltaEntryUpdate }> {
  const vendor = await resolveVendor(client, options.vendor);
  const userTransformer = options.userTransformer ?? defaultUserTransformer;
  const groupTransformer = options.groupTransformer ?? defaultGroupTransformer;

  const userConfig =
    options.kindHint !== 'group'
      ? findUserConfig(dn, options.users)
      : undefined;
  const groupConfig =
    options.kindHint !== 'user'
      ? findGroupConfig(dn, options.groups)
      : undefined;

  if (!userConfig && !groupConfig) {
    return { missing: true };
  }

  if (userConfig) {
    const entry = await searchConfiguredEntry(client, dn, userConfig.options);
    if (entry) {
      const entity = await userTransformer(vendor, userConfig, entry);
      if (entity) {
        entity.spec.memberOf = [];
        const entryDn = entity.metadata.annotations?.[LDAP_DN_ANNOTATION] ?? dn;
        const userMemberOf = userConfig.map.memberOf
          ? vendor.decodeStringAttribute(entry, userConfig.map.memberOf)
          : [];
        return {
          missing: false,
          update: {
            dn: entryDn,
            kind: 'User',
            entity,
            userMemberOf,
          },
        };
      }
    }
  }

  if (groupConfig) {
    const entry = await searchConfiguredEntry(client, dn, groupConfig.options);
    if (entry) {
      const entity = await groupTransformer(vendor, groupConfig, entry);
      if (entity) {
        entity.spec.members = undefined;
        entity.spec.children = [];
        entity.spec.parent = undefined;
        const entryDn = entity.metadata.annotations?.[LDAP_DN_ANNOTATION] ?? dn;
        return {
          missing: false,
          update: {
            dn: entryDn,
            kind: 'Group',
            entity,
            groupMemberOf: groupConfig.map.memberOf
              ? vendor.decodeStringAttribute(entry, groupConfig.map.memberOf)
              : [],
            groupMembers: groupConfig.map.members
              ? vendor.decodeStringAttribute(entry, groupConfig.map.members)
              : [],
          },
        };
      }
    }
  }

  return { missing: true };
}

/**
 * @internal
 * @deprecated Use {@link readLdapDeltaEntry}; kept for transitional call sites.
 */
export async function readLdapDeltaEntities(
  client: LdapClient,
  dn: string,
  options: {
    users: UserConfig[];
    groups: GroupConfig[];
    vendor?: VendorConfig;
    userTransformer?: UserTransformer;
    groupTransformer?: GroupTransformer;
    kindHint?: 'user' | 'group' | 'unknown';
  },
): Promise<{ entities: Array<UserEntity | GroupEntity>; missing: boolean }> {
  const result = await readLdapDeltaEntry(client, dn, options);
  if (result.missing) {
    return { entities: [], missing: true };
  }
  return { entities: [result.update.entity], missing: false };
}

/**
 * Builds a sparse entity used only for delta removals with a known catalog name.
 *
 * @internal
 */
export function sparseEntityForIdentity(
  kind: 'User' | 'Group',
  name: string,
  dn?: string,
): UserEntity | GroupEntity {
  if (kind === 'User') {
    return {
      apiVersion: 'backstage.io/v1beta1',
      kind: 'User',
      metadata: {
        name,
        annotations: dn ? { [LDAP_DN_ANNOTATION]: dn } : {},
      },
      spec: {
        profile: {},
        memberOf: [],
      },
    };
  }
  return {
    apiVersion: 'backstage.io/v1beta1',
    kind: 'Group',
    metadata: {
      name,
      annotations: dn ? { [LDAP_DN_ANNOTATION]: dn } : {},
    },
    spec: {
      type: 'team',
      children: [],
    },
  };
}

/**
 * @internal
 * @deprecated Prefer {@link sparseEntityForIdentity}.
 */
export function sparseEntityForDn(
  dn: string,
  kind: 'User' | 'Group',
): UserEntity | GroupEntity {
  return sparseEntityForIdentity(kind, rdnValue(dn), dn);
}
