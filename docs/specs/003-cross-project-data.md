# Serving NoteDude data from another Firebase project

Status: Implemented

Issue: [#6](https://github.com/appsciences/notedude_mcp/issues/6)

## Goal

Let the service run in one Firebase project (the host project: Functions, Hosting, Secret
Manager, billing) while it serves the real NoteDude data that lives in another (the data
project, `notedude2`): its users, notes and attachments.

## Behavior

Two optional string parameters select the data project:

| Parameter                  | Meaning                                                                                     |
| -------------------------- | ------------------------------------------------------------------------------------------- |
| `NOTEDUDE_DATA_PROJECT_ID` | Project whose Auth, Firestore and Storage are served                                        |
| `NOTEDUDE_STORAGE_BUCKET`  | That project's Storage bucket, for example `<id>.firebasestorage.app` or `<id>.appspot.com` |

- Both empty (the default): unchanged behavior. The Admin SDK uses the project it is deployed
  to, and its default bucket.
- `NOTEDUDE_DATA_PROJECT_ID` set: the Admin SDK app is initialized with that `projectId` and
  `storageBucket`, so Firebase ID tokens are verified against the data project's Auth, and all
  Firestore and Storage reads and writes (notes, audio notes, attachments, OAuth records, rate
  limits) go to the data project. The sign-in page's Firebase web config uses the same project id.
- `NOTEDUDE_STORAGE_BUCKET` is required whenever `NOTEDUDE_DATA_PROJECT_ID` is set, because a
  project's default bucket name depends on when it was created and cannot be derived safely.
- `NOTEDUDE_STORAGE_BUCKET` without `NOTEDUDE_DATA_PROJECT_ID`, or a malformed value of either,
  fails the first request with a configuration error rather than serving the wrong project.
- Credentials are never configured here: the function's own runtime service account must be
  granted access in the data project's IAM.

`AUTH_WEB_API_KEY` and `AUTH_DOMAIN` must then be the data project's values, and the host
project's Hosting domain must be in the data project's Authentication authorized domains.

## Access the data project must grant

To the host project's function runtime service account, in the data project:

- Cloud Datastore User (Firestore reads and writes)
- Storage Object Admin, on the NoteDude bucket only
- Firebase Authentication Viewer (ID token revocation checks)
- Service Usage Consumer (Admin SDK calls billed against the data project)

## Test contract

`resolveFirebaseTarget` is a pure function covered by unit tests for every case above.
