/* Void Intelligence — Worker entrypoint.
 *
 * workerd requires the entry module to export only handlers, so this file has a
 * single default export and every piece of logic and testable surface lives in
 * core.js. The Node test injects its own deps object for the same five keys.
 *
 * See API.md for the contract and README.md for the bindings, secrets and the
 * owner-only Cloudflare commands.
 */
import { handleRequest, VERSION } from './core.js';

export default {
  async fetch(request, env) {
    return handleRequest(request, {
      env,
      now: () => Date.now(),
      subtle: crypto.subtle,
      fetch: (url, init) => fetch(url, init),
      /* Route labels and error names only. Never a body, token, IP or provider text. */
      log: (...args) => console.error('void-intelligence/' + VERSION, ...args)
    });
  }
};
