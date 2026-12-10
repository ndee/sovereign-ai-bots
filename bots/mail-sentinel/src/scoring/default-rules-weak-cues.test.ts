import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { sampleState } from "../__fixtures__/inputs.js";
import { migrateState } from "../state/schema.js";
import type { ParsedMessage, RulesDocument } from "../types.js";
import { scoreMessage } from "./heuristics.js";

// The weak cues: rules that only add up. Each one alone stays below the
// candidate threshold, so a mail needs two independent cues (or one cue and an
// existing rule) before it reaches the reviewer.

const rulesPath = fileURLToPath(
  new URL("../../workspace/config/default-rules.json", import.meta.url),
);
const defaultRules = JSON.parse(readFileSync(rulesPath, "utf-8")) as RulesDocument;
const baseState = migrateState(sampleState);

const score = (subject: string, text: string, overrides: Partial<ParsedMessage> = {}) =>
  scoreMessage(
    {
      key: "msg:<t@ex>",
      uid: 1,
      messageId: "<t@ex>",
      subject,
      normalizedThreadSubject: "",
      from: "Sender <sender@example.test>",
      fromAddress: "sender@example.test",
      domain: "example.test",
      text,
      snippet: "",
      headers: {},
      toAddresses: [],
      amountSignal: null,
      deadlineDetected: false,
      ...overrides,
    },
    baseState,
    defaultRules,
  );

const SOFT_REQUEST = "decision-soft-request-text";
const CHOICE = "decision-choice-text";
const MONEY_REQUEST = "financial-request-text";
const MONEY_OWED = "financial-owed-text";
const TIME_FRAME = "deadline-time-frame-text";
const QUALITY_SUBJECT = "risk-quality-notice-subject";
const QUALITY_BATCH = "risk-quality-batch-text";
const QUALITY_REMEDY = "risk-quality-remedy-text";
const CONSEQUENCE = "risk-consequence-text";
const INCIDENT = "risk-incident-text";
const COMPLAINT = "risk-complaint-text";
const NEGATED_URGENCY = "negated-urgency-negative";
const NO_ACTION = "no-action-needed-negative";
const WEAK_CUES = [
  SOFT_REQUEST,
  CHOICE,
  MONEY_REQUEST,
  MONEY_OWED,
  TIME_FRAME,
  QUALITY_SUBJECT,
  QUALITY_BATCH,
  QUALITY_REMEDY,
  CONSEQUENCE,
  INCIDENT,
  COMPLAINT,
] as const;
const NEGATIVE_CUES = [NEGATED_URGENCY, NO_ACTION] as const;

const ruleById = (id: string) => defaultRules.rules.find((rule) => rule.id === id);

// NFD: every umlaut turns into its base letter plus a combining mark.
const decomposed = (value: string): string => value.normalize("NFD");

describe("default-rules.json: weak cues stay weak", () => {
  it.each(WEAK_CUES)("ships %s below the candidate threshold", (id) => {
    const rule = ruleById(id);
    expect(rule).toBeDefined();
    expect(rule?.weight).toBeGreaterThan(0);
    expect(rule?.weight).toBeLessThan(defaultRules.thresholds.candidate);
  });

  it.each(NEGATIVE_CUES)("ships %s as a negative rule without a category", (id) => {
    const rule = ruleById(id);
    expect(rule?.weight).toBeLessThan(0);
    expect(rule?.categories ?? []).toEqual([]);
  });

  it("states only what matched in every weak cue's reason", () => {
    for (const id of [...WEAK_CUES, ...NEGATIVE_CUES]) {
      const reason = ruleById(id)?.reason ?? "";
      expect(reason, id).toMatch(/^(?:body|subject) /);
      expect(reason.length, id).toBeLessThanOrEqual(100);
    }
  });
});

