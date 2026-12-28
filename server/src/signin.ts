// The page behind a `/auth?code=` link (F21). Opening the link redeems nothing, so a chat app's preview bot
// can't use it up; the button's POST does. The page is the same whatever the code, so it says nothing about it.
import { readFileSync } from 'node:fs';

export const SIGNIN_SCRIPT_PATH = '/auth/signin.js';
/** The POST must carry this. Another origin can't add it without a preflight, which nothing here answers. */
export const SIGNIN_HEADER = 'x-claudetrol-signin';
export const SIGNIN_SCRIPT = readFileSync(new URL('./signin-client.js', import.meta.url), 'utf8');

export const SIGNIN_PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="dark">
<title>Sign in to Claudetrol</title>
<style>
body{font:16px/1.5 system-ui,sans-serif;margin:0 auto;max-width:24rem;padding:20vh 1.25rem;color:#ddd;background:#111;text-align:center}
button{width:100%;min-height:64px;font:600 1.25rem system-ui,sans-serif;color:#111;background:#eee;border:0;border-radius:14px;touch-action:manipulation}
button:disabled{opacity:.5}
[hidden]{display:none}
a{color:#9cf}
</style></head><body>
<h1>Claudetrol</h1>
<button type="button" id="go" disabled>Sign in</button>
<p id="msg" role="status"></p>
<p id="app" hidden><a href="/">Open Claudetrol</a></p>
<noscript><p>Signing in needs JavaScript.</p></noscript>
<script src="${SIGNIN_SCRIPT_PATH}"></script>
</body></html>
`;
