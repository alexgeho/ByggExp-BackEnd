import {
  deliveryStatusForEvent,
  failureReasonText,
  newDelivery,
  normalizeMessageId,
} from "./email-delivery";

describe("email delivery", () => {
  it("normalizes message ids with or without angle brackets", () => {
    expect(normalizeMessageId("<11A16d0a@byggexp.se>")).toBe("11a16d0a@byggexp.se");
    expect(normalizeMessageId("11a16d0a@byggexp.se")).toBe("11a16d0a@byggexp.se");
  });

  it("records only mails that really went out", () => {
    expect(newDelivery("offer", { sent: false, to: "a@b.se" })).toBeNull();
    const d = newDelivery("offer", { sent: true, to: "a@b.se", messageId: "<X@y>" });
    expect(d).toMatchObject({ to: "a@b.se", messageId: "x@y", status: "sent", kind: "offer" });
  });

  it("maps Brevo events", () => {
    expect(deliveryStatusForEvent("hard_bounce")).toBe("failed");
    expect(deliveryStatusForEvent("blocked")).toBe("failed");
    expect(deliveryStatusForEvent("delivered")).toBe("delivered");
    expect(deliveryStatusForEvent("opened")).toBeNull();
  });

  it("explains a missing mailbox in plain Swedish (Rockthebell 12.12)", () => {
    expect(
      failureReasonText(
        "hard_bounce",
        "550 5.5.0 Requested action not taken: mailbox unavailable (S2017062302).",
      ),
    ).toBe("Adressen finns inte");
  });
});

describe("invite delivery (owner 13.12)", () => {
  it("records a worker invite like a document mail", () => {
    const d = newDelivery("invite", { sent: true, to: "w@b.se", messageId: "<I@byggexp.se>" });
    expect(d).toMatchObject({ kind: "invite", to: "w@b.se", messageId: "i@byggexp.se", status: "sent" });
  });
});