describe("default-rules.json: soft reply and decision requests", () => {
  it.each([
    "Geben Sie uns bitte Bescheid, welche Lösung Sie bevorzugen.",
    "Sag mir einfach Bescheid, ob das klappt.",
    "Sagen Sie uns doch bis Freitag, ob Sie den Platz behalten.",
    "Sag mir kurz, welche Farbe du willst.",
    "Gib mir kurz Bescheid.",
    "Teilen Sie uns bitte mit, wie viele Exemplare Sie brauchen.",
    "Lassen Sie uns wissen, ob der Termin passt.",
    "Könnt ihr uns kurz sagen, ob ihr dabei seid?",
    "Können Sie mir mitteilen, wann Sie liefern?",
    "Kannst du dich bei Gelegenheit kurz melden?",
    "Melden Sie sich bitte bei uns, wenn das Material angekommen ist.",
    "Rufen Sie mich bitte zurück.",
    "Ruf mich an, wenn du Zeit hast.",
    "Hätten Sie grundsätzlich Interesse an einer Zusammenarbeit?",
    "Hättest du Interesse?",
    "Wäre das für Sie machbar?",
    "Wäre es für dich in Ordnung, wenn wir tauschen?",
    "Wir würden uns über eine kurze Rückmeldung freuen.",
    "Wir freuen uns auf Ihre Antwort.",
    "Es wäre schön, von Ihnen zu hören.",
    "Eine kurze Antwort genügt.",
    "Eine Rückmeldung wäre sehr hilfreich.",
    "Was würdest du nehmen, rot oder blau?",
    "Welche Variante ist Ihnen lieber?",
  ])("reads the German soft request %s", (text) => {
    expect(score("Hallo", text).matchedRuleIds).toContain(SOFT_REQUEST);
  });

  it.each([
    "Let us know whether the date works for you.",
    "Please let me know.",
    "Could you let me know the size?",
    "Can you tell me which one you picked?",
    "Could you confirm the address?",
    "Would that be of interest for your team?",
    "Would something like that be of interest?",
    "Are you interested in taking this on?",
    "Would you be open to a short call?",
    "Hoping to hear back from you soon.",
    "Which option would you prefer?",
    "Please advise.",
    "A quick reply would be great.",
    "We'd appreciate a short answer.",
    "I’d appreciate your decision.",
  ])("reads the English soft request %s", (text) => {
    expect(score("Hello", text).matchedRuleIds).toContain(SOFT_REQUEST);
  });

  it.each([
    ["Hätten Sie grundsätzlich Interesse?"],
    ["Haetten Sie grundsaetzlich Interesse?"],
    [decomposed("Hätten Sie grundsätzlich Interesse?")],
    ["Wir würden uns über eine Rückmeldung freuen."],
    [decomposed("Wir würden uns über eine Rückmeldung freuen.")],
    ["Wir wuerden uns ueber eine Rueckmeldung freuen."],
  ])("reads the request in the umlaut spelling %s", (text) => {
    expect(score("Hallo", text).matchedRuleIds).toContain(SOFT_REQUEST);
  });

  it.each([
    "Bei Fragen melden Sie sich bitte bei mir.",
    "Let me know if you have any questions.",
    "Let me know if you need anything else.",
    "Please let us know if there is anything we can do.",
    "Auf diese automatische Nachricht bitte nicht antworten.",
    "Wir freuen uns auf Ihren nächsten Einkauf.",
    "Wäre schön gewesen, dich zu sehen.",
    "Please do not reply to this message.",
  ])("does not read the boilerplate %s as a request", (text) => {
    expect(score("Hallo", text).matchedRuleIds).not.toContain(SOFT_REQUEST);
  });

  it("keeps a soft request alone below the candidate threshold", () => {
    const scored = score("Hallo", "Geben Sie mir Bescheid.");
    expect(scored.matchedRuleIds).toEqual([SOFT_REQUEST]);
    expect(scored.candidate).toBe(false);
  });

  it("lifts a soft request with a time frame to a decision candidate", () => {
    const scored = score("Anfrage", "Gib mir bis Mitte kommender Woche Bescheid.");
    expect(scored.matchedRuleIds).toEqual([SOFT_REQUEST, TIME_FRAME]);
    expect(scored.candidate).toBe(true);
    expect(scored.category).toBe("decision-required");
  });
});

