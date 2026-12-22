// Compile CawNameMarketplace for QL1 and write the artifacts:
//   contracts/CawNameMarketplace.json      (abi + creation/runtime bytecode)
//   docs/marketplace-deploy/bytecode.json  (loaded by the deploy page)
//
// QL1 is pre-Shanghai, so this pins evmVersion "paris" and fails the build
// if a PUSH0 opcode appears in the creation or runtime code.
//
// Usage: node contracts/compile.mjs
// solc is resolved from $SOLC_PATH, ./node_modules, or the sibling
// guppytube workspace (~/workspace/guppytube/node_modules/solc).

import { createRequire } from 'node:module';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '..');
const require = createRequire(import.meta.url);

export const CAW_NAME = '0x864f08Af11F6DC2c0De42562e4664d4f033D393f';
export const QCAW = '0xd2140E16aDf37194036865E90BbCA1139b739d0D';
export const EVM_VERSION = 'paris';

function loadSolc() {
  const candidates = [
    process.env.SOLC_PATH,
    join(repoRoot, 'node_modules', 'solc'),
    join(repoRoot, '..', 'guppytube', 'node_modules', 'solc'),
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (existsSync(candidate)) return require(candidate);
  }
  throw new Error(
    `solc not found; tried: ${candidates.join(', ')} (set SOLC_PATH)`,
  );
}

export function marketplaceSource() {
  return readFileSync(join(here, 'CawNameMarketplace.sol'), 'utf8');
}

/// Compile the given sources ({ fileName: source }) and return
/// { contractName: { abi, bytecode, deployedBytecode } } for every contract.
export function compileSources(sources) {
  const solc = loadSolc();
  const input = {
    language: 'Solidity',
    sources: Object.fromEntries(
      Object.entries(sources).map(([name, content]) => [name, { content }]),
    ),
    settings: {
      evmVersion: EVM_VERSION,
      optimizer: { enabled: true, runs: 200 },
      outputSelection: {
        '*': {
          '*': [
            'abi',
            'evm.bytecode.object',
            'evm.bytecode.opcodes',
            'evm.deployedBytecode.object',
            'evm.deployedBytecode.opcodes',
          ],
        },
      },
    },
  };
  const output = JSON.parse(solc.compile(JSON.stringify(input)));
  const errors = (output.errors ?? []).filter((e) => e.severity === 'error');
  if (errors.length > 0) {
    throw new Error(errors.map((e) => e.formattedMessage).join('\n'));
  }
  for (const warning of output.errors ?? []) {
    console.warn(warning.formattedMessage);
  }
  const contracts = {};
  for (const file of Object.values(output.contracts ?? {})) {
    for (const [name, compiled] of Object.entries(file)) {
      for (const [label, opcodes] of [
        ['creation', compiled.evm.bytecode.opcodes],
        ['runtime', compiled.evm.deployedBytecode.opcodes],
      ]) {
        if (/\bPUSH0\b/.test(opcodes)) {
          throw new Error(`${name} ${label} code contains PUSH0 (QL1 cannot run it)`);
        }
      }
      contracts[name] = {
        abi: compiled.abi,
        bytecode: `0x${compiled.evm.bytecode.object}`,
        deployedBytecode: `0x${compiled.evm.deployedBytecode.object}`,
      };
    }
  }
  return { contracts, solcVersion: solc.version() };
}

export function compileMarketplace(source = marketplaceSource()) {
  const { contracts, solcVersion } = compileSources({
    'CawNameMarketplace.sol': source,
  });
  return { ...contracts.CawNameMarketplace, solcVersion };
}

function main() {
  const { abi, bytecode, deployedBytecode, solcVersion } = compileMarketplace();
  const artifact = {
    contractName: 'CawNameMarketplace',
    chain: 'QL1',
    chainId: 766,
    cawName: CAW_NAME,
    qCaw: QCAW,
    feeBps: 0,
    compiler: `solc ${solcVersion}`,
    evmVersion: EVM_VERSION,
    optimizer: { enabled: true, runs: 200 },
    abi,
    bytecode,
    deployedBytecode,
  };
  writeFileSync(
    join(here, 'CawNameMarketplace.json'),
    `${JSON.stringify(artifact, null, 2)}\n`,
  );
  const deployDir = join(repoRoot, 'docs', 'marketplace-deploy');
  mkdirSync(deployDir, { recursive: true });
  writeFileSync(
    join(deployDir, 'bytecode.json'),
    `${JSON.stringify(artifact, null, 2)}\n`,
  );
  const bytes = (hex) => (hex.length - 2) / 2;
  console.log(`solc ${solcVersion}, evmVersion ${EVM_VERSION}, no PUSH0`);
  console.log(`creation bytecode: ${bytes(bytecode)} bytes`);
  console.log(`runtime bytecode:  ${bytes(deployedBytecode)} bytes`);
  console.log('wrote contracts/CawNameMarketplace.json');
  console.log('wrote docs/marketplace-deploy/bytecode.json');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main();
}
