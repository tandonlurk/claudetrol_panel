// Runs on the sign-in page (signin.ts). Plain script, no build step: the CSP allows only our own files.
(() => {
  const code = new URLSearchParams(location.search).get('code') || '';
  const button = document.getElementById('go');
  const msg = document.getElementById('msg');

  const fail = (text, retry) => {
    msg.textContent = text;
    button.hidden = !retry;
    button.disabled = false;
    button.textContent = 'Sign in';
  };

  button.addEventListener('click', async () => {
    button.disabled = true;
    button.textContent = 'Signing in…';
    msg.textContent = '';
    const ctrl = new AbortController();
    // Long: once the server has redeemed the code, giving up loses it, and a fresh one takes the Mac.
    const timer = setTimeout(() => ctrl.abort(), 60000);
    try {
      const res = await fetch('/auth', {
        method: 'POST',
        headers: { 'x-claudetrol-signin': '1', 'content-type': 'text/plain' },
        body: code,
        credentials: 'same-origin',
        cache: 'no-store',
        signal: ctrl.signal,
      });
      if (res.ok) {
        let { location: next } = await res.json();
        // This page is on the app's origin, so it stores a loopback key itself and the key stays out of the
        // browser's history. The fragment is for when storage refuses. web/src/data/key.ts has the name.
        if (next.startsWith('/#k=')) {
          try {
            localStorage.setItem('ct_key', next.slice(4));
            next = '/';
          } catch { /* blocked */ }
        }
        location.replace(next);
        return;
      }
      if (res.status === 401) {
        // The first tap may have worked and only its answer got lost, so offer the app too.
        document.getElementById('app').hidden = false;
        fail('This link is already used or expired. Each link works once, for 10 minutes. For a fresh one, '
          + 'run the kill -USR1 command shown in the Claudetrol terminal on your Mac.', false);
      } else if (res.status === 429) {
        fail('Too many attempts. Wait a minute, then tap Sign in again.', true);
      } else {
        fail(`Claudetrol answered HTTP ${res.status}. Try again.`, true);
      }
    } catch {
      fail("Couldn't reach Claudetrol. Check your connection and try again.", true);
    } finally {
      clearTimeout(timer);
    }
  });
  button.disabled = false;
})();
