# gmail-oauth

Exchanges Google authorization codes and refreshes Gmail access tokens without
opening a Google popup window. It keeps the OAuth client secret in Supabase
secrets and validates the signed-in Mizusuite user's JWT on every request.

This function is optional. Without it, Gmail still connects through Google
Identity Services, but an expired access token needs a one-click Reconnect
from Mail. With it, a mailbox gets a refresh token once and then renews itself
quietly over HTTPS.

## Deploy

From the Mizusuite repository root, with the Supabase CLI linked to the project:

```bash
supabase secrets set GOOGLE_OAUTH_CLIENT_SECRET=YOUR_CLIENT_SECRET
supabase functions deploy gmail-oauth
```

The client ID stays in `web/config.js` or the Mail setup dialog; the function
only needs the matching client secret. `SUPABASE_URL` and `SUPABASE_ANON_KEY`
are provided by the Edge Function runtime. Do not put the client secret in
`web/` or any browser file.

To confirm it is ready, open Mail, reconnect a Gmail account, and run:

```bash
curl -X POST "https://YOUR_PROJECT.supabase.co/functions/v1/gmail-oauth" \
  -H "Authorization: Bearer YOUR_USER_JWT" \
  -H "apikey: YOUR_ANON_KEY" \
  -H "Content-Type: application/json" \
  -d '{"action":"status"}'
```

A configured deployment answers `{"configured":true}`.

## Actions

- `status` → `{ "configured": true | false }`
- `exchange` with `{ action, code, redirect_uri, client_id }` → Google token
  response (`access_token`, `expires_in`, `scope`, and `refresh_token` when
  Google issued one)
- `refresh` with `{ action, refresh_token, client_id }` → a fresh access token
  (and a rotated `refresh_token` if Google returns one)

All responses are `Cache-Control: no-store`; Google errors are returned with
their standard `error` / `error_description` so Mail can show an actionable
message.