describe("default-rules.json: supplier quality, recall and safety notices", () => {
  it.each([
    "Sicherheitshinweis zu Ihrem Wasserkocher",
    "Sicherheitsinformation: Ladegeräte",
    "Qualitätsmeldung Thermostate",
    "Qualitaetsinformation Klebstoff",
    decomposed("Qualitätsmeldung Thermostate"),
    "Produktrückruf: Fahrradhelm",
    "Rückrufaktion Ladegerät",
    "Warnhinweis zu Ihrem Akku",
    "Lieferung aus Charge 7781",
    "Los 5521 – Information",
    "Safety notice for model X2",
    "Quality alert: batch 44-1",
    "Voluntary recall of the step ladder",
    "Recall notice",
    "Lot 3302: information",
    "Field safety notice",
  ])("reads the subject %s as a quality notice", (subject) => {
    expect(score(subject, "Hallo.").matchedRuleIds).toContain(QUALITY_SUBJECT);
  });

  it.each([
    "Rückruf?",
    "Bitte um Rückruf",
    "Recall: Teammeeting Donnerstag",
    "Los geht's mit dem Sommerkurs",
    "Charge your phone faster",
    "Unser Sicherheitsteam stellt sich vor",
  ])("does not read the subject %s as a quality notice", (subject) => {
    expect(score(subject, "Hallo.").matchedRuleIds).not.toContain(QUALITY_SUBJECT);
  });

  it.each([
    "Betroffen ist die Charge 2207.",
    "Teile aus Produktionscharge 13-B sind betroffen.",
    "Bitte prüfen Sie Teile aus dieser Lieferung.",
    "Betroffene Geräte erkennen Sie am Typenschild.",
    "Es sind fehlerhafte Teile aufgetreten.",
    "Wir starten eine freiwillige Rückrufaktion.",
    "Das Modell wird zurückgerufen.",
    "Units from batch 22-4 are affected.",
    "Please check the affected units.",
    "We found faulty parts in your last delivery.",
    "This is a product recall.",
    "The model has been recalled.",
  ])("reads the body %s as naming an affected batch", (text) => {
    expect(score("Hallo", text).matchedRuleIds).toContain(QUALITY_BATCH);
  });

  it.each([
    "Bitte um Rückruf.",
    "As far as I recall, we met in spring.",
    "Charge your devices overnight.",
    "Los geht's!",
  ])("does not read the body %s as naming a batch", (text) => {
    expect(score("Hallo", text).matchedRuleIds).not.toContain(QUALITY_BATCH);
  });

  it.each([
    "Bitte prüfen Sie bereits verbaute Ventile.",
    "Noch nicht verbaute Teile bitte zurückstellen.",
    "Montierte Türen bitte kontrollieren.",
    "Bitte verwenden Sie das Gerät nicht mehr.",
    "Benutzen Sie den Heizlüfter ab sofort nicht mehr.",
    "Ersatz erhalten Sie kostenlos.",
    "Wir bieten einen kostenlosen Austausch an.",
    "Das Gerät kann überhitzen.",
    decomposed("Das Gerät kann überhitzen."),
    "Das Geraet kann ueberhitzen.",
    "Es besteht Brandgefahr.",
    "Please stop using the charger.",
    "Do not use these units.",
    "Check the installed units.",
    "We will replace them free of charge.",
    "We send a free replacement.",
    "There is a risk of fire.",
    "The housing can overheat.",
  ])("reads the body %s as a check, stop or replace advice", (text) => {
    expect(score("Hallo", text).matchedRuleIds).toContain(QUALITY_REMEDY);
  });

  it.each([
    "Versand kostenlos ab 50 Euro.",
    "Do not reply to this e-mail.",
    "Die Teile sind verbaut und laufen.",
  ])("does not read the body %s as remedy advice", (text) => {
    expect(score("Hallo", text).matchedRuleIds).not.toContain(QUALITY_REMEDY);
  });

  it("keeps a quality subject alone below the candidate threshold", () => {
    const scored = score("Sicherheitshinweis", "Hallo.");
    expect(scored.matchedRuleIds).toEqual([QUALITY_SUBJECT]);
    expect(scored.candidate).toBe(false);
  });

  it("lifts a notice with a subject and a remedy to a risk candidate", () => {
    const scored = score(
      "Sicherheitshinweis zu Ihrem Toaster",
      "Den Toaster bitte nicht mehr verwenden.",
    );
    expect(scored.matchedRuleIds).toEqual([QUALITY_SUBJECT, QUALITY_REMEDY]);
    expect(scored.candidate).toBe(true);
    expect(scored.category).toBe("risk-escalation");
  });

  it("lifts a forwarded notice without a subject cue to a risk candidate", () => {
    const scored = score(
      "WG: zur Info",
      "In Charge 5531 sind fehlerhafte Teile aufgetreten. Bitte prüfen Sie bereits verbaute Ventile.",
    );
    expect(scored.matchedRuleIds).toEqual([QUALITY_BATCH, QUALITY_REMEDY]);
    expect(scored.candidate).toBe(true);
  });

  it("keeps a coffee newsletter that names a harvest batch below the threshold", () => {
    const scored = score("Frisch geröstet", "Die Bohne stammt aus der Ernte-Charge 2026.");
    expect(scored.matchedRuleIds).toEqual([QUALITY_BATCH]);
    expect(scored.candidate).toBe(false);
  });
});

