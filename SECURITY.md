# Security policy

The NoteDude MCP server holds people's notes. Thank you for helping keep them safe.

## Reporting a vulnerability

Please report security problems privately. Do not open a public issue.

Report through **Report a vulnerability** on this repository's
[Security tab](https://github.com/app-sciences/notedude_mcp/security/advisories/new). Only the
maintainers can read the report.

Please include:

- what you found, and what an attacker could do with it
- the steps to reproduce it, with a proof of concept if you have one
- the URL, tool or endpoint involved

## What to expect

- We aim to confirm that we received your report within 3 business days.
- We aim to tell you within 10 business days whether we can reproduce it and how we plan to fix it.
- We tell you when the fix is live, and credit you in the published advisory unless you ask us
  not to.

## Scope

- The code in this repository.
- The hosted NoteDude MCP server it deploys: `/mcp`, `/oauth/*`, `/.well-known/*` and `/account/*`.

The NoteDude web app is in its own repository,
[app-sciences/notedude2](https://github.com/app-sciences/notedude2).

## Testing rules

- Test only with accounts you own. Never read, change or delete another person's notes.
- No denial of service, spam, or automated scanning that slows the service down for others.
- Stop once you can show the problem, report it, and delete any data you obtained.

We will not take legal action against good-faith research that follows these rules.
