// Points the installed development build at this checkout's Metro.
// React Native's own crash advice says 8081; this app serves on 8083, so a device that
// never hears about 8083 falls back to loadJSBundleFromAssets and fails with
// "Unable to load script". This command sets that port up for Android and iOS.
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { selectLanHost } from './lan-host.mjs';

const native = fileURLToPath(new URL('../', import.meta.url));
const config = createRequire(import.meta.url)('../app.config.js').expo;

// USB and the simulator reach the laptop over loopback; a phone on Wi-Fi needs the LAN address.
export const devLink = (scheme, host, port) => `${scheme}://expo-development-client/?url=${encodeURIComponent(`http://${host}:${port}`)}`;

// `adb devices` prints a header, then one `<serial>\t<state>` row per device.
export function parseDevices(output) {
  const rows = output.split(/\r?\n/).slice(1).map(line => line.trim()).filter(Boolean);
  const ready = rows.filter(line => line.endsWith('\tdevice'));
  const stuck = rows.filter(line => !line.endsWith('\tdevice'));
  return {
    ready: ready.map(line => line.split(/\s+/)[0]),
    stuck: stuck.map(line => `${line.split(/\s+/)[0]}: ${line.split(/\s+/).slice(1).join(' ')}`),
  };
}

async function main() {
  const option = (name, fallback) => {
    const index = process.argv.indexOf(`--${name}`);
    return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : fallback;
  };
  const port = Number(option('port', process.env.AETHER_METRO_PORT ?? 8083));
  const requested = option('platform', 'both');
  if (!['android', 'ios', 'both'].includes(requested)) throw Error('Use --platform android, ios, or both.');
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error('Use --port with a TCP port number.');

  const run = (command, args) => {
    const result = spawnSync(command, args, { cwd: native, encoding: 'utf8', windowsHide: true });
    return { ok: !result.error && result.status === 0, out: result.stdout ?? '', err: result.stderr ?? '', missing: result.error?.code === 'ENOENT' };
  };
  const listening = host => new Promise(resolve => {
    const socket = net.connect({ host, port, timeout: 800 });
    const finish = value => { socket.destroy(); resolve(value); };
    socket.once('connect', () => finish(true)); socket.once('error', () => finish(false)); socket.once('timeout', () => finish(false));
  });

  let lanAddress = null;
  try { lanAddress = selectLanHost(os.networkInterfaces(), process.env.AETHER_LAN_HOST).address; }
  catch { /* USB and simulator work without a LAN address; a Wi-Fi phone does not. */ }

  if (!(await listening('127.0.0.1'))) {
    console.error(`Metro is not answering on 127.0.0.1:${port}.`);
    console.error('Start it first: npm run start:dev   (a development build needs Metro; it has no embedded bundle)');
    process.exit(1);
  }
  console.log(`Metro is up on port ${port}${lanAddress ? `; phones on Wi-Fi use ${lanAddress}` : ''}.`);

  const results = [];
  const report = (platform, message, ok) => {
    results.push(ok);
    console.log(`${platform === 'android' ? 'Android' : 'iOS'}: ${message}`);
  };

  function connectAndroid() {
    const listed = run('adb', ['devices']);
    if (listed.missing) return report('android', 'adb is not on PATH; install Android platform-tools to automate this step.', false);
    if (!listed.ok) return report('android', `adb devices failed: ${listed.err.trim() || 'unknown error'}`, false);
    const { ready, stuck } = parseDevices(listed.out);
    for (const line of stuck) console.log(`  skipping ${line}`);
    if (!ready.length) {
      return report('android', 'no device attached. Enable USB debugging and plug it in, or use `adb connect <phone-ip>:5555` over Wi-Fi.', false);
    }
    // adb reverse tunnels the phone's localhost to this laptop, so the device URL survives
    // Wi-Fi changes. It works the same over USB and over `adb connect`.
    for (const device of ready) {
      const reverse = run('adb', ['-s', device, 'reverse', `tcp:${port}`, `tcp:${port}`]);
      if (!reverse.ok) { report('android', `${device}: adb reverse failed: ${reverse.err.trim() || 'unknown error'}`, false); continue; }
      const opened = run('adb', ['-s', device, 'shell', 'am', 'start', '-a', 'android.intent.action.VIEW', '-d', `'${devLink(config.scheme, 'localhost', port)}'`]);
      if (!opened.ok) { report('android', `${device}: tunnelled, but the app did not open: ${opened.err.trim() || opened.out.trim()}`, false); continue; }
      if (/Error|Exception/.test(opened.out)) { report('android', `${device}: tunnelled, but the launch reported: ${opened.out.trim()}`, false); continue; }
      report('android', `${device}: tunnelled to localhost:${port} and opened ${config.android.package}.`, true);
    }
  }

  function connectIos() {
    if (process.platform !== 'darwin') {
      report('ios', `iOS builds run on a Mac. On the iPhone, open Aether and enter http://${lanAddress ?? '<laptop-ip>'}:${port} in the dev launcher's "Enter URL manually". Sideload build: scripts/build-ios-sideload.sh`, false);
      return;
    }
    const simulators = run('xcrun', ['simctl', 'list', 'devices', 'booted', '--json']);
    if (simulators.missing) return report('ios', 'Xcode command-line tools are missing (xcrun not found).', false);
    let booted = [];
    try { booted = Object.values(JSON.parse(simulators.out).devices).flat().filter(device => device.state === 'Booted').map(device => device.udid); }
    catch { return report('ios', `could not read the simulator list: ${simulators.err.trim() || 'unparseable output'}`, false); }
    // The simulator shares the laptop's network, so loopback is the right host there.
    for (const simulator of booted) {
      const opened = run('xcrun', ['simctl', 'openurl', simulator, devLink(config.scheme, 'localhost', port)]);
      report('ios', opened.ok ? `simulator ${simulator}: opened at localhost:${port}.` : `simulator ${simulator}: openurl failed: ${opened.err.trim()}`, opened.ok);
    }
    // A physical iPhone cannot be driven from the command line without a signing team, so print the address to type.
    if (!booted.length) {
      report('ios', lanAddress
        ? `no booted simulator. On the iPhone: open Aether, choose "Enter URL manually", and use http://${lanAddress}:${port}.`
        : 'no booted simulator, and no usable LAN IPv4 address on this laptop; connect Wi-Fi or set AETHER_LAN_HOST.', false);
    }
    else if (lanAddress) console.log(`  For a physical iPhone on the same Wi-Fi: http://${lanAddress}:${port} in the dev launcher.`);
  }

  if (requested !== 'ios') connectAndroid();
  if (requested !== 'android') connectIos();

  const connected = results.filter(Boolean).length;
  if (!connected) {
    console.error('Nothing was connected. The crash repeats until one target above succeeds.');
    process.exit(1);
  }
  console.log(`Connected ${connected} target${connected === 1 ? '' : 's'}. Keep Metro running while you use the app.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try { await main(); }
  catch (error) { console.error(error.message); process.exit(1); }
}
