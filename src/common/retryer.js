// @ts-check

import { CustomError } from "./error.js";
import { logger } from "./log.js";
import { getEnv, getRuntimeEnv } from "./envs.js";

let roundRobinOffset = 0;

const isTestEnv = () =>
  getEnv("NODE_ENV") === "test" ||
  (typeof process !== "undefined" && process.env?.NODE_ENV === "test");

// Helper to retrieve valid, non-empty PAT env keys
const getValidPATKeys = () => {
  const pKeys =
    typeof process !== "undefined" && process.env
      ? Object.keys(process.env)
      : [];
  const rKeys = Object.keys(getRuntimeEnv());
  const allKeys = new Set([...pKeys, ...rKeys]);
  return Array.from(allKeys)
    .filter((key) => /^PAT_\d*$/.test(key))
    .filter((key) => {
      const val = getEnv(key);
      return typeof val === "string" && val.trim().length > 0;
    })
    .sort((a, b) => Number(a.slice(4) || 0) - Number(b.slice(4) || 0));
};

const getRetriesLimit = () => {
  return isTestEnv() ? 7 : getValidPATKeys().length;
};

const getPATToken = (index) => {
  return getEnv(`PAT_${index}`);
};

const RETRIES = getRetriesLimit();

/**
 * @typedef {import("axios").AxiosResponse} AxiosResponse Axios response.
 * @typedef {(variables: any, token: string, retriesForTests?: number) => Promise<AxiosResponse>} FetcherFunction Fetcher function.
 */

/**
 * Try to execute the fetcher function until it succeeds or the max number of retries is reached.
 *
 * @param {FetcherFunction} fetcher The fetcher function.
 * @param {any} variables Object with arguments to pass to the fetcher function.
 * @param {number} retries How many times to retry.
 * @param {number=} startOffset Optional starting PAT index for round-robin rotation.
 * @returns {Promise<any>} The response from the fetcher function.
 */
const retryer = async (fetcher, variables, retries = 0, startOffset) => {
  const inTest = isTestEnv();
  const validKeys = inTest ? [] : getValidPATKeys();
  const retriesLimit = inTest ? 7 : validKeys.length;

  if (!retriesLimit) {
    throw new CustomError("No GitHub API tokens found", CustomError.NO_TOKENS);
  }

  if (inTest ? retries > retriesLimit : retries >= retriesLimit) {
    throw new CustomError(
      "Downtime due to GitHub API rate limiting",
      CustomError.MAX_RETRY,
    );
  }

  let effectiveOffset = startOffset;
  if (!inTest && effectiveOffset === undefined) {
    effectiveOffset = roundRobinOffset % retriesLimit;
    roundRobinOffset = (roundRobinOffset + 1) % retriesLimit;
  }

  const token = inTest
    ? getPATToken(retries + 1)
    : getEnv(validKeys[(effectiveOffset + retries) % retriesLimit]);

  try {
    let response = await fetcher(
      variables,
      // @ts-ignore
      token,
      // used in tests for faking rate limit
      retries,
    );

    // react on both type and message-based rate-limit signals.
    // https://github.com/anuraghazra/github-readme-stats/issues/4425
    const errors = response?.data?.errors;
    const errorType = errors?.[0]?.type;
    const errorMsg = errors?.[0]?.message || "";
    const isRateLimited =
      (errors && errorType === "RATE_LIMITED") || /rate limit/i.test(errorMsg);

    // if rate limit is hit increase the RETRIES and recursively call the retryer
    // with username, and current RETRIES
    if (isRateLimited) {
      logger.log(`PAT_${retries + 1} Failed`);
      retries++;
      return retryer(fetcher, variables, retries, effectiveOffset);
    }

    return response;
  } catch (err) {
    /** @type {any} */
    const e = err;

    // network/timeout error -> let caller/edge-cache handle fast fallback
    if (!e?.response) {
      throw e;
    }

    const status = e.response.status;
    const message = String(e.response?.data?.message || "");
    const remainingHeader =
      e.response?.headers?.["x-ratelimit-remaining"] ??
      e.response?.headers?.["X-RateLimit-Remaining"];

    // also checking for bad credentials, suspended accounts, or REST 403/429 rate limits
    const isBadCredential = message === "Bad credentials";
    const isAccountSuspended = message === "Sorry. Your account was suspended.";
    const isHttpRateLimit =
      (status === 403 || status === 429) &&
      (/rate limit/i.test(message) || String(remainingHeader) === "0");

    if (isBadCredential || isAccountSuspended || isHttpRateLimit) {
      logger.log(`PAT_${retries + 1} Failed`);
      retries++;
      return retryer(fetcher, variables, retries, effectiveOffset);
    }

    // HTTP error with a response -> return it for caller-side handling
    return e.response;
  }
};

export { retryer, RETRIES };
export default retryer;
