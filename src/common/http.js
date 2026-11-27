// @ts-check

import axios from "axios";
import { getEnv } from "./envs.js";

/**
 * Send GraphQL request to GitHub API.
 *
 * @param {import('axios').AxiosRequestConfig['data']} data Request data.
 * @param {import('axios').AxiosRequestConfig['headers']} headers Request headers.
 * @returns {Promise<any>} Request response.
 */
const request = (data, headers) => {
  const timeout = Number(getEnv("HTTP_TIMEOUT_MS")) || 5500;
  return axios({
    url: "https://api.github.com/graphql",
    method: "post",
    timeout,
    headers: {
      "User-Agent": "github-readme-stats",
      ...headers,
    },
    data,
  });
};

export { request };
