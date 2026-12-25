import { randomUUID } from 'node:crypto';
import { financialYear, formatInvoiceNumber, gstBreakdown, proportionalSplit } from './tax.js';

// Allocates the next number in the caller's transaction. The sequence row is updated in place, so a rolled-back
// transaction also rolls back the number: the series stays gapless.
export async function allocateInvoiceNumber(client, { documentType, issuedAt, prefix }) {
  const year = financialYear(issuedAt);
  const result = await client.query(
    `INSERT INTO billing_invoice_sequences (financial_year, document_type, last_number) VALUES ($1, $2, 1)
     ON CONFLICT (financial_year, document_type) DO UPDATE SET last_number = billing_invoice_sequences.last_number + 1
     RETURNING last_number`,
    [year, documentType],
  );
  const sequence = result.rows[0].last_number;
  return { financialYear: year, sequence, invoiceNumber: formatInvoiceNumber({ prefix, financialYear: year, sequence, documentType }) };
}

async function buyerDetails(client, organizationId) {
  const result = await client.query(
    `SELECT organization.name, profile.legal_name, profile.gstin, profile.state_code, profile.address, profile.billing_email
     FROM organizations organization LEFT JOIN billing_profiles profile ON profile.organization_id = organization.id
     WHERE organization.id = $1`,
    [organizationId],
  );
  const row = result.rows[0] ?? {};
  return {
    name: row.legal_name || row.name || 'Customer',
    gstin: row.gstin ?? null,
    // A registered buyer's state comes from the GSTIN; the GSTIN wins over a typed state.
    stateCode: row.gstin ? row.gstin.slice(0, 2) : (row.state_code ?? null),
    address: row.address ?? null,
    email: row.billing_email ?? null,
  };
}

function sellerDetails(billingConfig) {
  return { ...billingConfig.seller, sacCode: billingConfig.sacCode };
}

async function insertDocument(client, billingConfig, { payment, refund = null, documentType, subtotal, tax, issuedAt, description, original = null }) {
  const seller = original ? original.seller_details : sellerDetails(billingConfig);
  const buyer = original ? original.buyer_details : await buyerDetails(client, payment.organization_id);
  // Place of supply: the buyer's state; for an unregistered buyer without an address on record, the supplier's
  // location (IGST Act s.12(2)(b)). Export (non-INR) invoices carry no tax. A credit note repeats the invoice's.
  const placeOfSupply = original ? original.place_of_supply?.trim() ?? null : (payment.currency === 'INR' ? (buyer.stateCode ?? seller.stateCode ?? null) : null);
  const split = gstBreakdown({ taxMinor: tax, sellerStateCode: seller.stateCode, buyerStateCode: placeOfSupply });
  const numbering = await allocateInvoiceNumber(client, { documentType, issuedAt, prefix: billingConfig.invoicePrefix });
  const rateBps = tax > 0 ? (original?.tax_rate_bps ?? billingConfig.gstRateBps) : 0;
  const id = randomUUID();
  const result = await client.query(
    `INSERT INTO billing_invoices (id, organization_id, payment_id, refund_id, document_type, invoice_number, financial_year, sequence_number,
       issued_at, currency, subtotal_minor, cgst_minor, sgst_minor, igst_minor, total_minor, tax_rate_bps, place_of_supply,
       seller_details, buyer_details, line_items)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20) RETURNING *`,
    [id, payment.organization_id, payment.id, refund?.id ?? null, documentType, numbering.invoiceNumber, numbering.financialYear, numbering.sequence,
      issuedAt, payment.currency, subtotal, split.cgst, split.sgst, split.igst, subtotal + tax, rateBps, placeOfSupply,
      JSON.stringify(seller), JSON.stringify(buyer),
      JSON.stringify([{ description, sacCode: seller.sacCode, quantity: 1, amountMinor: subtotal }])],
  );
  return result.rows[0];
}

// One tax invoice per paid payment (idempotent).
export async function issueInvoice(client, billingConfig, payment) {
  const existing = await client.query("SELECT * FROM billing_invoices WHERE payment_id = $1 AND document_type = 'invoice'", [payment.id]);
  if (existing.rowCount) return existing.rows[0];
  return insertDocument(client, billingConfig, {
    payment, documentType: 'invoice', subtotal: Number(payment.subtotal_minor), tax: Number(payment.tax_minor),
    issuedAt: payment.paid_at ?? new Date(), description: payment.description,
  });
}

// One credit note per processed refund (idempotent), tax reversed in proportion to the refunded amount.
export async function issueCreditNote(client, billingConfig, payment, refund) {
  const existing = await client.query('SELECT * FROM billing_invoices WHERE refund_id = $1', [refund.id]);
  if (existing.rowCount) return existing.rows[0];
  const original = await issueInvoice(client, billingConfig, payment);
  const { subtotal, tax } = proportionalSplit(Number(refund.amount_minor), Number(payment.amount_minor), Number(payment.subtotal_minor));
  return insertDocument(client, billingConfig, {
    payment, refund, documentType: 'credit_note', subtotal, tax, issuedAt: new Date(), description: `Refund against ${original.invoice_number}: ${payment.description}`, original,
  });
}

