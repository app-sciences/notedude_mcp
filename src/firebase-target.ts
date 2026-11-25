/**
 * Which Firebase project's Auth, Firestore and Storage the service serves. By default that is
 * the project it is deployed to; NOTEDUDE_DATA_PROJECT_ID points it at another one (#6).
 * See docs/specs/003-cross-project-data.md.
 */
export interface FirebaseTargetParams {
  dataProjectId: string;
  storageBucket: string;
  hostProjectId?: string | undefined;
}

export interface FirebaseTarget {
  /** Options for initializeApp, or undefined to use the deployed project's defaults. */
  appOptions: { projectId: string; storageBucket: string } | undefined;
  /** Project id the sign-in page's Firebase web config uses. */
  projectId: string;
}

const PROJECT_ID = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/;
const BUCKET = /^[a-z0-9][a-z0-9._-]{1,220}[a-z0-9]$/;

export function resolveFirebaseTarget(
  params: FirebaseTargetParams,
): FirebaseTarget {
  const dataProjectId = params.dataProjectId.trim();
  const storageBucket = params.storageBucket.trim();

  if (!dataProjectId) {
    if (storageBucket) {
      throw new Error(
        "NOTEDUDE_STORAGE_BUCKET is set but NOTEDUDE_DATA_PROJECT_ID is not; set both or neither",
      );
    }
    return { appOptions: undefined, projectId: params.hostProjectId ?? "" };
  }

  if (!PROJECT_ID.test(dataProjectId)) {
    throw new Error("NOTEDUDE_DATA_PROJECT_ID is not a valid project id");
  }
  if (!storageBucket) {
    throw new Error(
      "NOTEDUDE_STORAGE_BUCKET is required when NOTEDUDE_DATA_PROJECT_ID is set",
    );
  }
  if (!BUCKET.test(storageBucket)) {
    throw new Error(
      "NOTEDUDE_STORAGE_BUCKET must be a bucket name, without gs:// or a path",
    );
  }

  return {
    appOptions: { projectId: dataProjectId, storageBucket },
    projectId: dataProjectId,
  };
}
