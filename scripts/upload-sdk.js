import { readFile } from 'node:fs/promises';

async function upload() {
  const [baseURL] = process.argv.slice(2);
  const token = process.env.ARMORIAL_SDK_TOKEN;
  if (!baseURL || !token) {
    throw new Error('Set ARMORIAL_SDK_TOKEN and run npm run sdk:upload -- <Armorial Core base URL>');
  }

  const url = new URL(baseURL);
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback))
      || url.username || url.password || url.search || url.hash) {
    throw new Error('Use an HTTPS Armorial Core base URL or a local HTTP URL');
  }

  url.pathname = url.pathname.replace(/\/$/u, '') + '/services/sdk-packages';
  const archive = await readFile(new URL('../vicar-sdk.tar.gz', import.meta.url));
  const body = new FormData();
  body.set('package', new Blob([archive], { type: 'application/gzip' }), 'vicar-sdk.tar.gz');

  const response = await fetch(url, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}` },
    body,
    redirect: 'error',
    signal: AbortSignal.timeout(30_000),
  });
  const result = await response.json().catch(() => null);
  if (response.status === 409) {
    throw new Error('Armorial already has a Vicar SDK package. Remove the existing package before replacing it.');
  }
  if (response.status !== 201 || result?.success !== true) {
    throw new Error(`Armorial SDK upload failed (HTTP ${response.status})`);
  }
  console.log('Vicar SDK uploaded to Armorial.');
}

upload().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
