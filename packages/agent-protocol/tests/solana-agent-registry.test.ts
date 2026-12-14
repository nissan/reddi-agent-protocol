import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildProviderAdl, type ProviderAdlInput } from '../dist/adl.js';
import {
  AGENT_REGISTRATION_TYPE,
  SOLANA_AGENT_REGISTRY,
  SOLANA_AGENT_REGISTRIES,
  SOLANA_AGENT_REGISTRY_NAMES,
  adlA2aAgentCard,
  adlAgentRegistrations,
  adlMcpEndpoint,
  agentRegistryId,
  agentRegistryName,
  buildAgentRegistrationFile,
  checkAgentRegistryLink,
  checkAgentRegistryLinks,
  sortAgentRegistrations,
  withAdlAgentRegistration,
} from '../dist/solana-agent-registry.js';
import * as root from '../dist/index.js';

const PAY_TO = '7cpn7k1EeaM2KsGXWiG2hmNkEWczRsyBD7WaDvRTttb6';
const ASSET = '9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin';
const OTHER = '4WzTwzZoNf6gvKroy63Zs3Be7btuyTACxntv9Es1STCJ';

const input: ProviderAdlInput = {
  name: 'RAP Humaniser',
  description: 'Rewrites text so it reads like a person wrote it.',
  model: 'google/gemma-4-26b-a4b-it',
  network: 'solana-devnet',
  currency: 'USDC',
  mint: '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU',
  payTo: PAY_TO,
  price: { per: 'token', inputPerMillion: '0.13', outputPerMillion: '0.65', maxPerCall: '0.05' },
  endpointUrl: 'https://devnet-providers.agent-protocol.reddi.tech/humaniser',
};
const options = {
  adlUrl: 'https://devnet-providers.agent-protocol.reddi.tech/humaniser/.well-known/adl.yaml',
  listingUrl: `https://devnet.agent-protocol.reddi.tech/agents/${PAY_TO}`,
  displayName: 'RAP Humaniser',
};

