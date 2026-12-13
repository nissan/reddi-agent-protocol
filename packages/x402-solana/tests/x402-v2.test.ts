import { createHash } from 'node:crypto';
import { Keypair, PublicKey, Transaction } from '@solana/web3.js';
import { TOKEN_PROGRAM_ID } from '@solana/spl-token';
import {
  caip2ForNetwork,
  decodePaymentRequired,
  decodePaymentResponse,
  encodePaymentRequired,
  encodePaymentResponse,
  ESCROW_DEVNET_MINTS,
  ESCROW_MAINNET_MINTS,
  MEMO_PROGRAM_ID,
  networkForCaip2,
  RAP_ESCROW_PROGRAM_ID,
  RAP_ESCROW_SCHEME,
  rapEscrowRequirements,
  rapEscrowScheme,
  RapEscrowOfferRefused,
  readRapEscrowPayment,
  SESSION_DELEGATION_HEADER,
  SESSION_SIGNATURE_HEADER,
  sessionDelegationMemo,
  SOLANA_GENESIS_HASHES,
  solanaCaip2,
  tokenEscrowAddresses,
  TOKEN_ESCROW_DISCRIMINATORS,
  verifyPaidCallRequest,
  verifyPaidCallRequestWithTransactions,
  X402_V2_MAX_HEADER_CHARS,
  type MeteredOffer,
  type RapEscrowSchemeSigner,
  type X402V2Requirements,
} from '../src';
import { ed25519Sign } from '../src/ed25519';

const DEVNET = SOLANA_GENESIS_HASHES['solana-devnet'];
const MAINNET = SOLANA_GENESIS_HASHES['solana-mainnet-beta'];
const DEVNET_CAIP2 = 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1';
const MAINNET_CAIP2 = 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp';
const DEVNET_USDC = ESCROW_DEVNET_MINTS[0]!.mint;
const provider = Keypair.generate().publicKey;
const BODY = JSON.stringify({ messages: [{ role: 'user', content: 'hi' }], max_tokens: 50 });
const HASH = createHash('sha256').update(BODY).digest('hex');
const NOW = 1_800_000_000_000;

const offer: MeteredOffer = {
  settlement: 'metered-escrow',
  network: 'solana-devnet',
  currency: 'USDC',
  inputPerMillion: '1',
  outputPerMillion: '2',
  maxOutputTokens: 1000,
  estimate: { inputTokens: 10, outputTokens: 50 },
  estimatedCost: '0.00011',
  suggestedMaxCharge: '0.0005',
  suggestedMaxChargeBaseUnits: '500',
  estimatedFee: '0.000002',
  minimumLockBaseUnits: '120',
  escrowProgramId: RAP_ESCROW_PROGRAM_ID.toBase58(),
  mint: DEVNET_USDC.toBase58(),
  payTo: provider.toBase58(),
  nonce: 'chosen by the buyer',
};
const requirements = (over: Partial<X402V2Requirements> = {}, extra: Record<string, unknown> = {}): X402V2Requirements => {
  const base = rapEscrowRequirements({ offer, network: DEVNET_CAIP2, requestHash: HASH });
  return { ...base, ...over, extra: { ...base.extra, ...extra } };
};

describe('CAIP-2 ids', () => {
  it('are the ids the x402 version 2 specification names for Solana', () => {
    expect(caip2ForNetwork('solana-mainnet-beta')).toBe(MAINNET_CAIP2);
    expect(caip2ForNetwork('solana-devnet')).toBe(DEVNET_CAIP2);
    expect(solanaCaip2(DEVNET)).toBe(DEVNET_CAIP2);
    expect(networkForCaip2(MAINNET_CAIP2)).toBe('solana-mainnet-beta');
    expect(networkForCaip2('solana:11111111111111111111111111111111')).toBeUndefined();
    expect(() => solanaCaip2('not a hash')).toThrow();
  });
});

