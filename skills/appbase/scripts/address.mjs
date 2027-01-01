// An answer that did not come from AppBase's own refusals (those carry a JSON error): the console
// answers 421 on a host it is not served at, and the load balancer before it may answer 400.

/** What to tell when `site` seems not to be the console's address any more; null otherwise. */
export const otherAddress = (site, status, login) => (status === 421 || status === 400
  ? `${site} は、今の管理画面のアドレスではないようです（HTTP ${status}）。会社の管理画面のアドレスが変わっていないか確かめてください。ブラウザで管理画面を開き、そのアドレスで ${login} <管理画面のURL> をやり直します`
  : null);

/** Whether a failed fetch was that 421: Node sends a refused request once more, and one with a
 * body can fail there with this code instead of giving the answer. Nothing was carried out. */
export const misdirected = (error) => error.cause?.code === 'UND_ERR_REQ_CONTENT_LENGTH_MISMATCH';
