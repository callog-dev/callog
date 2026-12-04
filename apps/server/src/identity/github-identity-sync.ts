import { Inject, Injectable, Logger } from "@nestjs/common";
import { and, eq, inArray, sql } from "drizzle-orm";
import { DB, type Db } from "../db/db";
import { AuditService } from "../audit/audit.service";
import {
  identities,
  persons,
  type Confidence,
  type IdentitySource,
  USABLE_CONFIDENCE,
} from "../db/schema";
import { GithubAppService, type InstallationOctokit } from "../github/github-app.service";
import { TenantConfigService } from "../tenant-config/tenant-config.service";
import { TenantsService } from "../tenants/tenants.service";
import { matchCommitAuthors, type CommitSample } from "./commit-heuristic";
import { GUESSED_SOURCES, recordGuess, rejectedGuesses } from "./link-guesses";
import { PeopleService, type AttachOutcome } from "./people.service";
import {
  matchProfiles,
  type MatchSignal,
  type MemberProfile,
  type PersonProfile,
} from "./profile-heuristic";
import { workEmailResolver, type WorkEmailResolver } from "./work-emails";

/**
 * How far back and how deep the commit heuristic looks per repository. Only the recent
 * commits make a link usable; older ones still suggest it, so people who commit rarely are
 * found too. A quiet repository costs one request either way.
 */
const COMMITS_SINCE_DAYS = 365;
const RECENT_COMMITS_DAYS = 90;
const MAX_COMMIT_PAGES_PER_REPO = 5;
const DAY_MS = 86_400_000;
const PAGE = 100;

export interface GithubSyncReport {
  members: number;
  /** Members linked to a person with `verified` or `high` confidence (usable for mentions). */
  matched: number;
  /** Members with no link at all (suggested ones are in `suggestedMembers`). */
  unmatched: string[];
  /** Links waiting for admin confirmation. */
  suggested: number;
  /** Members whose only link is waiting for admin confirmation. */
  suggestedMembers: string[];
  linkedBySource: Partial<Record<IdentitySource, number>>;
  conflicts: number;
  /** `false` when the org has no verified-domain emails (needs GitHub Enterprise Cloud). */
  verifiedDomainEmails: boolean;
}

interface Member {
  login: string;
  id: number;
  name?: string;
}

/** One page of org members with the given fields (GraphQL `membersWithRole`). */
const membersQuery = (fields: string) => `
  query($org: String!, $cursor: String) {
    organization(login: $org) {
      membersWithRole(first: 100, after: $cursor) {
        pageInfo { hasNextPage endCursor }
        nodes { login databaseId ${fields} }
      }
    }
  }`;

interface MembersPage<Node> {
  organization: {
    membersWithRole: {
      pageInfo: { hasNextPage: boolean; endCursor: string | null };
      nodes: ({ login: string; databaseId: number } & Node)[];
    };
  };
}

async function membersWithRole<Node>(
  octokit: InstallationOctokit,
  org: string,
  fields: string,
): Promise<({ login: string; databaseId: number } & Node)[]> {
  const query = membersQuery(fields);
  const nodes: ({ login: string; databaseId: number } & Node)[] = [];
  let cursor: string | null = null;
  do {
    const page: MembersPage<Node> = await octokit.graphql(query, { org, cursor });
    nodes.push(...page.organization.membersWithRole.nodes);
    cursor = page.organization.membersWithRole.pageInfo.hasNextPage
      ? page.organization.membersWithRole.pageInfo.endCursor
      : null;
  } while (cursor);
  return nodes;
}

/**
 * Links GitHub accounts of org members to people anchored by work email:
 * verified domain emails, then the commit heuristic. Never creates persons from GitHub data
 * (people come from Slack; manual links are made in /manage).
 */