describe("default-rules.json: free relative time frames", () => {
  it.each([
    "Bitte bis Ende der Woche.",
    "Bis spätestens Ende nächster Woche.",
    "Spätestens Ende des Monats brauchen wir die Texte.",
    "Bis Mitte nächsten Monats.",
    "Bis Anfang kommender Woche.",
    "Bis zum Monatsende.",
    "Innerhalb von zwei Wochen.",
    "Innerhalb der nächsten vier Tage.",
    "Binnen einer Woche.",
    "Innerhalb von 72 Stunden.",
    "Bitte schicken Sie bis dahin die Maße.",
    "Bitte zeitnah.",
    "So bald wie möglich.",
    "Ihre Zusage brauchen wir in den kommenden Wochen.",
    "Unsere Zahlung geht Ende des Monats raus.",
    "In den kommenden Tagen bitte zurückmelden.",
  ])("reads the German time frame %s", (text) => {
    expect(score("Hallo", text).matchedRuleIds).toContain(TIME_FRAME);
  });

  it.each([
    "Please reply by the end of next week.",
    "By the end of the month, please.",
    "Until the middle of next week.",
    "By mid-next week.",
    "By early next month.",
    "By next week.",
    "Within the next ten days.",
    "Within a week.",
    "Within 48 hours.",
    "Send it before then.",
    "As soon as possible.",
    "At your earliest convenience.",
    "Payment goes out at the end of the quarter.",
    "In the coming days, please reply.",
    "A response in the coming days would help.",
  ])("reads the English time frame %s", (text) => {
    expect(score("Hello", text).matchedRuleIds).toContain(TIME_FRAME);
  });

  it.each([
    "Bis dahin, liebe Grüße",
    "Bis dahin!",
    "Bis dahin alles Gute",
    "Bis nächste Woche!",
    "Nächste Woche bin ich im Urlaub.",
    "In den nächsten Wochen räumen wir das Lager auf.",
    "Ende des Monats fahren wir an die See.",
    "Die Lieferung dauert 2-3 Werktage.",
    "Die Bearbeitung dauert innerhalb von fünf Werktagen.",
    "The shop is within walking distance.",
    "Over the next few weeks we will repaint the hall.",
    "See you at the end of the month.",
  ])("does not read %s as a deadline", (text) => {
    expect(score("Hallo", text).matchedRuleIds).not.toContain(TIME_FRAME);
  });

  it.each([
    ["Bis Ende nächster Woche."],
    ["Bis Ende naechster Woche."],
    [decomposed("Bis Ende nächster Woche.")],
  ])("reads the time frame in the umlaut spelling %s", (text) => {
    expect(score("Hallo", text).matchedRuleIds).toContain(TIME_FRAME);
  });

  it("keeps a time frame alone below the threshold and out of every category", () => {
    const scored = score("Hallo", "Bitte bis Ende der Woche.");
    expect(scored.matchedRuleIds).toEqual([TIME_FRAME]);
    expect(scored.candidate).toBe(false);
    expect(scored.categoryScores).toEqual({
      "decision-required": 0,
      "financial-relevance": 0,
      "risk-escalation": 0,
    });
  });

  it("keeps meeting notes with a day word and a loose time reference below the threshold", () => {
    const scored = score(
      "Notizen aus der Teamrunde",
      "Hier die Notizen von heute: Die Website ist online. In den nächsten Wochen räumen wir das Lager auf.",
    );
    expect(scored.matchedRuleIds).toEqual(["risk-day-word-text"]);
    expect(scored.candidate).toBe(false);
  });
});

