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
import { LDAP_DN_ANNOTATION, LDAP_UUID_ANNOTATION } from './constants';
import { resolveOrgRelations } from './relations';
import { DeltaEntryUpdate, sparseEntityForIdentity } from './delta';

/** @internal */
export type CachedOrgIdentity = {
  kind: 'User' | 'Group';
  name: string;
  uid?: string;
};

/**
 * In-process mirror of LDAP org entities + raw DN relation maps.
 *
 * Seeded by full sync; updated by event deltas; always re-runs
 * {@link resolveOrgRelations} so relation semantics match full sync.
 *
 * @internal
 */
export class LdapOrgMirror {
  private usersByDn = new Map<string, UserEntity>();
  private groupsByDn = new Map<string, GroupEntity>();
  private userMemberOf = new Map<string, Set<string>>();
  private groupMemberOf = new Map<string, Set<string>>();
  private groupMember = new Map<string, Set<string>>();
  private identityByDn = new Map<string, CachedOrgIdentity>();
  private dnByUid = new Map<string, string>();
  private lastFingerprints = new Map<string, string>();

  replaceFromFullRead(input: {
    users: UserEntity[];
    userMemberOf: Map<string, Set<string>>;
    groups: GroupEntity[];
    groupMemberOf: Map<string, Set<string>>;
    groupMember: Map<string, Set<string>>;
  }): void {
    this.usersByDn.clear();
    this.groupsByDn.clear();
    this.userMemberOf = cloneMapOfSets(input.userMemberOf);
    this.groupMemberOf = cloneMapOfSets(input.groupMemberOf);
    this.groupMember = cloneMapOfSets(input.groupMember);
    this.identityByDn.clear();
    this.dnByUid.clear();
    this.lastFingerprints.clear();

    for (const user of input.users) {
      const dn = user.metadata.annotations?.[LDAP_DN_ANNOTATION];
      if (!dn) {
        continue;
      }
      this.usersByDn.set(dn, cloneUser(user));
      this.rememberIdentity(user);
    }
    for (const group of input.groups) {
      const dn = group.metadata.annotations?.[LDAP_DN_ANNOTATION];
      if (!dn) {
        continue;
      }
      this.groupsByDn.set(dn, cloneGroup(group));
      this.rememberIdentity(group);
    }
  }

  upsertEntry(update: DeltaEntryUpdate): CachedOrgIdentity | undefined {
    const previous = this.identityByDn.get(update.dn);

    if (update.kind === 'User') {
      this.groupsByDn.delete(update.dn);
      this.groupMember.delete(update.dn);
      this.groupMemberOf.delete(update.dn);
      this.usersByDn.set(update.dn, cloneUser(update.entity as UserEntity));
      this.userMemberOf.set(update.dn, new Set(update.userMemberOf ?? []));
    } else {
      this.usersByDn.delete(update.dn);
      this.userMemberOf.delete(update.dn);
      this.groupsByDn.set(update.dn, cloneGroup(update.entity as GroupEntity));
      this.groupMemberOf.set(update.dn, new Set(update.groupMemberOf ?? []));
      this.groupMember.set(update.dn, new Set(update.groupMembers ?? []));
    }

    this.rememberIdentity(update.entity);
    return previous;
  }

  removeDn(dn: string): CachedOrgIdentity | undefined {
    const previous = this.identityByDn.get(dn);
    this.usersByDn.delete(dn);
    this.groupsByDn.delete(dn);
    this.userMemberOf.delete(dn);
    this.groupMemberOf.delete(dn);
    this.groupMember.delete(dn);
    // Drop reverse edges so renamed/deleted DNs do not linger in peer maps.
    for (const members of this.userMemberOf.values()) {
      members.delete(dn);
    }
    for (const parents of this.groupMemberOf.values()) {
      parents.delete(dn);
    }
    for (const members of this.groupMember.values()) {
      members.delete(dn);
    }
    this.forgetIdentity(dn);
    this.lastFingerprints.delete(dn);
    return previous;
  }

  isEmpty(): boolean {
    return this.usersByDn.size === 0 && this.groupsByDn.size === 0;
  }

  resolveIdentity(dn: string, entryId?: string): CachedOrgIdentity | undefined {
    const dnFromUid = entryId ? this.dnByUid.get(entryId) : undefined;
    return (
      this.identityByDn.get(dn) ??
      (dnFromUid ? this.identityByDn.get(dnFromUid) : undefined)
    );
  }

  removalEntity(dn: string, entryId?: string): Entity | undefined {
    const identity = this.resolveIdentity(dn, entryId);
    if (!identity) {
      return undefined;
    }
    return sparseEntityForIdentity(identity.kind, identity.name, dn);
  }

