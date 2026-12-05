export const DEFAULT_TEAM_SERVER_URL = "https://www.naia.land/messages";
export const DEFAULT_APP_ID = "land.naia.team";
export const DEFAULT_APP_NAME = "NAIA Team";

const REVERSE_DNS_PATTERN = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*){2,}$/;
const LOCAL_HTTP_HOSTS = new Set(["localhost", "127.0.0.1"]);

export interface TeamMobileCapacitorConfig {
  appId: string;
  appName: string;
  webDir: string;
  server: {
    url: string;
    cleartext: boolean;
    allowNavigation: string[];
  };
  android: {
    allowMixedContent: boolean;
  };
  plugins: {
    PushNotifications: {
      presentationOptions: string[];
    };
  };
}

export function normalizeTeamServerUrl(raw?: string): string {
  const trimmed = raw?.trim();
  if (!trimmed) {
    return DEFAULT_TEAM_SERVER_URL;
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid team server URL: ${trimmed}`);
  }

  if (parsed.protocol === "https:") {
    // Allowed for any host
  } else if (parsed.protocol === "http:") {
    if (!LOCAL_HTTP_HOSTS.has(parsed.hostname)) {
      throw new Error(
        `Insecure http:// server URL is only allowed for localhost/127.0.0.1: ${trimmed}`,
      );
    }
  } else {
    throw new Error(`Unsupported server URL protocol "${parsed.protocol}": ${trimmed}`);
  }

  let pathname = parsed.pathname.replace(/\/+$/, "");
  if (pathname === "" || pathname === "/") {
    pathname = "/messages";
  }

  parsed.pathname = pathname;
  return parsed.toString().replace(/\/+$/, "");
}

export function validateAppId(raw?: string): string {
  const trimmed = raw?.trim();
  if (!trimmed) {
    return DEFAULT_APP_ID;
  }
  if (!REVERSE_DNS_PATTERN.test(trimmed)) {
    throw new Error(
      `Invalid reverse-DNS app ID "${trimmed}". Expected pattern: ${REVERSE_DNS_PATTERN.source}`,
    );
  }
  return trimmed;
}

export function buildCapacitorConfig(
  env: Record<string, string | undefined> = process.env,
): TeamMobileCapacitorConfig {
  const url = normalizeTeamServerUrl(env.NAIA_TEAM_APP_URL);
  const appId = validateAppId(env.NAIA_TEAM_APP_ID);
  const appName = env.NAIA_TEAM_APP_NAME?.trim() || DEFAULT_APP_NAME;
  const parsed = new URL(url);

  return {
    appId,
    appName,
    webDir: "www",
    server: {
      url,
      cleartext: url.startsWith("http://"),
      allowNavigation: [parsed.host],
    },
    android: {
      allowMixedContent: false,
    },
    plugins: {
      PushNotifications: {
        presentationOptions: ["badge", "sound", "alert"],
      },
    },
  };
}

export function resolveDeepLinkTarget(
  baseServerUrl: string,
  incomingUrl: string,
): string | null {
  let base: URL;
  let incoming: URL;
  try {
    base = new URL(normalizeTeamServerUrl(baseServerUrl));
    incoming = new URL(incomingUrl);
  } catch {
    return null;
  }

  if (incoming.protocol !== "https:" && incoming.protocol !== "http:") {
    return null;
  }
  if (incoming.protocol !== base.protocol || incoming.host !== base.host) {
    return null;
  }

  const pathname = incoming.pathname;
  const isMessages = pathname === "/messages" || pathname.startsWith("/messages/");
  const isTeam = pathname === "/team" || pathname.startsWith("/team/");
  if (!isMessages && !isTeam) {
    return null;
  }

  return incoming.toString();
}
