// Runs on the sign-in page (signin.ts). Plain script, no build step: the CSP allows only our own files.
(() => {
  const code = new URLSearchParams(location.search).get('code') || '';
  // Where to go after signing in. Only this one place: the fragment is whatever the link says.
  const then = location.hash === '#/devices' ? location.hash : '';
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
        // devices.ts names the device for the list of who is signed in; an iPad's user agent says it's a Mac.
        headers: {
          'x-claudetrol-signin': '1', 'x-claudetrol-touch': String(navigator.maxTouchPoints || 0), 'content-type': 'text/plain',
        },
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
        location.replace(next === '/' ? `/${then}` : next);
        return;
      }
      if (res.status === 401) {
        // The first tap may have worked and only its answer got lost, so offer the app too.
        document.getElementById('app').hidden = false;
        fail('This link is already used or expired. Each link works once, for 10 minutes. For a fresh one, look at the '
          + 'setup page in your Mac\'s browser, or open Devices on a device that is still signed in.', false);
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
  // On the Mac itself the tap adds nothing: no chat app's preview can open a link to this address (F21).
  if (code && /^(localhost|127\.0\.0\.1|\[::1\])$/.test(location.hostname)) button.click();
})();