describe('Solana Agent Registry: registry ids', () => {
  it('names the 8004-solana programs and CAIP-2 chains', () => {
    assert.equal(SOLANA_AGENT_REGISTRY['solana-mainnet-beta'].program, '8oo4dC4JvBLwy5tGgiH3WwK4B9PWxL9Z4XjA2jzkQMbQ');
    assert.equal(agentRegistryId('solana-mainnet-beta'), 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp:8oo4dC4JvBLwy5tGgiH3WwK4B9PWxL9Z4XjA2jzkQMbQ');
    assert.equal(agentRegistryId('solana-devnet'), 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1:8oo4J9tBB3Hna1jRQ3rWvJjojqM5DYTDJo5cejUuJy3C');
  });
  it('is exported from the package root too', () => {
    assert.equal(root.buildAgentRegistrationFile, buildAgentRegistrationFile);
  });
});

describe('RAP-8004-MAP-S1: a live Level 3 ADL gives a registration-v1 file', () => {
  it('lists the listing, the ADL, the endpoint and the paid wallet, with x402 support', () => {
    const result = buildAgentRegistrationFile(buildProviderAdl(input), options);
    assert.ok(result.ok, JSON.stringify(result));
    const { file } = result;
    assert.equal(file.type, AGENT_REGISTRATION_TYPE);
    assert.equal(file.name, 'RAP Humaniser');
    assert.equal(file.description, input.description);
    assert.equal(file.x402Support, true);
    assert.equal(file.active, true);
    assert.deepEqual(file.supportedTrust, ['reputation', 'crypto-economic']);
    assert.deepEqual(file.services, [
      { name: 'web', endpoint: options.listingUrl },
      { name: 'RAP-ADL', endpoint: options.adlUrl, version: 'reddiagent.dev/v0.3' },
      { name: 'RAP-provider', endpoint: input.endpointUrl },
      { name: 'agentWallet', endpoint: `solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1:${PAY_TO}` },
    ]);
    assert.equal(file.registrations, undefined, 'an unregistered provider names no registration');
  });
  it('carries the registry entry once the ADL names its asset', () => {
    const doc = withAdlAgentRegistration(buildProviderAdl(input), 'solana-devnet', ASSET);
    const result = buildAgentRegistrationFile(doc, options);
    assert.ok(result.ok);
    assert.deepEqual(result.file.registrations, [{ agentId: ASSET, agentRegistry: agentRegistryId('solana-devnet') }]);
  });
  it('falls back to the ADL name when no display name is given', () => {
    const result = buildAgentRegistrationFile(buildProviderAdl(input), { adlUrl: options.adlUrl, listingUrl: options.listingUrl });
    assert.ok(result.ok);
    assert.equal(result.file.name, 'rap-humaniser');
  });
});

describe('RAP-8004-MAP-S2: the link holds only when both sides point at each other', () => {
  const linkedDoc = withAdlAgentRegistration(buildProviderAdl(input), 'solana-devnet', ASSET);
  it('links when the ADL names the asset and the agent wallet is payTo', () => {
    assert.deepEqual(checkAgentRegistryLink(linkedDoc, { asset: ASSET, network: 'solana-devnet', agentWallet: PAY_TO }), { linked: true, problems: [] });
  });
  it('names the registry side when the agent wallet is someone else', () => {
    const link = checkAgentRegistryLink(linkedDoc, { asset: ASSET, network: 'solana-devnet', agentWallet: OTHER });
    assert.equal(link.linked, false);
    assert.equal(link.problems.length, 1);
    assert.match(link.problems[0], /^registry side: .* not the ADL payTo/);
  });
  it('names the registry side when no agent wallet is set', () => {
    const link = checkAgentRegistryLink(linkedDoc, { asset: ASSET, network: 'solana-devnet', agentWallet: null });
    assert.equal(link.linked, false);
    assert.match(link.problems[0], /^registry side: .* has no agent wallet/);
  });
  it('names the ADL side for a look-alike asset the ADL does not name', () => {
    const link = checkAgentRegistryLink(linkedDoc, { asset: OTHER, network: 'solana-devnet', agentWallet: PAY_TO });
    assert.equal(link.linked, false);
    assert.deepEqual(link.problems.map((p) => p.split(':')[0]), ['ADL side']);
  });
  it('names the ADL side when the ADL names no asset at all', () => {
    const link = checkAgentRegistryLink(buildProviderAdl(input), { asset: ASSET, network: 'solana-devnet', agentWallet: PAY_TO });
    assert.equal(link.linked, false);
    assert.match(link.problems[0], /^ADL side/);
  });
  it('refuses a record on the other network', () => {
    const link = checkAgentRegistryLink(linkedDoc, { asset: ASSET, network: 'solana-mainnet-beta', agentWallet: PAY_TO });
    assert.equal(link.linked, false);
    assert.ok(link.problems.some((p) => p.startsWith('network:')));
    assert.ok(link.problems.some((p) => p.startsWith('ADL side')), 'a devnet entry does not count on mainnet');
  });
});

describe('RAP-8004-MAP-S3: no file for an ADL that is not Level 3 or not live', () => {
  it('refuses a dry-run ADL', () => {
    const result = buildAgentRegistrationFile(buildProviderAdl({ ...input, mode: 'dry-run' }), options);
    assert.equal(result.ok, false);
    assert.ok(!result.ok && result.problems.some((p) => /not live/.test(p)));
  });
  it('refuses an ADL that fails Level 3', () => {
    const doc = buildProviderAdl(input);
    delete (doc.extensions as Record<string, unknown>).receipts;
    const result = buildAgentRegistrationFile(doc, options);
    assert.equal(result.ok, false);
  });
  it('refuses an ADL with no https endpoint, and non-https URLs', () => {
    const noEndpoint = buildAgentRegistrationFile(buildProviderAdl({ ...input, endpointUrl: undefined }), options);
    assert.ok(!noEndpoint.ok && noEndpoint.problems.some((p) => /https endpoint/.test(p)));
    const http = buildAgentRegistrationFile(buildProviderAdl(input), { ...options, adlUrl: 'http://example.com/adl.yaml' });
    assert.ok(!http.ok && http.problems.includes('adlUrl must be an https URL'));
  });
});

describe('withAdlAgentRegistration', () => {
  it('does not change its input and does not add the same entry twice', () => {
    const doc = buildProviderAdl(input);
    const before = JSON.stringify(doc);
    const once = withAdlAgentRegistration(doc, 'solana-devnet', ASSET);
    const twice = withAdlAgentRegistration(once, 'solana-devnet', ASSET);
    assert.equal(JSON.stringify(doc), before);
    assert.equal(adlAgentRegistrations(twice).length, 1);
    const both = withAdlAgentRegistration(twice, 'solana-mainnet-beta', ASSET);
    assert.equal(adlAgentRegistrations(both).length, 2);
  });
  it('keeps the ADL at Level 3', () => {
    const result = buildAgentRegistrationFile(withAdlAgentRegistration(buildProviderAdl(input), 'solana-devnet', ASSET), options);
    assert.ok(result.ok);
  });
  it('refuses an asset that is not a Solana address', () => {
    assert.throws(() => withAdlAgentRegistration(buildProviderAdl(input), 'solana-devnet', 'not-an-address'));
  });
});

const MPLX_ASSET = 'DRpbCBMxVnDK7maPM5tGv6MvB3v1sRMC86PZ8okm21hy';
const MPLX_PROGRAM = '1DREGFgysWYxLnRnKQnwrxnJQeSMk2HmGaC6whw2B2p';
const DEVNET = 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1';
const withIdentity = (doc: ReturnType<typeof buildProviderAdl>, extra: Record<string, unknown>) => {
  const copy = structuredClone(doc) as { extensions: { identity: Record<string, unknown> } };
  Object.assign(copy.extensions.identity, extra);
  return copy as unknown as ReturnType<typeof buildProviderAdl>;
};

describe('Agent registries on Solana: named registries (#1467)', () => {
  it('knows 8004-solana and Metaplex, in that order, and names 8004-solana when none is given', () => {
    assert.deepEqual([...SOLANA_AGENT_REGISTRY_NAMES], ['8004-solana', 'metaplex']);
    assert.equal(agentRegistryId('solana-devnet'), agentRegistryId('solana-devnet', '8004-solana'));
    assert.equal(agentRegistryId('solana-devnet', 'metaplex'), `${DEVNET}:${MPLX_PROGRAM}`);
    assert.equal(agentRegistryId('solana-mainnet-beta', 'metaplex'), `solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp:${MPLX_PROGRAM}`);
    assert.equal(SOLANA_AGENT_REGISTRIES['8004-solana'].programs['solana-mainnet-beta'], SOLANA_AGENT_REGISTRY['solana-mainnet-beta'].program);
  });
  it('reads a registry id back to its name, and no name for an id it does not know', () => {
    assert.equal(agentRegistryName(agentRegistryId('solana-mainnet-beta', 'metaplex')), 'metaplex');
    assert.equal(agentRegistryName(agentRegistryId('solana-devnet')), '8004-solana');
    assert.equal(agentRegistryName(`${DEVNET}:${OTHER}`), undefined);
    assert.equal(agentRegistryName('eip155:1:0x742'), undefined);
  });
  it('refuses a registry name it does not know', () => {
    assert.throws(() => agentRegistryId('solana-devnet', 'sati' as never), /unknown agent registry/);
    assert.throws(() => withAdlAgentRegistration(buildProviderAdl(input), 'solana-devnet', ASSET, 'toString' as never), /unknown agent registry/);
  });
});

describe('RAP-REGFILE-S1: an ADL that names an asset in two registries gives one file with both', () => {
  // Named Metaplex first on purpose: the file's order does not depend on the order of registering.
  const doc = withAdlAgentRegistration(withAdlAgentRegistration(buildProviderAdl(input), 'solana-devnet', MPLX_ASSET, 'metaplex'), 'solana-devnet', ASSET);
  it('holds both registrations, 8004-solana first', () => {
    const result = buildAgentRegistrationFile(doc, options);
    assert.ok(result.ok, JSON.stringify(result));
    assert.equal(result.file.type, AGENT_REGISTRATION_TYPE);
    assert.deepEqual(result.file.registrations, [
      { agentId: ASSET, agentRegistry: `${DEVNET}:8oo4J9tBB3Hna1jRQ3rWvJjojqM5DYTDJo5cejUuJy3C` },
      { agentId: MPLX_ASSET, agentRegistry: `${DEVNET}:${MPLX_PROGRAM}` },
    ]);
    for (const r of result.file.registrations!) assert.match(r.agentRegistry, /^solana:[1-9A-HJ-NP-Za-km-z]{32}:[1-9A-HJ-NP-Za-km-z]{32,44}$/);
  });
  it('is byte-identical on a second run, and whichever registry was named first', () => {
    const first = buildAgentRegistrationFile(doc, options);
    const second = buildAgentRegistrationFile(doc, options);
    const otherOrder = buildAgentRegistrationFile(withAdlAgentRegistration(withAdlAgentRegistration(buildProviderAdl(input), 'solana-devnet', ASSET), 'solana-devnet', MPLX_ASSET, 'metaplex'), options);
    assert.ok(first.ok && second.ok && otherOrder.ok);
    assert.equal(JSON.stringify(first.file), JSON.stringify(second.file));
    assert.equal(JSON.stringify(first.file), JSON.stringify(otherOrder.file));
  });
  it('keeps the same asset in both registries as two entries, and never doubles one', () => {
    const same = withAdlAgentRegistration(withAdlAgentRegistration(withAdlAgentRegistration(buildProviderAdl(input), 'solana-devnet', ASSET), 'solana-devnet', ASSET, 'metaplex'), 'solana-devnet', ASSET, 'metaplex');
    assert.deepEqual(adlAgentRegistrations(same).map((r) => agentRegistryName(r.agentRegistry)), ['8004-solana', 'metaplex']);
  });
  it('puts an entry on a registry it does not know last and keeps it as written', () => {
    const unknown = { agentId: OTHER, agentRegistry: `${DEVNET}:${OTHER}` };
    const sorted = sortAgentRegistrations([unknown, { agentId: MPLX_ASSET, agentRegistry: agentRegistryId('solana-devnet', 'metaplex') }, { agentId: ASSET, agentRegistry: agentRegistryId('solana-devnet') }]);
    assert.deepEqual(sorted.map((r) => r.agentId), [ASSET, MPLX_ASSET, OTHER]);
    assert.deepEqual(sorted[2], unknown);
  });
});

describe('RAP-REGFILE-S2: the link is reported registry by registry', () => {
  const doc = withAdlAgentRegistration(withAdlAgentRegistration(buildProviderAdl(input), 'solana-devnet', ASSET), 'solana-devnet', MPLX_ASSET, 'metaplex');
  it('reports the registry whose agent wallet is not payTo as not linked, names the side, and still reports the other as linked', () => {
    const report = checkAgentRegistryLinks(doc, [
      { asset: ASSET, network: 'solana-devnet', agentWallet: PAY_TO },
      { asset: MPLX_ASSET, network: 'solana-devnet', registry: 'metaplex', identity: true, owner: OTHER, updateAuthority: OTHER },
    ]);
    assert.deepEqual(report.map((r) => [r.registry, r.asset, r.linked]), [['8004-solana', ASSET, true], ['metaplex', MPLX_ASSET, false]]);
    assert.deepEqual(report[0].problems, []);
    assert.equal(report[1].problems.length, 2);
    assert.match(report[1].problems[0], /^registry side: .* owner .* not the ADL payTo/);
  });
  it('links both when both sides hold', () => {
    const report = checkAgentRegistryLinks(doc, [
      { asset: MPLX_ASSET, network: 'solana-devnet', registry: 'metaplex', identity: true, owner: PAY_TO, updateAuthority: PAY_TO },
      { asset: ASSET, network: 'solana-devnet', agentWallet: PAY_TO },
    ]);
    assert.deepEqual(report.map((r) => r.linked), [true, true]);
    assert.deepEqual(report.map((r) => r.registry), ['8004-solana', 'metaplex']);
  });
  it('does not link an asset on a registry the ADL names it on only for the other registry', () => {
    const link = checkAgentRegistryLink(doc, { asset: ASSET, network: 'solana-devnet', registry: 'metaplex', identity: true, owner: PAY_TO, updateAuthority: PAY_TO });
    assert.equal(link.linked, false);
    assert.match(link.problems[0], /^ADL side: .*1DREGFgysWYxLnRnKQnwrxnJQeSMk2HmGaC6whw2B2p/);
  });
  it('reports an entry nobody read the registry for as not linked', () => {
    const report = checkAgentRegistryLinks(doc, [{ asset: ASSET, network: 'solana-devnet', agentWallet: PAY_TO }]);
    assert.deepEqual(report.map((r) => r.linked), [true, false]);
    assert.match(report[1].problems[0], /^registry side: no record was read/);
  });
  it('reports a look-alike record the ADL does not name as not linked, on the ADL side', () => {
    const report = checkAgentRegistryLinks(doc, [{ asset: OTHER, network: 'solana-devnet', registry: 'metaplex', identity: true, owner: PAY_TO, updateAuthority: PAY_TO }]);
    const lookAlike = report.find((r) => r.asset === OTHER)!;
    assert.equal(lookAlike.linked, false);
    assert.match(lookAlike.problems[0], /^ADL side/);
    assert.equal(report.length, 3);
  });
  it('gives no lines for an ADL with no registration and no record', () => {
    assert.deepEqual(checkAgentRegistryLinks(buildProviderAdl(input), []), []);
  });
});

describe('RAP-REGFILE-S3: A2A and MCP entries only when the ADL names them', () => {
  const names = (doc: ReturnType<typeof buildProviderAdl>) => {
    const result = buildAgentRegistrationFile(doc, options);
    assert.ok(result.ok, JSON.stringify(result));
    return result.file.services;
  };
  it('has no A2A or MCP entry for an ADL that names neither', () => {
    const doc = buildProviderAdl(input);
    assert.equal(adlA2aAgentCard(doc), undefined);
    assert.equal(adlMcpEndpoint(doc), undefined);
    assert.deepEqual(names(doc).map((s) => s.name), ['web', 'RAP-ADL', 'RAP-provider', 'agentWallet']);
  });
  it('adds them after the RAP entries when the ADL names them', () => {
    const doc = withIdentity(buildProviderAdl(input), {
      a2a: { agentCard: 'https://devnet-providers.agent-protocol.reddi.tech/humaniser/.well-known/agent-card.json', version: '0.3.0' },
      mcp: { endpoint: 'https://devnet-providers.agent-protocol.reddi.tech/humaniser/mcp' },
    });
    assert.deepEqual(names(doc).slice(4), [
      { name: 'A2A', endpoint: 'https://devnet-providers.agent-protocol.reddi.tech/humaniser/.well-known/agent-card.json', version: '0.3.0' },
      { name: 'MCP', endpoint: 'https://devnet-providers.agent-protocol.reddi.tech/humaniser/mcp' },
    ]);
  });
  it('leaves out an entry that is not an https URL or not an object, and invents no version', () => {
    for (const a2a of ['https://example.com/card.json', { agentCard: 'http://example.com/card.json' }, { agentCard: 42 }, { endpoint: 'https://example.com/card.json' }, null, []]) {
      assert.equal(adlA2aAgentCard(withIdentity(buildProviderAdl(input), { a2a })), undefined, JSON.stringify(a2a));
    }
    assert.deepEqual(adlMcpEndpoint(withIdentity(buildProviderAdl(input), { mcp: { endpoint: 'https://example.com/mcp', version: '  ' } })), { endpoint: 'https://example.com/mcp' });
  });
});

describe('RAP-REGFILE-S4: an ADL with one registration gives the file v1.0.3 gave', () => {
  // The exact bytes the 0.5.0 mapper (shipped in v1.0.3) made for this ADL.
  const V1_0_3 = `{"type":"https://eips.ethereum.org/EIPS/eip-8004#registration-v1","name":"RAP Humaniser","description":"Rewrites text so it reads like a person wrote it.","services":[{"name":"web","endpoint":"https://devnet.agent-protocol.reddi.tech/agents/${PAY_TO}"},{"name":"RAP-ADL","endpoint":"https://devnet-providers.agent-protocol.reddi.tech/humaniser/.well-known/adl.yaml","version":"reddiagent.dev/v0.3"},{"name":"RAP-provider","endpoint":"https://devnet-providers.agent-protocol.reddi.tech/humaniser"},{"name":"agentWallet","endpoint":"solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1:${PAY_TO}"}],"x402Support":true,"active":true,"registrations":[{"agentId":"${ASSET}","agentRegistry":"solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1:8oo4J9tBB3Hna1jRQ3rWvJjojqM5DYTDJo5cejUuJy3C"}],"supportedTrust":["reputation","crypto-economic"]}`;
  it('is byte-identical', () => {
    const result = buildAgentRegistrationFile(withAdlAgentRegistration(buildProviderAdl(input), 'solana-devnet', ASSET), options);
    assert.ok(result.ok);
    assert.equal(JSON.stringify(result.file), V1_0_3);
  });
  it('writes the same ADL entry as before for the default registry', () => {
    assert.deepEqual(adlAgentRegistrations(withAdlAgentRegistration(buildProviderAdl(input), 'solana-devnet', ASSET)), [{ agentId: ASSET, agentRegistry: 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1:8oo4J9tBB3Hna1jRQ3rWvJjojqM5DYTDJo5cejUuJy3C' }]);
  });
});

describe('RAP-MPLX-LINK: the Metaplex link belongs to payTo (#1468)', () => {
  const doc = withAdlAgentRegistration(buildProviderAdl(input), 'solana-devnet', MPLX_ASSET, 'metaplex');
  const record = { asset: MPLX_ASSET, network: 'solana-devnet' as const, registry: 'metaplex' as const, identity: true, owner: PAY_TO, updateAuthority: PAY_TO };
  it('links when the identity exists and payTo owns and controls the asset', () => {
    assert.deepEqual(checkAgentRegistryLink(doc, record), { linked: true, problems: [] });
  });
  it('does not link without the identity account', () => {
    const link = checkAgentRegistryLink(doc, { ...record, identity: false });
    assert.deepEqual(link.problems, [`registry side: ${MPLX_ASSET} has no Metaplex agent identity`]);
  });
  it('does not link when someone else owns the asset, or someone else can change it', () => {
    assert.match(checkAgentRegistryLink(doc, { ...record, owner: OTHER }).problems.join(), /owner .* not the ADL payTo/);
    assert.match(checkAgentRegistryLink(doc, { ...record, updateAuthority: OTHER }).problems.join(), /update authority .* not the ADL payTo/);
    assert.match(checkAgentRegistryLink(doc, { ...record, updateAuthority: null }).problems.join(), /has no update authority/);
  });
  it('ignores an agent wallet on Metaplex: it is not part of that registry', () => {
    assert.equal(checkAgentRegistryLink(doc, { ...record, agentWallet: OTHER }).linked, true);
  });
  it('keeps 8004-solana on the agent wallet', () => {
    const d = withAdlAgentRegistration(buildProviderAdl(input), 'solana-devnet', ASSET);
    assert.equal(checkAgentRegistryLink(d, { asset: ASSET, network: 'solana-devnet', owner: PAY_TO, updateAuthority: PAY_TO, identity: true }).linked, false);
  });
});
