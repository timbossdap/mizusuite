// Exercises the Gmail sign-in return paths in web/js/mail-gmail.js with stubs.
const fs = require("fs");
const vm = require("vm");
const path = require("path");

const GMAIL_URL =
  "https://timbossdap.github.io/mizusuite/web/#access_token=ya29.TOKEN&token_type=Bearer&expires_in=3599&scope=https://www.googleapis.com/auth/gmail.modify%20https://www.googleapis.com/auth/userinfo.email&authuser=0&prompt=consent";
const SUPABASE_URL =
  "https://timbossdap.github.io/mizusuite/web/#access_token=eyJhbGci&expires_at=1&expires_in=3600&refresh_token=r3fr3sh&token_type=bearer";

function makeEnv(href, opts = {}) {
  const store = new Map();
  const calls = { replaceState: 0, toasts: [], replaceUrl: "" };
  const docListeners = {};
  const env = {
    console,
    URL,
    URLSearchParams,
    TextDecoder,
    TextEncoder,
    setTimeout,
    clearTimeout,
    Promise,
    btoa: (s) => Buffer.from(s, "binary").toString("base64"),
    atob: (s) => Buffer.from(s, "base64").toString("binary"),
    location: { href, origin: "https://timbossdap.github.io", pathname: "/mizusuite/web/", search: "" },
    history: { replaceState: (_state, _title, url) => { calls.replaceState++; calls.replaceUrl = url; } },
    localStorage: {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k),
    },
    currentUser: { id: "user-1" },
    SUPABASE_URL: "https://krhdqranidmepepyuxti.supabase.co",
    SUPABASE_ANON_KEY: "anon-key",
    GOOGLE_CLIENT_ID: "417937124569-e8rn55u1v9h2pcimr8q5knrp7evlk5qi.apps.googleusercontent.com",
    showSyncToast: (m, t) => calls.toasts.push([m, t]),
    fetch: opts.fetch || (async () => ({ ok: true, status: 200, json: async () => ({ sub: "123", email: "a@b.c" }), text: async () => "" })),
  };
  if (opts.google) env.google = opts.google;
  if (opts.sb) env.sb = opts.sb;
  env.window = env;
  env.document = {
    querySelector: () => null,
    scripts: [],
    head: { appendChild() {} },
    addEventListener: (name, fn) => {
      if (!docListeners[name]) docListeners[name] = [];
      docListeners[name].push(fn);
    },
  };
  env.window.addEventListener = () => {};
  env.window.opener = opts.opener || null;
  env.window.location = env.location;
  return { env, calls, store, docListeners };
}

function load(env) {
  const src = fs.readFileSync(path.join(__dirname, "..", "web/js/mail-gmail.js"), "utf8");
  const ctx = vm.createContext(env);
  vm.runInContext(src, ctx, { filename: "mail-gmail.js" });
  // const/let at the top of the script live in the context's lexical scope,
  // not on the global object, so read them by evaluating in that scope.
  ctx.$ = (expr) => vm.runInContext(expr, ctx);
  return ctx;
}

let failures = 0;
function check(name, cond, extra) {
  if (cond) console.log("  ok   " + name);
  else {
    failures++;
    console.log("  FAIL " + name + (extra ? "  -> " + JSON.stringify(extra) : ""));
  }
}

function flush() {
  return new Promise((r) => setTimeout(r, 0));
}

