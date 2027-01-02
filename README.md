# @tetherto/wdk-wallet-solana-gasless

[![npm version](https://img.shields.io/npm/v/%40tetherto%2Fwdk-wallet-solana-gasless?style=flat-square)](https://www.npmjs.com/package/@tetherto/wdk-wallet-solana-gasless)
[![npm downloads](https://img.shields.io/npm/dw/%40tetherto%2Fwdk-wallet-solana-gasless?style=flat-square)](https://www.npmjs.com/package/@tetherto/wdk-wallet-solana-gasless)
[![license](https://img.shields.io/npm/l/%40tetherto%2Fwdk-wallet-solana-gasless?style=flat-square)](https://github.com/tetherto/wdk-wallet-solana-gasless/blob/main/LICENSE)

**Note**: This package is currently in beta. Please test thoroughly in development environments before using in production.

A [Solana wallet module](https://docs.wdk.tether.io/sdk/wallet-modules/wallet-solana-gasless/) for gasless operations in WDK (Wallet Development Kit) by Tether. This package provides a clean API for creating, managing, and interacting with Solana accounts using BIP-39 seed phrases and Solana-specific derivation paths, with paymaster support for sponsored transaction fees.

## About WDK

This module is part of the [**WDK (Wallet Development Kit)**](https://docs.wdk.tether.io/) project, which empowers developers to build secure, non-custodial wallets with unified blockchain access, stateless architecture, and complete user control.

For detailed documentation about the complete WDK ecosystem, visit [docs.wdk.tether.io](https://docs.wdk.tether.io).

## Installation

```bash
npm install @tetherto/wdk-wallet-solana-gasless
```

## Quick Start

```javascript
import { WalletAccountSolanaGasless } from '@tetherto/wdk-wallet-solana-gasless'

const seedPhrase = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'

const account = new WalletAccountSolanaGasless(seedPhrase, "0'/0'", {
  provider: 'https://api.devnet.solana.com',
  commitment: 'confirmed',
  paymasterUrl: 'https://your-kora-paymaster.example',
  paymasterAddress: 'Paymaster111111111111111111111111111111111',
  paymasterToken: {
    address: 'TokenMint111111111111111111111111111111111'
  },
  transferMaxFee: 1000000n
})

const address = await account.getAddress()
console.log('Address:', address)

account.dispose()
```

## Key Capabilities

- **Gasless Solana Transactions**: Send sponsored transactions through a Kora-compatible paymaster
- **SLIP-0010 Derivation Paths**: Standard Solana derivation support (`m/44'/501'`)
- **SPL Token Support**: Query balances, quote fees, and transfer SPL tokens
- **Native SOL Messages**: Build, quote, sign, and send native SOL transfer messages
- **Paymaster Fee Quotes**: Estimate gasless fees in the configured paymaster token
- **Per-Operation Paymaster Overrides**: Quote, transfer, or send with an alternate paymaster token or max fee
- **Message Signing**: Sign messages and verify signatures with Solana accounts
- **Read-Only Accounts**: Monitor any Solana address without a private key
- **Pluggable Signers**: Sign with a seed, a private key, or any custom `ISignerSolana`
- **Secure Memory Disposal**: Clear private keys from memory when done

## Configuration

```javascript
const config = {
  provider: 'https://api.mainnet-beta.solana.com',
  // rpcUrl is also supported as a deprecated alias for provider.
  commitment: 'confirmed',
  retries: 3,
  paymasterUrl: 'https://your-kora-paymaster.example',
  // Solana program address used as the transaction fee payer.
  paymasterAddress: 'Paymaster111111111111111111111111111111111',
  paymasterToken: {
    address: 'TokenMint111111111111111111111111111111111'
  },
  transferMaxFee: 1000000n,
  // Optional: pad the paymaster fee payment by 0.5% (basis points, 0 to 10000, default: 0).
  paymentBufferBps: 50
}
```

`provider` and `paymasterUrl` may also be arrays. When arrays are provided, the wallet uses failover behavior and retries requests against the configured providers.

`signTransaction` does not support Kora paymasters with Lighthouse assertions enabled (`[kora.lighthouse]`). They add an instruction to the transaction before signing it, which invalidates the wallet's signature, so `signTransaction` throws an `AssertionError`. `sendTransaction` and `transfer` are not affected.

### Waiting for Confirmation

`sendTransaction` and `transfer` return the transaction's hash as soon as it has been sent, before it is confirmed. To find out whether it succeeded, call `waitForTransaction(hash)`, or `waitForTransaction(hash, { target: 'final' })` to wait for finality, and check `success`. This needs a `provider`.

- If `waitForTransaction` throws a `TimeoutError` or a network error, the transaction may still succeed. It can land until its blockhash expires (150 blocks), so look the hash up again after a couple of minutes before sending another one. A transaction that uses a durable nonce does not expire this way.
- If `sendTransaction` or `transfer` throws a network or Kora error, the transaction may still have been sent, and there is no hash to look up. Wait a couple of minutes here too, then check the account's balance or history before sending another one.
- Wait for a transaction to be confirmed before sending an identical one. Two identical ones sent within a few seconds can be the same transaction: both calls return the same hash, and only one payment is made.
- Returning before confirmation needs Kora 2.2.0-beta.8 or later. Older servers still wait for confirmation, and throw without a hash if that fails.

### Fee Payment Buffer

Kora quotes the fee with one oracle price and checks the payment against a fresh price when it signs the transaction, with no tolerance. If the price moves against the user in between, the transaction is rejected with `Insufficient token payment`. Set `paymentBufferBps` to pay a margin on top of the quote, so the payment still covers the fee at signing time:

- The payment is `ceil(quote * (10000 + paymentBufferBps) / 10000)`.
- It is capped by the operation's max fee (`transferMaxFee` for `transfer`, `transactionMaxFee` for `sendTransaction` and `signTransaction`). A quote that already exceeds the max fee still throws `MaximumFeeExceededError`. With no max fee set, the payment is not capped.
- `quoteTransfer` and `quoteSendTransaction` return the padded amount, so the quote matches what is paid.
- Kora keeps the whole payment, so the buffer is paid on every operation. The default is `0` (no buffer); 50 to 100 bps is a reasonable starting point.

The option can also be set per call, alongside `paymasterToken`, `transferMaxFee` and `transactionMaxFee`.

## Examples

### Create an Account

```javascript
import { WalletAccountSolanaGasless } from '@tetherto/wdk-wallet-solana-gasless'

const account = new WalletAccountSolanaGasless(seedPhrase, "0'/0'", config)

console.log(await account.getAddress())
```

### Use a Signer

Accounts sign through an `ISignerSolana`. The signers are re-exported from `@tetherto/wdk-wallet-solana-gasless/signers`, so you don't need to depend on `@tetherto/wdk-wallet-solana` directly.

```javascript
import WalletManagerSolanaGasless, { WalletAccountSolanaGasless } from '@tetherto/wdk-wallet-solana-gasless'
import { PrivateKeySignerSolana, SeedSignerSolana } from '@tetherto/wdk-wallet-solana-gasless/signers'

// An account from a private key. The account owns the key and wipes it on dispose().
const account = WalletAccountSolanaGasless.fromPrivateKey(privateKey, config)

// A manager with a derivable default signer, plus a named non-derivable signer.
const signer = new SeedSignerSolana(seedPhrase)
const wallet = new WalletManagerSolanaGasless(signer, config)

wallet.addSigner('treasury', new PrivateKeySignerSolana(privateKey))

const derived = await wallet.getAccount(0)
const treasury = await wallet.getAccount('treasury')
```

A signer you pass in is never disposed by the account or the manager; dispose it yourself when you are done. Accounts derived by the manager, and accounts created from a seed or with `fromPrivateKey`, own their signer and wipe it on `dispose()`.

### Read-Only Account

```javascript
import { WalletAccountReadOnlySolanaGasless } from '@tetherto/wdk-wallet-solana-gasless'

const readOnlyAccount = new WalletAccountReadOnlySolanaGasless('SolanaAddress...', {
  provider: 'https://api.devnet.solana.com',
  paymasterUrl: 'https://your-kora-paymaster.example',
  paymasterAddress: 'Paymaster111111111111111111111111111111111',
  paymasterToken: {
    address: 'TokenMint111111111111111111111111111111111'
  }
})

const balance = await readOnlyAccount.getBalance()
console.log('SOL balance:', balance)
```

### Check Token Balances

```javascript
const tokenBalance = await account.getTokenBalance('TokenMint111111111111111111111111111111111')
console.log('Token balance:', tokenBalance)

const balances = await account.getTokenBalances([
  'TokenMint111111111111111111111111111111111',
  'OtherMint1111111111111111111111111111111111'
])
console.log('Token balances:', balances)

const paymasterTokenBalance = await account.getPaymasterTokenBalance()
console.log('Paymaster token balance:', paymasterTokenBalance)
```

### Quote a Gasless Transfer

```javascript
const quote = await account.quoteTransfer({
  token: 'TokenMint111111111111111111111111111111111',
  recipient: 'Recipient1111111111111111111111111111111',
  amount: 1000000n
})

console.log('Paymaster fee:', quote.fee)
```

### Override Paymaster Options

```javascript
const override = {
  paymasterToken: {
    address: 'AlternateFeeMint11111111111111111111111111'
  },
  transferMaxFee: 500000n,
  paymentBufferBps: 100
}

const quote = await account.quoteTransfer({
  token: 'TokenMint111111111111111111111111111111111',
  recipient: 'Recipient1111111111111111111111111111111',
  amount: 1000000n
}, override)

const result = await account.transfer({
  token: 'TokenMint111111111111111111111111111111111',
  recipient: 'Recipient1111111111111111111111111111111',
  amount: 1000000n
}, override)

console.log('Quoted fee:', quote.fee)
console.log('Transaction hash:', result.hash)
```

### Transfer SPL Tokens

```javascript
const result = await account.transfer({
  token: 'TokenMint111111111111111111111111111111111',
  recipient: 'Recipient1111111111111111111111111111111',
  amount: 1000000n
})

console.log('Transaction hash:', result.hash)
console.log('Paymaster fee:', result.fee)
```

### Send a Transaction

```javascript
const result = await account.sendTransaction({
  to: 'Recipient1111111111111111111111111111111',
  value: 10000n
}, {
  paymasterToken: {
    address: 'AlternateFeeMint11111111111111111111111111'
  }
})

console.log('Transaction hash:', result.hash)
console.log('Paymaster fee:', result.fee)
```

### Sign and Verify Messages

```javascript
const message = 'Hello, Solana!'
const signature = await account.sign(message)

const isValid = await account.verify(message, signature)
console.log('Signature valid:', isValid)
```

### Memory Management

```javascript
account.dispose()
```

## Compatibility

- **Solana Mainnet Beta**
- **Solana Testnet**
- **Solana Devnet**
- **Standard Solana RPC Providers** that support account, balance, and blockhash queries
- **Kora-Compatible Paymasters** for payment instruction and sponsored send requests

## Support

For support, please [open an issue](https://github.com/tetherto/wdk-wallet-solana-gasless/issues) on GitHub or reach out via [email](mailto:wallet-info@tether.io).

## Contributing

Contributions are welcome! Please feel free to submit a Pull Request.

## License

This project is licensed under the Apache License 2.0 - see the [LICENSE](LICENSE) file for details.