describe("default-rules.json: money asks without a money word in the subject", () => {
  it.each([
    "Kannst du mir deinen Anteil, also 35 €, bis Ende der Woche schicken?",
    "Kannst du mir die Hälfte überweisen?",
    "Könnten Sie uns die Anzahlung bis Monatsende zahlen?",
    "Bitte 120 EUR an die Vereinskasse schicken.",
    "Wir bitten Sie, die Kaution zu begleichen.",
    "Würdest du mir die 18 Euro zukommen lassen?",
    "Wär's möglich, dass du das diese Woche überweist?",
    "Es wäre lieb, wenn du die 12 € rüberschicken könntest.",
    "Überweis mir das einfach, wenn du dazu kommst.",
    "Zahl mir den Rest bitte zurück.",
    "Ich bräuchte die 300 zurück, die ich dir geliehen habe.",
    "Bevor wir loslegen, benötigen wir die Abschlagszahlung.",
    "Wir bitten Sie um eine Vorauszahlung von 30 %.",
    "Könntest du die Zahlung bis Monatsende nachholen?",
    "Bitte passen Sie Ihren Dauerauftrag an.",
    "Bitte schicken Sie uns eine korrigierte Rechnung.",
    "Wir benötigen von Ihnen noch Ihre Kontoverbindung.",
    "Der Versand erfolgt, sobald die Restzahlung eingegangen ist.",
    "Die Schlüssel gibt es erst nach Zahlungseingang.",
    "Du hast noch 14 Euro Spritgeld bei mir offen.",
    "Du bist mit der Hälfte dran.",
    "Magst du die 9 Euro in die Teamkasse legen?",
  ])("reads the German money ask %s", (text) => {
    expect(score("Hallo", text).matchedRuleIds).toContain(MONEY_REQUEST);
  });

  it.each([
    "Could you send us the deposit?",
    "Can you pay your share?",
    "Please transfer 40 EUR.",
    "Could you send me €25 for the tickets?",
    "Please pay the balance by Friday.",
    "Could you pay me back for the train tickets?",
    "If you could settle up this week, that would be great.",
    "Would you mind chipping in for the flowers?",
    "It would be great if you could send the 60 euros back.",
    "Could you send the transfer again?",
    "Please send yours by the weekend.",
    "Please settle the open amount another way.",
    "I'd like your half back when you can.",
    "The renewal needs to be settled before it lapses.",
  ])("reads the English money ask %s", (text) => {
    expect(score("Hello", text).matchedRuleIds).toContain(MONEY_REQUEST);
  });

  it.each([
    ["Kannst du mir die Hälfte überweisen?"],
    ["Kannst du mir die Haelfte ueberweisen?"],
    [decomposed("Kannst du mir die Hälfte überweisen?")],
    ["Wär's möglich, dass du das überweist?"],
    [decomposed("Wär's möglich, dass du das überweist?")],
  ])("reads the money ask in the umlaut spelling %s", (text) => {
    expect(score("Hallo", text).matchedRuleIds).toContain(MONEY_REQUEST);
  });

  it.each([
    "Summe: 48,90 €. Bezahlt mit Karte.",
    "Zahlung erhalten, vielen Dank.",
    "Thank you, your payment has been received.",
    "Der Eintritt kostet 12 € pro Person.",
    "Sie müssen nichts bezahlen.",
    "Bitte nichts überweisen, der Betrag wird abgebucht.",
    "Bitte bringt gute Laune mit.",
    "Bitte beachten Sie die neue Gebühr für Parkplätze.",
    "Sie können die Ware innerhalb von 14 Tagen zurückgeben.",
    "Schick mir die Fotos vom Wochenende.",
    "Kannst du die Zahlen für das Quartal prüfen?",
    "Wenn Sie bis Sonntag bestellen, zahlen Sie weniger.",
  ])("does not read the receipt, price or plain request %s as a money ask", (text) => {
    expect(score("Hallo", text).matchedRuleIds).not.toContain(MONEY_REQUEST);
  });

  it("keeps a money ask alone below the candidate threshold", () => {
    const scored = score("Kurz", "Kannst du mir die Hälfte zukommen lassen?");
    expect(scored.matchedRuleIds).toEqual([MONEY_REQUEST]);
    expect(scored.candidate).toBe(false);
  });

  it("lifts a money ask with a time frame to a financial candidate", () => {
    const scored = score(
      "Konzert",
      "Kannst du mir deinen Anteil, also 35 €, bis Ende der Woche schicken?",
    );
    expect(scored.matchedRuleIds).toContain(MONEY_REQUEST);
    expect(scored.matchedRuleIds).toContain(TIME_FRAME);
    expect(scored.candidate).toBe(true);
    expect(scored.category).toBe("financial-relevance");
  });

  it("lifts a money ask next to money owed to a financial candidate", () => {
    const scored = score("Grillabend", "Ich hab das Fleisch vorgestreckt. Überweis mir das bitte.");
    expect(scored.matchedRuleIds).toEqual([MONEY_REQUEST, MONEY_OWED]);
    expect(scored.candidate).toBe(true);
    expect(scored.category).toBe("financial-relevance");
  });
});

