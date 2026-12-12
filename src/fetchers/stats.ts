import type { Env } from "../types/env.js";
import { graphql } from "../lib/githubClient.js";
import { calculateRank } from "../lib/rank.js";

const STATS_QUERY = `
  query userStats(
    $login: String!
    $includeMerged: Boolean!
    $includeDiscussions: Boolean!
    $includeDiscussionAnswers: Boolean!
    $includeYears: Boolean!
    $startTime: DateTime
    $endTime: DateTime
  ) {
    user(login: $login) {
      name
      login
      commits: contributionsCollection(from: $startTime, to: $endTime) {
        totalCommitContributions
        restrictedContributionsCount
      }
      reviews: contributionsCollection {
        totalPullRequestReviewContributions
        contributionYears @include(if: $includeYears)
      }
      repositoriesContributedTo(
        first: 1
        contributionTypes: [COMMIT, ISSUE, PULL_REQUEST, REPOSITORY]
      ) {
        totalCount
      }
      pullRequests(first: 1) {
        totalCount
      }
      mergedPullRequests: pullRequests(states: MERGED) @include(if: $includeMerged) {
        totalCount
      }
      openIssues: issues(states: OPEN) {
        totalCount
      }
      closedIssues: issues(states: CLOSED) {
        totalCount
      }
      followers {
        totalCount
      }
      repositoryDiscussions @include(if: $includeDiscussions) {
        totalCount
      }
      repositoryDiscussionComments(onlyAnswers: true) @include(if: $includeDiscussionAnswers) {
        totalCount
      }
      repositories(
        first: 100
        ownerAffiliations: OWNER
        orderBy: { direction: DESC, field: STARGAZERS }
      ) {
        totalCount
        nodes {
          name
          stargazers { totalCount }
        }
      }
    }
  }
`;

export interface StatsData {
  name: string;
  login: string;
  totalCommits: number;
  commitsLabel: string;
  totalPRs: number;
  totalPRsMerged: number;
  mergedPRsPercentage: number;
  totalReviews: number;
  totalIssues: number;
  totalStars: number;
  totalDiscussionsStarted: number;
  totalDiscussionsAnswered: number;
  contributedTo: number;
  rank: { level: string; percentile: number };
}

interface StatsQueryResult {
  user: {
    name: string | null;
    login: string;
    commits: CommitCounts;
    reviews: { totalPullRequestReviewContributions: number; contributionYears?: number[] };
    repositoriesContributedTo: { totalCount: number };
    pullRequests: { totalCount: number };
    mergedPullRequests?: { totalCount: number };
    openIssues: { totalCount: number };
    closedIssues: { totalCount: number };
    followers: { totalCount: number };
    repositoryDiscussions?: { totalCount: number };
    repositoryDiscussionComments?: { totalCount: number };
    repositories: {
      totalCount: number;
      nodes: { name: string; stargazers: { totalCount: number } }[];
    };
  };
}

interface CommitCounts {
  totalCommitContributions: number;
  restrictedContributionsCount: number;
}

interface YearlyCommitsResult {
  user: Record<string, CommitCounts>;
}

const COMMIT_FIELDS = "totalCommitContributions restrictedContributionsCount";

function commitTotal(counts: CommitCounts, countPrivate: boolean): number {
  return counts.totalCommitContributions + (countPrivate ? counts.restrictedContributionsCount : 0);
}

// Sum every contribution year, because one collection spans at most a year
async function fetchLifetimeCommits(
  env: Env,
  username: string,
  years: number[],
  countPrivate: boolean,
): Promise<number> {
  const now = new Date().toISOString();
  const aliases = years.map((year) => {
    const to = year === new Date().getUTCFullYear() ? now : `${year}-12-31T23:59:59Z`;
    return `y${year}: contributionsCollection(from: "${year}-01-01T00:00:00Z", to: "${to}") ` +
      `{ ${COMMIT_FIELDS} }`;
  });
  const res = await graphql<YearlyCommitsResult>(
    env,
    `query yearlyCommits($login: String!) { user(login: $login) { ${aliases.join(" ")} } }`,
    { login: username },
  );
  if (res.errors?.length) throw new Error(res.errors[0]!.message);
  return Object.values(res.data.user).reduce((sum, c) => sum + commitTotal(c, countPrivate), 0);
}

function commitsLabel(includeAllCommits: boolean, commitsYear?: number): string {
  if (includeAllCommits) return "Total Commits";
  return commitsYear ? `Commits (${commitsYear})` : "Commits (last year)";
}

export async function fetchStats(
  env: Env,
  username: string,
  options: {
    includeAllCommits?: boolean;
    excludeRepos?: string[];
    includeMergedPRs?: boolean;
    includeDiscussions?: boolean;
    includeDiscussionAnswers?: boolean;
    countPrivate?: boolean;
    commitsYear?: number;
  } = {},
): Promise<StatsData> {
  const {
    includeAllCommits = false,
    excludeRepos = [],
    includeMergedPRs = false,
    includeDiscussions = false,
    includeDiscussionAnswers = false,
    countPrivate = false,
    commitsYear,
  } = options;

  const startTime = commitsYear ? `${commitsYear}-01-01T00:00:00Z` : null;
  const endTime = commitsYear ? `${commitsYear}-12-31T23:59:59Z` : null;

  const res = await graphql<StatsQueryResult>(env, STATS_QUERY, {
    login: username,
    includeMerged: includeMergedPRs,
    includeDiscussions,
    includeDiscussionAnswers,
    includeYears: includeAllCommits,
    startTime,
    endTime,
  });

  if (res.errors?.length) {
    const first = res.errors[0]!;
    if (first.type === "NOT_FOUND") {
      throw new Error(`User not found: ${username}`);
    }
    throw new Error(first.message);
  }

  const user = res.data.user;

  const totalCommits = includeAllCommits
    ? await fetchLifetimeCommits(env, username, user.reviews.contributionYears ?? [], countPrivate)
    : commitTotal(user.commits, countPrivate);

  const excludeEnv = typeof env.EXCLUDE_REPO === "string"
    ? env.EXCLUDE_REPO.split(",").map((s) => s.trim()).filter(Boolean)
    : [];
  const excludeSet = new Set([...excludeRepos, ...excludeEnv]);

  const totalStars = user.repositories.nodes
    .filter((r) => !excludeSet.has(r.name))
    .reduce((sum, r) => sum + r.stargazers.totalCount, 0);

  const totalPRsMerged = user.mergedPullRequests?.totalCount ?? 0;
  const totalPRs = user.pullRequests.totalCount;

  return {
    name: user.name ?? user.login,
    login: user.login,
    totalCommits,
    commitsLabel: commitsLabel(includeAllCommits, commitsYear),
    totalPRs,
    totalPRsMerged,
    mergedPRsPercentage: totalPRs > 0 ? (totalPRsMerged / totalPRs) * 100 : 0,
    totalReviews: user.reviews.totalPullRequestReviewContributions,
    totalIssues: user.openIssues.totalCount + user.closedIssues.totalCount,
    totalStars,
    totalDiscussionsStarted: user.repositoryDiscussions?.totalCount ?? 0,
    totalDiscussionsAnswered: user.repositoryDiscussionComments?.totalCount ?? 0,
    contributedTo: user.repositoriesContributedTo.totalCount,
    rank: calculateRank({
      allCommits: includeAllCommits,
      commits: totalCommits,
      prs: totalPRs,
      issues: user.openIssues.totalCount + user.closedIssues.totalCount,
      reviews: user.reviews.totalPullRequestReviewContributions,
      stars: totalStars,
      followers: user.followers.totalCount,
    }),
  };
}
