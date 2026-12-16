import { browser } from 'wxt/browser';
import { parseSourceUrl } from './download';

const isNativeScheme = (rawUrl: string) => rawUrl.trim().toLowerCase().startsWith('native://');

/** Call directly from a click/drop action, before awaiting unrelated work. */
export async function requestImportOrigin(rawUrl: string): Promise<boolean> {
  if (isNativeScheme(rawUrl)) {
    if (!browser.runtime?.id) return true;
    const permissions = { permissions: ['nativeMessaging'] as ['nativeMessaging'] };
    if (await browser.permissions.contains(permissions)) return true;
    return browser.permissions.request(permissions);
  }
  const url = parseSourceUrl(rawUrl);
  // A web preview uses normal CORS. Installed extensions use explicit host grants.
  if (!browser.runtime?.id) return true;
  // Match patterns do not include ports. Only this protocol and hostname are requested.
  const permissions = { origins: [`${url.protocol}//${url.hostname}/*`] };
  if (await browser.permissions.contains(permissions)) return true;
  return browser.permissions.request(permissions);
}

export async function hasImportOrigin(rawUrl: string): Promise<boolean> {
  if (isNativeScheme(rawUrl)) {
    if (!browser.runtime?.id) return true;
    if (!browser.permissions?.contains) {
      return (await browser.runtime.sendMessage({ type: 'CHECK_TRANSLATION_ORIGIN', url: rawUrl.trim() })) === true;
    }
    return browser.permissions.contains({ permissions: ['nativeMessaging'] });
  }
  const url = parseSourceUrl(rawUrl);
  if (!browser.runtime?.id) return true;
  // Offscreen extension documents can use runtime messaging but cannot call permissions directly.
  if (!browser.permissions?.contains) return (await browser.runtime.sendMessage({type:'CHECK_TRANSLATION_ORIGIN',url:url.origin}))===true;
  return browser.permissions.contains({ origins: [`${url.protocol}//${url.hostname}/*`] });
}
