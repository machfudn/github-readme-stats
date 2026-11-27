// @ts-check

import axios from "axios";
import { CustomError, MissingParamError } from "../common/error.js";
import { getEnv } from "../common/envs.js";

/**
 * WakaTime data fetcher.
 *
 * @param {{username: string, api_domain: string }} props Fetcher props.
 * @returns {Promise<import("./types").WakaTimeData>} WakaTime data response.
 */
const fetchWakatimeStats = async ({ username, api_domain }) => {
  if (!username) {
    throw new MissingParamError(["username"]);
  }

  try {
    const timeout = Number(getEnv("HTTP_TIMEOUT_MS")) || 5000;
    const { data } = await axios.get(
      `https://${
        api_domain ? api_domain.replace(/\/$/gi, "") : "wakatime.com"
      }/api/v1/users/${username}/stats?is_including_today=true`,
      { timeout },
    );

    return data.data;
  } catch (err) {
    /** @type {any} */
    const e = err;
    if (e?.response && (e.response.status < 200 || e.response.status > 299)) {
      throw new CustomError(
        `Could not resolve to a User with the login of '${username}'`,
        "WAKATIME_USER_NOT_FOUND",
      );
    }
    throw err;
  }
};

export { fetchWakatimeStats };
export default fetchWakatimeStats;