@Injectable()
export class GithubIdentitySync {
  private readonly logger = new Logger(GithubIdentitySync.name);

  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly githubApp: GithubAppService,
    private readonly tenants: TenantsService,
    private readonly configs: TenantConfigService,
    private readonly people: PeopleService,
    private readonly audit: AuditService,
  ) {}

  async sync(tenantId: string): Promise<GithubSyncReport | undefined> {
    const tenant = await this.tenants.findById(tenantId);
    if (!tenant?.githubInstallationId || tenant.status !== "active") return undefined;
    const org = tenant.githubOrgLogin;
    const octokit = await this.githubApp.installationOctokit(tenant.githubInstallationId);

    const members = await this.listMembers(octokit, org);
    await this.refreshHandles(tenantId, members);
    const report: GithubSyncReport = {
      members: members.length,
      matched: 0,
      unmatched: [],
      suggested: 0,
      suggestedMembers: [],
      linkedBySource: {},
      conflicts: 0,
      verifiedDomainEmails: false,
    };
    const record = (source: IdentitySource, outcome: AttachOutcome) => {
      if (outcome.kind === "added" || outcome.kind === "moved") {
        report.linkedBySource[source] = (report.linkedBySource[source] ?? 0) + 1;
      }
      if (outcome.kind === "conflict") report.conflicts++;
    };
    const [personByEmail, config, isRejected] = await Promise.all([
      this.workEmails(tenantId),
      this.configs.getActive(tenantId),
      rejectedGuesses(this.audit, tenantId),
    ]);
    /** Guessed links skip pairs an admin rejected; `signals` is the evidence of a new guess. */
    const attachGithub = async (
      personId: string,
      user: Member,
      source: IdentitySource,
      confidence: Confidence,
      signals?: MatchSignal[],
    ) => {
      const externalId = String(user.id);
      const guessed = GUESSED_SOURCES.includes(source);
      if (guessed && isRejected(externalId, personId)) return;
      const outcome = await this.people.attachAccount(tenantId, personId, {
        provider: "github",
        externalId,
        handle: user.login.toLowerCase(),
        source,
        confidence,
      });
      record(source, outcome);
      if (signals && outcome.kind === "added") {
        await recordGuess(this.audit, { tenantId, personId, externalId, signals });
      }
    };
    const resolve = workEmailResolver(
      new Set(personByEmail.keys()),
      // Configs stored before email_domains existed lack the key.
      config?.config.config.email_domains ?? [],
    );

    // 1. Verified domain emails (GitHub Enterprise Cloud with a verified domain).
    for (const { login, databaseId, emails } of await this.verifiedDomainEmails(octokit, org)) {
      for (const email of emails) {
        report.verifiedDomainEmails = true;
        const [known, ...others] = resolve(email);
        if (known && others.length === 0)
          await attachGithub(
            personByEmail.get(known)!,
            { login, id: databaseId },
            "verified_domain",
            "verified",
          );
      }
    }

    // 3. Commit heuristic. History outlives membership: a member removed from the org
    // (and unlinked) must not be linked back by their old commits.
    const memberIds = new Set(members.map((m) => m.id));
    const now = Date.now();
    const samples = await this.commitSamples(octokit, new Date(now - COMMITS_SINCE_DAYS * DAY_MS));
    const recentSince = new Date(now - RECENT_COMMITS_DAYS * DAY_MS);
    for (const match of matchCommitAuthors(samples, resolve, recentSince)) {
      if (!memberIds.has(match.githubId)) continue;
      await attachGithub(
        personByEmail.get(match.email)!,
        { login: match.login, id: match.githubId },
        "commit_heuristic",
        match.confidence,
      );
    }

    // 4. Names, logins and personal emails of members still without a link: suggestions only.
    const linkedBefore = await this.githubLinks(tenantId);
    const linkedIds = new Set(linkedBefore.map((l) => l.externalId));
    const withGithub = new Set(linkedBefore.map((l) => l.personId));
    for (const match of matchProfiles(
      memberProfiles(
        members.filter((m) => !linkedIds.has(String(m.id))),
        samples,
        resolve,
      ),
      await this.personProfiles(tenantId, personByEmail),
    )) {
      if (withGithub.has(match.personId)) continue;
      await attachGithub(
        match.personId,
        { login: match.login, id: match.githubId },
        "profile_match",
        "suggested",
        match.signals,
      );
    }

    // Coverage.
    const linked = await this.githubLinks(tenantId);
    const confidenceById = new Map(linked.map((l) => [l.externalId, l.confidence]));
    report.suggested = linked.filter((l) => l.confidence === "suggested").length;
    for (const member of members) {
      const confidence = confidenceById.get(String(member.id));
      if (!confidence) report.unmatched.push(member.login);
      else if (confidence === "suggested") report.suggestedMembers.push(member.login);
      else report.matched++;
    }

    this.logger.log(`GitHub identity sync for tenant ${tenantId}: ${JSON.stringify(report)}`);
    return report;
  }

  /**
   * Logins change on rename and can then be taken by someone else: keep the stored handles
   * (what `github:login` refs and `admins` match) in step with the members' current logins.
   */
  private async refreshHandles(tenantId: string, members: Member[]): Promise<void> {
    if (members.length === 0) return;
    // One statement for the whole org: (id, login) pairs joined against stored identities.
    const pairs = members.map((m) => ({
      external_id: String(m.id),
      handle: m.login.toLowerCase(),
    }));
    await this.db.execute(sql`
      update identities set handle = m.handle
      from json_to_recordset(${JSON.stringify(pairs)}::json) as m(external_id text, handle text)
      where identities.tenant_id = ${tenantId}
        and identities.provider = 'github'
        and identities.external_id = m.external_id
        and identities.handle is distinct from m.handle`);
  }

  private githubLinks(tenantId: string) {
    return this.db
      .select({
        externalId: identities.externalId,
        personId: identities.personId,
        confidence: identities.confidence,
      })
      .from(identities)
      .where(and(eq(identities.tenantId, tenantId), eq(identities.provider, "github")));
  }

  /** Active people with their name and work emails; ambiguity is judged against all of them. */
  private async personProfiles(
    tenantId: string,
    personByEmail: Map<string, string>,
  ): Promise<PersonProfile[]> {
    const rows = await this.db
      .select({ id: persons.id, name: persons.displayName })
      .from(persons)
      .where(and(eq(persons.tenantId, tenantId), eq(persons.status, "active")));
    const emailsByPerson = new Map<string, string[]>();
    for (const [email, personId] of personByEmail)
      emailsByPerson.set(personId, [...(emailsByPerson.get(personId) ?? []), email]);
    return rows.map((p) => ({
      personId: p.id,
      name: p.name,
      workEmails: emailsByPerson.get(p.id) ?? [],
    }));
  }

  /** Work emails (verified/high) → person. */
  private async workEmails(tenantId: string): Promise<Map<string, string>> {
    const rows = await this.db
      .select({ email: identities.externalId, personId: identities.personId })
      .from(identities)
      .where(
        and(
          eq(identities.tenantId, tenantId),
          eq(identities.provider, "email"),
          inArray(identities.confidence, [...USABLE_CONFIDENCE]),
        ),
      );
    return new Map(rows.map((r) => [r.email, r.personId]));
  }

  /** GraphQL rather than REST: the same page count also brings the profile names. */
  private async listMembers(octokit: InstallationOctokit, org: string): Promise<Member[]> {
    const nodes = await membersWithRole<{ name: string | null }>(octokit, org, "name");
    return nodes.map((n) => ({ login: n.login, id: n.databaseId, name: n.name ?? undefined }));
  }

  private async verifiedDomainEmails(octokit: InstallationOctokit, org: string) {
    try {
      const nodes = await membersWithRole<{ organizationVerifiedDomainEmails: string[] }>(
        octokit,
        org,
        "organizationVerifiedDomainEmails(login: $org)",
      );
      return nodes.map((n) => ({
        login: n.login,
        databaseId: n.databaseId,
        emails: n.organizationVerifiedDomainEmails,
      }));
    } catch (err) {
      this.logger.warn(`Verified domain emails unavailable for ${org}: ${String(err)}`);
      return [];
    }
  }

  private async commitSamples(octokit: InstallationOctokit, since: Date): Promise<CommitSample[]> {
    const samples: CommitSample[] = [];
    for (const repo of await this.listRepos(octokit)) {
      for (let page = 1; page <= MAX_COMMIT_PAGES_PER_REPO; page++) {
        const data = await octokit
          .request("GET /repos/{owner}/{repo}/commits", {
            owner: repo.owner,
            repo: repo.name,
            since: since.toISOString(),
            per_page: PAGE,
            page,
          })
          .then(
            (res) => res.data,
            (err: unknown) => {
              const status = (err as { status?: number }).status;
              if (status === 409) return []; // empty repository
              // Deleted, blocked or otherwise unreadable repos must not abort the sync;
              // other errors (5xx, network) fail the job so it is retried.
              if (status === 403 || status === 404 || status === 451) {
                this.logger.warn(`Skipping ${repo.owner}/${repo.name} commits: HTTP ${status}`);
                return [];
              }
              throw err;
            },
          );
        for (const c of data) {
          // `author` is set only when GitHub attributed the commit email to an account.
          const author = c.author && "login" in c.author ? c.author : undefined;
          // `since` filters by the committer date, so recency is judged by it too.
          const date = c.commit.committer?.date ?? c.commit.author?.date;
          if (author && c.commit.author?.email && date) {
            samples.push({
              login: author.login,
              githubId: Number(author.id),
              email: c.commit.author.email,
              name: c.commit.author.name ?? undefined,
              at: new Date(date),
            });
          }
        }
        if (data.length < PAGE) break;
      }
    }
    return samples;
  }

  private async listRepos(octokit: InstallationOctokit) {
    const repos: { owner: string; name: string }[] = [];
    for (let page = 1; ; page++) {
      const { data } = await octokit.request("GET /installation/repositories", {
        per_page: PAGE,
        page,
      });
      repos.push(...data.repositories.map((r) => ({ owner: r.owner.login, name: r.name })));
      if (data.repositories.length < PAGE) return repos;
    }
  }
}

/** What a member's profile and commits say about them; work emails are the commit heuristic's. */
function memberProfiles(
  members: Member[],
  samples: CommitSample[],
  resolve: WorkEmailResolver,
): MemberProfile[] {
  const profiles = new Map(
    members.map((m) => [
      m.id,
      {
        githubId: m.id,
        login: m.login,
        names: new Set(m.name ? [m.name] : []),
        emails: new Set<string>(),
      },
    ]),
  );
  for (const s of samples) {
    const profile = profiles.get(s.githubId);
    if (!profile) continue;
    if (s.name) profile.names.add(s.name);
    if (resolve(s.email).length === 0) profile.emails.add(s.email.toLowerCase());
  }
  return [...profiles.values()].map((p) => ({
    githubId: p.githubId,
    login: p.login,
    names: [...p.names],
    personalEmails: [...p.emails],
  }));
}
