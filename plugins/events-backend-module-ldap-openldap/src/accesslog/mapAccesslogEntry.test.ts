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

import { computeRenamedDn, mapAccesslogEntry } from './mapAccesslogEntry';

describe('mapAccesslogEntry', () => {
  const bases = {
    providerId: 'default',
    userBaseDns: ['ou=people,dc=example,dc=org'],
    groupBaseDns: ['ou=groups,dc=example,dc=org'],
  };

  it('maps successful user modify audits', () => {
    expect(
      mapAccesslogEntry(
        {
          dn: 'reqStart=20260101120000.000000Z,cn=accesslog',
          objectClass: ['auditModify', 'auditWrite'],
          reqType: 'modify',
          reqDN: 'uid=alice,ou=people,dc=example,dc=org',
          reqResult: '0',
          reqStart: '20260101120000.000000Z',
          reqEntryUUID: '11111111-1111-1111-1111-111111111111',
        },
        bases,
      ),
    ).toEqual({
      operation: 'modify',
      providerId: 'default',
      dn: 'uid=alice,ou=people,dc=example,dc=org',
      entryId: '11111111-1111-1111-1111-111111111111',
      objectClass: 'user',
      reqStart: '20260101120000.000000Z',
    });
  });

  it('maps group deletes and skips failed results', () => {
    expect(
      mapAccesslogEntry(
        {
          dn: 'reqStart=20260101120001.000000Z,cn=accesslog',
          objectClass: ['auditDelete', 'auditWrite'],
          reqType: 'delete',
          reqDN: 'cn=engineering,ou=groups,dc=example,dc=org',
          reqResult: '0',
          reqStart: '20260101120001.000000Z',
        },
        bases,
      ),
    ).toMatchObject({
      operation: 'delete',
      objectClass: 'group',
      dn: 'cn=engineering,ou=groups,dc=example,dc=org',
    });

    expect(
      mapAccesslogEntry(
        {
          dn: 'reqStart=20260101120002.000000Z,cn=accesslog',
          objectClass: ['auditModify', 'auditWrite'],
          reqType: 'modify',
          reqDN: 'uid=alice,ou=people,dc=example,dc=org',
          reqResult: '32',
          reqStart: '20260101120002.000000Z',
        },
        bases,
      ),
    ).toBeUndefined();
  });

  it('maps modrdn to rename with previous and new DN', () => {
    expect(
      mapAccesslogEntry(
        {
          dn: 'reqStart=20260101120003.000000Z,cn=accesslog',
          objectClass: ['auditModrdn', 'auditWrite'],
          reqType: 'modrdn',
          reqDN: 'uid=alice,ou=people,dc=example,dc=org',
          reqNewRDN: 'uid=alice.smith',
          reqResult: '0',
          reqStart: '20260101120003.000000Z',
        },
        bases,
      ),
    ).toEqual({
      operation: 'rename',
      providerId: 'default',
      dn: 'uid=alice.smith,ou=people,dc=example,dc=org',
      previousDn: 'uid=alice,ou=people,dc=example,dc=org',
      objectClass: 'user',
      reqStart: '20260101120003.000000Z',
    });
  });

  it('maps modrdn with a new superior', () => {
    expect(
      mapAccesslogEntry(
        {
          dn: 'reqStart=20260101120004.000000Z,cn=accesslog',
          objectClass: ['auditModrdn', 'auditWrite'],
          reqType: 'modrdn',
          reqDN: 'uid=bob,ou=people,dc=example,dc=org',
          reqNewRDN: 'uid=bob',
          reqNewSuperior: 'ou=contractors,dc=example,dc=org',
          reqResult: '0',
          reqStart: '20260101120004.000000Z',
        },
        bases,
      ),
    ).toMatchObject({
      operation: 'rename',
      previousDn: 'uid=bob,ou=people,dc=example,dc=org',
      dn: 'uid=bob,ou=contractors,dc=example,dc=org',
    });
  });

  it('computes renamed DNs', () => {
    expect(
      computeRenamedDn(
        'uid=alice,ou=people,dc=example,dc=org',
        'uid=alice.smith',
      ),
    ).toBe('uid=alice.smith,ou=people,dc=example,dc=org');
    expect(
      computeRenamedDn(
        'uid=alice,ou=people,dc=example,dc=org',
        'uid=alice',
        'ou=alumni,dc=example,dc=org',
      ),
    ).toBe('uid=alice,ou=alumni,dc=example,dc=org');
  });
});