(async () => {
  // 1. A Gmail token in the URL is read at parse time and taken off the URL.
  {
    const { env, calls } = makeEnv(GMAIL_URL);
    const ctx = load(env);
    await flush();
    check("gmail token parsed out of the address bar", !!ctx.$("mailGmailState.pendingReturn"));
    check("token value kept", ctx.$("mailGmailState.pendingReturn").access_token === "ya29.TOKEN");
    check("scope kept (so the account can be named later)", /gmail\.modify/.test(ctx.$("mailGmailState.pendingReturn").scope));
    check("query string cleared from the URL", calls.replaceState === 1);
  }

  // 1b. The full phone path: the page came back with the token and then signs
  //     the user in, which is when the parked token is used.
  {
    const { env } = makeEnv(GMAIL_URL);
    const ctx = load(env);
    check("token parked before sign-in", !!ctx.$("mailGmailState.pendingReturn"));
    await env.MailGmail.onSignedIn();
    await flush();
    check("connect finished after sign-in", env.MailGmail.isConnected() === true);
    check("parked token consumed", ctx.$("mailGmailState.pendingReturn") === null);
  }

  // 2. A Supabase session in the URL is NOT claimed by the mail module.
  {
    const { env, calls } = makeEnv(SUPABASE_URL);
    const ctx = load(env);
    await flush();
    check("supabase session left alone", ctx.$("mailGmailState.pendingReturn") === null);
    check("supabase URL untouched", calls.replaceState === 0);
    check("isAuthReturn() says no for a supabase session", ctx.MailGmail.isAuthReturn(SUPABASE_URL) === false);
  }

  // 3. Inside Google's own popup the URL is left for the Identity Services
  //    script (it posts the token back to the opener itself).
  {
    const { env, calls } = makeEnv(GMAIL_URL, { opener: {} });
    const ctx = load(env);
    await flush();
    check("popup URL not consumed by the page", ctx.$("mailGmailState.pendingReturn") === null);
    check("popup URL untouched", calls.replaceState === 0);
  }

  // 4. A live request is finished by the URL Android hands over.
  {
    const { env } = makeEnv("https://timbossdap.github.io/mizusuite/web/");
    const ctx = load(env);
    let resolved = null;
    let rejected = null;
    // Stand in for an open sign-in window.
    ctx.$("mailGmailState").pendingAuth = {
      resolve: (p) => { resolved = p; },
      fail: (c, d) => { rejected = { c, d }; },
    };
    const outcome = ctx.mizusuiteGmailAuth(GMAIL_URL);
    check("hand-off reports it finished the request", outcome === "resolved", outcome);
    check("token reached the waiting request", resolved && resolved.access_token === "ya29.TOKEN");
    check("nothing rejected", rejected === null);
    check("resolved payload is the Gmail one, not a session", !!resolved && !resolved.refresh_token);
  }

  // 5. No live request (the page reloaded): the hand-off still connects.
  {
    const { env } = makeEnv("https://timbossdap.github.io/mizusuite/web/");
    const ctx = load(env);
    const outcome = env.MailGmail.authReturn(GMAIL_URL);
    await flush();
    await flush();
    check("hand-off accepted with no window waiting", outcome === "queued", outcome);
    check("mailbox connected from the handed-over token", env.MailGmail.isConnected() === true);
    check("account list has the Google account", env.MailGmail.accounts().some((a) => a.email === "a@b.c"));
  }

  // 6. A cancelled window (Close / back) releases a waiting request with a
  //    message a person can act on, instead of hanging on "Connecting".
  {
    const { env } = makeEnv("https://timbossdap.github.io/mizusuite/web/");
    const ctx = load(env);
    let code = null;
    ctx.$("mailGmailState").pendingAuth = { resolve: () => {}, fail: (c) => { code = c; } };
    ctx.mizusuiteGmailAuthCancel();
    check("cancel closes the waiting request", code === "popup_closed", code);
  }

  // 7. Google's refusal is surfaced, not swallowed.
  {
    const { env, store } = makeEnv("https://timbossdap.github.io/mizusuite/web/");
    const ctx = load(env);
    store.set("tasks_mail_gmail_pending_connect", String(Date.now()));
    const err = ctx.$("mailGmailParseAuthReturn")(
      "https://timbossdap.github.io/mizusuite/web/#error=admin_policy_enforced&error_description=blocked"
    );
    check("a refusal during a connect is recognised", err && err.error === "admin_policy_enforced", err);
    const stray = makeEnv("https://timbossdap.github.io/mizusuite/web/");
    const ctx2 = load(stray.env);
    check(
      "a stray error with no connect in flight is ignored",
      ctx2.mailGmailParseAuthReturn("https://x/#error=access_denied") === null
    );
  }

  // 8. Old connect flag expires instead of hijacking a later URL.
  {
    const { env, store } = makeEnv("https://timbossdap.github.io/mizusuite/web/");
    const ctx = load(env);
    store.set("tasks_mail_gmail_pending_connect", String(Date.now() - 31 * 60 * 1000));
    check(
      "an hour-old connect no longer claims a URL",
      ctx.$("mailGmailParseAuthReturn")("https://x/#error=access_denied") === null
    );
  }

  // 9. The authorization-code return with Gmail scope is claimed, while a
  //    Supabase PKCE code is left alone.
  {
    const { env } = makeEnv("https://timbossdap.github.io/mizusuite/web/");
    const ctx = load(env);
    const gmailCode = ctx.mailGmailParseAuthReturn(
      "https://timbossdap.github.io/?code=4/GOOGLE&scope=https://www.googleapis.com/auth/gmail.modify&authuser=0"
    );
    check("gmail authorization code recognised", gmailCode && gmailCode.code === "4/GOOGLE", gmailCode);
    check(
      "a Supabase PKCE code is ignored by Mail",
      ctx.mailGmailParseAuthReturn("https://timbossdap.github.io/mizusuite/web/?code=supabase-code") === null
    );
  }

  // 10. With the gmail-oauth function deployed, connecting uses the code flow
  //     and stores the refresh token; later renewals fetch over HTTPS and do
  //     not open another Google window.
  {
    const network = { backend: [], codeCalls: 0, refreshCalls: 0 };
    const envBundle = makeEnv("https://timbossdap.github.io/mizusuite/web/", {
      sb: {
        auth: {
          getSession: async () => ({ data: { session: { access_token: "supabase-jwt" } } }),
        },
      },
      google: {
        accounts: {
          oauth2: {
            initCodeClient(config) {
              network.codeConfig = config;
              return {
                requestCode(options) {
                  network.codeCalls += 1;
                  network.codeRequest = options;
                  config.callback({
                    code: "4/GOOGLE",
                    scope: "https://www.googleapis.com/auth/gmail.modify",
                  });
                },
              };
            },
            initTokenClient() {
              throw new Error("token popup must not be used when the backend is configured");
            },
          },
        },
      },
      fetch: async (url, init) => {
        if (url.endsWith("/functions/v1/gmail-oauth")) {
          const body = JSON.parse(init.body);
          network.backend.push(body);
          if (body.action === "status") {
            return { ok: true, status: 200, text: async () => JSON.stringify({ configured: true }) };
          }
          if (body.action === "exchange") {
            return {
              ok: true,
              status: 200,
              text: async () => JSON.stringify({
                access_token: "ya29.FIRST",
                expires_in: 3600,
                scope: "https://www.googleapis.com/auth/gmail.modify",
                refresh_token: "r3fr3sh",
              }),
            };
          }
          if (body.action === "refresh") {
            network.refreshCalls += 1;
            return {
              ok: true,
              status: 200,
              text: async () => JSON.stringify({
                access_token: "ya29.SECOND",
                expires_in: 3600,
                scope: "https://www.googleapis.com/auth/gmail.modify",
              }),
            };
          }
        }
        if (url.includes("/oauth2/v3/userinfo")) {
          return { ok: true, status: 200, json: async () => ({ sub: "123", email: "a@b.c" }) };
        }
        if (url.includes("/gmail/v1/users/me/labels")) {
          return { ok: true, status: 200, json: async () => ({ labels: [] }), text: async () => JSON.stringify({ labels: [] }) };
        }
        throw new Error("unexpected fetch " + url);
      },
    });
    const { env } = envBundle;
    const ctx = load(env);
    const connected = await env.MailGmail.connect("a@b.c");
    await flush();
    check("code flow connects the mailbox", connected && connected.started === true, connected);
    check("code client opened in popup mode", network.codeConfig && network.codeConfig.ux_mode === "popup");
    check("account hint passed to the code client", network.codeConfig && network.codeConfig.login_hint === "a@b.c");
    check("offline access requested", network.codeRequest && network.codeRequest.access_type === "offline");
    check(
      "authorization code exchanged through the function",
      network.backend.some((call) => call.action === "exchange" && call.code === "4/GOOGLE")
    );
    check(
      "refresh token stored per mailbox",
      ctx.$("mailGmailState.tokens").refresh_token === "r3fr3sh",
      ctx.$("mailGmailState.tokens")
    );

    const meta = ctx.$("mailGmailState").profile;
    ctx.$("mailGmailState").tokens.expires_at = Date.now() - 1000;
    const refreshed = await ctx.mailGmailRefreshTokensFor(meta);
    check("expired token renewed without a new window", refreshed && refreshed.access_token === "ya29.SECOND", refreshed);
    check("renewal used the backend refresh action once", network.refreshCalls === 1, network.refreshCalls);
    check("refresh token kept after renewal", refreshed && refreshed.refresh_token === "r3fr3sh", refreshed);
    check("no extra Google popup was opened", network.codeCalls === 1, network.codeCalls);
  }

  // 11. A legacy token-only session never auto-opens a Google popup from the
  //     background renewal timer or visibility catch-up.
  {
    let googleCalls = 0;
    const envBundle = makeEnv("https://timbossdap.github.io/mizusuite/web/", {
      google: {
        accounts: {
          oauth2: {
            initTokenClient() {
              googleCalls += 1;
              throw new Error("a background renewal must not open Google");
            },
            initCodeClient() {
              googleCalls += 1;
              throw new Error("a background renewal must not open Google");
            },
          },
        },
      },
    });
    const { env } = envBundle;
    const ctx = load(env);
    const state = ctx.$("mailGmailState");
    const meta = { id: "123", email: "a@b.c", name: "A" };
    state.accounts = [meta];
    state.accountsLoaded = true;
    state.activeId = meta.id;
    state.profile = meta;
    state.tokens = { access_token: "legacy", expires_at: Date.now() - 1000 };
    ctx.mailGmailScheduleRefresh();
    check("legacy token gets no background refresh timer", state.refreshTimer === null, state.refreshTimer);
    const ok = await ctx.mailGmailRenewQuietly();
    check("legacy renewal declines instead of opening a window", ok === false, ok);
    env.document.visibilityState = "visible";
    (envBundle.docListeners.visibilitychange || []).forEach((fn) => fn());
    await flush();
    check("visibility catch-up opens no Google window for a legacy token", googleCalls === 0, googleCalls);
  }

  // 12. Without the gmail-oauth function, the existing token-model popup flow
  //     still connects mailboxes (the fallback path).
  {
    const network = { tokenCalls: 0, tokenPrompt: null, tokenHint: null };
    const envBundle = makeEnv("https://timbossdap.github.io/mizusuite/web/", {
      sb: {
        auth: {
          getSession: async () => ({ data: { session: { access_token: "supabase-jwt" } } }),
        },
      },
      google: {
        accounts: {
          oauth2: {
            initTokenClient(config) {
              return {
                requestAccessToken(options) {
                  network.tokenCalls += 1;
                  network.tokenPrompt = options && options.prompt;
                  network.tokenHint = config.hint;
                  config.callback({
                    access_token: "ya29.LEGACY",
                    expires_in: 3600,
                    scope: "https://www.googleapis.com/auth/gmail.modify https://www.googleapis.com/auth/userinfo.email",
                  });
                },
              };
            },
          },
        },
      },
      fetch: async (url) => {
        if (url.endsWith("/functions/v1/gmail-oauth")) {
          return { ok: false, status: 404, text: async () => JSON.stringify({ error: "not found" }) };
        }
        if (url.includes("/oauth2/v3/userinfo")) {
          return { ok: true, status: 200, json: async () => ({ sub: "123", email: "a@b.c" }) };
        }
        if (url.includes("/gmail/v1/users/me/labels")) {
          return { ok: true, status: 200, json: async () => ({ labels: [] }), text: async () => JSON.stringify({ labels: [] }) };
        }
        throw new Error("unexpected fetch " + url);
      },
    });
    const { env } = envBundle;
    const ctx = load(env);
    const connected = await env.MailGmail.connect("a@b.c");
    check("fallback token flow connects without the function", connected && connected.started === true, connected);
    check("token popup was used once", network.tokenCalls === 1, network.tokenCalls);
    check("token stored without a refresh token", ctx.$("mailGmailState.tokens").access_token === "ya29.LEGACY" && !ctx.$("mailGmailState.tokens").refresh_token);
  }

  // 13. A failed renewal keeps the refresh token so the next visit can recover
  //     without making the person sign in again.
  {
    const envBundle = makeEnv("https://timbossdap.github.io/mizusuite/web/", {
      sb: {
        auth: {
          getSession: async () => ({ data: { session: { access_token: "supabase-jwt" } } }),
        },
      },
      fetch: async (url, init) => {
        if (url.endsWith("/functions/v1/gmail-oauth")) {
          const body = JSON.parse(init.body);
          if (body.action === "status") {
            return { ok: true, status: 200, text: async () => JSON.stringify({ configured: true }) };
          }
          if (body.action === "refresh") {
            return {
              ok: false,
              status: 400,
              text: async () => JSON.stringify({ error: "invalid_grant", error_description: "Token has been expired or revoked." }),
            };
          }
        }
        throw new Error("unexpected fetch " + url);
      },
    });
    const { env, store } = envBundle;
    const ctx = load(env);
    const state = ctx.$("mailGmailState");
    const meta = { id: "123", email: "a@b.c", name: "A" };
    state.accounts = [meta];
    state.accountsLoaded = true;
    state.activeId = meta.id;
    state.profile = meta;
    ctx.mailGmailStoreTokens({
      access_token: "ya29.OLD",
      expires_in: 3600,
      scope: "https://www.googleapis.com/auth/gmail.modify",
      refresh_token: "keep-me",
    }, meta.id);
    state.tokens.expires_at = Date.now() - 1000;
    let failed = false;
    try {
      await ctx.mailGmailAccessToken(true);
    } catch (error) {
      failed = true;
    }
    check("failed renewal rejects", failed === true);
    const saved = JSON.parse(store.get("tasks_mail_gmail_tokens_user-1_123") || "null");
    check("refresh token survives a failed renewal", saved && saved.refresh_token === "keep-me", saved);
    check("mailbox asks for reconnect instead of forgetting the account", state.needsReconnect === true && state.connected === false);
  }

  // 14. An authorization code returned on the page URL (Android/reload path)
  //     is exchanged through the function and connects the mailbox.
  {
    const network = { exchanges: [] };
    const CODE_URL =
      "https://timbossdap.github.io/?code=4/GOOGLE&scope=https://www.googleapis.com/auth/gmail.modify%20https://www.googleapis.com/auth/userinfo.email&authuser=0";
    const envBundle = makeEnv(CODE_URL, {
      sb: {
        auth: {
          getSession: async () => ({ data: { session: { access_token: "supabase-jwt" } } }),
        },
      },
      fetch: async (url, init) => {
        if (url.endsWith("/functions/v1/gmail-oauth")) {
          const body = JSON.parse(init.body);
          if (body.action === "exchange") {
            network.exchanges.push(body);
            return {
              ok: true,
              status: 200,
              text: async () => JSON.stringify({
                access_token: "ya29.FROMCODE",
                expires_in: 3600,
                scope: "https://www.googleapis.com/auth/gmail.modify",
                refresh_token: "r3fr3sh",
              }),
            };
          }
        }
        if (url.includes("/oauth2/v3/userinfo")) {
          return { ok: true, status: 200, json: async () => ({ sub: "123", email: "a@b.c" }) };
        }
        if (url.includes("/gmail/v1/users/me/labels")) {
          return { ok: true, status: 200, json: async () => ({ labels: [] }), text: async () => JSON.stringify({ labels: [] }) };
        }
        throw new Error("unexpected fetch " + url);
      },
    });
    const { env, calls } = envBundle;
    const ctx = load(env);
    check("code return parked before sign-in", !!ctx.$("mailGmailState.pendingReturn"));
    check("code removed from the address bar", !/code=/.test(calls.replaceUrl), calls.replaceUrl);
    await env.MailGmail.onSignedIn();
    check("code return connects after sign-in", env.MailGmail.isConnected() === true);
    check("code exchange used the page origin", network.exchanges.length === 1 && network.exchanges[0].redirect_uri === "https://timbossdap.github.io", network.exchanges);
    check("refresh token saved from the URL code", ctx.$("mailGmailState.tokens").refresh_token === "r3fr3sh");
  }

  console.log(failures ? "\n" + failures + " FAILED" : "\nall checks passed");
  process.exit(failures ? 1 : 0);
})();
