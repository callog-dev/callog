import { SYSTEM_ACTOR, type AuditActor, type AuditService } from "../audit/audit.service";
import type { DbOrTx } from "../db/db";
import type { IdentitySource } from "../db/schema";
import type { MatchSignal } from "./profile-heuristic";

/**
 * Links Callog guesses from GitHub data. Their evidence and an admin's rejection live in the
 * audit log, so a rejected guess is not made again by the next sync.
 */
export const GUESSED_SOURCES: readonly IdentitySource[] = ["commit_heuristic", "profile_match"];
const LINK_GUESSED = "identity.link_guessed";
const LINK_REJECTED = "identity.link_rejected";

/** Why a link was guessed, as the admin UI shows it. */
export type GuessSignal = "commits" | MatchSignal;

type GuessDetails = { externalId: string; signals?: MatchSignal[] };

const pairKey = (externalId: string, personId: string) => `${externalId}\n${personId}`;

interface GuessEntry extends GuessDetails {
  tenantId: string;
  personId: string;
}

function record(
  audit: AuditService,
  action: string,
  actor: AuditActor,
  { tenantId, personId, ...details }: GuessEntry,
  executor?: DbOrTx,
): Promise<void> {
  return audit.record({ tenantId, action, actor, subjectPersonId: personId, details }, executor);
}

/** Callog guessed that a GitHub account is this person, on this evidence. */
export const recordGuess = (audit: AuditService, entry: GuessEntry) =>
  record(audit, LINK_GUESSED, SYSTEM_ACTOR, entry);

/** An admin said that a GitHub account is not this person. */
export const rejectGuess = (
  audit: AuditService,
  actor: AuditActor,
  entry: GuessEntry,
  executor?: DbOrTx,
) => record(audit, LINK_REJECTED, actor, entry, executor);

/** GitHub accounts an admin said are not these people. */
export async function rejectedGuesses(
  audit: AuditService,
  tenantId: string,
): Promise<(externalId: string, personId: string) => boolean> {
  const rejected = new Set(
    (await audit.entries(tenantId, LINK_REJECTED)).flatMap(({ subjectPersonId, details }) =>
      subjectPersonId ? [pairKey((details as GuessDetails).externalId, subjectPersonId)] : [],
    ),
  );
  return (externalId, personId) => rejected.has(pairKey(externalId, personId));
}

/** The evidence of the latest guess per GitHub account and person. */
export async function guessSignals(
  audit: AuditService,
  tenantId: string,
  personIds: string[],
): Promise<(externalId: string, personId: string) => MatchSignal[] | undefined> {
  const signals = new Map<string, MatchSignal[]>();
  for (const { subjectPersonId, details } of await audit.entries(tenantId, LINK_GUESSED, [
    ...new Set(personIds),
  ])) {
    const d = details as GuessDetails;
    if (subjectPersonId && d.signals)
      signals.set(pairKey(d.externalId, subjectPersonId), d.signals);
  }
  return (externalId, personId) => signals.get(pairKey(externalId, personId));
}