describe("default-rules.json: money owed, missing or on hold", () => {
  it.each([
    "Ihre Kaution ist bei uns noch nicht eingegangen.",
    "Die Zahlung ist noch nicht angekommen.",
    "Wir haben die Anzahlung noch nicht erhalten.",
    "Die Rechnung ist noch offen.",
    "Die Auszahlung wird zurückgehalten.",
    "Ihre Rechnung können wir so nicht bearbeiten.",
    "Die Differenz von 6 Euro steht noch offen.",
    "Die Platzgebühr ist noch offen.",
    "Du schuldest mir noch was vom Konzert.",
    "Ich habe die Tickets vorgestreckt.",
    "Die Lastschrift ist zurückgegangen.",
    "Deine Kartenzahlung wurde abgelehnt.",
    "Die Nachzahlung beträgt 210 Euro.",
    "Die zweite Rate ist fällig geworden.",
    "Dein Anteil wären 14 Euro.",
    "Für dich sind das 21 Euro.",
    "Ich bin gerade etwas knapp bei Kasse.",
    "Wir können die Zahlung nicht freigeben, weil die Steuernummer fehlt.",
    "Uns ist aufgefallen, dass der Ausgleich noch aussteht.",
    "Wir haben dir zu viel erstattet.",
    "Die Selbstbeteiligung übernimmst du.",
  ])("reads the German money owed %s", (text) => {
    expect(score("Hallo", text).matchedRuleIds).toContain(MONEY_OWED);
  });

  it.each([
    "We have not yet received your balance.",
    "Your payment has not been received.",
    "The fee has not arrived yet.",
    "Your payment is currently on hold.",
    "Sorry, we can't pay your latest invoice yet.",
    "We can’t process the invoice.",
    "The invoice remains unpaid.",
    "The invoice will not be paid without a PO number.",
    "The transfer did not come through.",
    "Your card was declined.",
    "You still owe me for the paint.",
    "The remaining balance is due.",
    "Your half is 45 euros.",
    "I'm a bit short this month.",
    "The PO number is missing.",
  ])("reads the English money owed %s", (text) => {
    expect(score("Hello", text).matchedRuleIds).toContain(MONEY_OWED);
  });

  it.each([
    "Summe: 48,90 €. Bezahlt mit Karte.",
    "Ihre Zahlung ist eingegangen.",
    "Die Bootsmiete hab ich gestern bezahlt.",
    "Der Eintritt kostet 12 € pro Person.",
    "The shop is open until six.",
    "Thanks for the lovely evening.",
  ])("does not read the receipt or remark %s as money owed", (text) => {
    expect(score("Hallo", text).matchedRuleIds).not.toContain(MONEY_OWED);
  });

  it("keeps money owed alone below the candidate threshold", () => {
    const scored = score("Kurs", "Die Kaution ist noch nicht eingegangen.");
    expect(scored.matchedRuleIds).toEqual([MONEY_OWED]);
    expect(scored.candidate).toBe(false);
  });
});

describe("default-rules.json: a choice or a decision put to you", () => {
  it.each([
    "Welche Farbe nehmen wir?",
    "Was möchtest du lieber, Kuchen oder Suppe?",
    "Wen möchtest du für die Stelle?",
    "Du musst noch entscheiden, ob wir verlängern.",
    "Wir müssen entscheiden, ob wir umziehen.",
    "Bist du dabei, ja oder nein?",
    "Möchtest du die Moderation übernehmen?",
    "Hätten Sie am Freitag Zeit für ein Treffen?",
    "Nennen Sie uns Ihre bevorzugte Uhrzeit.",
    "Wir hätten gern Ihre Zustimmung.",
    "Ich wäre dankbar für Ihre Entscheidung.",
    "Der Notar braucht deine Antwort.",
    "Ein kurzes Okay genügt.",
    "Option 1: Montag, Option 2: Mittwoch.",
    "Variante A oder B?",
    "Soll ich die Schrift behalten oder wechseln?",
  ])("reads the German choice %s", (text) => {
    expect(score("Hallo", text).matchedRuleIds).toContain(CHOICE);
  });

  it.each([
    "Which date would you prefer?",
    "Which option would you choose?",
    "Your call.",
    "Option A or B?",
    "Do you want the blue one or the green one?",
    "We need to decide whether we renew.",
    "The notary needs your signature.",
  ])("reads the English choice %s", (text) => {
    expect(score("Hello", text).matchedRuleIds).toContain(CHOICE);
  });

  it.each([
    "Das war schön, oder?",
    "Ob ich komme, weiß ich noch nicht.",
    "Wir hatten Fisch oder Fleisch zur Auswahl.",
    "We had tea or coffee.",
    "Wir haben uns für Blau entschieden.",
  ])("does not read the remark %s as a choice", (text) => {
    expect(score("Hallo", text).matchedRuleIds).not.toContain(CHOICE);
  });

  it("lifts a choice with a soft request to a decision candidate", () => {
    const scored = score("Logo", "Welche Variante nehmen wir? Gib mir kurz Bescheid.");
    expect(scored.matchedRuleIds).toEqual([SOFT_REQUEST, CHOICE]);
    expect(scored.candidate).toBe(true);
    expect(scored.category).toBe("decision-required");
  });
});

