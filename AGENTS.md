<!-- sdlc:begin (synced from app-sciences/sdlc, do not edit here) -->

# How we build software

Shared rules for every project and every coding agent. This text is maintained in
[app-sciences/sdlc](https://github.com/app-sciences/sdlc): change it there, not in a synced copy.
Where a project's own instructions differ, the project's instructions win.

## The order of work

1. **Issue.** Find the matching GitHub issue, or create one before starting.
2. **Branch.** Work on a feature or fix branch, never directly on `main`.
3. **Spec.** Change the spec first, so it describes the behaviour you are about to build.
4. **Tests.** Write tests for the new behaviour and see them fail for the expected reason.
5. **Code.** Implement until the tests pass.
6. **Pull request.** Link the issue. All checks must pass before merging.
7. **DEV.** Check the change on the DEV environment, or a preview, before it is released.
8. **Release.** Production changes only through a deliberate release.

Commit in the same order, with the issue number in every subject:
`Spec: … (#338)`, then `Tests: … (#338)`, then the implementation.

A change that alters no behaviour (docs, refactoring, dependency updates) skips steps 3 and 4.

## Spec

- The spec is the source of truth for behaviour. If the code and the spec disagree, say so and fix
  whichever is wrong in the same pull request. Never leave them apart.
- Use the spec file the project already has. In a new project, start with `docs/spec.md`.
- Describe observable behaviour precisely enough to test, including edge cases and errors.
- Record why a surprising rule exists, with its issue number, so that nobody "fixes" it later.
- Mark what is proposed but not built. Keep open questions in the spec until they are answered.

## Tests

- A bug fix starts with a test that reproduces the bug.
- Cover logic with unit tests, boundaries (database, network, access rules) with integration tests,
  and user-facing flows with end-to-end tests. Web projects use Playwright.
- Never skip, delete or loosen a test to get a green run. Fix a flaky test, or open an issue for it.
- Before calling work done, run the project's formatter, linter, type check and tests, and report
  what you ran and what failed.

## CI

- CI runs on every pull request and on every push to `main`: install from the lockfile, lint, type
  check, tests, build.
- Test the artifact that ships (the production build), not the development server.
- Pin runner images and deploy tools to a version, so an upstream release can't break every branch.
- A missing setting fails the job and names what is missing. A job never skips itself and shows green.
- Give workflows the least permissions they need, starting from `contents: read`.

## Environments and releases

- DEV and production are separate projects with separate data, sign-in and storage. Previews and
  tests never touch production data.
- A merge to `main` deploys to DEV only.
- A release deploys a commit that DEV already runs successfully, after a person approves it.
- Tag a release only after production is up. Keep the project's version scheme. In a new project, use
  `vYYYY.MM.DD` for an app and semantic versions for a package that others install.
- Roll back by redeploying an earlier release tag.
- Deploy without stored keys: exchange the CI job's short-lived identity token for cloud access.

## Working as an agent

- Don't merge a pull request, release to production, or delete data unless you were asked to.
- Never commit secrets. Never guess a credential, environment, project id or contact: say what is
  missing and which step it blocks.
- When you confirm a lasting convention, add it to the project's own section of its `AGENTS.md`. If it
  applies to every project, propose it in app-sciences/sdlc.

<!-- sdlc:end -->

# This project

The hosted MCP service for notedude: a Firebase HTTPS Function in TypeScript.

- Specs are numbered files in `docs/specs/`. Update the one that covers the behaviour, or add the next
  number.
- `npm run check` runs everything CI runs: formatting, lint, type check, unit and integration tests,
  coverage, build and the dependency audit. Run it before calling work done.
- Follow [README.md](README.md) for local setup, deploying and releasing.
- The [web app](https://github.com/app-sciences/notedude2) owns the Firestore and Storage rules. When a
  change here needs a rules change, release the web app first.
