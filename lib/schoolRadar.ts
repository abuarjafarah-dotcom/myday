import { createHash } from "node:crypto";
import { findDate, addDays } from "@/lib/smart";

// School email radar: reads school emails and pulls out dated events the family has to plan around
// (no school, early release, picture day, dress-up days, field trips, conferences, class events, things to bring),
// each with a prep task for the evening before when there is something to get ready. Rules only, no paid API.

export type SchoolKind = "noschool" | "early" | "picture" | "dress" | "trip" | "conference" | "event" | "bring";
export type SchoolItem = {
  id: string;
  key: string;               // mailId|kind|title, what a "Not a task" blocks for good
  kind: SchoolKind;
  icon: string;
  title: string;
  date: string;
  end: string | null;        // last day, for multi-day breaks
  time: string | null;
  prep: { title: string; date: string } | null;
  mailId: string;
  subject: string;
  from: string;
};
// fromAddr: the sender's email address. sent: the day the email was sent (YYYY-MM-DD, Central time), so words like
// "tomorrow" or "Thursday" are read from the email's own date, not from today. Without that, the same email turns
// into a new event every day ("tomorrow" keeps moving) and a removed task keeps coming back.
export type SchoolMail = { id: string; subject: string; from: string; body: string; fromAddr?: string; sent?: string };

const COLORS = "red|orange|yellow|green|blue|purple|pink|black|white|gold|maroon|brown|gray|grey";
type Rule = { kind: SchoolKind; re: RegExp; icon: string; title: (m: RegExpMatchArray, line: string) => string; prep?: (title: string, line: string) => string | null };

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const RULES: Rule[] = [
  { kind: "noschool", icon: "🏠", re: /\b(no school|schools? (?:is |are |will be )?closed|no classes|teacher (?:work(?:shop)?|in-?service|planning|prep|professional) days?|in-?service day|staff development day|non-?student day|(fall|winter|spring|thanksgiving|mid-?winter|holiday) break|snow day)\b/i,
    title: (m) => (m[2] ? `${cap(m[2].toLowerCase())} break: no school` : "No school") },
  { kind: "early", icon: "🕛", re: /\b(early (?:release|dismissal|out)|half[- ]day|minimum day)\b/i, title: () => "Early release",
    prep: () => "Plan early pickup" },
  { kind: "picture", icon: "📸", re: /\b(picture day|photo day|picture retakes?|retake day)\b/i, title: (m) => (/retake/i.test(m[0]) ? "Picture retakes" : "Picture day"),
    prep: () => "Lay out picture day outfit" },
  { kind: "trip", icon: "🚌", re: /\bfield trip\b/i, title: () => "Field trip", prep: () => "Pack for the field trip (lunch, slip, layers)" },
  { kind: "conference", icon: "👩‍🏫", re: /\b(parent[- ]teacher conferences?|conferences? (?:are|will be|day|week|night)|family conferences?)\b/i, title: () => "Parent-teacher conference" },
  { kind: "dress", icon: "👕", re: new RegExp(`\\b(pajama day|pj day|crazy (?:hair|sock) day|hat day|spirit (?:day|week)|jersey day|twin day|costume (?:day|parade)|dress (?:up )?(?:day|as)|wear (?:your |something |a )?(?:${COLORS})(?: and (?:${COLORS}))?|(?:${COLORS}) (?:and (?:${COLORS}) )?day|halloween parade)\\b`, "i"),
    title: (m) => cap(m[1].toLowerCase()), prep: (t) => `Lay out: ${t.toLowerCase()}` },
  { kind: "event", icon: "🎉", re: /\b((?:harvest|fall|spring|winter|holiday) (?:fest(?:ival)?|celebration|concert|program|performance|sing-?along)|class party|classroom party|book fair|school (?:concert|play|program|performance)|class (?:performance|play|program)|family (?:night|fun night|picnic)|open house|recital|pumpkin patch|apple orchard)\b/i,
    title: (m) => cap(m[1].toLowerCase()) },
  { kind: "bring", icon: "🎒", re: /\b(?:please )?(?:bring|send in|pack)\s+(?:a |an |your child'?s? |their |one )?([a-z][a-z ,'&-]{2,40}?)(?=\s+(?:to school|for|on|by|this|next|tomorrow)\b|[.!,;\n]|$)/i,
    title: (m) => `Bring ${m[1].trim().replace(/\s+/g, " ")}`, prep: (t) => `Pack: ${t.replace(/^Bring /, "")}` },
];