describe("default-rules.json: warned consequences, incidents and complaints", () => {
  it.each([
    "Sonst wird der Schaden noch größer.",
    "Andernfalls müssen wir den Vertrag kündigen.",
    "Wenn das nicht behoben wird, suchen wir uns einen anderen Anbieter.",
    "Wenn sich nichts ändert, werden wir den Auftrag stornieren und einen anderen Dienstleister nehmen.",
    "Wir sehen uns nach einem anderen Lieferanten um.",
    "Wenn die Platte stirbt, ist alles weg.",
    "Wir kündigen Ihre Police zum Jahresende.",
    "Sonst droht ein Bußgeld.",
    "Wir behalten uns Schadensersatz vor.",
    "Wir treten vom Vertrag zurück.",
    "Ihr Zugang wird gesperrt.",
    "Wir könnten Daten verlieren.",
    "Bitte meldet es der Polizei.",
    "Das Finanzamt kündigt eine Betriebsprüfung an.",
    "Otherwise we will lose the customer.",
    "If this isn't fixed, we'll switch to another provider.",
    "They are moving the whole account to another agency.",
    "Your site will be suspended.",
    "We might lose the orders.",
  ])("reads the consequence %s", (text) => {
    expect(score("Hallo", text).matchedRuleIds).toContain(CONSEQUENCE);
  });

  it.each([
    "Sonst alles gut bei euch?",
    "Wir müssen los, sonst verpassen wir den Zug.",
    "Wenn du nicht kommst, ist das auch okay.",
    "Otherwise all is well.",
  ])("does not read the remark %s as a consequence", (text) => {
    expect(score("Hallo", text).matchedRuleIds).not.toContain(CONSEQUENCE);
  });

  it.each([
    "Der Webserver ist seit heute früh nicht erreichbar.",
    "Unser Kassensystem ist ausgefallen.",
    "Die Datensicherung ist seit Tagen nicht durchgelaufen.",
    "Wir sehen ungewöhnliche Zugriffe auf das Postfach.",
    "Das Konto wurde gehackt.",
    "Im Keller steht Wasser.",
    "Das Rohr tropft.",
    "Hinter dem Schrank ist Schimmel.",
    "Es gab einen Einbruch in den Keller.",
    "Der Hersteller hat die Produktion eingestellt.",
    "Die Heizung fällt seit gestern Abend immer wieder aus.",
    "Bei einem Vorfall in unserem Kundensystem wurden Daten abgerufen.",
    "Die Feuerwehr war da.",
    "The site has been down since this morning.",
    "We noticed unusual sign-ins on the shared drive.",
    "An unauthorized party gained access to the database.",
    "The backup job has been failing for a week.",
    "Water is dripping through the ceiling.",
  ])("reads the incident %s", (text) => {
    expect(score("Hallo", text).matchedRuleIds).toContain(INCIDENT);
  });

  it.each([
    "Ich bin bis Montag nicht erreichbar.",
    "Wasser trinken nicht vergessen.",
    "Das Wasser im See war kalt.",
    "Our office is closed on Friday.",
  ])("does not read the remark %s as an incident", (text) => {
    expect(score("Hallo", text).matchedRuleIds).not.toContain(INCIDENT);
  });

  it.each([
    "Ich bin mit der Lieferung nicht zufrieden.",
    "Das ist inakzeptabel.",
    "Die Ware kam zum dritten Mal zu spät.",
    "Schon wieder fehlt ein Teil.",
    "Die Türen schließen immer noch nicht.",
    "We are not happy with the last two deliveries.",
    "This is the third time the order is late.",
  ])("reads the complaint %s", (text) => {
    expect(score("Hallo", text).matchedRuleIds).toContain(COMPLAINT);
  });

  it("lifts an incident with a consequence to a risk candidate", () => {
    const scored = score(
      "Server",
      "Der Shop ist offline. Wenn wir nicht eingreifen, verlieren wir die Bestellungen.",
    );
    expect(scored.matchedRuleIds).toEqual([CONSEQUENCE, INCIDENT]);
    expect(scored.candidate).toBe(true);
    expect(scored.category).toBe("risk-escalation");
  });

  it("lifts a complaint with a consequence to a risk candidate", () => {
    const scored = score(
      "Lieferungen",
      "Zum dritten Mal kam die Ware zu spät. Wenn sich das nicht ändert, schaue ich mich nach einem anderen Anbieter um.",
    );
    expect(scored.matchedRuleIds).toEqual([CONSEQUENCE, COMPLAINT]);
    expect(scored.candidate).toBe(true);
  });
});

