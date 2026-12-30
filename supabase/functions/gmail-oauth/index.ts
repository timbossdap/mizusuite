// Exchange and refresh Google OAuth tokens for the Gmail connector.
//
// The web app is static, so it cannot keep the Google OAuth client secret.
// This function holds it in Supabase secrets, validates the signed-in
// Mizusuite user's JWT, and talks to Google's token endpoint. Once a mailbox
// has a refresh token, renewing it is a plain HTTPS call with no Google popup
// window and no focus stealing.
//
// Deploy with:
//   supabase secrets set GOOGLE_OAUTH_CLIENT_SECRET=...
//   supabase functions deploy gmail-oauth
//
// SUPABASE_URL and SUPABASE_ANON_KEY are provided by the Edge Function runtime.
// No service-role key is needed.

import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2.120.0";

const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...CORS_HEADERS,
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
    },
  });
}

function clean(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function isGoogleClientId(value: string): boolean {
  return /^\d+(?:-[A-Za-z0-9_-]+)?\.apps\.googleusercontent\.com$/.test(value);
}

async function googleTokenRequest(params: URLSearchParams): Promise<Response> {
  return await fetch(GOOGLE_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: params,
  });
}

function googleErrorResponse(status: number, data: Record<string, unknown> | null): Response {
  const error = clean(data && data.error) || "google_token_error";
  const description =
    clean(data && data.error_description) ||
    "Google could not complete the token request.";
  console.warn("gmail-oauth: Google refused the token request:", error);
  return json({ error, error_description: description }, status >= 400 && status < 500 ? 400 : 502);
}

function tokenResponse(data: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {
    access_token: data.access_token,
    expires_in: Number(data.expires_in) || 3600,
    scope: clean(data.scope),
    token_type: clean(data.token_type) || "Bearer",
  };
  if (data.refresh_token) out.refresh_token = data.refresh_token;
  return out;
}

async function authenticate(req: Request, supabaseUrl: string, anonKey: string): Promise<boolean> {
  const authorization = req.headers.get("Authorization") || "";
  const jwt = authorization.replace(/^Bearer\s+/i, "").trim();
  if (!jwt) return false;
  try {
    const userClient = createClient(supabaseUrl, anonKey, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    });
    const { data, error } = await userClient.auth.getUser(jwt);
    return !error && !!(data && data.user);
  } catch (error) {
    console.error(
      "gmail-oauth: could not validate user:",
      error instanceof Error ? error.message : String(error),
    );
    return false;
  }
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: CORS_HEADERS });
  }
  if (req.method !== "POST") {
    return json({ error: "Method not allowed." }, 405);
  }

  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const anonKey = Deno.env.get("SUPABASE_ANON_KEY");
  if (!supabaseUrl || !anonKey) {
    console.error("gmail-oauth: missing Supabase environment variables");
    return json({ error: "The gmail-oauth function is not configured." }, 500);
  }

  let body: Record<string, unknown> = {};
  try {
    body = await req.json();
  } catch (_error) {
    body = {};
  }
  const action = clean(body.action).toLowerCase();
  const clientSecret = clean(Deno.env.get("GOOGLE_OAUTH_CLIENT_SECRET"));

  if (action === "status") {
    if (!(await authenticate(req, supabaseUrl, anonKey))) {
      return json({ error: "Not authenticated." }, 401);
    }
    return json({ configured: !!clientSecret });
  }

  if (!(await authenticate(req, supabaseUrl, anonKey))) {
    return json({ error: "Not authenticated." }, 401);
  }
  if (!clientSecret) {
    return json(
      { error: "not_configured", error_description: "Set GOOGLE_OAUTH_CLIENT_SECRET in Supabase secrets." },
      503,
    );
  }

  const clientId = clean(body.client_id) || clean(Deno.env.get("GOOGLE_OAUTH_CLIENT_ID"));
  if (!isGoogleClientId(clientId)) {
    return json({ error: "invalid_client", error_description: "A valid Google OAuth client ID is required." }, 400);
  }

  try {
    if (action === "exchange") {
      const code = clean(body.code);
      const redirectUri = clean(body.redirect_uri);
      if (!code || !redirectUri) {
        return json({ error: "invalid_request", error_description: "code and redirect_uri are required." }, 400);
      }
      // Popup mode uses the calling page's exact origin as redirect_uri. Only
      // that same origin may ask this function to redeem a code.
      const origin = clean(req.headers.get("Origin"));
      if (origin && redirectUri !== origin) {
        return json({ error: "invalid_request", error_description: "redirect_uri must match the page origin." }, 400);
      }
      const params = new URLSearchParams({
        code,
        client_id: clientId,
        client_secret: clientSecret,
        redirect_uri: redirectUri,
        grant_type: "authorization_code",
      });
      const response = await googleTokenRequest(params);
      const data = await response.json().catch(() => null) as Record<string, unknown> | null;
      if (!response.ok || !data || !data.access_token) {
        return googleErrorResponse(response.status, data);
      }
      return json(tokenResponse(data));
    }

    if (action === "refresh") {
      const refreshToken = clean(body.refresh_token);
      if (!refreshToken) {
        return json({ error: "invalid_request", error_description: "refresh_token is required." }, 400);
      }
      const params = new URLSearchParams({
        refresh_token: refreshToken,
        client_id: clientId,
        client_secret: clientSecret,
        grant_type: "refresh_token",
      });
      const response = await googleTokenRequest(params);
      const data = await response.json().catch(() => null) as Record<string, unknown> | null;
      if (!response.ok || !data || !data.access_token) {
        return googleErrorResponse(response.status, data);
      }
      return json(tokenResponse(data));
    }

    return json({ error: "invalid_request", error_description: "Unknown action." }, 400);
  } catch (error) {
    console.error(
      "gmail-oauth: unexpected failure:",
      error instanceof Error ? error.message : String(error),
    );
    return json({ error: "token_request_failed", error_description: "Could not reach Google." }, 502);
  }
});
