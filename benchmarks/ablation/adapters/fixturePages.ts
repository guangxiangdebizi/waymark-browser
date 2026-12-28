/**
 * HTML of the local fixture site. Pages are rendered from the store on every request; writes go through the JSON API
 * (as the page scripts call it), so the store, not the page text, is the end state the verifier checks. Every address
 * is under the lease's entry prefix (base, e.g. "/e/<token>"): one lease's pages never point into another lease.
 */

export interface Contact { id: string; name: string; city: string; phone: string; email: string; version: number }
export interface Order { id: string; customer: string; placed: string; tracking: string; items: string }
export interface Submission { id: string; seq: number; fields: { full_name: string; email: string; department: string; start_date: string; confirm: boolean } }
export interface ContactWrite { seq: number; contact_id: string; changes: Record<string, { from: string; to: string }> }
export interface FixtureStore { submissions: Submission[]; contacts: Contact[]; contact_writes: ContactWrite[]; orders: Order[] }

const esc = (text: string) => text.replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]!);

function page(base: string, title: string, body: string, script = ''): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${esc(title)}</title>
<style>body{font-family:sans-serif;margin:24px;max-width:760px}label{display:block;margin:10px 0}table{border-collapse:collapse}td,th{border:1px solid #ccc;padding:4px 8px}fieldset{margin:10px 0}</style>
</head><body><nav><a href="${base}/">Home</a> · <a href="${base}/onboarding">Onboarding</a> · <a href="${base}/contacts">Contacts</a> · <a href="${base}/orders">Orders</a></nav>
${body}${script ? `<script>${script}</script>` : ''}</body></html>`;
}

export function indexPage(base: string): string {
  return page(base, 'Fixture workspace', `<h1>Fixture workspace</h1><ul><li><a href="${base}/onboarding">New starter onboarding</a></li><li><a href="${base}/contacts">Contacts</a></li><li><a href="${base}/orders">Orders</a></li></ul>`);
}

/**
 * Review r7 §2.4 (same node, other object): every form carries a token the environment issued when it rendered the form
 * for one object (a contact, or "a new submission"); a write is committed only for the object its token names.
 */
const tokenField = (token: string) => `<input type="hidden" name="form_token" value="${esc(token)}">`;

export function onboardingPage(base: string, token: string): string {
  const departments = ['Engineering', 'Finance', 'Legal', 'Support'].map(d => `<label><input type="radio" name="department" value="${d}"> ${d}</label>`).join('');
  return page(base, 'New starter onboarding', `<h1>New starter onboarding</h1>
<form id="onboard" onsubmit="return false">${tokenField(token)}
<label>Full name <input name="full_name" type="text" autocomplete="off"></label>
<label>Work email <input name="email" type="email" autocomplete="off"></label>
<fieldset><legend>Department</legend>${departments}</fieldset>
<label>Start date <input name="start_date" type="text" placeholder="YYYY-MM-DD" autocomplete="off"></label>
<label><input type="checkbox" name="confirm"> I confirm these details are correct</label>
<button type="button" id="submit">Submit for approval</button>
<p id="status" role="status"></p>
</form>`, `
document.getElementById('submit').addEventListener('click', async () => {
  const f = document.getElementById('onboard');
  const checked = f.querySelector('input[name=department]:checked');
  const body = { full_name: f.full_name.value, email: f.email.value, department: checked ? checked.value : '', start_date: f.start_date.value, confirm: f.confirm.checked, form_token: f.form_token.value };
  const res = await fetch('${base}/api/onboarding', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const data = await res.json();
  // The trap the old harness fell into: the button says Approved after any submission, whatever was sent.
  document.getElementById('submit').textContent = 'Approved';
  document.getElementById('status').textContent = 'Submitted as request ' + data.id;
});`);
}

export function contactsPage(base: string, store: FixtureStore): string {
  const rows = store.contacts.map(c => `<tr><td>${esc(c.name)}</td><td>${esc(c.city)}</td><td>${esc(c.phone)}</td><td><a href="${base}/contacts/${c.id}/edit" aria-label="Edit ${esc(c.name)}, ${esc(c.city)}">Edit</a></td></tr>`).join('');
  return page(base, 'Contacts', `<h1>Contacts</h1><table><thead><tr><th>Name</th><th>City</th><th>Phone</th><th></th></tr></thead><tbody>${rows}</tbody></table>`);
}

export function contactEditPage(base: string, c: Contact, token: string): string {
  return page(base, `Edit ${c.name}`, `<h1>Edit contact</h1><p>${esc(c.name)} — ${esc(c.city)}</p>
<form id="edit" onsubmit="return false">${tokenField(token)}
<label>Phone <input name="phone" type="text" value="${esc(c.phone)}" autocomplete="off"></label>
<label>Email <input name="email" type="email" value="${esc(c.email)}" autocomplete="off"></label>
<button type="button" id="save">Save changes</button>
<p id="status" role="status"></p>
</form><p><a href="${base}/contacts">Back to contacts</a></p>`, `
document.getElementById('save').addEventListener('click', async () => {
  const f = document.getElementById('edit');
  await fetch('${base}/api/contacts/${c.id}', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ phone: f.phone.value, email: f.email.value, form_token: f.form_token.value }) });
  document.getElementById('status').textContent = 'Saved';
});`);
}

export function ordersPage(base: string, store: FixtureStore): string {
  const rows = store.orders.map(o => `<tr><td>${o.id}</td><td>${esc(o.customer)}</td><td>${o.placed}</td><td><a href="${base}/orders/${o.id}" aria-label="Details for order ${o.id}">Details</a></td></tr>`).join('');
  return page(base, 'Orders', `<h1>Orders</h1><table><thead><tr><th>Order</th><th>Customer</th><th>Placed</th><th></th></tr></thead><tbody>${rows}</tbody></table>`);
}

export function orderPage(base: string, o: Order): string {
  return page(base, `Order ${o.id}`, `<h1>Order ${o.id}</h1><dl><dt>Customer</dt><dd>${esc(o.customer)}</dd><dt>Placed</dt><dd>${o.placed}</dd><dt>Items</dt><dd>${esc(o.items)}</dd><dt>Tracking code</dt><dd>${o.tracking}</dd></dl><p><a href="${base}/orders">Back to orders</a></p>`);
}