describe("default-rules.json: no action needed", () => {
  it.each([
    "Sie müssen nichts weiter tun.",
    "Es ist nichts weiter zu tun.",
    "Von Ihrer Seite ist nichts nötig.",
    "Bitte nichts überweisen.",
    "Vielen Dank für Ihre Zahlung.",
    "Ihre Zahlung ist bei uns eingegangen.",
    "Der Betrag wird wie gewohnt abgebucht.",
    "Wir sind quitt.",
    "You don't need to do anything.",
    "No action is needed.",
    "Nothing else is needed from you.",
    "Thank you for your payment.",
  ])("reads %s as no action needed", (text) => {
    expect(score("Hallo", text).matchedRuleIds).toContain(NO_ACTION);
  });

  it.each([
    "Falls Sie schon gezahlt haben, ist nichts weiter zu tun.",
    "Sollten Sie bereits überwiesen haben, müssen Sie nichts tun.",
    "If you have paid already, no action is needed.",
    "No action is required if you want to continue.",
    "Sobald die Zahlung eingegangen ist, versenden wir.",
  ])("does not read the conditional %s as no action needed", (text) => {
    expect(score("Hallo", text).matchedRuleIds).not.toContain(NO_ACTION);
  });

  it("keeps a paid receipt that names a day out of review", () => {
    const scored = score(
      "Danke",
      "Vielen Dank für Ihre Zahlung über 30 Euro heute. Sie müssen nichts weiter tun.",
    );
    expect(scored.matchedRuleIds).toContain(NO_ACTION);
    expect(scored.candidate).toBe(false);
  });
});

describe("default-rules.json: negated urgency", () => {
  it.each([
    "Lesetipp, eilt aber nicht.",
    "Das eilt überhaupt nicht.",
    "Das eilt ueberhaupt nicht.",
    decomposed("Das eilt überhaupt nicht."),
    "Ist nicht dringend.",
    "Keine Eile.",
    "Ganz ohne Eile.",
    "Nichts Dringendes.",
    "No rush.",
    "There is absolutely no rush.",
    "There's no deadline.",
    "Not urgent.",
    "No need to hurry.",
  ])("reads %s as negated urgency", (text) => {
    expect(score("Hallo", text).matchedRuleIds).toContain(NEGATED_URGENCY);
  });

  it.each([
    "Es eilt!",
    "Das ist dringend.",
    "This is urgent.",
    "Rush order",
    "Kein Stress, sag mir einfach kurz Bescheid.",
    "No rush, but could you send it this week?",
    "Keine Eile, aber bitte bis Freitag.",
  ])("does not read %s as negated urgency", (text) => {
    expect(score("Hallo", text).matchedRuleIds).not.toContain(NEGATED_URGENCY);
  });

  it("keeps a reading tip that says it does not hurry out of review", () => {
    const scored = score("Lesetipp", "Ein neuer Artikel, eilt aber nicht.");
    expect(scored.matchedRuleIds).toEqual(["risk-deadline-text", NEGATED_URGENCY]);
    expect(scored.candidate).toBe(false);
  });

  it("still lifts a real deadline that says the rest does not hurry", () => {
    const scored = score("Unterlagen", "Es eilt nicht, aber die Frist endet morgen.");
    expect(scored.matchedRuleIds).not.toContain(NEGATED_URGENCY);
    expect(scored.candidate).toBe(true);
  });

  it("keeps a reading tip whose urgency is really negated out of review", () => {
    const scored = score("Lesetipp", "Eilt wirklich nicht.");
    expect(scored.matchedRuleIds).toContain(NEGATED_URGENCY);
    expect(scored.candidate).toBe(false);
  });
});

describe("default-rules.json: weak cues on a long body", () => {
  it("scores a long body that almost matches every weak cue in well under a second", () => {
    // Every chunk opens one of the bounded gaps (a request verb, a money word,
    // a time frame) and never closes it, which is the input that would expose
    // backtracking in the lazy word gaps.
    const chunk =
      "bitte kannst du mir den betrag 12 eur also die haelfte teilen sie uns geben sie uns " +
      "let us know could you send the deposit payment rechnung in den naechsten tagen " +
      "ende des monats charge betroffene waere es fuer sie bis dahin, " +
      "wenn wir nicht sonst der server ist seit welche option wir muessen entscheiden ob " +
      "sobald die zahlung du hast noch falls sie bitte nichts schon wieder oder ";
    const text = chunk.repeat(Math.ceil(200_000 / chunk.length));
    const started = performance.now();
    const scored = score("Hallo", text);
    const elapsed = performance.now() - started;
    expect(text.length).toBeGreaterThanOrEqual(200_000);
    expect(scored.matchedRuleIds.length).toBeGreaterThan(0);
    expect(elapsed).toBeLessThan(1_000);
  });
});
