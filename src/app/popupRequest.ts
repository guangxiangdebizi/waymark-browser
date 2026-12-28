import type { HandlerDetails, LoadURLOptions } from 'electron';

/**
 * How the page asked for the tab it opens. The window makes the tab itself, so what the browser would have sent has to be
 * said again: the fields of a form that posts into a new tab, and the page it came from.
 */
export function popupRequest({ referrer, postBody }: Pick<HandlerDetails, 'referrer' | 'postBody'>): LoadURLOptions {
  return {
    ...(referrer?.url ? { httpReferrer: referrer } : {}),
    ...(postBody ? { postData: postBody.data, extraHeaders: `content-type: ${postBody.contentType}${postBody.boundary ? `; boundary=${postBody.boundary}` : ''}` } : {})
  };
}
