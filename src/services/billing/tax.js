// GST arithmetic and Indian invoice numbering. All amounts are integer minor units (paise for INR).

const IST_OFFSET_MS = 330 * 60000;

// Indian financial year (1 April to 31 March, IST), formatted "26-27".
export function financialYear(date = new Date()) {
  const ist = new Date(date.getTime() + IST_OFFSET_MS);
  const year = ist.getUTCFullYear();
  const start = ist.getUTCMonth() >= 3 ? year : year - 1;
  const two = (value) => String(value % 100).padStart(2, '0');
  return `${two(start)}-${two(start + 1)}`;
}

// GST invoice numbers may have at most 16 characters (letters, digits, "-" and "/") and must be unique per
// financial year: PREFIX/26-27/00001, with "C" appended to the prefix for credit notes.
export function formatInvoiceNumber({ prefix, financialYear: year, sequence, documentType }) {
  const series = documentType === 'credit_note' ? `${prefix}C` : prefix;
  const number = `${series}/${year}/${String(sequence).padStart(5, '0')}`;
  if (number.length > 16) throw new Error('Invoice number exceeds 16 characters.');
  return number;
}

// GST applies only to INR supplies by a GST-registered seller. Supplies to buyers abroad (non-INR) are treated
// as exports of services (zero-rated, under LUT): no tax is charged.
export function taxApplies(billingConfig, currency) {
  return currency === 'INR' && Boolean(billingConfig.seller.gstin) && billingConfig.gstRateBps > 0;
}

export function taxOnNet(netMinor, rateBps) {
  if (!Number.isSafeInteger(netMinor) || netMinor <= 0) throw new Error('Net amount must be a positive integer.');
  return Math.round((netMinor * rateBps) / 10000);
}

// Renewal charges arrive as gross amounts; split them back into net and tax.
export function splitGross(grossMinor, rateBps) {
  if (!Number.isSafeInteger(grossMinor) || grossMinor <= 0) throw new Error('Gross amount must be a positive integer.');
  const net = Math.round((grossMinor * 10000) / (10000 + rateBps));
  return { subtotal: net, tax: grossMinor - net };
}

export function priceWithTax(billingConfig, currency, netMinor) {
  const tax = taxApplies(billingConfig, currency) ? taxOnNet(netMinor, billingConfig.gstRateBps) : 0;
  return { subtotal: netMinor, tax, total: netMinor + tax, rateBps: tax ? billingConfig.gstRateBps : 0 };
}

// Intra-state supply (buyer state = seller state): CGST + SGST, half each (odd paisa to SGST).
// Inter-state supply or unknown buyer state: IGST.
export function gstBreakdown({ taxMinor, sellerStateCode, buyerStateCode }) {
  if (!taxMinor) return { cgst: 0, sgst: 0, igst: 0, intraState: false };
  if (sellerStateCode && buyerStateCode && sellerStateCode === buyerStateCode) {
    const cgst = Math.floor(taxMinor / 2);
    return { cgst, sgst: taxMinor - cgst, igst: 0, intraState: true };
  }
  return { cgst: 0, sgst: 0, igst: taxMinor, intraState: false };
}

// Pro-rata split of a partial refund into net and tax, keeping integers that add up exactly.
export function proportionalSplit(part, whole, subtotal) {
  if (part === whole) return { subtotal, tax: whole - subtotal };
  const net = Math.round((subtotal * part) / whole);
  return { subtotal: net, tax: part - net };
}
