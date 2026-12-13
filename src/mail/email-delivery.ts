// Delivery of a document e-mail (offer, invoice, payment reminder) to the
// customer, and of the invite e-mail to a worker (owner 13.12) (owner 12.12: «mail went, the customer got nothing — the sender must
// find out»). We store the SMTP Message-ID on the document when it is sent;
// Brevo then posts delivery events to its existing webhook (/m/brevo/:key) and the document is
// marked «delivered» or «failed» (bounce, blocked, invalid address).

export type EmailDeliveryStatus = "sent" | "delivered" | "failed";

export type EmailDelivery = {
  to: string;
  messageId: string;
  kind: "offer" | "invoice" | "reminder" | "invite";
  status: EmailDeliveryStatus;
  sentAt: Date;
  updatedAt?: Date;
  reason?: string;
};

// «<abc@byggexp.se>» and «abc@byggexp.se» are the same id.
export const normalizeMessageId = (value: unknown): string =>
  String(value ?? "")
    .trim()
    .replace(/^<|>$/g, "")
    .toLowerCase();

export const newDelivery = (
  kind: EmailDelivery["kind"],
  result: { sent: boolean; to: string; messageId?: string },
): EmailDelivery | null =>
  result.sent && result.messageId
    ? {
        to: result.to,
        messageId: normalizeMessageId(result.messageId),
        kind,
        status: "sent",
        sentAt: new Date(),
      }
    : null;

// Brevo transactional webhook events that mean the mail did not reach the
// customer. A soft bounce can still be followed by «delivered», which then
// wins.
const FAILED_EVENTS = new Set([
  "hard_bounce",
  "soft_bounce",
  "blocked",
  "invalid_email",
  "error",
  "hardbounce",
  "softbounce",
  "invalid",
]);
const DELIVERED_EVENTS = new Set(["delivered"]);

export const deliveryStatusForEvent = (
  event: unknown,
): EmailDeliveryStatus | null => {
  const name = String(event ?? "")
    .trim()
    .toLowerCase();
  if (FAILED_EVENTS.has(name)) return "failed";
  if (DELIVERED_EVENTS.has(name)) return "delivered";
  return null;
};

// Plain Swedish for the bounce reason the receiving server gave.
export const failureReasonText = (event: string, reason?: string): string => {
  const raw = String(reason || "").trim();
  if (/mailbox unavailable|user unknown|does not exist|no such user|recipient.*(rejected|unknown)|5\.1\.1|5\.5\.0/i.test(raw))
    return "Adressen finns inte";
  if (/full|quota|5\.2\.2/i.test(raw)) return "Mottagarens inkorg är full";
  if (event === "invalid_email" || event === "invalid")
    return "Ogiltig e-postadress";
  if (event === "blocked")
    return "Adressen är spärrad efter ett tidigare studsat mejl";
  return raw ? `Mottagarens server svarade: ${raw.slice(0, 160)}` : "Mejlet kom inte fram";
};
