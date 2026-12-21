import { createPcDaemonServer, getLocalLanAddresses } from './server.js';

const port = Number(process.env.AOK_PC_PORT || 4545);
const vaultDir = process.env.AOK_VAULT_DIR;
const pairingToken = process.env.AOK_PAIRING_TOKEN;

const { server, vaultDir: resolvedVault, readVaultMeta } = createPcDaemonServer({
  port,
  vaultDir,
  pairingToken,
});

server.listen(port, '0.0.0.0', () => {
  const ips = getLocalLanAddresses();
  const meta = readVaultMeta();
  console.log('==========================================================');
  console.log('  AOKnotes — Personal PC Local Sync & Backup Daemon');
  console.log('==========================================================');
  console.log(`  Local Vault Directory : ${resolvedVault}`);
  console.log(`  Vault Identity        : ${meta ? `${meta.vaultId} (${meta.pairedDevices.length} paired device(s))` : 'Unpaired — waiting for first device'}`);
  console.log(`  Listening Port        : ${port}`);
  console.log(`  LAN Endpoints         :`);
  for (const ip of ips) {
    console.log(`    -> http://${ip}:${port}`);
  }
  console.log('  Zero-knowledge device pairing & LAN sync active.');
  console.log('==========================================================');
});
