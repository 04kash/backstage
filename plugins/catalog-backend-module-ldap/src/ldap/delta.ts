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

import { Entity, GroupEntity, UserEntity } from '@backstage/catalog-model';
import { Entry } from 'ldapts';
import { GroupConfig, UserConfig, VendorConfig } from './config';
import { LDAP_DN_ANNOTATION } from './constants';
import { LdapClient } from './client';
import { defaultGroupTransformer, defaultUserTransformer } from './read';
import { GroupTransformer, UserTransformer } from './types';
import { LdapVendor } from './vendors';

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

function memberNamesFromEntry(
  entry: Entry,
  vendor: LdapVendor,
  attributeName: string | undefined,
): string[] {
  if (!attributeName) {
    return [];
  }
  return vendor
    .decodeStringAttribute(entry, attributeName)
    .map(value => rdnValue(value))
    .filter(Boolean);
}

/**
 * Applies membership and hierarchy fields for a group delta using only the
 * attributes on that group entry (and configured user/group bases).
 *
 * Full-org `resolveOrgRelations` still runs on scheduled sync; this keeps
 * event deltas coherent for the changed group and its direct members.
 */
function applyGroupDeltaRelations(
  group: GroupEntity,
  entry: Entry,
  vendor: LdapVendor,
  groupConfig: GroupConfig,
  groupConfigs: GroupConfig[],
): void {
  const memberDns = groupConfig.map.members
    ? vendor.decodeStringAttribute(entry, groupConfig.map.members)
    : [];

  const members: string[] = [];
  const children: string[] = [];
  for (const memberDn of memberDns) {
    if (findGroupConfig(memberDn, groupConfigs)) {
      children.push(rdnValue(memberDn));
    } else {
      members.push(rdnValue(memberDn));
    }
  }
  group.spec.members = members;
  group.spec.children = children;

  if (groupConfig.map.memberOf) {
    const parents = vendor
      .decodeStringAttribute(entry, groupConfig.map.memberOf)
      .map(value => rdnValue(value))
      .filter(Boolean);
    group.spec.parent = parents.length === 1 ? parents[0] : undefined;
  } else {
    group.spec.parent = undefined;
  }
}

/**
 * Reads a single LDAP DN and transforms it into catalog entities for a delta.
 * Also returns related member users when the DN is a group.
 *
 * Honors the configured user/group search filter and attribute list. Entries
 * that exist but do not match the filter are reported as missing so consumers
 * can remove previously ingested entities.
 *
 * @internal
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
): Promise<{ entities: Entity[]; missing: boolean }> {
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
    return { entities: [], missing: true };
  }

  const entities: Entity[] = [];

  if (userConfig) {
    const entry = await searchConfiguredEntry(client, dn, userConfig.options);
    if (entry) {
      const user = await userTransformer(vendor, userConfig, entry);
      if (user) {
        user.spec.memberOf = memberNamesFromEntry(
          entry,
          vendor,
          userConfig.map.memberOf,
        );
        entities.push(user);
      }
    }
  }

  if (groupConfig) {
    const entry = await searchConfiguredEntry(client, dn, groupConfig.options);
    if (entry) {
      const group = await groupTransformer(vendor, groupConfig, entry);
      if (group) {
        applyGroupDeltaRelations(
          group,
          entry,
          vendor,
          groupConfig,
          options.groups,
        );
        entities.push(group);

        // Refresh direct member users so memberOf stays usable after
        // membership changes.
        const memberDns = groupConfig.map.members
          ? vendor.decodeStringAttribute(entry, groupConfig.map.members)
          : [];
        for (const memberDn of memberDns) {
          const memberUserConfig = findUserConfig(memberDn, options.users);
          if (!memberUserConfig) {
            continue;
          }
          const memberEntry = await searchConfiguredEntry(
            client,
            memberDn,
            memberUserConfig.options,
          );
          if (!memberEntry) {
            continue;
          }
          const memberUser = await userTransformer(
            vendor,
            memberUserConfig,
            memberEntry,
          );
          if (memberUser) {
            memberUser.spec.memberOf = memberNamesFromEntry(
              memberEntry,
              vendor,
              memberUserConfig.map.memberOf,
            );
            entities.push(memberUser);
          }
        }
      }
    }
  }

  return { entities, missing: entities.length === 0 };
}

/**
 * Builds a sparse entity used only for delta removals.
 *
 * @internal
 */
export function sparseEntityForDn(
  dn: string,
  kind: 'User' | 'Group',
): UserEntity | GroupEntity {
  const name = rdnValue(dn);
  if (kind === 'User') {
    return {
      apiVersion: 'backstage.io/v1beta1',
      kind: 'User',
      metadata: {
        name,
        annotations: { [LDAP_DN_ANNOTATION]: dn },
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
      annotations: { [LDAP_DN_ANNOTATION]: dn },
    },
    spec: {
      type: 'team',
      children: [],
    },
  };
}
