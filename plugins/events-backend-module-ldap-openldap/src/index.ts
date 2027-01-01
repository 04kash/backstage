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
 * PoC events-backend module that polls OpenLDAP accesslog and publishes
 * ldap.change hints for the LDAP catalog provider.
 *
 * @packageDocumentation
 */

export { eventsModuleLdapOpenldapAccesslog as default } from './service/eventsModuleLdapOpenldapAccesslog';
export { OpenLdapAccesslogEventPublisher } from './publisher/OpenLdapAccesslogEventPublisher';
export { mapAccesslogEntry } from './accesslog/mapAccesslogEntry';
export { LDAP_CHANGE_TOPIC, type LdapChangeEvent } from './types';
