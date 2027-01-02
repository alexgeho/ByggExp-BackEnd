// The e-mail a company shows on its invoices and offers (PDF footer + Reply-To
// when mailed): the optional «E-post på fakturor och offerter» if set, else the
// company e-mail (owner 02.01.2027). The login e-mail itself is never changed.
export function companyDocumentEmail(
  company:
    | { invoiceEmail?: string | null; email?: string | null }
    | null
    | undefined,
): string {
  const invoiceEmail = (company?.invoiceEmail || "").trim();
  return invoiceEmail || company?.email || "";
}
