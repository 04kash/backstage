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
import { LDAP_DN_ANNOTATION, LDAP_UUID_ANNOTATION } from './constants';
import { LdapOrgMirror } from './orgMirror';

function user(name: string, dn: string, uid = `${name}-uuid`): UserEntity {
  return {
    apiVersion: 'backstage.io/v1beta1',
    kind: 'User',
    metadata: {
      name,
      annotations: {
        [LDAP_DN_ANNOTATION]: dn,
        [LDAP_UUID_ANNOTATION]: uid,
      },
    },
    spec: { profile: {}, memberOf: [] },
  };
}

function group(name: string, dn: string): GroupEntity {
  return {
    apiVersion: 'backstage.io/v1beta1',
    kind: 'Group',
    metadata: {
      name,
      annotations: {
        [LDAP_DN_ANNOTATION]: dn,
        [LDAP_UUID_ANNOTATION]: `${name}-uuid`,
      },
    },
    spec: { type: 'team', children: [], members: [] },
  };
}

describe('LdapOrgMirror', () => {
  const aliceDn = 'uid=alice,ou=people,dc=example,dc=org';
  const bobDn = 'uid=bob,ou=people,dc=example,dc=org';
  const engDn = 'cn=engineering,ou=groups,dc=example,dc=org';

  it('resolves membership so removed users lose memberOf', async () => {
    const mirror = new LdapOrgMirror();
    mirror.replaceFromFullRead({
      users: [user('alice', aliceDn), user('bob', bobDn)],
      userMemberOf: new Map([
        [aliceDn, new Set([engDn])],
        [bobDn, new Set([engDn])],
      ]),
      groups: [group('engineering', engDn)],
      groupMemberOf: new Map([[engDn, new Set()]]),
      groupMember: new Map([[engDn, new Set([aliceDn, bobDn])]]),
    });

    await mirror.resolveChanged();

    // Remove bob from the group.
    mirror.upsertEntry({
      dn: engDn,
      kind: 'Group',
      entity: group('engineering', engDn),
      groupMemberOf: [],
      groupMembers: [aliceDn],
    });
    mirror.upsertEntry({
      dn: bobDn,
      kind: 'User',
      entity: user('bob', bobDn),
      userMemberOf: [],
    });

    const { changed } = await mirror.resolveChanged({
      forceIncludeDns: [engDn, bobDn],
    });

    const bob = changed.find(
      e => e.kind === 'User' && e.metadata.name === 'bob',
    ) as UserEntity;
    const eng = changed.find(
      e => e.kind === 'Group' && e.metadata.name === 'engineering',
    ) as GroupEntity;

    expect(bob.spec.memberOf).toEqual([]);
    // Full sync leaves Group.spec.members unset; membership is carried on
    // User.spec.memberOf (and Group parent/children) after resolveOrgRelations.
    expect(eng.spec.members).toBeUndefined();
    expect(eng.spec.children).toEqual([]);

    const { changed: aliceChanged } = await mirror.resolveChanged({
      forceIncludeDns: [aliceDn],
    });
    const alice = aliceChanged.find(
      e => e.kind === 'User' && e.metadata.name === 'alice',
    ) as UserEntity;
    expect(alice.spec.memberOf).toEqual(['group:default/engineering']);
  });

  it('removes by cached transformed name, not RDN', async () => {
    const mirror = new LdapOrgMirror();
    const mapped = user('mapped-alice', aliceDn);
    mirror.replaceFromFullRead({
      users: [mapped],
      userMemberOf: new Map(),
      groups: [],
      groupMemberOf: new Map(),
      groupMember: new Map(),
    });
    await mirror.resolveChanged();

    const removal = mirror.removalEntity(aliceDn, 'alice-uuid');
    expect(removal).toMatchObject({
      kind: 'User',
      metadata: { name: 'mapped-alice' },
    });
  });
});
