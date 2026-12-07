// Sign-in page: Google when configured, an email form for local development when enabled.
const params = new URLSearchParams(location.search);
const returnTo = /^\/(?![/\\])/.test(params.get('returnTo') || '') ? params.get('returnTo') : '/app';
const $ = (id) => document.getElementById(id);

const ERRORS = {
  access_denied: 'Google sign-in was cancelled.',
};
function showError(msg) { $('error').textContent = msg; $('error').hidden = false; }
if (params.get('error')) showError(ERRORS[params.get('error')] || params.get('error'));

const cfg = await fetch('/api/public/config').then((r) => r.json()).catch(() => ({}));
document.querySelectorAll('[data-signup-credits]').forEach((el) => { el.textContent = cfg.signupCredits ?? 50; });
if (cfg.googleEnabled) {
  $('google').href = `/auth/google?returnTo=${encodeURIComponent(returnTo)}`;
  $('google').hidden = false;
}
if (cfg.devLogin) $('dev').hidden = false;
if (!cfg.googleEnabled && !cfg.devLogin) $('none').hidden = false;

$('dev').addEventListener('submit', async (e) => {
  e.preventDefault();
  const btn = e.target.querySelector('button');
  btn.disabled = true;
  try {
    const r = await fetch('/auth/dev-login', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: e.target.email.value, returnTo }),
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(data.error || `Sign-in failed (${r.status})`);
    location.href = data.returnTo || returnTo;
  } catch (err) {
    showError(err.message);
    btn.disabled = false;
  }
});
