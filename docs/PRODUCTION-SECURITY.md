# Production security boundaries

> [!IMPORTANT]
> **This document describes the dormant HTTP transport, not the shipped one.**
> The product exposes stdio only: an MCP client spawns `servicenow-mcp` and
> speaks JSON-RPC over that process's stdin and stdout. There is no endpoint to
> configure, no service to start, and no bearer token to set, and
> `servicenow-mcp-setup` registers every client that way. The HTTP runtime this
> document assumes still compiles and is still tested, but nothing on the CLI
> path reaches it — see
> [the dormant HTTP transport](ENTERPRISE-RELEASE-BOUNDARY.md#the-dormant-http-transport).
> Sections about profiles, credentials, table access, field policy, and tool
> behavior are transport-independent and remain accurate.

This document is the production boundary contract for the ServiceNow MCP V2
HTTP process. It supplements the container and profile-credential guides; it
does not turn the application into a TLS terminator, reverse proxy, firewall,
DNS policy engine, or secret manager.

The supported deployment is private and single-owner. No installation command,
startup mode, or container entry point creates a tunnel or public endpoint.
Public-tunnel products are not a production boundary and must not be started
automatically. Private ChatGPT connectivity is a separately validated adapter,
not an application startup side effect.

## HTTP authentication is optional and off by default

**As of 2.0 the `/mcp` endpoint is unauthenticated unless you configure it.**
The service requires and verifies a bearer token only when `MCP_BEARER_TOKEN`
is set in its environment. With that variable absent it starts, logs a warning
to stderr, and serves every request that reaches it.

What that means concretely:

- **Any process running as the service's user can use it.** There is no
  credential to steal because there is no credential to present. A local
  program, a malicious dependency in an unrelated project, a script the user
  pastes into a terminal — each of these can call `/mcp` and exercise whatever
  ServiceNow access the configured profiles grant, under the operator's own
  audit identity.
- **The remaining boundary is narrow and specific.** It is the listen address
  (`MCP_HOST`, `127.0.0.1` by default), the `Host` and `Origin` allowlists
  (`MCP_ALLOWED_HOSTS` / `MCP_ALLOWED_ORIGINS`, both fail-closed), the
  admission and rate limits, and the per-profile table and field policy.
  Together those stop a remote host and stop a web page in the user's browser.
  None of them distinguishes one local process from another.
- **It does not weaken the ServiceNow credential itself.** That still lives in
  an owner-only `0600` file as a reference or an AES-256-GCM envelope, and
  `SN_PROFILE_ENCRYPTION_KEY` is still injected separately. The change is that
  reaching the *service* no longer requires anything, and the service uses that
  credential on the caller's behalf.
- **Audit records are unchanged in shape.** `MCP_OWNER_ID` and `MCP_CLIENT_ID`
  still label every record and default to `local-owner` / `local-client` when
  unset. They were always configuration rather than proof of identity; with no
  bearer they attribute a request to the configured owner without establishing
  that the request came from them.

Do not run unauthenticated off loopback. Binding `MCP_HOST` to a routable
address without `MCP_BEARER_TOKEN` publishes your ServiceNow access to the
network.

### Turning authentication on

Set `MCP_BEARER_TOKEN` in the service environment to a random value of 32-4096
bearer characters (`A-Za-z0-9._~+/-`, optional `=` padding), restart, and send
it from every client:

```
Authorization: Bearer <the MCP_BEARER_TOKEN value>
```

The token is compared as a SHA-256 digest with a timing-safe comparison, before
MCP parsing, profile lookup, tool dispatch, or any ServiceNow credential
access. Missing, duplicated, malformed, and unknown tokens all fail identically
with `401` and `WWW-Authenticate: Bearer`.

An empty `MCP_BEARER_TOKEN` is a startup failure, not a way to switch
authentication off — a half-applied secret injection stops the service rather
than quietly opening the port. `servicenow-mcp-setup` does not generate a
token; provision it the same way as every other runtime secret below.

`servicenow-mcp-setup doctor` reports which of the two modes an install is in
under the `http authentication` check.

For deployments that terminate TLS at a proxy or expose the endpoint beyond one
machine — the container, private-ChatGPT, and release-validation paths in this
repository all do — set `MCP_BEARER_TOKEN`. The rest of this document assumes
it is set.

## TLS termination

The Node.js process serves HTTP/1.1 and does not terminate TLS. For every
non-loopback deployment, terminate TLS at an operator-managed reverse proxy,
load balancer, ingress, or private-access gateway with all of these properties:

- accept TLS 1.2 or TLS 1.3 only; prefer TLS 1.3 and disable TLS 1.0/1.1;
- use a certificate whose names match the advertised MCP authority, automate
  renewal, and alert before expiry;
- redirect cleartext public traffic to HTTPS or, preferably, do not expose a
  cleartext listener at all;
- forward upstream with HTTP/1.1 to a loopback or private listener; and
- protect the termination-to-process hop with loopback, a dedicated private
  network plus ingress policy, or authenticated encryption. A routable shared
  network is not an equivalent trust boundary.

TLS authenticates the endpoint; it does not replace `MCP_BEARER_TOKEN`.
Browser CORS and `Host` admission likewise do not authenticate a caller. When
`MCP_BEARER_TOKEN` is unset, nothing authenticates a caller at all.

## Reverse proxy and client identity contract

There is deliberately no trusted-proxy mode in the application. It never uses
`Forwarded`, `X-Forwarded-For`, `X-Real-IP`, `X-Forwarded-Host`, or
`X-Forwarded-Proto` to determine identity, authority, scheme, or rate-limit
source. The application-level source is only the direct TCP peer reported by
`request.socket.remoteAddress`.

At the last trusted proxy hop:

1. Remove every inbound `Forwarded` and `X-Forwarded-*`/`X-Real-IP` value. Do
   not append an untrusted value and do not forward client-supplied identity
   headers to the MCP process.
2. Send exactly one `Host` header in a form listed in `MCP_ALLOWED_HOSTS`.
3. Enforce original-client IP allowlists, connection limits, and rate limits at
   the proxy. Behind a proxy, all application pre-authentication source limits
   intentionally see the proxy peer, not the original client.
4. Allow the proxy or orchestrator, and no other workload, to connect to the
   MCP listen port. Health endpoints are unauthenticated lifecycle signals and
   need the same network isolation.

Do not use a forwarded address in audit attribution. The authenticated
single-owner context comes from the operator-configured `MCP_OWNER_ID` and
`MCP_CLIENT_ID`; those non-secret identifiers are not accepted from request
headers.

### Exact `Host` behavior

Every request, including health and unknown routes, must contain exactly one
syntactically valid raw `Host` authority. Missing, duplicate, or malformed
values receive HTTP 400. A valid but unapproved authority receives HTTP 421
before routing, authentication, or body parsing.

`MCP_ALLOWED_HOSTS` is a comma-separated list of one to 128 exact authorities.
It supports no wildcard or suffix matching. Hostnames are normalized to lower
case and an optional terminal dot is removed, but ports remain part of the
contract. Configure the exact form the final proxy sends, for example
`mcp.example.com` and/or `mcp.example.com:443`; do not derive it from
`X-Forwarded-Host`. When `MCP_ALLOWED_HOSTS` is omitted, only authorities safely
derived from the bind address and accepted socket are allowed, which is not a
substitute for explicit configuration behind a proxy.

The reserved `mcp-health.internal` authority is accepted only on
`/health/live` and `/health/ready` from a loopback TCP peer. It never admits
`/mcp` and must not be added to `MCP_ALLOWED_HOSTS`.

### Exact `Origin` behavior

Non-browser clients may omit `Origin`. If present, there must be exactly one
HTTP(S) origin containing no credentials, path, query, or fragment. It must
exactly match an entry in `MCP_ALLOWED_ORIGINS`; otherwise the request receives
HTTP 400 for malformed input or HTTP 403 for an unapproved origin. There is no
wildcard or reflected-origin mode.

An MCP CORS preflight additionally requires `POST` and only the documented
request headers. CORS is a browser boundary, not authorization: it governs what
a *browser* will let a page do, and a non-browser client on the same machine
sends whatever headers it likes. Where `MCP_BEARER_TOKEN` is set, the bearer
remains required for the subsequent `/mcp` request; where it is not, the
`Host`/`Origin` allowlists are the only thing a browser has to defeat, and a
local process has nothing to defeat.

## Secret injection and storage

Never put a bearer token, password, OAuth client secret, API key, profile
encryption key, ciphertext, or provider reference in an image layer, Dockerfile
`ARG`/`ENV`, committed manifest, command argument, shell history, diagnostic
bundle, or log field.

Inject secrets at runtime from the orchestrator or approved secret manager.
The built-in provider adapter reads canonical `SN_*` environment references;
an embedding deployment may supply another provider-neutral resolver. Restrict
secret-read permission to the runtime identity and scope each ServiceNow secret
to the profile that uses it. Treat process-environment and orchestrator
inspection permissions as secret-reading permissions.

Current profile administration writes only a structured secret reference or an
AES-256-GCM encrypted envelope. Read-compatible V1 `env:...` references may be
loaded and migrate to structured references on the next write; legacy plaintext
is rejected. Encrypted profile data lives in an owner-only directory/file
(`0700`/`0600` where POSIX permissions are available), and
`SN_PROFILE_ENCRYPTION_KEY` is injected separately. Do not store that key next
to the encrypted profile. Mount profile storage read-only for the serving
process unless a separate, tightly scoped administration job is actively
performing an out-of-band rotation.

Use `servicenow-mcp-profile create`, `rotate`, `inspect`, and `remove` for
profile administration. Protected values enter through non-echoed or bounded
standard input, never credential-bearing CLI options. The MCP `sn_profile`
tool is inspection-only and returns non-secret metadata.

### Rotation procedure

1. Create a replacement credential or encryption key in the authoritative
   secret system without revoking the old value.
2. Update the runtime secret reference, or use `servicenow-mcp-profile rotate`
   to atomically replace the encrypted envelope/reference. Keep the profile
   encryption key separate from both old and new profile files.
3. Roll or restart serving processes when an injected environment value or
   mounted profile file changes; the process does not promise live environment
   or file watching. Provider adapters may refresh in place only when their
   deployment contract explicitly guarantees it.
4. Verify authentication with the explicitly named profile, verify logs and
   diagnostics contain no protected value, then revoke the old credential.
5. Rotate `MCP_BEARER_TOKEN`, where it is configured, by replacing the runtime
   secret and rolling all replicas as one controlled change. Do not accept both
   tokens indefinitely. Removing the variable does not deny access — it makes
   the endpoint unauthenticated, so treat "revoke the bearer" as "replace it".

Application JSON-line events are designed to contain bounded identifiers,
outcomes, reasons, and latency—not request authorization, ServiceNow
credentials, profile references, ciphertext, or response bodies. Configure the
TLS proxy, orchestrator, and log collector to redact `Authorization`, cookies,
API-key headers, request/response bodies, environment dumps, and query strings.
Disable debug middleware that records complete headers or bodies. Redaction at
the application is not a reason to retain secret-bearing proxy access logs.

## Network and DNS boundaries

Application validation and infrastructure network policy are both required.
Use default-deny ingress and egress at the workload identity, namespace,
security-group, firewall, or service-mesh layer.

| Direction | Allow only | Deny or isolate |
| --- | --- | --- |
| Inbound to TLS edge | Approved private connector and operator/client networks on TCP 443 | Direct public access when the release is private; all other ports |
| Edge to MCP process | Exact proxy/orchestrator identities to the configured MCP port | Internet clients, peer workloads, and bypass routes around TLS/authentication |
| Lifecycle probes | Orchestrator/proxy to `/health/live` and `/health/ready` | Public health scraping and using health as an MCP access path |
| MCP to ServiceNow | TCP 443 to the exact approved instance origins for configured profiles | Cleartext HTTP, arbitrary internet destinations, and unapproved ServiceNow tenants |
| DNS | The designated recursive resolver(s), using only the transport the platform requires | Arbitrary external resolvers and workload-controlled DNS overrides |
| Optional dependencies | Explicit secret-provider or log-export endpoints required by the deployment | Cloud metadata, control-plane APIs, and unrelated internal services |

The client constructs ServiceNow API paths on the configured HTTPS origin.
Runtime-added profiles accept ServiceNow SaaS hostnames or an operator-set
`SN_ALLOWED_INSTANCE_HOSTS` entry. That variable is a hostname admission check
for runtime-added profiles only: operator-loaded profile files may intentionally
name other HTTPS origins, and neither path pins DNS answers or destination IPs.
It is not a firewall.

Constrain every DNS answer and redirect at the egress layer. Block loopback,
link-local (including cloud metadata), multicast, and private address ranges
unless an approved self-hosted ServiceNow deployment requires an exact range.
If private ServiceNow is required, allow the smallest stable hostname and CIDR
set, route it through controlled DNS, and review changes before deployment.
DNS policy must cover UDP and TCP resolution, or the platform's approved
encrypted resolver transport, so a fallback path cannot bypass the allowlist.

ServiceNow table allowlists are a separate application-data boundary.
Per-profile `tableAccess` rules authorize application data; `SN_ALLOWED_READ_TABLES`,
`SN_ALLOWED_WRITE_TABLES`, and `SN_TABLE_ACCESS_TARGETS` are mapped only into
the explicit `SN_PROFILE_NAME` environment profile when no profile file exists.
These rules do not grant network reachability. Conversely, network reachability
to an instance does not authorize a table or tool.

## Canonical deployment example

The following is a name-and-source map, not a file containing secret values.
Replace every angle-bracket entry through runtime secret/config injection.

```text
MCP_HOST=127.0.0.1
MCP_PORT=3000
MCP_ALLOWED_HOSTS=mcp.example.com,mcp.example.com:443
MCP_ALLOWED_ORIGINS=https://approved-browser.example
MCP_BEARER_TOKEN=<runtime-secret:MCP_BEARER_TOKEN>
MCP_OWNER_ID=owner-production
MCP_CLIENT_ID=private-mcp-client

SN_PROFILE_NAME=prod
SN_INSTANCE=https://acme.service-now.com
SN_AUTH_TYPE=oauth
SN_GRANT_TYPE=client_credentials
SN_CLIENT_ID=<runtime-config:ServiceNow-OAuth-client-id>
SN_CLIENT_SECRET=<runtime-secret:SN_CLIENT_SECRET>
SN_PROFILE_ENCRYPTION_KEY=<runtime-secret:SN_PROFILE_ENCRYPTION_KEY>
SN_ALLOWED_INSTANCE_HOSTS=acme.service-now.com
SN_ALLOWED_READ_TABLES=incident,problem,change_request
SN_ALLOWED_WRITE_TABLES=incident,change_request
SN_TABLE_ACCESS_TARGETS=<runtime-config:reviewed-target-catalog>
SN_METADATA_CACHE_TTL_MS=86400000
SN_METADATA_CACHE_TABLES=sys_glide_object,sys_dictionary,sys_db_object,sys_app,sys_plugins,sys_metadata*,sys_flow*,sys_script,sys_script_include,sys_ui_script,sys_script_client,sys_ws_operation,sys_module
```

Metadata caching works in every auth mode, including the client_credentials
profile above. Its freshness check reads the cached table's row count and newest
row by `sys_updated_on`, as the instance stores it, so it needs no timezone and
no username. The only access it needs is the ServiceNow read permission of the
user the credential runs as, on the cached table itself. It needs no
`tableAccess` grant, so do not widen `readTables` for it. Cached entries are
partitioned by instance and credential identity; `sn_schema` results are also
partitioned by profile and effective policy, so a narrower profile never sees a
wider one's schema.

The partition is the credential, not the ServiceNow user it runs as. A cache
hit re-reads only the table's watermark, so the run-as user's permissions on
the cached rows are not evaluated again until the entry is refetched. Revoking
read on a whole table shows on the next metadata read, because the watermark
read is refused; an `sn_schema` result already cached is still served until it
expires (5 minutes by default, up to 1 hour). Tightening ServiceNow row- or
field-level ACLs does not move the watermark, so rows cached before the change
are served for up to one TTL: by default 24 hours for metadata (configurable up
to 7 days) and 5 minutes for `sn_schema`. This concerns the instance's ACLs
only. A profile's `tableAccess` and `fieldPolicy` are applied on every call,
cached or not, so profiles that share a credential share cached rows but never
each other's permissions. A metadata entry keeps the TTL of the profile
that stored it, so another profile on the same credential with a shorter TTL
can be served it for the longer one. After re-mapping a client_credentials
application or API key to another user, or tightening that user's roles or
ACLs, restart the server or rotate the secret. `force_recache: true` is not a
substitute: it refreshes only the read it is passed on, not the credential's
whole cache.

`sys_properties` is deliberately absent from that list. Rows in it are
ACL-restricted per user and routinely hold integration secrets in the `value`
column, and a cache hit re-reads only the table's watermark, so the caller's
ACLs on the cached rows are not evaluated on the hit. Do not add it, and review any
table you do add against the same two questions: are its rows ACL-restricted
per user, and would a stale or cross-identity answer be a disclosure?

The six code tables in the default list (`sys_script`, `sys_script_include`,
`sys_ui_script`, `sys_script_client`, `sys_ws_operation`, `sys_module`) hold
script bodies, and scripts can contain hard-coded credentials. A cached entry
keeps the whole response of a read, so it holds the full `script`,
`operation_script` or `content` of every row read, not the 200-character snippet
`sn_codesearch` shows. `sys_variable_value`, which holds ATF step inputs among
every other table's variable values, is not in the default list: an ATF step
script search reads it straight through, and an operator who adds it to the list
caches those values for the TTL, so add it only after the same review. Entries
live only in process memory, partitioned by instance and credential identity,
and are never written to disk or to logs. They are kept for up to the cache TTL
(24 hours by default), within 32 MiB per credential and 128 MiB overall. They
differ from `sys_properties` in that no cross-identity hit is possible, since
the partition is the credential, and the payloads are large enough to be worth
keeping. A script edit moves the table's watermark and refreshes the entry, but
a tightened ServiceNow ACL does not, so it follows the restart-or-rotate rule
above. To keep script bodies out of the cache, set `SN_METADATA_CACHE_TABLES`
(or `metadataCache.tables` on a file-backed profile) to the list without them:
`sys_glide_object,sys_dictionary,sys_db_object,sys_app,sys_plugins,sys_metadata*,sys_flow*`.

For a named profile, keep the secret out of JSON and reference the same
canonical runtime secret:

```json
{
  "version": 2,
  "profiles": {
    "production": {
      "instance": "https://acme.service-now.com",
      "authType": "oauth",
      "grantType": "client_credentials",
      "clientId": "configured-non-secret-client-id",
      "clientSecret": {
        "type": "secret_ref",
        "provider": "env",
        "reference": "SN_CLIENT_SECRET"
      }
    }
  }
}
```

## Journal content

`comments` (customer-visible) and `work_notes` (internal) are the journal
fields on `incident` and the other task tables. A Table API write to one
appends an entry; it cannot rewrite or remove earlier entries.

### Reading journals

Journal content is readable on request. `comments` and `work_notes` on
`incident` are returned by `fields=all`, `response_format: "detailed"`, an
explicit `fields=comments`, and `sn_schema`; the default projection still
excludes them. Journal content on production instances routinely contains
customer PII, so a profile granted `incident` reads can retrieve
customer-visible commentary whenever the caller asks for it. Treat that as part
of the data classification when granting incident reads, and narrow it through
the field policy rather than relying on the default projection, which the
caller can override. Field names matching the sensitive-name pattern are
excluded from an unrestricted selection before the request is built, so those
values are never requested rather than being requested and scrubbed on arrival.

### Writing journals

A profile granted writes on a table can append `comments` and `work_notes`
there through `sn_create`, `sn_update` and `sn_batch`, and on `incident`
through `sn_incident_add_comment` and `sn_incident_add_work_note`. Field
policy decides for every one of these routes, and with no field policy every
write-granted table accepts both fields. Each entry is 1-8,000 characters and
at most 16,384 UTF-8 bytes, without control or format characters other than
newline, carriage return and tab.

Decide separately whether an agent may post customer-visible comments:

- **Notifications.** On many instances a new comment notifies the record's
  caller and watch list. A bulk `sn_batch` update of `comments` posts one
  comment per matched record, up to 10,000 in one call, and each can send a
  notification.
- **An outbound email channel.** Comment notifications commonly go to the
  watch list, and `watch_list` accepts free-form email addresses, so a
  profile that may write both fields can direct notification email, including
  record content, to any address. Withhold one of the two fields, or restrict
  outbound email recipients on the instance.
- **Rendered markup.** Where the instance property
  `glide.ui.security.allow_codetag` is enabled, text inside `[code]` tags in a
  journal entry can render as HTML. Journal text is sent as written. Disable
  the property, or withhold the field, if agents should not post markup.

**Opting out.** To withhold journal writes, set `writable` to an explicit
list that leaves out `comments`, and `work_notes` if needed. A profile with no
field policy can write every field, so there is nothing to leave a field out
of until you write a list:

```json
{
  "fieldPolicy": {
    "*": {
      "writable": ["short_description", "description", "state", "assigned_to", "assignment_group", "work_notes"]
    }
  }
}
```

A `"*"` entry reaches the ITSM tables, including `incident` and `task`, and
every table without a built-in entry; state the list per table instead where
tables need different sets. Field policy is evaluated against the table a call
names, so narrow write-granted parent tables such as `task` too, or do not
grant writes on them. On `incident` the same list also denies the matching
dedicated tool. Leaving the dedicated tools off a target, or passing
`--tools` to `servicenow-mcp-setup grant`, controls only those two tools; it
does not withhold journals from `sn_create`, `sn_update` or `sn_batch`. See
the [field policy reference](../README.md#field-policy).

### Duplicate entries

The server never re-sends a journal write that may have reached the instance:

- The HTTP client does not retry a `PATCH` or `PUT` that sets `comments` or
  `work_notes` after a 502, 503, 504 or connection error, because the first
  attempt may already have appended the entry. It reports the failure
  instead. It still retries after a 429 and refreshes credentials once after
  a 401, because neither request was processed. A `POST`, which `sn_create`
  sends, is never re-sent after a server or connection error.
- `sn_batch` never re-sends a batch request that may have reached the
  instance, reports a record whose outcome ServiceNow did not confirm instead
  of retrying it, and stops its serial fallback at the first such record.

This covers `sn_create`, `sn_update`, the dedicated tools and both `sn_batch`
paths. A repeated call still appends again: `sn_create`, `sn_update`,
`sn_batch` and the dedicated tools are all annotated as not idempotent, and
running the same journal-only `sn_batch` again appends another entry to every
record it matches.

**Limitation: journal fields are recognised by name.** Only `comments` and
`work_notes` get this handling. A custom journal field (`u_*`), or a built-in
journal-type field under another name, is not detected: it gets the generic
value bounds (100,000 characters) instead of the journal bounds, and the
client's ordinary retry on 502, 503, 504 and connection errors, so a gateway
failure after the instance applied such a write can append the entry twice.
Where a duplicate would matter, withhold such fields with field policy.

## Password-type fields

Read and write tools hide a field by its dictionary type as well as by its
name. A field of internal type `password`, `password2`, `masked` or
`encrypted_text` never leaves the server and is never asked for, whatever it
is called (`ssh_passphrase`, `key`, `answer`): it is refused when named,
dropped from `fields=all`, detailed, default and `"*"` reads and from write
echoes, and refused as a filter, order, aggregate, group-by or write field.
The whole field goes in every display shape, display values included. A
`sys_properties` row shows `value` only when its `type` is a known non-secret
type, and `value` is never a filter, order or group field there.

- **Grant the integration user read access to `sys_dictionary` and
  `sys_db_object`** (and `sys_db_view_table` for database views). The types
  come from one `sys_dictionary` read per credential, kept for an hour (or the
  profile's metadata-cache TTL, if shorter), and concurrent calls share one
  read; no table grant is needed. While
  ServiceNow refuses or fails that read, every field-policy tool refuses, and
  the refusal names the cause: the instance refused the read (with its HTTP
  status) or returned no rows, the read timed out or returned a server error
  (with its status), it may be cut short, or it failed. A read that timed out
  or returned a server error the client does not already retry (such as 500) is
  tried once more after a short pause (the client itself tries a 502, 503, 504
  or network failure three times), and such a failure is not remembered; a refusal is remembered for 30
  seconds, with its cause. A table that doesn't exist is named as such. A table
  whose parent tables can't all be read from `sys_db_object` (or whose chain is
  longer than 12 tables) is treated the same way, and the refusal says which. "Access denied by policy" is
  kept for a refusal this server's own policy makes.
- **`"fieldTypes": { "dictionary": "not_required" }`** on a profile (or
  `SN_FIELD_TYPES_DICTIONARY=not_required` for the environment profile) lets
  those calls run with name-only hiding instead. The server warns at startup
  and each time it falls back, and the policy card flags the profile. Approve it only
  where the granted tables hold no password-type field. Attachment downloads
  still read the owning table's parent tables, and check the owning table by
  name only where those can't be read.
- A value whose secrecy is set per record, rather than by the field's
  dictionary type, is not recognised by type. Where a granted table holds such
  values, narrow the field with field policy.

## CMDB relationships

`sn_relationships` reads `cmdb_rel_ci` and `cmdb_ci`. Relationship rows are not
domain separated, and the display values of a row's `parent` and `child`, or a
dot-walked `parent.name` or `parent.sys_class_name`, are not guaranteed to be
filtered by the access rules or the domain of the CI they name. So the tool
shows nothing about a CI from a relationship row:

- Each level's newly found CIs are read from `cmdb_ci`, in batches of up to 100
  sys_ids. The instance applies the profile user's ACLs and domain visibility
  to that read, and the profile's field policy for `cmdb_ci` is applied to
  every field shown (`name`, `sys_class_name`), through the same projection,
  redaction and hidden-value checks as `sn_query`. A field the profile cannot
  read is left out.
- A CI that read does not return is unreadable to this profile. Its
  relationships are not shown and the walk does not go through it. The result
  says only how many relationships were left out; no name, class or other
  attribute of such a CI is returned.
- If `parent`, `child` or `type` of `cmdb_rel_ci`, or `sys_id` of `cmdb_ci`, is
  not readable under the profile's field policy, the call is refused before
  any request.
- The start CI follows the same rules.
- The map output (`map: true`) is built from the same reads, so it shows nothing
  the list does not.

The sys_ids of CIs on the other end of a relationship are visible to anyone who
can read `cmdb_rel_ci`; they are what the tool uses to ask `cmdb_ci` about them.

This holds inside `sn_relationships` only. `sn_query`, `sn_get` and
`sn_aggregate` on `cmdb_rel_ci` return the display values of `parent` and
`child`, which are not filtered by the access rules or the domain of the CI
they name. Where which CIs a user may see differs by user or domain:

- Bind `cmdb_rel_ci` to `sn_relationships`
  (`servicenow-mcp-setup grant --read cmdb_rel_ci --tools sn_relationships`),
  so the generic read tools cannot read it. On a `"*"` profile, naming the
  table binds it to the listed tools. Keep `cmdb_ci` readable by
  `sn_relationships` too: a CI is shown only if the tool can read it.
- The relationship type's name is read by a dot-walk of `type` (`type.name`,
  from `cmdb_rel_type`), on the same request. It needs no grant on
  `cmdb_rel_type` and is not subject to a field policy for it; it is
  relationship metadata, not CI data.
- An integration user that bypasses instance ACLs, or domain separation, can
  read every CI, so the read of `cmdb_ci` filters nothing for it. The rule
  narrows what a user with less access sees; it does not replace that user's
  own limits.

## Flow views

`sn_flow_view` is read-only. It reads 15 tables through the Table API and
never calls Flow Designer's internal API (`/api/now/processflow/...`), whose
flow read creates a Workflow Studio history record. Approve it on these terms:

- Grant the 15 tables with targets bound to `sn_flow_view` only, as
  `servicenow-mcp-setup grant --flows` does. The flow tables hold scripts and
  configuration; binding them keeps `sn_query` and `sn_get` off them.
- Input values are shown by default. Names that look sensitive and the
  `password`, `password2`, `masked` and `encrypted_text` types are always
  redacted, but redaction is by name and type: a credential typed into an
  ordinary string input or a script is shown. Where that matters, hide the
  value fields with field policy or tell callers to pass
  `include_inputs: false`.
- `sys_variable_value` is a system table: a `"*"` field-policy entry does not
  narrow it. Name it in `fieldPolicy` to hide older (V1) flows' values. The
  ATF tools read the same table.
- Flow text is untrusted instance content. The Mermaid diagram is built from
  a closed grammar with encoded labels, and the outline is fenced as
  untrusted.

[docs/FLOW-VIEW.md](FLOW-VIEW.md) lists every table, required field and
field-policy switch.

## Record history

`sn_history` reads one record's audit rows, journal entries and flow runs.
Approve it on these terms:

- `sys_audit` and `sys_journal_field` are granted by name only. Bind them to
  `sn_history` (`servicenow-mcp-setup grant --read ... --tools sn_history`), so
  `sn_query` and `sn_get` cannot read every record's history. Values are shown
  only when the profile may read `sys_db_object` and `sys_dictionary`. A named
  allowlist grants those to `sn_history` too; a `"*"` grant already covers
  them, and on such a profile grant only the two named-only tables, since
  naming a table binds it to the listed tools.
- Instance field ACLs on a record do not apply to its `sys_audit` rows: a
  field the integration user cannot read on the record can still appear, with
  its old and new values, in the audit history. The server's own field policy
  does apply. Narrow such fields there, or leave `sys_audit` out.
- Audit entries for journal fields are always left out, so comments and work
  notes come only through `sys_journal_field` and its grant. A field is a
  journal field by its dictionary type only; a custom field that holds notes
  under another type is treated as an ordinary field.
- Values follow the field's dictionary type and the credential-table list, and
  are withheld when the types cannot be read. The
  `"fieldTypes": { "dictionary": "not_required" }` setting does not show them.

[docs/HISTORY.md](HISTORY.md) has the details.

## Platform views

`sn_platform_view` reads update sets, upgrade logs and Instance Scan results,
and evaluates update sets. Approve it on these terms:

- Each view reads a fixed set of tables, all or nothing. `sys_update_xml`,
  `sys_upgrade_history_log`, `scan_finding`, `scan_result` and `scan_check` are
  platform tables: a `"*"` field-policy entry narrows them, and their default
  reads leave out the XML, script and matched-code columns.
- An update set's XML is read only where the profile's own `sys_update_xml`
  entry names `payload`. It is then shown masked: password-typed and
  sensitive-named elements are hidden, credential-like values are masked, and
  changes to credential tables are refused. Masking can miss a secret written
  in another form; grant `payload` only where that is acceptable.
- The payload view and `evaluate` need the field types. The
  `"fieldTypes": { "dictionary": "not_required" }` setting does not apply to
  them: without the types a payload is withheld and not scanned.
- The evaluator's result is a heuristic, not an approval.

[docs/PLATFORM-VIEW.md](PLATFORM-VIEW.md) has the details.

## Process command-line columns

Some CMDB columns hold the command line a process was started with, or its
arguments: `command`, `parameters` and `key_parameters` on
`cmdb_running_process`; `running_process_command` and
`running_process_key_parameters` on `cmdb_ci_appl` (and so on every application
class); `command` on `cmdb_tcp_connection`, `cmdb_tcp_half`,
`cmdb_ci_docker_container` and `cmdb_ci_oslv_image`; `command_line` on nine
`cmdb_ci_appl_*` classes, `cmd_line` on `cmdb_ci_endpoint_mq_mem` and
`cmdb_ci_endpoint_wmb_depend`, `args` on `cmdb_ci_endpoint_storf`,
`cmdb_ci_endpoint_xenapp_citrx` and `cmdb_ci_endpoint_app`, and `app_args` on
`cmdb_ci_appl_citrix_app` (the README lists every table). A `"*"` field entry,
`"*"` on the table's own entry and the open default of a profile with no field
policy never cover them, for reads or writes: a profile reads or writes one
only where its own entry for that table lists it in `readable` or `writable`.
Name them only for the profiles and tables that need them.

- A table that extends a listed table has the same columns and is opened only
  by its own entry. A database view that joins one of these tables, or a table
  with record payload columns, has those columns under the view's prefix for
  that table (`rp_command` for a table joined as `rp`), and is opened only by
  its own entry. The chains and the views' joined tables come from
  `sys_db_object` and `sys_db_view_table`; a table or view they can't be read
  for is refused like any table with unreadable field types.
- On a profile with `"fieldTypes": { "dictionary": "not_required" }`, a table
  or view whose chain or joined tables can be read is guarded as above. Where
  they can't be read, only exact names apply: the listed tables, the out-of-the-box subclass
  `cmdb_ci_docker_image`, the out-of-the-box views `related_servers`,
  `classified_apps`, `application_on_servers` and `samp_lrb_to_instances_view`
  (with their prefixed columns, listed in the README), and
  `running_process_command` and `running_process_key_parameters` on any table.
  A custom subclass or custom view is covered through its chain or joined
  tables, so where those can't be read under `not_required` only by those two
  names.
- `sn_history` leaves out the audit rows of these columns even where the
  profile opened them, and refuses them in `fields`.
- Dotted names (`ref_cmdb_running_process.command`, `parent.command`) are never
  accepted as a field, filter, order or group field by any read tool.
- `sn_codesearch` and `sn_nl` do not reach these tables.

## Credential text columns

Some free-text columns on credential and REST message tables can hold
credentials: `sasl_jaas_config`, `additional_properties`, `keystore` and
`truststore` on `kafka_ssl_credentials`; `value` on `sys_rest_message_headers`,
`sys_rest_message_fn_headers`, `sys_rest_message_fn_param_defs` and
`sys_rest_message_fn_parameters`; `content` on `sys_rest_message_fn`; and
`content`, `response` and `parameters` on `sys_rest_message_fn_test`. They
follow the rules of the process command-line columns above: a `"*"` field
entry, `"*"` on the table's own entry, a table grant and the open default of a
profile with no field policy never cover them, for reads or writes. A profile
reads or writes one only where its own entry for that exact table lists it in
`readable` or `writable`. A table that extends a listed table has the same
columns where the call knows its chain, and is opened only by its own entry.
Name them only for the profiles and tables that need them.

## Tables a `"*"` grant does not cover

`sys_audit`, `sys_journal_field`, `sys_history_line`, `sys_audit_delete`,
`sys_attachment_doc` and `sys_email` hold old and new field values, comments and
work notes, deleted records, attachment content and email bodies. A `"*"` entry
in `readTables` or `writeTables` never covers them: approve one only when the
profile names it, bound to the tools that need it.

- A database view built over one of them, or a custom table that extends one, has
  a different table name, so a `"*"` grant reaches it. Do not grant such a view or
  table unless those rows are meant to be exposed, and review database views on
  the instance before approving a `"*"` profile. A profile with an explicit table
  list never reaches a view it does not name.
- Declare a view as a `view` target with every table it reads in
  `relatedTables`. The profile then fails to load unless it also names each of
  those tables, for a named-only table by name.
- A `"*"` write grant does not cover `sys_atf_step`, `sys_variable_value` or
  `sys_element_mapping`, which hold what `sn_atf_author` checks when it adds a
  step. Under `"*"` only `sn_atf_author` writes them; the generic write tools
  need the table named for write. Reads are unchanged.
- A `"*"` write grant does not cover the scheduled-job tables (`sysauto`, the
  tables that extend it, and any table named `sysauto_<name>`), `sys_trigger`,
  or `ecc_queue` and its numbered shards (`ecc_queue0000` and so on). No tool
  writes them under `"*"`; a profile that writes them names them in
  `tableAccess`. Other `ecc_queue_*` tables are covered as before. Where a call
  reads the table hierarchy, a table that extends a scheduled-job table is
  treated the same way. `sys_attachment` is written under `"*"` by `sn_attach`
  uploads only; the other write tools need it named. Reads are unchanged.
- A `"*"` field-policy entry narrows these six once the profile names them, as it
  does the ITSM tables; a value column is left out of a default read.
- `sn_atf_author` checks each ATF step that names a table: `record_query`,
  `record_validation`, `field_values_validation` and `open_existing_record` need a
  read grant on it, `open_new_form` and `set_field_values` a write grant, and a
  named-only table must be named for either. Step conditions may use only the
  operators that compare a field with a literal, over fields the field policy
  lets the profile read, and `record_query` and `record_validation` refuse
  `enforce_security: false`. A condition value (and a `set_field_values` value) may refer to an
  earlier step's output only by record id or sys_id, and the fields a `set_field_values` step
  sets must be writable on its table. The impersonated user's ACLs still apply
  on top. Suites authored in the instance are not checked by the server's table grants,
  and `atf.execute` stays opt-in.

Attachment downloads refuse records on credential tables and on tables that
extend them, and a few platform tables are never reachable whatever the grant.

## Denied exposure patterns

Do not approve a deployment that has any of these properties:

- the MCP listener, health endpoints, or a public tunnel are directly exposed
  to the internet;
- TLS below 1.2 is enabled, certificate validation is bypassed, or the
  termination-to-process hop crosses an untrusted network in cleartext;
- the proxy trusts or forwards caller-supplied forwarding/identity headers;
- wildcard `Host`, reflected/wildcard `Origin`, or CORS is treated as caller
  authentication;
- secrets are baked into an image or committed configuration, passed on a
  command line, colocated with an encryption key, or emitted to logs;
- unrestricted DNS/egress can reach arbitrary internet, metadata, loopback,
  link-local, or internal destinations; or
- `SN_ALLOWED_INSTANCE_HOSTS` or a table allowlist is represented as replacing
  infrastructure egress policy.

Before release, test the TLS policy externally, inspect the final proxy header
set, exercise rejected `Host`/`Origin` cases, verify direct access to the MCP
port is blocked, test approved and denied DNS/egress destinations, scan the
image and rendered deployment configuration for secrets, and perform a staged
credential rotation with redaction verification.