export function invoiceSummary(row) {
  return {
    id: row.id, documentType: row.document_type, invoiceNumber: row.invoice_number, issuedAt: row.issued_at, currency: row.currency.trim(),
    subtotalMinor: Number(row.subtotal_minor), cgstMinor: Number(row.cgst_minor), sgstMinor: Number(row.sgst_minor), igstMinor: Number(row.igst_minor),
    totalMinor: Number(row.total_minor), paymentId: row.payment_id, organizationId: row.organization_id,
  };
}

const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[character]));

function formatMoney(minor, currency) {
  const digits = new Intl.NumberFormat('en', { style: 'currency', currency }).resolvedOptions().maximumFractionDigits;
  return new Intl.NumberFormat(currency === 'INR' ? 'en-IN' : 'en', { style: 'currency', currency }).format(Number(minor) / 10 ** digits);
}

// Self-contained printable document (no scripts, inline styles only); "Print / Save as PDF" in the browser
// produces the PDF copy.
export function renderInvoiceHtml(row) {
  const seller = row.seller_details;
  const buyer = row.buyer_details;
  const currency = row.currency.trim();
  const isCredit = row.document_type === 'credit_note';
  const taxed = Number(row.cgst_minor) + Number(row.sgst_minor) + Number(row.igst_minor) > 0;
  const title = isCredit ? 'Credit Note' : (seller.gstin ? 'Tax Invoice' : 'Invoice');
  const rate = (row.tax_rate_bps / 100).toFixed(2).replace(/\.00$/, '');
  const half = (row.tax_rate_bps / 200).toFixed(2).replace(/\.00$/, '');
  const money = (value) => escapeHtml(formatMoney(value, currency));
  const taxRows = [
    Number(row.cgst_minor) ? `<tr><td>CGST @ ${half}%</td><td class="num">${money(row.cgst_minor)}</td></tr>` : '',
    Number(row.sgst_minor) ? `<tr><td>SGST @ ${half}%</td><td class="num">${money(row.sgst_minor)}</td></tr>` : '',
    Number(row.igst_minor) ? `<tr><td>IGST @ ${rate}%</td><td class="num">${money(row.igst_minor)}</td></tr>` : '',
  ].join('');
  const lines = row.line_items.map((line) => `<tr><td>${escapeHtml(line.description)}</td><td>${escapeHtml(line.sacCode)}</td><td class="num">${escapeHtml(line.quantity)}</td><td class="num">${money(line.amountMinor)}</td></tr>`).join('');
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)} ${escapeHtml(row.invoice_number)}</title>
<style>
body{font-family:system-ui,-apple-system,"Segoe UI",sans-serif;color:#1b1f24;margin:0;padding:24px;background:#f5f6f8}
.doc{max-width:800px;margin:0 auto;background:#fff;padding:32px;border:1px solid #dde1e6}
h1{font-size:22px;margin:0 0 4px}.muted{color:#5b6570;font-size:13px}.grid{display:flex;flex-wrap:wrap;gap:24px;margin:24px 0}
.grid>div{flex:1 1 240px}table{width:100%;border-collapse:collapse;margin-top:16px;font-size:14px}th,td{padding:8px;border-bottom:1px solid #e6e9ed;text-align:left;vertical-align:top}
.num{text-align:right;white-space:nowrap}.total td{font-weight:700;border-top:2px solid #1b1f24}.note{margin-top:24px;font-size:12px;color:#5b6570}
@media print{body{background:#fff;padding:0}.doc{border:0;padding:0}}
</style></head><body><main class="doc">
<h1>${escapeHtml(title)}</h1>
<div class="muted">No. ${escapeHtml(row.invoice_number)} · Date ${escapeHtml(new Date(row.issued_at).toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric' }))}${row.place_of_supply ? ` · Place of supply: state code ${escapeHtml(row.place_of_supply)}` : ''}</div>
<div class="grid">
<div><strong>From</strong><br>${escapeHtml(seller.name)}<br><span class="muted">${escapeHtml(seller.address)}</span>${seller.gstin ? `<br>GSTIN ${escapeHtml(seller.gstin)}` : ''}${seller.pan ? `<br>PAN ${escapeHtml(seller.pan)}` : ''}${seller.email ? `<br>${escapeHtml(seller.email)}` : ''}</div>
<div><strong>Bill to</strong><br>${escapeHtml(buyer.name)}${buyer.address ? `<br><span class="muted">${escapeHtml(buyer.address)}</span>` : ''}${buyer.gstin ? `<br>GSTIN ${escapeHtml(buyer.gstin)}` : ''}${buyer.stateCode ? `<br>State code ${escapeHtml(buyer.stateCode)}` : ''}</div>
</div>
<table><thead><tr><th>Description</th><th>SAC</th><th class="num">Qty</th><th class="num">Taxable value</th></tr></thead><tbody>${lines}</tbody></table>
<table><tbody><tr><td>Taxable value</td><td class="num">${money(row.subtotal_minor)}</td></tr>${taxRows}<tr class="total"><td>${isCredit ? 'Total credited' : 'Total'}</td><td class="num">${money(row.total_minor)}</td></tr></tbody></table>
<p class="note">${taxed ? 'Tax is not payable on reverse charge basis.' : (currency !== 'INR' ? 'Export of services without payment of IGST.' : 'No GST charged.')} Amounts in ${escapeHtml(currency)}. This is a computer-generated document.</p>
</main></body></html>`;
}
