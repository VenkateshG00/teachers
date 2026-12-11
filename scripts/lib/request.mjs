/**
 * `fetch` errors can repeat a request header, which here is the service-role
 * key. Callers get a fixed sentence and the error's type, never its text.
 */
export async function request(fetch, url, init) {
  try {
    return await fetch(url, init);
  } catch (error) {
    const kind = error?.name === 'TimeoutError' ? 'timed out' : 'could not be sent';
    // No `cause`: Node prints it, and it holds the text being withheld.
    // eslint-disable-next-line preserve-caught-error
    throw new Error(`the request ${kind}`);
  }
}
