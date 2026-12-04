const SIGNALS = ["name", "login", "email"] as const;
export type MatchSignal = (typeof SIGNALS)[number];

export interface MemberProfile {
  githubId: number;
  login: string;
  /** GitHub profile name and commit author names. */
  names: string[];
  /** Emails the member committed with that are no known work email. */
  personalEmails: string[];
}

export interface PersonProfile {
  personId: string;
  name: string;
  workEmails: string[];
}

export interface ProfileMatch {
  githubId: number;
  login: string;
  personId: string;
  signals: MatchSignal[];
}

type Strength = "strong" | "weak";

/** One-word names and emails collide too often to stand on their own. */
const strength = (wordCount: number): Strength => (wordCount >= 2 ? "strong" : "weak");

/** Lowercased words without diacritics: "Müller-José" → ["muller", "jose"]. */
function words(text: string): string[] {
  return text
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
}

/** An email's local part without digits and `+tag`: "john.smith2+ci@x" → johnsmith, 2 words. */
function local(email: string) {
  const at = email.lastIndexOf("@");
  const w = at > 0 ? words(email.slice(0, at).split("+")[0]!.replace(/\d+/g, "")) : [];
  return { joined: w.join(""), count: w.length };
}

/** Same set of words, or one name adding words (a middle name) to the other. */
function nameMatch(a: string[], b: string[]): Strength | undefined {
  const [small, large] = a.length <= b.length ? [a, b] : [b, a];
  if (small.length === 0 || !small.every((w) => large.includes(w))) return undefined;
  return strength(small.length);
}

/**
 * Login segments without digits name someone whose email local part spells their leading
 * segments, the rest being suffixes like "-dev" or the org name: "john-smith-acme",
 * "johnsmith42" → john.smith.
 */
function loginMatch(segments: string[], target: string): boolean {
  let prefix = "";
  for (const segment of segments) {
    prefix += segment;
    if (prefix === target) return true;
    if (prefix.length >= target.length) return false;
  }
  return false;
}

const stronger = (a: Strength | undefined, b: Strength | undefined): Strength | undefined =>
  a === "strong" || b === "strong" ? "strong" : (a ?? b);

interface Evidence {
  kind: MatchSignal;
  personId: string;
  strength: Strength;
}

/**
 * Suggests a person for GitHub members from their names, login and personal emails.
 *
 * A kind of evidence counts only when it points the member to exactly one person and no other
 * member points to that person the same way. Weak evidence (a single word) only backs up
 * strong evidence for the same person; strong evidence pointing to different people cancels
 * the suggestion.
 */
export function matchProfiles(members: MemberProfile[], people: PersonProfile[]): ProfileMatch[] {
  const persons = people.map((p) => ({
    personId: p.personId,
    name: words(p.name),
    locals: p.workEmails.map(local).filter((l) => l.joined),
  }));
  const evidence = members.map((m) => {
    const names = m.names.map(words);
    const segments = words(m.login.replace(/\d+/g, ""));
    const personal = m.personalEmails
      .filter((e) => !e.toLowerCase().endsWith("@users.noreply.github.com"))
      .map((e) => local(e).joined);
    const found: Evidence[] = [];
    for (const p of persons) {
      const bySignal: Record<MatchSignal, Strength | undefined> = {
        name: names.map((n) => nameMatch(n, p.name)).reduce(stronger, undefined),
        login: p.locals
          .filter((l) => loginMatch(segments, l.joined))
          .map((l) => strength(l.count))
          .reduce(stronger, undefined),
        email: p.locals
          .filter((l) => personal.includes(l.joined))
          .map((l) => strength(l.count))
          .reduce(stronger, undefined),
      };
      for (const kind of SIGNALS) {
        const s = bySignal[kind];
        if (s) found.push({ kind, personId: p.personId, strength: s });
      }
    }
    // A one-word match elsewhere must not make a full match ambiguous.
    return found.filter(
      (e) =>
        e.strength === "strong" || !found.some((o) => o.kind === e.kind && o.strength === "strong"),
    );
  });

  const key = (e: Evidence) => `${e.kind}\n${e.personId}`;
  const membersPerKey = new Map<string, number>();
  for (const found of evidence)
    for (const e of found) membersPerKey.set(key(e), (membersPerKey.get(key(e)) ?? 0) + 1);

  const matches = members.flatMap((m, i) => {
    const unique = evidence[i]!.filter(
      (e, _, all) =>
        all.filter((o) => o.kind === e.kind).length === 1 && membersPerKey.get(key(e)) === 1,
    );
    const strongPeople = new Set(
      unique.filter((e) => e.strength === "strong").map((e) => e.personId),
    );
    if (strongPeople.size !== 1) return [];
    const [personId] = strongPeople;
    return [
      {
        githubId: m.githubId,
        login: m.login,
        personId: personId!,
        signals: unique.filter((e) => e.personId === personId).map((e) => e.kind),
      },
    ];
  });
  // Two members fitting one person by different evidence are ambiguous too.
  return matches.filter((m) => matches.filter((o) => o.personId === m.personId).length === 1);
}
