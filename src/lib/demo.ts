// Fictitious demo data for one client, so every screen can be reviewed before Flunter is
// connected. Preview only: pages refuse to call this unless APP_ENV is "preview".
// All names, companies, emails (@exemple.test) and phone numbers are invented.
// Everything created here has source = 'demo' and can be removed with clearDemo().

import type { Db } from "./db.ts";
import { addDays, localDate, zonedToUtc } from "./time.ts";

const FIRST = ["Julie", "Marc", "Sophie", "Thomas", "Camille", "Nicolas", "Laura", "Antoine", "Élise", "Maxime", "Chloé", "Pierre", "Manon", "Julien", "Inès", "Olivier", "Sarah", "Romain", "Emma", "Benoît"];
const LAST = ["Dupont", "Lemaire", "Janssens", "Peeters", "Lambert", "Dubois", "Martin", "Claes", "Simon", "Laurent", "Leroy", "Wouters", "Mertens", "Renard", "Collin", "Hubert"];
const COMPANY_A = ["Immo", "Agence", "Cabinet", "Groupe", "Atelier", "Maison", "Bureau", "Studio"];
const COMPANY_B = ["Horizon", "Meuse", "Ardenne", "Lumière", "Central", "Pont", "Citadelle", "Vallée", "Sablon", "Carré", "Étoile", "Rive"];
const JOBS = ["Gérant", "Directrice", "Responsable commercial", "Fondateur", "Associée", "Directeur marketing"];
const SUMMARIES = [
  "Intéressé par une refonte du site, budget prévu au premier trimestre. Décideur présent au rendez-vous.",
  "Veut comprendre comment être plus visible sur Google dans sa région. Compare deux prestataires.",
  "Projet de nouveau site pour l'ouverture d'une deuxième agence. Souhaite un devis rapidement.",
  "Pas de besoin immédiat mais ouvert à un audit gratuit. À qualifier pendant le rendez-vous.",
  "Recommandé par un confrère. Cherche de l'aide pour générer des demandes de contact.",
];
const NOT_QUALIFIED_REASONS = ["Pas de budget cette année", "Pas le décideur", "Hors de notre zone"];
const CALLBACK_REASONS = ["Rappeler après la clôture comptable", "Nouveau site prévu au printemps", "En déménagement, rappeler dans 3 mois", "Attend la décision de l'associé"];

export const DEMO_SETTERS = [
  { email: "demo-lea@runia-os.invalid", name: "Léa (démo)" },
  { email: "demo-hugo@runia-os.invalid", name: "Hugo (démo)" },
  { email: "demo-sarah@runia-os.invalid", name: "Sarah (démo)" },
];

/** Small seeded random generator, so a demo looks the same every time. */
function rng(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    int: (min: number, max: number) => min + Math.floor(next() * (max - min + 1)),
    pick: <T,>(arr: T[]): T => arr[Math.floor(next() * arr.length)],
    chance: (p: number) => next() < p,
  };
}

const at = (date: string, hour: number, minute: number) => zonedToUtc(date, `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`);
const isWeekday = (date: string) => {
  const d = new Date(`${date}T12:00:00Z`).getUTCDay();
  return d !== 0 && d !== 6;
};

export async function clearDemo(db: Db, clientId: string): Promise<void> {
  await db.batch([
    db.prepare("DELETE FROM calls WHERE source = 'demo' AND (client_id = ? OR client_id IS NULL)").bind(clientId),
    db.prepare("DELETE FROM meetings WHERE source = 'demo' AND client_id = ?").bind(clientId),
    db.prepare("DELETE FROM prospects WHERE source = 'demo' AND client_id = ?").bind(clientId),
    db.prepare("DELETE FROM lemlist_campaigns WHERE client_id = ? AND id LIKE 'demo-%'").bind(clientId),
  ]);
}

