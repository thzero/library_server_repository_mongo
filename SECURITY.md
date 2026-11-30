# Security policy

## Supported versions

| Version | Supported |
|---|---|
| 0.19.x | Yes |
| Older | No |

Only the latest minor release receives security fixes. Upgrade before reporting.

## Reporting a vulnerability

Do not open a public issue for a security problem.

Report it privately through [GitHub security advisories](https://github.com/thzero/library_server_repository_mongo/security/advisories/new). Include:

- the version of `@thzero/library_server_repository_mongo` affected
- a description of the problem and its impact
- steps or code to reproduce it

You should get an acknowledgment within 7 days. Once a fix is released the advisory is published with credit to the reporter, unless you ask otherwise.

## Deployment notes

- Use `mongodb+srv://` or set `tls` in the connection options for any database not on the local host.
- The usage-metrics collection stores request metadata. Restrict read access to it and include it in your data retention policy.
- Give the application database user only the roles it needs on its own database.
