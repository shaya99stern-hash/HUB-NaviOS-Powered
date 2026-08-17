import 'dotenv/config';
import { loadEnv, loadConfig, resolveConfigPath, resolveStateDir, ConfigError } from './config.js';
import { connect } from './supabase.js';
import { RootResolver } from './roots.js';
import { ensureDevice, probeCapabilities, publishRoots, updateCapabilities, markOffline } from './device.js';
import { JobRunner } from './jobRunner.js';
import { TelemetryLoop } from './telemetry.js';
import { MirrorService } from './mirror.js';
import { log, setLogLevel, describeError } from './logger.js';

export const AGENT_VERSION = '0.1.0';

async function main(): Promise<void> {
  const env = loadEnv();
  if (env.HUB_LOG_LEVEL) setLogLevel(env.HUB_LOG_LEVEL);

  const configPath = resolveConfigPath(env);
  const stateDir = resolveStateDir(env);
  const config = loadConfig(configPath);

  log.info('starting agent', {
    version: AGENT_VERSION,
    device: config.deviceName,
    roots: config.roots.length,
    configPath,
  });

  if (process.platform !== 'win32') {
    log.warn('not running on Windows; PowerShell jobs will fail unless HUB_POWERSHELL points at pwsh', {
      platform: process.platform,
    });
  }

  const { client } = await connect(env, stateDir);
  const device = await ensureDevice(client, config, stateDir);
  const resolver = new RootResolver(config.roots);

  const capabilities = await probeCapabilities();
  if (capabilities.probeError) {
    log.warn('capability probe incomplete', { error: capabilities.probeError });
  } else {
    log.info('host capabilities', {
      elevated: capabilities.elevated,
      powerShell: capabilities.powerShellVersion,
    });
  }
  if (!capabilities.elevated) {
    log.warn('agent is not elevated; security audits and hardware jobs will be refused');
  }

  await updateCapabilities(client, device.deviceId, capabilities, AGENT_VERSION);
  await publishRoots(client, device.deviceId, config);

  const mirror = new MirrorService({ client, deviceId: device.deviceId, resolver, config });

  const runner = new JobRunner({
    client,
    deviceId: device.deviceId,
    resolver,
    config,
    capabilities,
    nativeHandlers: {
      'mirror.push': mirror.handlePush,
      'mirror.pull': mirror.handlePull,
    },
  });

  const telemetry = new TelemetryLoop({
    client,
    deviceId: device.deviceId,
    intervalSeconds: config.telemetryIntervalSeconds,
    agentVersion: AGENT_VERSION,
  });

  // Realtime makes a queued job start within a second or so.
  const channel = client
    .channel(`agent:${device.deviceId}`)
    .on(
      'postgres_changes',
      { event: 'INSERT', schema: 'public', table: 'jobs', filter: `device_id=eq.${device.deviceId}` },
      () => {
        void runner.drain().catch((error) => log.warn('drain failed', { error: describeError(error) }));
      },
    )
    .subscribe((status) => log.debug('realtime status', { status }));

  // Backstop poll. A websocket can die without emitting an error — a laptop
  // suspending, a NAT timing out the connection — and every queued job would
  // then sit untouched until the process restarted.
  const pollTimer = setInterval(() => {
    void runner.drain().catch((error) => log.warn('poll drain failed', { error: describeError(error) }));
  }, config.jobPollSeconds * 1000);
  pollTimer.unref?.();

  telemetry.start();
  await mirror.start();

  // Pick up anything queued while the agent was down.
  await runner.drain();

  log.info('agent ready', { deviceId: device.deviceId });

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;

    log.info('shutting down', { signal, activeJobs: runner.activeCount });

    clearInterval(pollTimer);
    telemetry.stop();
    await mirror.stop();
    await client.removeChannel(channel);
    await markOffline(client, device.deviceId).catch(() => undefined);

    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  // An unhandled rejection would otherwise take the process down silently,
  // leaving the device showing as online forever.
  process.on('unhandledRejection', (reason) => {
    log.error('unhandled rejection', { error: describeError(reason) });
  });
}

main().catch((error) => {
  if (error instanceof ConfigError) {
    process.stderr.write(`\n${error.message}\n\n`);
    process.exit(2);
  }
  log.error('agent failed to start', { error: describeError(error) });
  process.exit(1);
});
