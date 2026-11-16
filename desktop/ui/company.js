// NOTIQ's company tool window (NOTIQ.exe --company-tool): making the organisation's key pair, and making daily reports
// from a copied, sealed records folder. The work is done by the app (activity/company.mjs); passphrases are passed to
// it once and never stored.
const $ = (id) => document.getElementById(id);
const api = window.cuenote;
const clean = (err) => String(err?.message ?? err).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
function show(id, text, { error = false, html = false } = {}) {
  const el = $(id);
  el.hidden = false;
  el.classList.toggle('error', error);
  if (html) el.innerHTML = text; else el.textContent = text;
}
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const dur = (sec) => { const m = Math.round((sec ?? 0) / 60); return m >= 60 ? `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')} min` : `${m} min`; };

$('kg-choose').addEventListener('click', async () => { const p = await api.companyChooseFolder('Folder for the key files'); if (p) $('kg-out').value = p; });
$('rp-choose-records').addEventListener('click', async () => { const p = await api.companyChooseFolder('The copied records folder'); if (p) $('rp-records').value = p; });
$('rp-choose-key').addEventListener('click', async () => { const p = await api.companyChooseFile(); if (p) $('rp-key').value = p; });
$('rp-choose-out').addEventListener('click', async () => { const p = await api.companyChooseFolder('Folder for the reports'); if (p) $('rp-out').value = p; });

$('kg-go').addEventListener('click', async () => {
  const outDir = $('kg-out').value.trim();
  const passphrase = $('kg-pass').value;
  if (!outDir) return show('kg-out-msg', 'Choose a folder for the key files.', { error: true });
  if (passphrase !== $('kg-pass2').value) return show('kg-out-msg', 'The two passphrases are not the same.', { error: true });
  const b = $('kg-go');
  b.disabled = true;
  b.textContent = 'Making the key…';
  try {
    const r = await api.companyKeygen({ outDir, passphrase });
    $('kg-pass').value = '';
    $('kg-pass2').value = '';
    show('kg-out-msg', `<b>Key made</b> (key id ${esc(r.keyId)}).<ul>`
      + `<li><code>notiq-company-private-key.pem</code>: the private key. Keep it, and the passphrase, with the people allowed to read the records; never put it on employees' PCs.</li>`
      + `<li><code>NOTIQ-company-policy.reg</code>: give it to IT. On each company PC (as administrator) it sets company mode and the public key.</li>`
      + `<li><code>notiq-company-public-key.txt</code>: the public key alone, for other ways of setting the policy.</li></ul>`, { html: true });
  } catch (err) {
    show('kg-out-msg', clean(err), { error: true });
  } finally {
    b.disabled = false;
    b.textContent = 'Make the key';
  }
});

// The buttons are ready (tests wait for this before using them).
queueMicrotask(() => { document.body.dataset.ready = 'true'; });

$('rp-go').addEventListener('click', async () => {
  const opts = { recordsDir: $('rp-records').value.trim(), keyFile: $('rp-key').value.trim(), passphrase: $('rp-pass').value, outDir: $('rp-out').value.trim() };
  const b = $('rp-go');
  b.disabled = true;
  b.textContent = 'Making the reports…';
  try {
    const r = await api.companyReport(opts);
    $('rp-pass').value = '';
    const rows = r.reports.map((x) => `<li>${esc(x.day)}${x.computer ? ` · ${esc(x.computer)}` : ''}: active ${esc(dur(x.activeSec))}, ${x.sites} sites`
      + `${x.missing || x.damaged || x.otherKey ? ` <span style="color:var(--danger)">· not all records could be read (${x.missing} missing, ${x.damaged} damaged, ${x.otherKey} another key)</span>` : ''}</li>`).join('');
    show('rp-out-msg', `<b>${r.reports.length} report${r.reports.length === 1 ? '' : 's'} made</b> in ${esc(opts.outDir)}.<ul>${rows}</ul><button id="rp-open" type="button" style="margin-top:10px">Open the folder</button>`, { html: true });
    $('rp-open').addEventListener('click', () => api.companyOpen(opts.outDir));
  } catch (err) {
    show('rp-out-msg', clean(err), { error: true });
  } finally {
    b.disabled = false;
    b.textContent = 'Make the reports';
  }
});
