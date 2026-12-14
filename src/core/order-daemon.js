import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export const DAEMON_LABEL = 'com.tradingview-mcp.order-buttons';
export const SYSTEMD_SERVICE_NAME = 'tradingview-order-buttons.service';

export function defaultPlistPath(home = homedir()) {
  return join(home, 'Library', 'LaunchAgents', `${DAEMON_LABEL}.plist`);
}

export function defaultSystemdPath(home = homedir()) {
  return join(home, '.config', 'systemd', 'user', SYSTEMD_SERVICE_NAME);
}

export function defaultLogPath(home = homedir()) {
  return join(home, '.local', 'state', 'tradingview-mcp', 'order-buttons.log');
}

function xmlEscape(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export function buildLaunchAgentPlist({ nodePath, scriptPath, extraArgs = [], logPath = defaultLogPath(), label = DAEMON_LABEL }) {
  const args = [nodePath, scriptPath, 'serve', '--auto', ...extraArgs];
  const argsXml = args.map(arg => `    <string>${xmlEscape(arg)}</string>`).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${xmlEscape(label)}</string>
  <key>ProgramArguments</key>
  <array>
${argsXml}
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${xmlEscape(logPath)}</string>
  <key>StandardErrorPath</key>
  <string>${xmlEscape(logPath)}</string>
  <key>ProcessType</key>
  <string>Interactive</string>
</dict>
</plist>
`;
}

export function buildSystemdUnit({ nodePath, scriptPath, workingDir, envFile = null, extraArgs = [] }) {
  const execParts = [nodePath];
  if (envFile) execParts.push(`--env-file=${envFile}`);
  execParts.push(scriptPath, 'serve', '--auto', ...extraArgs);
  const quote = s => (/\s/.test(s) ? `"${s.replace(/"/g, '\\"')}"` : s);
  return `[Unit]
Description=TradingView always-on order shortcuts and on-chart HUD

[Service]
WorkingDirectory=${workingDir}
ExecStart=${execParts.map(quote).join(' ')}
Restart=always
RestartSec=5
UMask=0077

[Install]
WantedBy=default.target
`;
}

export async function installLaunchAgent({ nodePath = process.execPath, scriptPath, extraArgs = [], plistPath = defaultPlistPath(), logPath = defaultLogPath(), uid = process.getuid(), exec = execFileSync } = {}) {
  await mkdir(dirname(plistPath), { recursive: true });
  await mkdir(dirname(logPath), { recursive: true });
  const xml = buildLaunchAgentPlist({ nodePath, scriptPath, extraArgs, logPath });
  await writeFile(plistPath, xml, { mode: 0o644 });
  const domain = `gui/${uid}`;
  try { exec('/bin/launchctl', ['bootout', `${domain}/${DAEMON_LABEL}`], { stdio: 'ignore' }); } catch { /* not loaded */ }
  exec('/bin/launchctl', ['bootstrap', domain, plistPath], { stdio: 'pipe' });
  try { exec('/bin/launchctl', ['kickstart', '-k', `${domain}/${DAEMON_LABEL}`], { stdio: 'ignore' }); } catch { /* already running */ }
  return { installed: true, platform: 'darwin', label: DAEMON_LABEL, plistPath, logPath };
}

export async function uninstallLaunchAgent({ plistPath = defaultPlistPath(), uid = process.getuid(), exec = execFileSync } = {}) {
  const domain = `gui/${uid}`;
  try { exec('/bin/launchctl', ['bootout', `${domain}/${DAEMON_LABEL}`], { stdio: 'ignore' }); } catch { /* not loaded */ }
  try { await unlink(plistPath); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  return { uninstalled: true, platform: 'darwin', label: DAEMON_LABEL, plistPath };
}

export async function installSystemdService({ nodePath = process.execPath, scriptPath, workingDir = dirname(dirname(scriptPath)), extraArgs = [], unitPath = defaultSystemdPath(), exec = execFileSync } = {}) {
  await mkdir(dirname(unitPath), { recursive: true });
  const envFile = existsSync(join(workingDir, '.env')) ? '.env' : null;
  const unit = buildSystemdUnit({ nodePath, scriptPath, workingDir, envFile, extraArgs });
  await writeFile(unitPath, unit, { mode: 0o644 });
  exec('systemctl', ['--user', 'daemon-reload'], { stdio: 'pipe' });
  exec('systemctl', ['--user', 'enable', '--now', SYSTEMD_SERVICE_NAME], { stdio: 'pipe' });
  exec('systemctl', ['--user', 'restart', SYSTEMD_SERVICE_NAME], { stdio: 'pipe' });
  return { installed: true, platform: 'linux', service: SYSTEMD_SERVICE_NAME, unitPath };
}

export async function uninstallSystemdService({ unitPath = defaultSystemdPath(), exec = execFileSync } = {}) {
  try { exec('systemctl', ['--user', 'disable', '--now', SYSTEMD_SERVICE_NAME], { stdio: 'ignore' }); } catch { /* not loaded */ }
  try { await unlink(unitPath); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  try { exec('systemctl', ['--user', 'daemon-reload'], { stdio: 'ignore' }); } catch { /* ignore */ }
  return { uninstalled: true, platform: 'linux', service: SYSTEMD_SERVICE_NAME, unitPath };
}

export async function installDaemon(options = {}) {
  if (process.platform === 'darwin') return installLaunchAgent(options);
  if (process.platform === 'linux') return installSystemdService(options);
  throw new Error(`Always-on daemon installation is not supported on ${process.platform}`);
}

export async function uninstallDaemon(options = {}) {
  if (process.platform === 'darwin') return uninstallLaunchAgent(options);
  if (process.platform === 'linux') return uninstallSystemdService(options);
  throw new Error(`Always-on daemon uninstallation is not supported on ${process.platform}`);
}
