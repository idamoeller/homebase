// Homebase — the few-sentence summary at the top of Today, written by Claude for the signed-in person.
//   POST {} → {text, made_at, cached}   ·   POST {force:true} writes a fresh one (the Refresh button)
// It gathers what that person can see (with their own login), fingerprints it, and only asks Claude again when the
// fingerprint changes: a new part of the day (morning / afternoon / evening), a new request, a moved event, a new to-do…
// The latest summary is saved in public.briefs, one row per person.
import { createClient } from "npm:@supabase/supabase-js@2.45.4";
import Anthropic from "npm:@anthropic-ai/sdk@1.3.0";

const MODEL = Deno.env.get("HOMEBASE_BRIEF_MODEL") ?? "claude-haiku-5-5";
const HOME_TZ = Deno.env.get("HOME_TZ") ?? "America/New_York";
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });

const todayInHome = () =>
  new Intl.DateTimeFormat("en-CA", { timeZone: HOME_TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
const hourInHome = () => Number(new Intl.DateTimeFormat("en-US", { timeZone: HOME_TZ, hour: "numeric", hourCycle: "h23" }).format(new Date()));
function addDays(d: string, n: number): string {
  const x = new Date(d + "T12:00:00Z");
  x.setUTCDate(x.getUTCDate() + n);
  return x.toISOString().slice(0, 10);
}
const weekday = (d: string) => new Date(d + "T12:00:00Z").toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" });
const hhmm = (iso: string) => new Intl.DateTimeFormat("en-US", { timeZone: HOME_TZ, hour: "numeric", minute: "2-digit" }).format(new Date(iso));
const clip = (t: string | null | undefined, n: number) => (t || "").replace(/\s+/g, " ").trim().slice(0, n);
async function sha(s: string) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "use POST" }, 405);
  const auth = req.headers.get("Authorization") || "";
  if (!auth) return json({ error: "sign in first" }, 401);
  const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_ANON_KEY")!, {
    global: { headers: { Authorization: auth } },
    auth: { persistSession: false },
  });
  const { data: u } = await db.auth.getUser(auth.replace(/^Bearer\s+/i, ""));
  if (!u?.user) return json({ error: "sign in first" }, 401);
  const me = u.user.id;
  let force = false;
  try { force = !!(await req.json())?.force; } catch { /* empty body */ }

  const { data: member } = await db.from("members").select("household_id,display_name").eq("user_id", me).maybeSingle();
  if (!member) return json({ error: "not in a household" }, 403);
  const hid = member.household_id;
  const today = todayInHome(), hr = hourInHome();
  const part = hr < 12 ? "morning" : hr < 17 ? "afternoon" : "evening";
  const weekEnd = addDays(today, 6);

  const [{ data: people }, { data: members }, { data: items }, { data: events }, { data: schedule }, { data: notes }, { data: rules }, { data: news }, { data: meals }, { data: instr }] = await Promise.all([
    db.from("people").select("id,name,kind,user_id").eq("household_id", hid),
    db.from("members").select("user_id,display_name").eq("household_id", hid),
    db.from("items").select("title,due_date,due_time,start_date,inbox,visibility,assigned_to,created_by,person_id,from_name,source,kind,response")
      .eq("household_id", hid).eq("dismissed", false).eq("done", false).limit(300),
    db.from("events").select("connection_id,uid,title,location,all_day,starts_at,ends_at,start_date,end_date,person_id,arrive_at")
      .eq("household_id", hid).lte("start_date", weekEnd).gte("end_date", today).order("start_date").order("starts_at").limit(300),
    db.from("schedule").select("user_id,person_ids,kind,start_date,end_date,place,note")
      .eq("household_id", hid).gte("end_date", today).lte("start_date", addDays(today, 13)).order("start_date"),
    db.from("event_notes").select("connection_id,uid,title,hidden,drop_off,pick_up,arrive_at").eq("household_id", hid),
    db.from("event_rules").select("connection_id,title,dow,start_time,drop_off,pick_up").eq("household_id", hid),
    db.from("school_news").select("source,subject,bullets,email_date,category,hidden_by").eq("household_id", hid)
      .gte("email_date", addDays(today, -14)).order("email_date", { ascending: false }).limit(30),
    db.from("meals").select("day,text").eq("household_id", hid).gte("day", today).lte("day", addDays(today, 1)).order("day"),
    db.from("instructions").select("text").eq("household_id", hid).order("created_at"),
  ]);

  const personName = new Map((people || []).map((p) => [p.id, p.name]));
  const userName = (id: string | null) => !id ? "" : id === me ? "you" : (members || []).find((m) => m.user_id === id)?.display_name || "someone";
  // Same as the app's isMine / needsMyAnswer.
  const isMine = (i: { assigned_to: string | null; created_by: string | null; response: string | null }) =>
    i.assigned_to === me ? i.response !== "declined" : i.created_by === me ? (!i.assigned_to || i.response === "declined") : false;
  const when = (d: string | null, t: string | null) => d ? `${weekday(d)}${t ? " " + t.slice(0, 5) : ""}` : "";

  // Drivers: a note on the event wins, then a weekly rule (same calendar, title, weekday, start time).
  const dowFmt = new Intl.DateTimeFormat("en-US", { timeZone: HOME_TZ, weekday: "short" });
  const hmFmt = new Intl.DateTimeFormat("en-GB", { timeZone: HOME_TZ, hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  const DOW = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  const ruleOf = new Map((rules || []).map((r) => [`${r.connection_id}|${r.title}|${r.dow}|${r.start_time}`, r]));
  const noteOf = new Map((notes || []).map((n) => [n.connection_id + "|" + n.uid, n]));
  const seen = new Set<string>();
  const kidIds = new Set((people || []).filter((p) => p.kind === "kid").map((p) => p.id));
  type KidEv = { day: string; start: number; end: number; title: string; kid: string; where: string; online: boolean; drop?: string; pick?: string };
  const ONLINE = /\b(online|zoom|virtual|remote|teams|google meet|meet\.google)\b/i;
  const kidEvs: KidEv[] = [];
  const evLines = (events || []).flatMap((e) => {
    const n = noteOf.get(e.connection_id + "|" + e.uid);
    if (n?.hidden) return [];
    const title = clip(n?.title || e.title, 100);
    const k = title.toLowerCase() + "|" + (e.all_day ? e.start_date : e.starts_at);
    if (seen.has(k)) return [];
    seen.add(k);
    const bits = [`${weekday(e.start_date)}${e.all_day ? " (all day)" : " " + hhmm(e.starts_at)}`, title];
    if (e.person_id && personName.get(e.person_id)) bits.push(personName.get(e.person_id)!);
    if (e.location) bits.push(clip(e.location, 50));
    const arrive = n?.arrive_at || e.arrive_at;
    if (arrive) bits.push(`arrive ${hhmm(arrive)}`);
    const rule = !e.all_day && e.starts_at
      ? ruleOf.get(`${e.connection_id}|${(e.title || "").trim()}|${DOW.indexOf(dowFmt.format(new Date(e.starts_at)))}|${hmFmt.format(new Date(e.starts_at))}`) : undefined;
    const drop = n?.drop_off || rule?.drop_off, pick = n?.pick_up || rule?.pick_up;
    if (drop) bits.push(`${personName.get(drop) || "someone"} driving`);
    if (pick) bits.push(`${personName.get(pick) || "someone"} picking up`);
    if (!e.all_day && e.starts_at && e.person_id && kidIds.has(e.person_id)) {
      const start = new Date(e.starts_at).getTime();
      const end = e.ends_at ? new Date(e.ends_at).getTime() : start + 3600000;
      kidEvs.push({ day: e.start_date, start, end, title, kid: personName.get(e.person_id)!, where: clip(e.location, 50), online: ONLINE.test(`${title} ${e.location || ""}`), drop: drop || undefined, pick: pick || undefined });
    }
    return ["- " + bits.join(" | ")];
  });

  const open = (items || []).filter((i) => !i.inbox && !(i.start_date && i.start_date > today));
  const asksForMe = open.filter((i) => i.kind === "request" && i.assigned_to === me && !i.response);
  const mine = open.filter((i) => isMine(i) && !asksForMe.includes(i));
  const overdue = mine.filter((i) => i.due_date && i.due_date < today);
  const dueWeek = mine.filter((i) => i.due_date && i.due_date >= today && i.due_date <= weekEnd)
    .sort((a, b) => (a.due_date! + (a.due_time || "")).localeCompare(b.due_date! + (b.due_time || "")));
  const anytime = mine.filter((i) => !i.due_date).length;
  const waiting = (items || []).filter((i) => i.inbox);
  const todo = (i: NonNullable<typeof items>[number]) => `- ${when(i.due_date, i.due_time)} ${clip(i.title, 110)}${i.person_id && personName.get(i.person_id) ? " (for " + personName.get(i.person_id) + ")" : ""}`;
  const schedLines = (schedule || []).map((s) =>
    `- ${(s.person_ids || []).map((i: string) => personName.get(i)).filter(Boolean).join(" + ") || userName(s.user_id)}: ${s.kind}${s.place ? " in " + clip(s.place, 40) : ""} ${weekday(s.start_date)}${s.end_date !== s.start_date ? " to " + weekday(s.end_date) : ""}`);
  const newsLines = (news || []).filter((n) => !(n.hidden_by || []).includes(me) && (n.category === "activity" || n.email_date >= addDays(today, -7)))
    .map((n) => `- ${n.category === "activity" ? "activity" : "school"} · ${clip(n.source, 50)}: ${(Array.isArray(n.bullets) ? n.bullets : []).slice(0, 4).map((b: unknown) => clip(String(b), 140)).join("; ") || clip(n.subject, 100)}`);
  const mealLines = (meals || []).map((m) => `- ${m.day === today ? "Tonight" : "Tomorrow"}: ${clip(m.text, 100)}`);

  // Things the summary must always call out, worked out here so none slip past: missing drivers, clashes, urgent to-dos.
  const flags: string[] = [];
  const now = Date.now();
  const lbl = (k: KidEv) => `${k.kid}'s ${k.title} ${weekday(k.day)} ${hhmm(new Date(k.start).toISOString())}`;
  // Who's away (travel) on a day: the people on the entry, or the person with that login.
  const awayOn = (day: string) => new Set((schedule || []).filter((s) => s.kind === "travel" && s.start_date <= day && s.end_date >= day)
    .flatMap((s) => (s.person_ids || []).length ? s.person_ids : (people || []).filter((p) => p.user_id === s.user_id).map((p) => p.id)));
  const upcoming = kidEvs.filter((k) => k.start > now);
  for (const k of upcoming) {
    if (!k.online && !k.drop && !k.pick) flags.push(`NO DRIVER: ${lbl(k)}`);
    const away = awayOn(k.day);
    for (const d of [k.drop, k.pick]) if (d && away.has(d)) flags.push(`DRIVER AWAY: ${personName.get(d)} is set to drive ${lbl(k)} but is traveling that day`);
  }
  for (let i = 0; i < upcoming.length; i++) for (let j = i + 1; j < upcoming.length; j++) {
    const a = upcoming[i], b = upcoming[j];
    if (a.start >= b.end || b.start >= a.end) continue;
    // The same event from two calendars (same title and place, or same kid at the same minute) isn't a clash.
    if ((a.title.toLowerCase() === b.title.toLowerCase() && a.where === b.where) || (a.kid === b.kid && a.start === b.start)) continue;
    // Different kids where one is online at home: no clash. The same kid in two things at once always is.
    if (a.kid !== b.kid && (a.online || b.online)) continue;
    const shared = [a.drop, a.pick].filter((d) => d && (d === b.drop || d === b.pick));
    flags.push(shared.length
      ? `CONFLICT: ${personName.get(shared[0]!)} is driving both ${lbl(a)} and ${lbl(b)}, which overlap`
      : `CONFLICT: ${lbl(a)} and ${lbl(b)} overlap${a.kid === b.kid ? " (same kid, two things at once)" : " (needs two drivers)"}`);
  }
  const tomorrow = addDays(today, 1);
  for (const i of overdue) flags.push(`OVERDUE TO-DO: ${clip(i.title, 90)} (was due ${weekday(i.due_date!)})`);
  for (const i of dueWeek.filter((x) => x.due_date! <= tomorrow)) flags.push(`DUE ${i.due_date === today ? "TODAY" : "TOMORROW"}: ${clip(i.title, 90)}${i.due_time ? " at " + i.due_time.slice(0, 5) : ""}`);
  for (const i of asksForMe) flags.push(`NEEDS YOUR ANSWER: ${clip(i.title, 90)}${i.due_date ? " (" + weekday(i.due_date) + ")" : ""}`);
  for (const i of waiting.filter((x) => x.due_date && x.due_date <= addDays(today, 2))) flags.push(`REQUEST DUE SOON, NOT SORTED: ${clip(i.title, 90)} (${weekday(i.due_date!)})`);

  // Everything the summary is written from. The same picture → the same summary, no new Claude call.
  const facts =
    `FLAGS (${flags.length}):\n${flags.slice(0, 15).map((f) => "- " + f).join("\n") || "(none)"}${flags.length > 15 ? `\n(and ${flags.length - 15} more)` : ""}\n\n` +
    `Who's where, next two weeks:\n${schedLines.join("\n") || "(nothing)"}\n\n` +
    `Calendar, today through ${weekday(weekEnd)}:\n${evLines.join("\n") || "(nothing)"}\n\n` +
    `Their overdue to-dos (${overdue.length}):\n${overdue.map(todo).join("\n") || "(none)"}\n\n` +
    `Their to-dos due this week (${dueWeek.length}):\n${dueWeek.map(todo).join("\n") || "(none)"}\n\n` +
    `Their undated to-dos: ${anytime}\n\n` +
    `Asked of them by family, waiting for their answer (${asksForMe.length}):\n${asksForMe.map(todo).join("\n") || "(none)"}\n\n` +
    `Unsorted items in Requests (${waiting.length}):\n${waiting.slice(0, 15).map((i) => `- ${clip(i.title, 110)}${i.due_date ? " (" + weekday(i.due_date) + ")" : ""} from ${i.source === "email" ? "email" : clip(i.from_name, 30) || "family"}`).join("\n") || "(none)"}\n\n` +
    `School news (last week) and activity news (last two weeks):\n${newsLines.join("\n") || "(none)"}\n\n` +
    `Dinner:\n${mealLines.join("\n") || "(nothing planned)"}`;
  const hash = await sha(`${today}|${part}|${MODEL}|v2|${facts}`);

  const { data: saved } = await db.from("briefs").select("hash,text,made_at").eq("user_id", me).maybeSingle();
  // Refresh asks Claude again even when nothing changed (but not more than every 15 seconds).
  const fresh = saved && Date.now() - new Date(saved.made_at).getTime() < 15000;
  if (saved && (force ? fresh : saved.hash === hash)) return json({ text: saved.text, made_at: saved.made_at, cached: true });

  const apiKey = Deno.env.get("ANTHROPIC_API_KEY");
  if (!apiKey) return json({ error: "no API key" }, 503);
  const kids = (people || []).filter((p) => p.kind === "kid").map((p) => p.name).join(", ");
  const system =
    ((instr || []).length ? `The family's standing instructions (follow them):\n${(instr || []).map((r) => "- " + clip(r.text, 300)).join("\n")}\n\n` : "") +
    `You write the short summary at the top of Homebase, ${member.display_name}'s family-logistics app. Kids: ${kids || "none listed"}. ` +
    `Calendar titles may start with a kid's initial (O = Owen, P = Piper). It's ${weekday(today)}, ${part} (${String(hr).padStart(2, "0")}:00, ${HOME_TZ}).\n\n` +
    `Write 2 to 5 short sentences, at most 90 words, plain text (no Markdown, lists, headings or emoji), speaking to ${member.display_name} as "you". ` +
    `Start with the FLAGS: every conflict, every kid event with no driver (or a driver who's away), and every overdue, due-today/tomorrow or waiting-for-your-answer to-do must be mentioned, ` +
    `briefly, with its day and time; group similar ones ("no driver yet for Piper's Tue 6:30 and Fri 5:30") rather than dropping any. If there are more than fit, give the count of the rest. ` +
    `If FLAGS is (none), say there are no conflicts or missing drivers. ` +
    `Then, if there's room: where they are, deadlines and sign-ups, and anything new or changed in school or activity news worth acting on. ` +
    `Name days and times. Skip what's already over today${part === "evening" ? ", and lean toward tonight and tomorrow" : ""}. ` +
    `Don't list every event or repeat routine things; don't invent anything that isn't below; don't give advice beyond logistics. ` +
    `If little is going on, say so in one calm sentence.`;
  try {
    const client = new Anthropic({ apiKey });
    const res = await client.messages.create({
      model: MODEL,
      max_tokens: 4000,
      output_config: { effort: "low" },
      system,
      messages: [{ role: "user", content: facts }],
    // deno-lint-ignore no-explicit-any
    } as any);
    // deno-lint-ignore no-explicit-any
    const text = (res.content || []).filter((b: any) => b.type === "text").map((b: any) => b.text).join("").trim();
    console.log("brief", JSON.stringify(res.usage));
    if (!text) return json({ error: "empty" }, 502);
    const made_at = new Date().toISOString();
    const { error } = await db.from("briefs").upsert({ user_id: me, household_id: hid, hash, text, made_at });
    if (error) console.error("brief save", error.message);
    return json({ text, made_at, cached: false });
  } catch (e) {
    console.error("brief", e instanceof Error ? e.message : e);
    return json({ error: "Couldn't reach Claude" }, 502);
  }
});