async function ensureDemoSetters(db: Db): Promise<string[]> {
  const ids: string[] = [];
  for (const s of DEMO_SETTERS) {
    let row = await db.prepare("SELECT id FROM users WHERE email = ?").bind(s.email).first<{ id: string }>();
    if (!row) {
      const id = crypto.randomUUID();
      // No password: demo setters can never log in.
      await db.batch([
        db.prepare("INSERT INTO users (id, email, name, role) VALUES (?, ?, ?, 'setter')").bind(id, s.email, s.name),
        db.prepare("INSERT INTO setters (user_id, monthly_goal) VALUES (?, 12)").bind(id),
      ]);
      row = { id };
    }
    ids.push(row.id);
  }
  return ids;
}

export interface DemoSummary {
  prospects: number;
  emailEvents: number;
  calls: number;
  meetings: number;
  followUps: number;
}

/** Replaces this client's demo data with a fresh set covering the last 3 months and the next 3 weeks. */
export async function seedDemo(db: Db, clientId: string, now: Date = new Date()): Promise<DemoSummary> {
  await clearDemo(db, clientId);
  const setters = await ensureDemoSetters(db);
  const r = rng(42);
  const today = localDate(now);
  const nowIso = now.toISOString();
  const ext = (kind: string, n: number) => `demo-${clientId}-${kind}-${n}`;

  const campaigns = [
    { id: `demo-${clientId}-c1`, name: "Démo · Agences immobilières Belgique", status: "running" },
    { id: `demo-${clientId}-c2`, name: "Démo · PME région liégeoise", status: "paused" },
  ];

  // Prospects
  const prospects = Array.from({ length: 64 }, (_, i) => {
    const first = FIRST[i % FIRST.length];
    const last = LAST[(i * 7) % LAST.length];
    const company = `${COMPANY_A[i % COMPANY_A.length]} ${COMPANY_B[(i * 5) % COMPANY_B.length]}`;
    const slug = (s: string) => s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z]/g, "");
    return {
      id: crypto.randomUUID(),
      first_name: first,
      last_name: last,
      company,
      email: `${slug(first)}.${slug(last)}@${slug(company)}.exemple.test`,
      phone: `+32 470 00 ${String(10 + (i % 90)).padStart(2, "0")} ${String(i).padStart(2, "0")}`,
      job_title: JOBS[i % JOBS.length],
      campaign: campaigns[i % 3 === 0 ? 1 : 0].id,
    };
  });

  // Lemlist-like email activity over the last 90 days.
  const events: Record<string, unknown>[] = [];
  let n = 0;
  prospects.forEach((p, i) => {
    let day = addDays(today, -r.int(10, 90));
    const steps = r.int(1, 3);
    for (let s = 0; s < steps; s++) {
      if (day > today) break;
      events.push({ id: ext("e", n++), p: p.id, c: p.campaign, type: "sent", step: s, at: at(day, r.int(8, 10), r.int(0, 59)) });
      if (r.chance(0.55)) events.push({ id: ext("e", n++), p: p.id, c: p.campaign, type: "opened", step: s, at: at(day, r.int(11, 18), r.int(0, 59)) });
      day = addDays(day, r.int(3, 4));
    }
    if (i % 9 === 0 && day <= today) {
      events.push({ id: ext("e", n++), p: p.id, c: p.campaign, type: "replied", step: null, at: at(day, 14, 10) });
      events.push({ id: ext("e", n++), p: p.id, c: p.campaign, type: i % 18 === 0 ? "interested" : "not_interested", step: null, at: at(day, 15, 0) });
    } else if (i % 13 === 5 && day <= today) {
      events.push({ id: ext("e", n++), p: p.id, c: p.campaign, type: "replied", step: null, at: at(day, 10, 30) });
      events.push({ id: ext("e", n++), p: p.id, c: p.campaign, type: "interested", step: null, at: at(day, 10, 45) });
    }
  });

  // Calls on weekdays over the last 60 days, spread across the demo setters.
  const calls: Record<string, unknown>[] = [];
  n = 0;
  for (let d = -60; d <= 0; d++) {
    const day = addDays(today, d);
    if (!isWeekday(day)) continue;
    const perDay = r.int(8, 22);
    for (let k = 0; k < perDay; k++) {
      const hour = r.int(9, 17);
      const time = at(day, hour, r.int(0, 59));
      if (time > nowIso) continue;
      const answered = r.chance(0.42);
      calls.push({
        id: ext("k", n++),
        client: clientId,
        p: r.pick(prospects).id,
        setter: setters[k % setters.length === 2 && r.chance(0.3) ? 0 : k % setters.length],
        at: time,
        answered: answered ? 1 : 0,
        duration: answered ? r.int(40, 420) : r.int(5, 25),
        outcome: answered ? r.pick(["Discussion", "Pas intéressé", "Rappeler plus tard", "Rendez-vous pris"]) : "Pas de réponse",
        campaign: "Démo · Liste appels",
        contact: null,
      });
    }
  }
  // A few calls Runia cannot attribute with certainty -> "À attribuer".
  for (let k = 0; k < 4; k++) {
    calls.push({
      id: ext("u", k),
      client: null,
      p: null,
      setter: setters[k % setters.length],
      at: at(addDays(today, -k - 1), 11, 15 + k),
      answered: k % 2,
      duration: k % 2 ? 95 : 8,
      outcome: k % 2 ? "Discussion" : "Pas de réponse",
      campaign: "Liste sans client (démo)",
      contact: `Numéro inconnu +32 4${k}0 00 00 0${k}`,
    });
  }

  // Meetings: past ones with every kind of client verdict, upcoming ones (two tomorrow).
  const plan: { day: number; hour: number; q: string | null; reason?: string; a: string | null; status?: string; note?: string }[] = [
    { day: -40, hour: 10, q: "qualified", a: "attended", note: "Très bon échange, devis envoyé." },
    { day: -33, hour: 14, q: "qualified", a: "attended" },
    { day: -27, hour: 11, q: "not_qualified", reason: NOT_QUALIFIED_REASONS[0], a: "attended" },
    { day: -21, hour: 9, q: null, a: "no_show", note: "Pas venu, pas prévenu." },
    { day: -16, hour: 15, q: "qualified", a: "attended", note: "Signature probable en janvier." },
    { day: -12, hour: 10, q: "not_qualified", reason: NOT_QUALIFIED_REASONS[1], a: "attended" },
    { day: -9, hour: 13, q: "qualified", a: "attended" },
    { day: -6, hour: 16, q: null, a: null, status: "cancelled" },
    { day: -4, hour: 11, q: null, a: null },
    { day: -2, hour: 14, q: null, a: null },
    { day: 1, hour: 10, q: null, a: null },
    { day: 1, hour: 15, q: null, a: null, status: "moved" },
    { day: 3, hour: 11, q: null, a: null },
    { day: 6, hour: 9, q: null, a: null },
    { day: 9, hour: 14, q: null, a: null },
    { day: 15, hour: 16, q: null, a: null },
  ];
  const triageIds = new Set(events.filter((e) => e.type === "interested").map((e) => e.p as string));
  const meetingProspects = prospects.filter((p) => !triageIds.has(p.id));
  const meetings = plan.map((m, i) => {
    const date = addDays(today, m.day);
    // The booking call is always in the past, even for upcoming meetings.
    const callDay = addDays(date < today ? date : today, -r.int(3, 9));
    return {
      id: crypto.randomUUID(),
      ext: ext("m", i),
      p: meetingProspects[i * 3].id,
      setter: setters[i % setters.length],
      call_at: at(callDay, r.int(9, 17), r.int(0, 59)),
      meeting_at: at(date, m.hour, i % 2 ? 30 : 0),
      status: m.status ?? "active",
      q: m.q,
      reason: m.reason ?? null,
      a: m.a,
      note: m.note ?? null,
      summary: SUMMARIES[i % SUMMARIES.length],
    };
  });
  // The booking calls show up in the prospect history too.
  meetings.forEach((m, i) => {
    calls.push({ id: ext("mk", i), client: clientId, p: m.p, setter: m.setter, at: m.call_at, answered: 1, duration: r.int(180, 480), outcome: "Rendez-vous pris", campaign: "Démo · Liste appels", contact: null });
  });

  // Follow-ups: callbacks months ahead and email requests.
  const followUps: Record<string, unknown>[] = [];
  for (let k = 0; k < 9; k++) {
    followUps.push({
      id: crypto.randomUUID(),
      ext: ext("f", k),
      p: prospects[1 + k * 6].id,
      kind: "callback",
      due: addDays(today, 20 + k * 17),
      reason: CALLBACK_REASONS[k % CALLBACK_REASONS.length],
      at: at(addDays(today, -r.int(1, 50)), 11, 0),
    });
  }
  for (let k = 0; k < 6; k++) {
    followUps.push({
      id: crypto.randomUUID(),
      ext: ext("g", k),
      p: prospects[2 + k * 9].id,
      kind: "email_request",
      due: null,
      reason: k % 2 ? "Souhaite recevoir des exemples de réalisations" : "Veut une présentation par e-mail avant d'en parler",
      at: at(addDays(today, -r.int(1, 55)), 15, 30),
    });
  }

  const json = (v: unknown) => JSON.stringify(v);
  await db.batch([
    db
      .prepare(
        `INSERT INTO lemlist_campaigns (client_id, id, name, status, updated_at)
         SELECT ?1, json_extract(value, '$.id'), json_extract(value, '$.name'), json_extract(value, '$.status'), ?3 FROM json_each(?2)`,
      )
      .bind(clientId, json(campaigns), nowIso),
    db
      .prepare(
        `INSERT INTO prospects (id, client_id, source, first_name, last_name, email, company, phone, job_title)
         SELECT json_extract(value, '$.id'), ?1, 'demo', json_extract(value, '$.first_name'), json_extract(value, '$.last_name'),
                json_extract(value, '$.email'), json_extract(value, '$.company'), json_extract(value, '$.phone'), json_extract(value, '$.job_title')
           FROM json_each(?2)`,
      )
      .bind(clientId, json(prospects)),
    db
      .prepare(
        `INSERT INTO email_events (id, client_id, prospect_id, campaign_id, external_id, type, step, occurred_at)
         SELECT lower(hex(randomblob(16))), ?1, json_extract(value, '$.p'), json_extract(value, '$.c'), json_extract(value, '$.id'),
                json_extract(value, '$.type'), json_extract(value, '$.step'), json_extract(value, '$.at')
           FROM json_each(?2)`,
      )
      .bind(clientId, json(events)),
    db
      .prepare(
        `INSERT INTO calls (id, client_id, prospect_id, setter_user_id, source, external_id, campaign_label, contact_label, called_at, answered, duration_s, outcome)
         SELECT lower(hex(randomblob(16))), json_extract(value, '$.client'), json_extract(value, '$.p'), json_extract(value, '$.setter'), 'demo',
                json_extract(value, '$.id'), json_extract(value, '$.campaign'), json_extract(value, '$.contact'), json_extract(value, '$.at'),
                json_extract(value, '$.answered'), json_extract(value, '$.duration'), json_extract(value, '$.outcome')
           FROM json_each(?1)`,
      )
      .bind(json(calls)),
    db
      .prepare(
        `INSERT INTO meetings (id, client_id, prospect_id, setter_user_id, source, external_id, call_at, meeting_at, status,
                               qualification, qualification_reason, attendance, client_note, call_summary)
         SELECT json_extract(value, '$.id'), ?1, json_extract(value, '$.p'), json_extract(value, '$.setter'), 'demo', json_extract(value, '$.ext'),
                json_extract(value, '$.call_at'), json_extract(value, '$.meeting_at'), json_extract(value, '$.status'), json_extract(value, '$.q'),
                json_extract(value, '$.reason'), json_extract(value, '$.a'), json_extract(value, '$.note'), json_extract(value, '$.summary')
           FROM json_each(?2)`,
      )
      .bind(clientId, json(meetings)),
    db
      .prepare(
        `INSERT INTO follow_ups (id, client_id, prospect_id, kind, source, external_id, due_date, reason, created_at)
         SELECT json_extract(value, '$.id'), ?1, json_extract(value, '$.p'), json_extract(value, '$.kind'), 'demo', json_extract(value, '$.ext'),
                json_extract(value, '$.due'), json_extract(value, '$.reason'), json_extract(value, '$.at')
           FROM json_each(?2)`,
      )
      .bind(clientId, json(followUps)),
  ]);
  return { prospects: prospects.length, emailEvents: events.length, calls: calls.length, meetings: meetings.length, followUps: followUps.length };
}