describe('the offer (RAP-X402V2-S1)', () => {
  it('names the scheme, network, mint, wallet and the maximum to lock', () => {
    expect(requirements()).toEqual({
      scheme: 'rap-escrow',
      network: DEVNET_CAIP2,
      asset: DEVNET_USDC.toBase58(),
      amount: '500',
      payTo: provider.toBase58(),
      maxTimeoutSeconds: 60,
      extra: { escrowProgramId: RAP_ESCROW_PROGRAM_ID.toBase58(), minimumLock: '120', requestHash: HASH, currency: 'USDC', inputPerMillion: '1', outputPerMillion: '2', maxOutputTokens: 1000 },
    });
    expect(RAP_ESCROW_SCHEME).toBe('rap-escrow');
    expect(() => rapEscrowRequirements({ offer, network: DEVNET_CAIP2, requestHash: 'abc' })).toThrow();
  });

  it('round-trips through the PAYMENT-REQUIRED header and stays small', () => {
    const header = encodePaymentRequired({ resource: { url: 'https://provider.example/v1/chat/completions' }, accepts: [requirements()], error: 'insufficient_lock' });
    expect(header.length).toBeLessThan(1024);
    expect(decodePaymentRequired(header)).toEqual({ x402Version: 2, error: 'insufficient_lock', resource: { url: 'https://provider.example/v1/chat/completions' }, accepts: [requirements()] });
    expect(decodePaymentRequired('!!')).toBeUndefined();
    expect(decodePaymentRequired(Buffer.from(JSON.stringify({ x402Version: 1, accepts: [] })).toString('base64'))).toBeUndefined();
  });

  it('round-trips the PAYMENT-RESPONSE header', () => {
    const response = { success: true, transaction: '5'.repeat(88), network: DEVNET_CAIP2, payer: provider.toBase58(), amount: '113' };
    expect(decodePaymentResponse(encodePaymentResponse(response))).toEqual(response);
    expect(decodePaymentResponse(Buffer.from('{"success":"yes"}').toString('base64'))).toBeUndefined();
  });
});

describe('reading a payment (RAP-X402V2-S3)', () => {
  const offered = { network: DEVNET_CAIP2, asset: DEVNET_USDC.toBase58(), payTo: provider.toBase58() };
  const payer = Keypair.generate().publicKey;
  const nonce = '00112233445566778899aabbccddeeff';
  const escrow = tokenEscrowAddresses({ programId: RAP_ESCROW_PROGRAM_ID, payer, nonce: Buffer.from(nonce, 'hex') }).escrow;
  const payload = { escrow: escrow.toBase58(), payer: payer.toBase58(), nonce, delegation: 'ZA==', signature: 'cw==' };
  const header = (over: Record<string, unknown> = {}) => Buffer.from(JSON.stringify({ x402Version: 2, accepted: requirements(), payload, ...over })).toString('base64');

  it('reads a well-formed payment', () => {
    const read = readRapEscrowPayment(header(), offered);
    if (!read.ok) throw new Error(read.message);
    expect(read.payment.escrow.equals(escrow)).toBe(true);
    expect(read.payment.payer.equals(payer)).toBe(true);
    expect(Buffer.from(read.payment.nonce).toString('hex')).toBe(nonce);
    expect(read.payload).toEqual(payload);
  });

  it.each([
    ['unsupported_x402_version', header({ x402Version: 1 })],
    ['unsupported_scheme', header({ accepted: requirements({ scheme: 'exact' }) })],
    ['network_mismatch', header({ accepted: requirements({ network: MAINNET_CAIP2 }) })],
    ['asset_mismatch', header({ accepted: requirements({ asset: ESCROW_MAINNET_MINTS[0]!.mint.toBase58() }) })],
    ['pay_to_mismatch', header({ accepted: requirements({ payTo: payer.toBase58() }) })],
    ['payment_malformed', header({ payload: { ...payload, nonce: 'XYZ' } })],
    ['payment_malformed', header({ payload: { ...payload, escrow: 'not-an-address' } })],
    ['payment_malformed', header({ payload: { ...payload, signature: '' } })],
    ['payment_malformed', header({ payload: null })],
    ['payment_malformed', 'not base64 json'],
    ['payment_malformed', Buffer.from('[]').toString('base64')],
    ['payment_malformed', 'A'.repeat(X402_V2_MAX_HEADER_CHARS + 1)],
  ])('refuses %s', (reason, value) => {
    const read = readRapEscrowPayment(value, offered);
    expect(read.ok).toBe(false);
    if (!read.ok) expect(read.reason).toBe(reason);
  });

  it('does not take the amount from the payment', () => {
    const read = readRapEscrowPayment(header({ accepted: requirements({ amount: '1' }) }), offered);
    expect(read.ok).toBe(true);
  });
});

