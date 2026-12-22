const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** The notedude phone app's private-use scheme (RFC 8252 §7.1): reverse-DNS of its bundle id (#83). */
export const PHONE_APP_SCHEME = "app.notedude.mobile:";
/** Expo Go, where the phone app runs while it is tested (#83). */
const EXPO_GO_SCHEME = "exp:";
/** Expo Go's deep links carry their path after this marker. */
const EXPO_GO_PATH_PREFIX = "/--/";

function parse(value: string): URL | null {
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

/**
 * Allowed redirect URIs: https; http on a loopback host; the phone app's own scheme with no host; or
 * Expo Go (`exp://<host>/--/<path>`). No credentials and no fragment. The app forms rely on PKCE.
 */
export function isAllowedRedirectUri(value: string): boolean {
  const url = parse(value);
  if (!url) return false;
  if (url.hash !== "" || value.includes("#")) return false;
  if (url.username !== "" || url.password !== "") return false;
  switch (url.protocol) {
    case "https:":
      return true;
    case "http:":
      return LOOPBACK_HOSTS.has(url.hostname);
    case PHONE_APP_SCHEME:
      return (
        url.host === "" &&
        url.pathname.startsWith("/") &&
        !value.startsWith(`${PHONE_APP_SCHEME}//`)
      );
    case EXPO_GO_SCHEME:
      return url.host !== "" && url.pathname.startsWith(EXPO_GO_PATH_PREFIX);
    default:
      return false;
  }
}

/** Where the sign-in page tells the user they will be sent, in plain words (spec 002, #83). */
export function redirectTarget(value: string): string {
  const url = new URL(value);
  if (url.protocol === EXPO_GO_SCHEME)
    return `Expo Go on this device (${url.host})`;
  if (url.protocol === PHONE_APP_SCHEME)
    return `an app on this device (${PHONE_APP_SCHEME.slice(0, -1)})`;
  return url.host;
}
