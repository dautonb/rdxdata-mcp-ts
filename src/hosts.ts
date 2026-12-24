/** The only hosts this server ever calls with a tool request, a key or a payment. */
export const ROOT_DOMAIN = 'rdxdata.xyz';
const SUBDOMAIN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.rdxdata\.xyz$/;

export function isRdxSubdomain(host: string): boolean {
  return SUBDOMAIN.test(host);
}

export function isRdxUrl(url: URL): boolean {
  return (
    url.protocol === 'https:' &&
    url.port === '' &&
    url.username === '' &&
    url.password === '' &&
    (url.hostname === ROOT_DOMAIN || isRdxSubdomain(url.hostname))
  );
}
