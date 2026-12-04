import { MailService, TRIAL_ONBOARDING_VIDEOS } from "./mail.service";

// The second mail after a self-serve trial starts: app links + the four
// "Kom igång" videos, replies to Alexander, no sales lines.
describe("MailService.sendTrialOnboardingEmail", () => {
  const make = () => {
    const config = { get: (k: string) => (k === "WEB_APP_URL" ? "https://admin.byggexp.se" : undefined) };
    const svc = new MailService(config as never);
    const sendMail = jest.fn().mockResolvedValue({});
    (svc as unknown as { transporter: unknown }).transporter = { sendMail };
    return { svc, sendMail };
  };

  it("sends the onboarding mail with app links and every video", async () => {
    const { svc, sendMail } = make();
    await svc.sendTrialOnboardingEmail({
      email: "anna@firma.se",
      name: "Anna Svensson",
    });
    expect(sendMail).toHaveBeenCalledTimes(1);
    const mail = sendMail.mock.calls[0][0];
    expect(mail.to).toBe("anna@firma.se");
    expect(mail.replyTo).toBe("alexander@byggexp.se");
    expect(mail.subject).toBe("ByggExp - Onboarding");
    expect(mail.text).toContain("Hej Anna!");
    expect(mail.text).toContain("apps.apple.com/se/app/id6748280779");
    expect(mail.text).toContain("play.google.com/store/apps/details?id=se.byggexp.app");
    for (const v of TRIAL_ONBOARDING_VIDEOS) {
      expect(mail.text).toContain(v.url);
      expect(mail.html).toContain(v.url);
    }
    expect(mail.text).not.toMatch(/separat mejl/);
  });

  it("welcome mail shows the trial seats as workers + admins", async () => {
    const { svc, sendMail } = make();
    await svc.sendCompanyWelcomeEmail({
      email: "anna@firma.se",
      name: "Anna",
      companyName: "Firma AB",
      trialDays: 14,
      maxUsers: 12,
      workers: 10,
      admins: 2,
    });
    const mail = sendMail.mock.calls[0][0];
    expect(mail.text).toContain("(10 arbetare + 2 admin)");
    expect(mail.html).toContain("10 arbetare + 2 admin");
    expect(mail.text).not.toContain("användare");
  });

  it("notifies the owner about a new trial", async () => {
    const { svc, sendMail } = make();
    await svc.sendTrialStartedNotice({
      email: "anna@firma.se",
      name: "Anna",
      companyName: "Firma AB",
      trialEndsAt: new Date("2026-12-16T10:00:00Z"),
    });
    expect(sendMail).toHaveBeenCalled();
    const mail = sendMail.mock.calls[0][0];
    expect(mail.subject).toBe("Ny provperiod: Firma AB");
    expect(mail.text).toContain("Provperiod till: 2026-12-16");
  });
});