describe('the buyer scheme (RAP-X402V2-S2)', () => {
  function chain(genesisHash = DEVNET) {
    const sent: Transaction[] = [];
    const accounts = new Map<string, { owner: PublicKey }>();
    const connection = {
      getGenesisHash: async () => genesisHash,
      getAccountInfo: async (address: PublicKey) => accounts.get(address.toBase58()) ?? null,
      getLatestBlockhash: async () => ({ blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 100 }),
      sendRawTransaction: async (raw: Buffer | Uint8Array) => {
        const tx = Transaction.from(raw);
        sent.push(tx);
        // The lock creates the escrow account: the first account of the lock instruction.
        accounts.set(tx.instructions[0]!.keys[0]!.pubkey.toBase58(), { owner: RAP_ESCROW_PROGRAM_ID });
        return '4'.repeat(88);
      },
      confirmTransaction: async () => ({ value: { err: null } }),
    };
    return { connection, sent, accounts };
  }
  function wallet(messages = true): RapEscrowSchemeSigner & { keypair: Keypair; signedTransactions: number } {
    const keypair = Keypair.generate();
    const w = {
      keypair,
      signedTransactions: 0,
      publicKey: keypair.publicKey,
      signTransaction: async (tx: Transaction) => {
        w.signedTransactions += 1;
        tx.partialSign(keypair);
        return tx;
      },
      ...(messages ? { signMessage: (message: Uint8Array) => ed25519Sign(keypair, message) } : {}),
    };
    return w;
  }
  const headersOf = (payload: Record<string, unknown>) => {
    const map: Record<string, string> = { [SESSION_DELEGATION_HEADER]: String(payload.delegation), [SESSION_SIGNATURE_HEADER]: String(payload.signature) };
    return { get: (name: string) => map[name.toLowerCase()] ?? null };
  };

  it('locks the offered amount for the provider and signs the request the offer names', async () => {
    const { connection, sent } = chain();
    const signer = wallet();
    const scheme = rapEscrowScheme({ connection, signer, maxLockBaseUnits: 1_000n, now: () => NOW });
    const result = await scheme.createPaymentPayload(2, requirements());
    expect(result.x402Version).toBe(2);
    expect(sent).toHaveLength(1);
    const lock = sent[0]!.instructions[0]!;
    expect(sent[0]!.instructions).toHaveLength(1);
    expect(lock.programId.equals(RAP_ESCROW_PROGRAM_ID)).toBe(true);
    expect([...lock.data.subarray(0, 8)]).toEqual([...TOKEN_ESCROW_DISCRIMINATORS['global:lock_metered_token_escrow']!]);
    expect(lock.data.readBigUInt64LE(8)).toBe(500n);
    expect(lock.keys[3]!.pubkey.equals(provider)).toBe(true);
    expect(lock.keys[4]!.pubkey.equals(DEVNET_USDC)).toBe(true);
    expect(lock.keys[7]!.pubkey.equals(TOKEN_PROGRAM_ID)).toBe(true);

    const payload = result.payload as { escrow: string; payer: string; nonce: string };
    expect(payload.payer).toBe(signer.publicKey.toBase58());
    expect(tokenEscrowAddresses({ programId: RAP_ESCROW_PROGRAM_ID, payer: signer.publicKey, nonce: Buffer.from(payload.nonce, 'hex') }).escrow.toBase58()).toBe(payload.escrow);
    expect(lock.keys[0]!.pubkey.toBase58()).toBe(payload.escrow);

    // The provider's unchanged check, against the body the offer hashed.
    const check = (body: string) => verifyPaidCallRequest({ headers: headersOf(result.payload), genesisHash: DEVNET, escrow: new PublicKey(payload.escrow), payer: signer.publicKey, provider, body, nowMs: NOW });
    expect(check(BODY).ok).toBe(true);
    expect(check(`${BODY} `).ok).toBe(false);
    expect(scheme.locks()).toHaveLength(1);
    expect(scheme.locks()[0]!.amount).toBe(500n);
  });

  it('presents the same lock for the same call, and locks again once that escrow is gone', async () => {
    const { connection, sent, accounts } = chain();
    const scheme = rapEscrowScheme({ connection, signer: wallet(), maxLockBaseUnits: 1_000n, now: () => NOW });
    const first = await scheme.createPaymentPayload(2, requirements());
    const second = await scheme.createPaymentPayload(2, requirements());
    expect(second.payload).toEqual(first.payload);
    expect(sent).toHaveLength(1);
    const other = await scheme.createPaymentPayload(2, requirements({}, { requestHash: 'a'.repeat(64) }));
    expect(other.payload.escrow).not.toBe(first.payload.escrow);
    expect(sent).toHaveLength(2);
    accounts.delete(String(first.payload.escrow));
    const third = await scheme.createPaymentPayload(2, requirements());
    expect(third.payload.escrow).not.toBe(first.payload.escrow);
    expect(sent).toHaveLength(3);
  });

  it('locks again when the earlier delegation is about to run out', async () => {
    const { connection, sent } = chain();
    let now = NOW;
    const scheme = rapEscrowScheme({ connection, signer: wallet(), maxLockBaseUnits: 1_000n, now: () => now });
    await scheme.createPaymentPayload(2, requirements());
    now += 545_000;
    await scheme.createPaymentPayload(2, requirements());
    expect(sent).toHaveLength(2);
  });

  it.each([
    ['unsupported_x402_version', 1, requirements(), {}],
    ['unsupported_scheme', 2, requirements({ scheme: 'exact' }), {}],
    ['network_mismatch', 2, requirements({ network: MAINNET_CAIP2 }), {}],
    ['program_mismatch', 2, requirements({}, { escrowProgramId: Keypair.generate().publicKey.toBase58() }), {}],
    ['program_mismatch', 2, requirements({}, { escrowProgramId: undefined }), {}],
    ['program_mismatch', 2, requirements({}, { escrowProgramId: MEMO_PROGRAM_ID.toBase58() }), { localProgramId: MEMO_PROGRAM_ID }],
    ['asset_not_allowed', 2, requirements({ asset: Keypair.generate().publicKey.toBase58() }), {}],
    ['offer_malformed', 2, requirements({ asset: 'nope' }), {}],
    ['over_buyer_limit', 2, requirements({ amount: '1001' }), {}],
    ['offer_malformed', 2, requirements({ amount: '100' }), {}],
    ['offer_malformed', 2, requirements({ amount: '-5' }), {}],
    ['offer_malformed', 2, requirements({ amount: '0' }, { minimumLock: '0' }), {}],
    ['offer_malformed', 2, requirements({}, { minimumLock: undefined }), {}],
    ['offer_malformed', 2, requirements({}, { requestHash: 'ABC' }), {}],
  ])('refuses %s before anything is signed', async (reason, version, offered, extraOptions) => {
    const { connection, sent } = chain();
    const signer = wallet();
    const scheme = rapEscrowScheme({ connection, signer, maxLockBaseUnits: 1_000n, now: () => NOW, ...extraOptions });
    await expect(scheme.createPaymentPayload(version, offered)).rejects.toMatchObject({ name: 'RapEscrowOfferRefused', reason });
    expect(signer.signedTransactions).toBe(0);
    expect(sent).toHaveLength(0);
    expect(scheme.locks()).toHaveLength(0);
  });

  it('pays a mint the buyer added on devnet, and never an unknown mint on mainnet', async () => {
    const mint = Keypair.generate().publicKey;
    const dev = chain();
    dev.accounts.set(mint.toBase58(), { owner: TOKEN_PROGRAM_ID });
    const scheme = rapEscrowScheme({ connection: dev.connection, signer: wallet(), maxLockBaseUnits: 1_000n, extraMints: [mint], now: () => NOW });
    await scheme.createPaymentPayload(2, requirements({ asset: mint.toBase58() }));
    expect(dev.sent).toHaveLength(1);

    const notAMint = Keypair.generate().publicKey;
    const scheme2 = rapEscrowScheme({ connection: dev.connection, signer: wallet(), maxLockBaseUnits: 1_000n, extraMints: [notAMint], now: () => NOW });
    await expect(scheme2.createPaymentPayload(2, requirements({ asset: notAMint.toBase58() }))).rejects.toMatchObject({ reason: 'asset_not_allowed' });

    const main = chain(MAINNET);
    const scheme3 = rapEscrowScheme({ connection: main.connection, signer: wallet(), maxLockBaseUnits: 1_000n, extraMints: [mint], localProgramId: MEMO_PROGRAM_ID, now: () => NOW });
    await expect(scheme3.createPaymentPayload(2, requirements({ network: MAINNET_CAIP2, asset: mint.toBase58() }))).rejects.toMatchObject({ reason: 'asset_not_allowed' });
    // The pinned program holds on mainnet whatever localProgramId says.
    await expect(scheme3.createPaymentPayload(2, requirements({ network: MAINNET_CAIP2, asset: ESCROW_MAINNET_MINTS[0]!.mint.toBase58() }, { escrowProgramId: MEMO_PROGRAM_ID.toBase58() }))).rejects.toMatchObject({ reason: 'program_mismatch' });
    expect(main.sent).toHaveLength(0);
  });

  it('a wallet that signs transactions only pays a provider that takes the delegation in the lock memo', async () => {
    const { connection, sent } = chain();
    const signer = wallet(false);
    const scheme = rapEscrowScheme({ connection, signer, maxLockBaseUnits: 1_000n, now: () => NOW });
    await expect(scheme.createPaymentPayload(2, requirements())).rejects.toMatchObject({ reason: 'wallet_cannot_sign_messages' });
    expect(signer.signedTransactions).toBe(0);

    const result = await scheme.createPaymentPayload(2, requirements({}, { lockMemoDelegation: true }));
    const tx = sent[0]!;
    expect(tx.instructions).toHaveLength(2);
    const memo = tx.instructions[1]!;
    expect(memo.programId.equals(MEMO_PROGRAM_ID)).toBe(true);
    expect(memo.keys.map((k) => [k.pubkey.toBase58(), k.isSigner])).toEqual([[signer.publicKey.toBase58(), true]]);
    const payload = result.payload as { escrow: string; delegation: string };
    const named = JSON.parse(Buffer.from(payload.delegation, 'base64').toString('utf8')) as { sessionKey: string; expiresAt: number; lockSignature: string };
    expect(named.sessionKey).not.toBe(signer.publicKey.toBase58());
    expect(named.lockSignature).toBe('4'.repeat(88));
    const delegation = { genesisHash: DEVNET, escrow: payload.escrow, provider: provider.toBase58(), sessionKey: named.sessionKey, expiresAt: named.expiresAt };
    expect(memo.data.toString('utf8')).toBe(sessionDelegationMemo(delegation));
    const verified = await verifyPaidCallRequestWithTransactions({
      headers: headersOf(result.payload), genesisHash: DEVNET, escrow: new PublicKey(payload.escrow), payer: signer.publicKey, provider, body: BODY, nowMs: NOW,
      readTransaction: async () => ({ failed: false, signers: [signer.publicKey.toBase58()], accounts: [signer.publicKey.toBase58(), payload.escrow, MEMO_PROGRAM_ID.toBase58()], memos: [{ text: memo.data.toString('utf8'), accounts: [signer.publicKey.toBase58()] }] }),
    });
    expect(verified.ok).toBe(true);
  });

  it('reports a failed lock and makes no payment from it', async () => {
    const { connection } = chain();
    const failing = { ...connection, confirmTransaction: async () => ({ value: { err: { InstructionError: [0, 'Custom'] } } }) };
    const scheme = rapEscrowScheme({ connection: failing, signer: wallet(), maxLockBaseUnits: 1_000n, now: () => NOW });
    await expect(scheme.createPaymentPayload(2, requirements())).rejects.toThrow(/failed, so nothing was locked/);
    expect(scheme.locks()).toHaveLength(0);
  });

  it('names the dollar tokens the standard client may cap in dollars, and no other', () => {
    const scheme = rapEscrowScheme({ connection: chain().connection, signer: wallet(), maxLockBaseUnits: 1n });
    expect(scheme.findDefaultAsset(DEVNET_USDC.toBase58(), DEVNET_CAIP2)).toEqual({ asset: DEVNET_USDC.toBase58(), decimals: 6, symbol: 'USDC' });
    for (const symbol of ['USDC', 'PYUSD', 'USDG']) {
      const mint = ESCROW_MAINNET_MINTS.find((m) => m.symbol === symbol)!.mint.toBase58();
      expect(scheme.findDefaultAsset(mint, MAINNET_CAIP2)).toEqual({ asset: mint, decimals: 6, symbol });
      expect(scheme.findDefaultAsset(mint, DEVNET_CAIP2)).toBeUndefined();
    }
    expect(scheme.findDefaultAsset(ESCROW_MAINNET_MINTS.find((m) => m.symbol === 'AUDD')!.mint.toBase58(), MAINNET_CAIP2)).toBeUndefined();
    expect(scheme.findDefaultAsset(DEVNET_USDC.toBase58(), MAINNET_CAIP2)).toBeUndefined();
    expect(scheme.findDefaultAsset(DEVNET_USDC.toBase58(), 'solana:11111111111111111111111111111111')).toBeUndefined();
  });

  it('needs a positive limit', () => {
    expect(() => rapEscrowScheme({ connection: chain().connection, signer: wallet(), maxLockBaseUnits: 0n })).toThrow();
    expect(new RapEscrowOfferRefused('x', 'y').reason).toBe('x');
  });
});
