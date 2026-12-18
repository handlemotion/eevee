/**
 * A minimal sign-in page, so the device flow can be walked end to end without
 * building a web app first.
 *
 * It posts to Better Auth's own email/password endpoint and then follows the
 * `next` parameter back to the desktop flow's start URL. Replace it with the
 * real site when there is one; the flow does not depend on this markup.
 */
export function signInPage(next: string): string {
  const safeNext = next.replace(/[<>"']/g, '');
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Sign in to Granola</title>
<style>
  body { font: 15px/1.5 system-ui, sans-serif; margin: 0; display: grid; place-items: center; min-height: 100vh; background: #0f1115; color: #e8e8ea; }
  main { width: min(360px, 90vw); }
  h1 { font-size: 18px; font-weight: 600; margin: 0 0 4px; }
  p { color: #9a9aa2; margin: 0 0 20px; font-size: 13px; }
  input { width: 100%; box-sizing: border-box; padding: 10px 12px; margin-bottom: 10px; border-radius: 8px; border: 1px solid #2a2d35; background: #171a21; color: inherit; font: inherit; }
  button { width: 100%; padding: 10px 12px; border-radius: 8px; border: 0; background: #e8e8ea; color: #0f1115; font: inherit; font-weight: 600; cursor: pointer; }
  button.secondary { background: transparent; color: #9a9aa2; border: 1px solid #2a2d35; margin-top: 8px; }
  #msg { color: #ff8f8f; font-size: 13px; min-height: 18px; margin-top: 8px; }
</style>
</head>
<body>
<main>
  <h1>Sign in to Granola</h1>
  <p>This browser signs in once. The desktop app gets its own token.</p>
  <form id="form">
    <input id="email" type="email" placeholder="you@example.com" autocomplete="username" required>
    <input id="password" type="password" placeholder="Password (8+ characters)" autocomplete="current-password" required>
    <button type="submit">Sign in</button>
    <button type="button" class="secondary" id="signup">Create an account</button>
    <div id="msg"></div>
  </form>
</main>
<script>
  const next = ${JSON.stringify(safeNext)};
  const msg = document.getElementById('msg');
  async function submit(mode) {
    msg.textContent = '';
    const email = document.getElementById('email').value;
    const password = document.getElementById('password').value;
    const response = await fetch('/api/auth/' + mode, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({ email, password, name: email.split('@')[0] })
    });
    if (!response.ok) {
      msg.textContent = 'That did not work (' + response.status + ').';
      return;
    }
    window.location.href = next;
  }
  document.getElementById('form').addEventListener('submit', (event) => { event.preventDefault(); void submit('sign-in/email'); });
  document.getElementById('signup').addEventListener('click', () => void submit('sign-up/email'));
</script>
</body>
</html>`;
}