// "bring in an agency", "bring parents together", "bring your questions": phrases, not things to pack.
const BRING_NOT = /^(in|on|up|out|back|down|over|together|along|forward|about|more|less|some|people|parents|families|everyone|anyone|someone|you|them|us|it|this|that|these|those|your (?:questions|ideas|friends|family|best|a-game)|questions|ideas|ai|joy|value|change|clarity|order|balance|energy|life)\b/i;
// A thing to bring has to sit next to a child or the classroom.
const KID_CONTEXT = /\b(child|children|kid|kids|student|students|class|classroom|school|teacher|backpack|cubby|lunch|snack|daycare|preschool|son|daughter|little ones?)\b/i;
// The photo company's "your photos are here, order now" emails are not picture day.
const PHOTO_SALE = /\b(photos? (?:are|is) (?:here|ready|coming|available)|order (?:now|by|your)|gallery|free shipping|online code|proofs?|purchase|% off)\b/i;
// Mail that is clearly a newsletter, digest or store, even when it mentions school words.
const NOT_SCHOOL_SUBJECT = /\b(free shipping|% off|sale|deals?|webinar|digest|roundup|podcast|recipes?|newsletter from|substack)\b/i;
// Senders that are schools, daycares or the apps they send through.
const SCHOOL_FROM = /(school|montessori|academy|elementary|kindergarten|preschool|pre-k|daycare|childcare|early ?learning|learning center|isd\d*|\.k12\.|\bpta\b|\bpto\b|teacher|classroom|lineleader|brightwheel|procare|tadpoles|kangarootime|classdojo|seesaw|parentsquare|schoolmessenger|konstella|tierra encantada|willows)/i;

// Is this email from the kids' school or daycare? Her saved addresses (or domains like @rmschool.org) count,
// and so do senders whose name or address says school, daycare or a school app. Newsletters, stores and
// photo companies don't, even when they mention "performance" or "picture day".
export function isSchoolMail(m: SchoolMail, senders: string[]): boolean {
  const addr = (m.fromAddr || "").toLowerCase();
  if (addr && senders.some((s) => s && (s.includes("@") ? (s.startsWith("@") ? addr.endsWith(s) : addr === s) : addr.endsWith("@" + s) || addr.endsWith("." + s)))) return true;
  if (NOT_SCHOOL_SUBJECT.test(m.subject) || /substack\.com$/i.test(addr)) return false;
  return SCHOOL_FROM.test(`${m.from} ${addr}`);
}

const EXPLICIT = /\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+\d|\b\d{1,2}\/\d{1,2}\b|\b20\d{2}-\d{2}-\d{2}\b/i;
const WEEKDAY = /\b(mon|tues|wednes|thurs|fri|satur|sun)day\b,?/gi;
const TIME = /\b(1[0-2]|0?[1-9])(?::([0-5]\d))?\s*([ap])\.?m\.?\b/i;
const FOOTER = /unsubscribe|privacy policy|all rights reserved|manage (your )?preferences|view (this )?(email )?in (your )?browser/i;

function timeOf(line: string): string | null {
  const m = line.match(TIME);
  return m ? `${Number(m[1])}:${m[2] || "00"} ${m[3].toUpperCase()}M` : null;
}
const idOf = (...parts: string[]) => createHash("sha1").update(parts.join("|")).digest("hex").slice(0, 16);

