import {execFileSync} from 'node:child_process';
import {mkdir, mkdtemp, readFile} from 'node:fs/promises';
import {join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

const empty = new URL('../.test-output/', import.meta.url);

/** 只生成回环测试证书，证书和合成数据库文件均位于测试输出目录。 */
export async function tlsFixture() {
  await mkdir(empty, {recursive: true});
  const output = await mkdtemp(join(fileURLToPath(empty), 'loopback-'));
  const key = join(output, 'test-key.pem'), cert = join(output, 'test-cert.pem');
  let openssl = process.env.OPENSSL || 'openssl';
  if (!process.env.OPENSSL && process.platform === 'win32') {
    const git = execFileSync('git', ['--exec-path'], {encoding: 'utf8'}).trim();
    openssl = resolve(git, '../../../usr/bin/openssl.exe');
  }
  execFileSync(openssl, ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2',
    '-subj', '/CN=Web-Lite-loopback-test', '-addext', 'subjectAltName=IP:127.0.0.1',
    '-keyout', key, '-out', cert], {stdio: 'pipe', windowsHide: true});
  return {output, key: await readFile(key), cert: await readFile(cert),
    env: {WEB_CERT_FILE: cert, WEB_KEY_FILE: key, NAS_CA_FILE: cert}};
}

export function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve('https://127.0.0.1:' + server.address().port));
  });
}

export function close(server) {
  return new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
}
