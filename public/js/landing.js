// Landing page: show "Open the app" when signed in, render credit packs and model rates from the
// server, and keep the free-credit number in sync with the server's setting.
const $$ = (s) => [...document.querySelectorAll(s)];
const inr = (paise) => `₹${(paise / 100).toLocaleString('en-IN', { maximumFractionDigits: 0 })}`;

document.getElementById('year').textContent = new Date().getFullYear();

async function main() {
  const [cfg, me] = await Promise.all([
    fetch('/api/public/config').then((r) => r.json()).catch(() => null),
    fetch('/api/me').then((r) => (r.ok ? r.json() : null)).catch(() => null),
  ]);
  if (me?.user) {
    $$('[data-auth=out]').forEach((el) => { el.hidden = true; });
    $$('[data-auth=in]').forEach((el) => { el.hidden = false; });
    $$('[data-google]').forEach((el) => { el.href = '/app'; el.classList.remove('google'); el.replaceChildren('Open the app →'); });
  }
  if (!cfg) return;
  $$('[data-signup-credits]').forEach((el) => { el.textContent = cfg.signupCredits; });
  if (!cfg.googleEnabled) $$('[data-google]').forEach((el) => { if (!me?.user) el.href = '/login?returnTo=/app'; });

  const plans = document.getElementById('plans');
  for (const p of cfg.packs) {
    const per = (p.amount / 100 / p.credits).toFixed(2);
    const el = document.createElement('div');
    el.className = `plan${p.popular ? ' popular' : ''}`;
    el.innerHTML = `${p.popular ? '<span class="ribbon">Most popular</span>' : ''}
      <h3></h3><p class="price"><b></b></p><p class="credits"><b></b> credits</p><p class="per"></p>
      <ul><li></li><li>Credits never expire</li><li>UPI, cards, netbanking</li></ul>
      <a class="btn ${p.popular ? 'primary' : 'ghost'} block" href="/login?returnTo=${encodeURIComponent(`/account?buy=${p.id}`)}">Buy ${p.name}</a>`;
    el.querySelector('h3').textContent = p.name;
    el.querySelector('.price b').textContent = inr(p.amount);
    el.querySelector('.credits b').textContent = p.credits.toLocaleString('en-IN');
    el.querySelector('.per').textContent = `₹${per} per credit`;
    el.querySelector('ul li').textContent = p.blurb;
    plans.append(el);
  }

  const tbody = document.querySelector('#rates tbody');
  for (const m of cfg.models) {
    if (!m.price || m.price.perCall != null) continue;
    const tr = document.createElement('tr');
    for (const v of [m.label, `${m.price.input.toLocaleString('en-IN')} credits`, `${m.price.output.toLocaleString('en-IN')} credits`]) {
      const td = document.createElement('td'); td.textContent = v; tr.append(td);
    }
    tbody.append(tr);
  }
}
main();