export function extractSchool(mails: SchoolMail[], today: string, senders: string[] = []): SchoolItem[] {
  const out: SchoolItem[] = [];
  const seen = new Set<string>();
  const horizon = addDays(today, 120);
  for (const m of mails) {
    if (!isSchoolMail(m, senders)) continue;
    // Relative words are read from the day the email was sent.
    const base = m.sent && /^\d{4}-\d{2}-\d{2}$/.test(m.sent) && m.sent <= today ? m.sent : today;
    const bodyLines = m.body
      .split(/\n+|(?<=[.!?])\s+(?=[A-Z])/)
      .map((x) => x.replace(/^[-*•>|\s]+/, "").replace(/[|\s]+$/, "").trim())
      .filter((x) => x.length >= 6 && x.length <= 300 && !FOOTER.test(x));
    const subjectLines = m.subject.trim() ? 1 : 0;
    const lines = (subjectLines ? [m.subject.trim()] : []).concat(bodyLines);
    // A heading date ("Friday, Oct 17") applies to the lines under it until the next date.
    // Only a short heading line carries its date to the lines under it; the subject never does.
    let carry: { date: string; end?: string | null } | null = null;
    lines.forEach((line, li) => {
      // "Friday, October 17": the written date wins over the weekday name.
      const dated = EXPLICIT.test(line) ? line.replace(WEEKDAY, " ") : line;
      const hit = findDate(dated, base);
      if (hit) carry = li >= subjectLines && line.length <= 50 ? { date: hit.date, end: hit.end || null } : null;
      for (const r of RULES) {
        const mm = line.match(r.re);
        if (!mm) continue;
        if (r.kind === "noschool" && /\b(no school (?:supplies|lunch)|open|regular|almost here|is coming|coming up)\b/i.test(line) && !hit) continue;
        if (r.kind === "picture" && PHOTO_SALE.test(`${line} ${m.subject}`)) continue;
        if (r.kind === "bring" && (BRING_NOT.test(mm[1].trim()) || !KID_CONTEXT.test(line))) continue;
        const when = hit || carry;
        if (!when) continue;
        const date = when.date, end = when.end && when.end > date ? when.end : null;
        // Past events are skipped, and so is a date before the email was even sent.
        if ((end || date) < today || (end || date) < base || date > horizon) continue;
        const title = r.title(mm, line).slice(0, 60);
        const key = `${r.kind}|${date}|${r.kind === "bring" || r.kind === "dress" || r.kind === "event" ? title.toLowerCase() : ""}`;
        if (seen.has(key)) continue;
        seen.add(key);
        // The id comes from the email and what it says, not the date, so a removed item stays removed.
        const stable = `${m.id}|${r.kind}|${title.toLowerCase()}`;
        const prepTitle = r.prep ? r.prep(title, line) : null;
        const prepDate = addDays(date, -1);
        out.push({
          id: idOf(stable),
          key: stable,
          kind: r.kind,
          icon: r.icon,
          title,
          date,
          end,
          time: r.kind === "early" || r.kind === "conference" || r.kind === "event" ? timeOf(line) : null,
          prep: prepTitle && prepDate >= today ? { title: prepTitle.slice(0, 70), date: prepDate } : null,
          mailId: m.id,
          subject: m.subject.slice(0, 100),
          from: m.from.slice(0, 60),
        });
        if (r.kind !== "bring") break;     // one event per line, except things to bring alongside it
      }
    });
  }
  return out.sort((a, b) => a.date.localeCompare(b.date)).slice(0, 30);
}

// Gmail search for school mail: the senders she lists, plus words schools use.
export function schoolQuery(senders: string[]): string {
  const words = ['"no school"', '"early release"', '"early dismissal"', '"picture day"', '"field trip"', '"pajama day"', '"spirit week"',
    "conferences", '"half day"', "in-service", '"teacher workshop"', "newsletter", "classroom", "preschool", "daycare", "kindergarten"];
  const from = senders.length ? `from:(${senders.join(" OR ")}) OR ` : "";
  return `newer_than:30d -category:promotions -category:social (${from}${words.join(" OR ")})`;
}