  /**
   * Runs resolveOrgRelations on the full mirror and returns entities that
   * changed since the last resolve (plus any DNs forceIncluded).
   */
  async resolveChanged(options?: { forceIncludeDns?: string[] }): Promise<{
    users: UserEntity[];
    groups: GroupEntity[];
    changed: Entity[];
  }> {
    const users = [...this.usersByDn.values()].map(cloneUser);
    const groups = [...this.groupsByDn.values()].map(cloneGroup);

    // Clear relation fields before resolve (same as raw transformers).
    for (const user of users) {
      user.spec.memberOf = [];
    }
    for (const group of groups) {
      group.spec.members = undefined;
      group.spec.children = [];
      group.spec.parent = undefined;
    }

    await resolveOrgRelations(groups, users, {
      userMemberOf: this.userMemberOf,
      groupMemberOf: this.groupMemberOf,
      groupMember: this.groupMember,
    });

    // Write resolved entities back into mirror maps (keyed by DN).
    this.usersByDn.clear();
    this.groupsByDn.clear();
    for (const user of users) {
      const dn = user.metadata.annotations?.[LDAP_DN_ANNOTATION];
      if (dn) {
        this.usersByDn.set(dn, cloneUser(user));
        this.rememberIdentity(user);
      }
    }
    for (const group of groups) {
      const dn = group.metadata.annotations?.[LDAP_DN_ANNOTATION];
      if (dn) {
        this.groupsByDn.set(dn, cloneGroup(group));
        this.rememberIdentity(group);
      }
    }

    const force = new Set(
      (options?.forceIncludeDns ?? []).map(d => d.toLowerCase()),
    );
    const changed: Entity[] = [];
    const nextFingerprints = new Map<string, string>();

    for (const [dn, user] of this.usersByDn) {
      const fp = fingerprint(user);
      nextFingerprints.set(dn, fp);
      if (force.has(dn.toLowerCase()) || this.lastFingerprints.get(dn) !== fp) {
        changed.push(cloneUser(user));
      }
    }
    for (const [dn, group] of this.groupsByDn) {
      const fp = fingerprint(group);
      nextFingerprints.set(dn, fp);
      if (force.has(dn.toLowerCase()) || this.lastFingerprints.get(dn) !== fp) {
        changed.push(cloneGroup(group));
      }
    }

    this.lastFingerprints = nextFingerprints;
    return { users, groups, changed };
  }

  private rememberIdentity(entity: UserEntity | GroupEntity): void {
    const dn = entity.metadata.annotations?.[LDAP_DN_ANNOTATION];
    if (!dn) {
      return;
    }
    const uid = entity.metadata.annotations?.[LDAP_UUID_ANNOTATION];
    this.identityByDn.set(dn, {
      kind: entity.kind,
      name: entity.metadata.name,
      uid,
    });
    if (uid) {
      this.dnByUid.set(uid, dn);
    }
  }

  private forgetIdentity(dn: string): void {
    const cached = this.identityByDn.get(dn);
    this.identityByDn.delete(dn);
    if (cached?.uid) {
      this.dnByUid.delete(cached.uid);
    }
  }
}

function cloneMapOfSets(
  input: Map<string, Set<string>>,
): Map<string, Set<string>> {
  return new Map([...input.entries()].map(([k, v]) => [k, new Set(v)]));
}

function cloneUser(user: UserEntity): UserEntity {
  return {
    ...user,
    metadata: {
      ...user.metadata,
      annotations: { ...user.metadata.annotations },
    },
    spec: {
      ...user.spec,
      profile: user.spec.profile ? { ...user.spec.profile } : {},
      memberOf: [...(user.spec.memberOf ?? [])],
    },
  };
}

function cloneGroup(group: GroupEntity): GroupEntity {
  return {
    ...group,
    metadata: {
      ...group.metadata,
      annotations: { ...group.metadata.annotations },
    },
    spec: {
      ...group.spec,
      profile: group.spec.profile ? { ...group.spec.profile } : undefined,
      members: group.spec.members ? [...group.spec.members] : undefined,
      children: [...(group.spec.children ?? [])],
      parent: group.spec.parent,
    },
  };
}

function fingerprint(entity: UserEntity | GroupEntity): string {
  if (entity.kind === 'User') {
    return JSON.stringify({
      name: entity.metadata.name,
      memberOf: [...(entity.spec.memberOf ?? [])].sort(),
      profile: entity.spec.profile,
    });
  }
  return JSON.stringify({
    name: entity.metadata.name,
    type: entity.spec.type,
    parent: entity.spec.parent,
    members: [...(entity.spec.members ?? [])].sort(),
    children: [...(entity.spec.children ?? [])].sort(),
    profile: entity.spec.profile,
  });
}
