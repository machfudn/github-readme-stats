import { afterEach, describe, expect, it, jest } from "@jest/globals";
import axios from "axios";
import MockAdapter from "axios-mock-adapter";
import { getCardColors } from "../src/common/color.js";
import { runWithEnv } from "../src/common/envs.js";
import { CustomError } from "../src/common/error.js";
import { createLanguageNode, renderError } from "../src/common/render.js";
import { retryer } from "../src/common/retryer.js";
import { fetchGist } from "../src/fetchers/gist.js";
import { fetchStats } from "../src/fetchers/stats.js";
import { fetchStreak } from "../src/fetchers/streak.ts";
import { fetchWakatimeStats } from "../src/fetchers/wakatime.js";

const mock = new MockAdapter(axios);

afterEach(() => {
  mock.reset();
});

describe("Color & XML safety", () => {
  it("falls back to default theme when theme is unknown, empty, or prototype key", () => {
    const defaultColors = getCardColors({});
    expect(getCardColors({ theme: "" })).toStrictEqual(defaultColors);
    expect(getCardColors({ theme: "nonexistent_theme_xyz" })).toStrictEqual(
      defaultColors,
    );
    expect(getCardColors({ theme: "constructor" })).toStrictEqual(
      defaultColors,
    );
  });

  it("escapes XML special characters in renderError and createLanguageNode", () => {
    const errSvg = renderError({
      message: "Bad <input> & 'value'",
      secondaryMessage: "Check ?a=1&b=2 <script>",
    });
    expect(errSvg).toContain("Bad &#60;input&#62; &#38; 'value'");
    expect(errSvg).toContain("Check ?a=1&#38;b=2 &#60;script&#62;");

    const langSvg = createLanguageNode("R&D <Lang>", "#333");
    expect(langSvg).toContain("R&#38;D &#60;Lang&#62;");
  });
});

describe("Fetcher resilience", () => {
  it("fetchStats supports zero total commits when include_all_commits is true", async () => {
    mock.onPost("https://api.github.com/graphql").replyOnce(200, {
      data: {
        user: {
          name: "Zero Commits User",
          login: "zerouser",
          commits: { totalCommitContributions: 0 },
          reviews: { totalPullRequestReviewContributions: 0 },
          repositoriesContributedTo: { totalCount: 0 },
          pullRequests: { totalCount: 0 },
          openIssues: { totalCount: 0 },
          closedIssues: { totalCount: 0 },
          followers: { totalCount: 0 },
          repositories: {
            totalCount: 0,
            nodes: [],
            pageInfo: { hasNextPage: false, endCursor: null },
          },
        },
      },
    });
    mock
      .onGet("https://api.github.com/search/commits?q=author:zerouser")
      .replyOnce(200, { total_count: 0 });

    const stats = await fetchStats("zerouser", true);
    expect(stats.totalCommits).toBe(0);
    expect(stats.name).toBe("Zero Commits User");
  });

  it("fetchWakatimeStats rethrows network error cleanly when response is undefined", async () => {
    mock
      .onGet(
        "https://wakatime.com/api/v1/users/octocat/stats?is_including_today=true",
      )
      .networkErrorOnce();

    await expect(
      fetchWakatimeStats({ username: "octocat", api_domain: "" }),
    ).rejects.toThrow("Network Error");
  });

  it("fetchGist throws clean error when gist has no files", async () => {
    mock.onPost("https://api.github.com/graphql").replyOnce(200, {
      data: {
        viewer: {
          gist: {
            description: "Empty gist",
            owner: { login: "octocat" },
            stargazerCount: 0,
            forks: { totalCount: 0 },
            files: {},
          },
        },
      },
    });

    await expect(fetchGist("abc123")).rejects.toThrow("Gist not found");
  });

  it("fetchStreak batches multiple past years into GraphQL alias queries", async () => {
    const currentYear = new Date().getUTCFullYear();
    const startYear = currentYear - 2;
    const today = new Date().toISOString().slice(0, 10);

    let callCount = 0;
    mock.onPost("https://api.github.com/graphql").reply((cfg) => {
      callCount++;
      const payload = JSON.parse(cfg.data);
      if (callCount === 1) {
        return [
          200,
          {
            data: {
              user: {
                createdAt: `${startYear}-01-01T00:00:00Z`,
                contributionsCollection: {
                  contributionYears: [currentYear, startYear + 1, startYear],
                  contributionCalendar: {
                    weeks: [
                      {
                        contributionDays: [
                          { contributionCount: 2, date: today },
                        ],
                      },
                    ],
                  },
                },
              },
            },
          },
        ];
      }
      expect(payload.query).toContain("y0:");
      expect(payload.query).toContain("y1:");
      return [
        200,
        {
          data: {
            user: {
              y0: {
                contributionCalendar: {
                  weeks: [
                    {
                      contributionDays: [
                        { contributionCount: 3, date: `${startYear}-05-01` },
                      ],
                    },
                  ],
                },
              },
              y1: {
                contributionCalendar: {
                  weeks: [
                    {
                      contributionDays: [
                        {
                          contributionCount: 4,
                          date: `${startYear + 1}-06-01`,
                        },
                      ],
                    },
                  ],
                },
              },
            },
          },
        },
      ];
    });

    const data = await fetchStreak("octocat", { timezone: "UTC" });
    expect(callCount).toBe(2);
    expect(data.totalContributions).toBe(9);
  });
});

describe("Retryer non-test PAT rotation & HTTP 403/429 handling", () => {
  it("ignores empty PATs, avoids undefined PAT retries, and rotates on HTTP 429", async () => {
    const prevNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";
    try {
      const seenTokens: Array<string | undefined> = [];
      const fetcher = jest.fn(async (_vars: unknown, token: string) => {
        seenTokens.push(token);
        if (seenTokens.length === 1) {
          const err = new Error("Rate limit") as Error & {
            response?: {
              status: number;
              data: { message: string };
              headers: Record<string, string>;
            };
          };
          err.response = {
            status: 429,
            data: { message: "API rate limit exceeded" },
            headers: { "x-ratelimit-remaining": "0" },
          };
          throw err;
        }
        return { data: "ok" } as any;
      });

      const res = await runWithEnv(
        {
          NODE_ENV: "production",
          PAT_1: "token-one",
          PAT_2: "   ",
          PAT_3: "token-three",
        },
        () => retryer(fetcher, {}),
      );

      expect(res).toStrictEqual({ data: "ok" });
      expect(seenTokens).toHaveLength(2);
      expect(new Set(seenTokens)).toStrictEqual(
        new Set(["token-one", "token-three"]),
      );

      // When all valid PATs fail, stops at valid count without passing undefined
      const allFailTokens: Array<string | undefined> = [];
      const always403 = jest.fn(async (_vars: unknown, token: string) => {
        allFailTokens.push(token);
        const err = new Error("Secondary rate limit") as Error & {
          response?: {
            status: number;
            data: { message: string };
            headers: Record<string, string>;
          };
        };
        err.response = {
          status: 403,
          data: { message: "You have exceeded a secondary rate limit" },
          headers: {},
        };
        throw err;
      });

      await expect(
        runWithEnv(
          {
            NODE_ENV: "production",
            PAT_1: "token-one",
            PAT_2: "",
            PAT_3: "token-three",
          },
          () => retryer(always403, {}),
        ),
      ).rejects.toThrow(CustomError);
      expect(allFailTokens).toHaveLength(2);
      expect(
        allFailTokens.every((t) => typeof t === "string" && t.length > 0),
      ).toBe(true);
    } finally {
      process.env.NODE_ENV = prevNodeEnv;
    }
  });
});
