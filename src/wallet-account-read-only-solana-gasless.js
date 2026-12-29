// Copyright 2024 Tether Operations Limited
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

'use strict'

import { WalletAccountReadOnly, ValueError } from '@tetherto/wdk-wallet'

import { WalletAccountReadOnlySolana } from '@tetherto/wdk-wallet-solana'

import FailoverProvider from '@tetherto/wdk-failover-provider'

import { address } from '@solana/addresses'
import { appendTransactionMessageInstruction, appendTransactionMessageInstructions, createTransactionMessage, setTransactionMessageFeePayer, setTransactionMessageLifetimeUsingBlockhash } from '@solana/transaction-messages'
import { KoraClient } from '@solana/kora'
import { compileTransaction, getBase64EncodedWireTransaction } from '@solana/transactions'
import { findAssociatedTokenPda, getCreateAssociatedTokenIdempotentInstruction, getTransferInstruction, TOKEN_PROGRAM_ADDRESS } from '@solana-program/token'
import { AccountRole, blockhash, createNoopSigner, getU64Decoder, getU64Encoder, pipe } from '@solana/kit'
import { getTransferSolInstruction } from '@solana-program/system'

/** @typedef {import('@tetherto/wdk-wallet').TransactionResult} TransactionResult */
/** @typedef {import('@tetherto/wdk-wallet').TransactionReceipt} TransactionReceipt */
/** @typedef {import('@tetherto/wdk-wallet').WaitForTransactionOptions} WaitForTransactionOptions */

/** @typedef {import('@solana/transaction-messages').TransactionMessage} TransactionMessage */
/** @typedef {ReturnType<typeof import('@solana/rpc').createSolanaRpc>} SolanaRpc */
/** @typedef {ReturnType<import('@solana/rpc-api').SolanaRpcApi['getTransaction']>} SolanaTransactionReceipt */
/** @typedef {import('@solana/rpc-types').Commitment} Commitment */
/** @typedef {import('@solana/kora').KoraClientOptions} KoraClientOptions */
/** @typedef {import('@solana/kora').GetPaymentInstructionResponse} GetPaymentInstructionResponse */

/** @typedef {import('@tetherto/wdk-wallet-solana').SolanaTransaction} SolanaTransaction */
/** @typedef {import('@tetherto/wdk-wallet-solana').SolanaWalletConfig} SolanaWalletConfig */
/** @typedef {import('@tetherto/wdk-wallet-solana').TransferOptions} TransferOptions */
/** @typedef {import('@tetherto/wdk-wallet-solana').TransferResult} TransferResult */
/** @typedef {import('@tetherto/wdk-wallet-solana').SolanaTransactionDetails} SolanaTransactionDetails */

/**
 * @typedef {Object} PaymasterTokenConfig
 * @property {string} address - The address of the paymaster token.
 */

/**
 * @typedef {Object} SolanaGaslessWalletPaymasterConfig
 * @property {string | KoraClientOptions | KoraClient | (string | KoraClientOptions | KoraClient)[]} paymasterUrl - The paymaster RPC url, client options, an already-built kora client, or failover list. An already-built client (or failover wrapper) is reused as-is, so a manager can share a single instance across every account it creates.
 * @property {string} paymasterAddress - The address of the paymaster program.
 * @property {PaymasterTokenConfig} paymasterToken - The paymaster token configuration.
 * @property {number | bigint} [paymentBufferBps] - A buffer added to the paymaster fee payment, in basis points of the quoted fee (an integer from 0 to 10000, default: 0). The padded payment is capped by the operation's max fee option, if set. Kora keeps the whole payment, so the buffer is paid on every operation.
 */

/** @typedef {Partial<Pick<SolanaGaslessWalletPaymasterConfig, "paymasterToken" | "paymentBufferBps"> & Pick<SolanaWalletConfig, "transferMaxFee" | "transactionMaxFee">>} SolanaGaslessWalletPaymasterConfigOverrides */

/** @typedef {SolanaWalletConfig & SolanaGaslessWalletPaymasterConfig} SolanaGaslessWalletConfig */

const MAX_U64 = 0xffffffffffffffffn

const BPS_DENOMINATOR = 10_000n

const MAX_PAYMENT_BUFFER_BPS = 10_000n

const PAYMENT_INSTRUCTION_AMOUNT_OFFSET = 1

export default class WalletAccountReadOnlySolanaGasless extends WalletAccountReadOnly {
  /**
   * Creates a new solana read-only wallet account.
   *
   * @param {string} addr - The account's address.
   * @param {Omit<SolanaGaslessWalletConfig, 'transferMaxFee' | 'transactionMaxFee'>} config - The configuration object.
   */
  constructor (addr, config) {
    WalletAccountReadOnlySolanaGasless._validateConfig(config)

    super(addr, config)

    /**
     * The read-only wallet account configuration.
     *
     * @protected
     * @type {Omit<SolanaGaslessWalletConfig, 'transferMaxFee' | 'transactionMaxFee'>}
     */
    this._config = config

    /**
     * The commitment level for querying transaction and account states.
     * Determines the level of finality required before returning results.
     *
     * @protected
     * @type {Commitment}
     */
    this._commitment = config.commitment ?? 'confirmed'

    /**
     * A Solana RPC client for HTTP requests.
     *
     * @protected
     * @type {SolanaRpc | undefined}
     */
    this._rpc = WalletAccountReadOnlySolana._buildRpc(config)

    /**
     * A Kora RPC client for paymaster requests.
     *
     * @protected
     * @type {KoraClient}
     */
    this._paymaster = WalletAccountReadOnlySolanaGasless._buildPaymaster(config)

    /** @private */
    this._solanaReadOnlyAccount = undefined
  }

  /**
   * Builds the paymaster client from the wallet configuration: an already-built {@link KoraClient}
   * (or failover wrapper) reused as-is, a paymaster url or client options, or a failover list of any
   * of these. Passing an already-built client is what lets a manager share a single instance across
   * every account it creates.
   *
   * @protected
   * @param {Omit<SolanaGaslessWalletConfig, 'transferMaxFee' | 'transactionMaxFee'>} [config] - The configuration object.
   * @returns {KoraClient} The paymaster client.
   * @throws {ValueError} If the `paymasterUrl` option is set to an empty list.
   */
  static _buildPaymaster (config = {}) {
    const { paymasterUrl, retries = 3 } = config

    const toKoraClient = (entry) => WalletAccountReadOnlySolanaGasless._isKoraClient(entry)
      ? entry
      : new KoraClient(typeof entry === 'string' ? { rpcUrl: entry } : entry)

    if (Array.isArray(paymasterUrl)) {
      if (!paymasterUrl.length) {
        throw new ValueError("The 'paymasterUrl' option cannot be set to an empty list.")
      }

      const failoverProvider = new FailoverProvider({ retries })

      for (const entry of paymasterUrl) {
        failoverProvider.addProvider(toKoraClient(entry))
      }

      return failoverProvider.initialize()
    }

    return toKoraClient(paymasterUrl)
  }

  /**
   * Checks whether a value is an already-built {@link KoraClient} (or a failover wrapper around one),
   * as opposed to a url string or client options. Detection is by shape so a failover `Proxy` is
   * recognized too.
   *
   * @protected
   * @param {unknown} value - The value to check.
   * @returns {boolean} `true` if the value is an already-built kora client.
   */
  static _isKoraClient (value) {
    return typeof value?.getPaymentInstruction === 'function'
  }

  /**
   * Returns the account's native SOL balance.
   *
   * @returns {Promise<bigint>} The sol balance (in lamports).
   */
  async getBalance () {
    const solanaReadOnlyAccount = await this._getSolanaReadOnlyAccount()

    return await solanaReadOnlyAccount.getBalance()
  }

  /**
   * Returns the account balance for a specific SPL token.
   *
   * @param {string} tokenAddress - The mint address of the token.
   * @returns {Promise<bigint>} The token balance (in base unit).
   */
  async getTokenBalance (tokenAddress) {
    const solanaReadOnlyAccount = await this._getSolanaReadOnlyAccount()

    return await solanaReadOnlyAccount.getTokenBalance(tokenAddress)
  }

  /**
   * Returns the account balances for a list of SPL tokens.
   *
   * @param {string[]} tokenAddresses - The mint addresses of the tokens.
   * @returns {Promise<Record<string, bigint>>} A mapping of token addresses to their balances (in base units).
   */
  async getTokenBalances (tokenAddresses) {
    const solanaReadOnlyAccount = await this._getSolanaReadOnlyAccount()

    return await solanaReadOnlyAccount.getTokenBalances(tokenAddresses)
  }

  /**
   * Returns the account's balance for the paymaster token provided in the wallet account configuration.
   *
   * @returns {Promise<bigint>} The paymaster token balance (in base unit).
   * @throws {ValueError} If no paymaster token is configured (sponsored or native-coins mode).
   */
  async getPaymasterTokenBalance () {
    const { paymasterToken } = this._config

    if (!paymasterToken) {
      throw new ValueError('Paymaster token is not configured.')
    }

    return await this.getTokenBalance(paymasterToken.address)
  }

  /**
   * Quotes the costs of a send transaction operation.
   *
   * @param {SolanaTransaction} tx - The transaction.
   * @param {SolanaGaslessWalletPaymasterConfigOverrides} [config] - If set, overrides the given configuration options.
   * @returns {Promise<Omit<TransactionResult, 'hash'>>} The transaction's quotes.
   * @throws {ValueError} If the `paymentBufferBps` option is not an integer between 0 and 10000.
   * @throws {ValueError} If the paymaster's payment instruction does not pay from the wallet's own token account.
   */
  async quoteSendTransaction (tx, config = {}) {
    const { transactionMaxFee } = this._mergeConfig(config)

    let transactionMessage = tx

    // Handle native token transfer { to, value } transaction
    if (tx.to !== undefined && tx.value !== undefined) {
      transactionMessage = await this._buildNativeTransferTransactionMessage(tx.to, tx.value)
    }

    if (Array.isArray(transactionMessage.instructions)) {
      transactionMessage = await this._ensureLifetime(transactionMessage)
      await this._assertFeePayer(transactionMessage)
      transactionMessage = setTransactionMessageFeePayer(address(this._config.paymasterAddress), transactionMessage)
    }

    const { payment_amount: fee } = await this._getTransactionPaymentInfo(transactionMessage, config, transactionMaxFee)

    return { fee: BigInt(fee) }
  }

  /**
   * Quotes the costs of a transfer operation.
   *
   * @param {TransferOptions} options - The transfer's options.
   * @param {SolanaGaslessWalletPaymasterConfigOverrides} [config] - If set, overrides the given configuration options.
   * @returns {Promise<Omit<TransferResult, 'hash'>>} The transfer's quotes.
   * @throws {ValueError} If the amount exceeds the representable range.
   * @throws {ValueError} If the `paymentBufferBps` option is not an integer between 0 and 10000.
   * @throws {ValueError} If the paymaster's payment instruction does not pay from the wallet's own token account.
   */
  async quoteTransfer ({ token, recipient, amount }, config = {}) {
    const { transferMaxFee } = this._mergeConfig(config)

    const transactionMessage = await this._buildSPLTransferTransactionMessage(token, recipient, amount)

    const { payment_amount: fee } = await this._getTransactionPaymentInfo(transactionMessage, config, transferMaxFee)

    return { fee: BigInt(fee) }
  }

  /**
   * Retrieves a transaction receipt by its signature
   *
   * @deprecated Use {@link getTransaction} instead, which returns a normalized, finality-based receipt. The raw transaction remains available on its `transaction` property.
   * @param {string} hash - The transaction's hash.
   * @returns {Promise<SolanaTransactionReceipt | null>} — The receipt, or null if the transaction has not been included in a block yet.
   */
  async getTransactionReceipt (hash) {
    const solanaReadOnlyAccount = await this._getSolanaReadOnlyAccount()

    return await solanaReadOnlyAccount.getTransactionReceipt(hash)
  }

  /**
   * Returns a normalized, finality-based receipt for a transaction.
   *
   * @param {string} hash - The transaction's signature.
   * @returns {Promise<TransactionReceipt & SolanaTransactionDetails>} The normalized receipt.
   * @throws {ValueError} If the hash is not a valid signature.
   * @throws {NoSuchElementError} If no transaction has been found for the given hash.
   */
  async getTransaction (hash) {
    const solanaReadOnlyAccount = await this._getSolanaReadOnlyAccount()

    return await solanaReadOnlyAccount.getTransaction(hash)
  }

  /**
   * Blocks until a transaction reaches the requested finality target, or times out.
   *
   * Note: Solana RPC does not expose a `dropped` state. An evicted or never-landed
   * signature simply reports no status, which is indistinguishable from a not-yet-seen
   * transaction and is treated as still-pending. A dropped transaction therefore surfaces
   * as a {@link TimeoutError} rather than resolving to a `dropped` receipt.
   *
   * @param {string} hash - The transaction's signature.
   * @param {WaitForTransactionOptions} [options] - The wait options.
   * @returns {Promise<TransactionReceipt & SolanaTransactionDetails>} The terminal receipt for the finality target reached (inspect `success` to tell success from revert).
   * @throws {TimeoutError} If the target is not reached before the timeout.
   */
  async waitForTransaction (hash, options = {}) {
    return await super.waitForTransaction(hash, options)
  }

  /**
   * Verifies a message's signature.
   *
   * @param {string} message - The original message.
   * @param {string} signature - The signature to verify.
   * @returns {Promise<boolean>} True if the signature is valid.
   */
  async verify (message, signature) {
    const solanaReadOnlyAccount = await this._getSolanaReadOnlyAccount()

    return await solanaReadOnlyAccount.verify(message, signature)
  }

  /**
   * Builds a transaction message for native SOL transfer.
   * Creates a transfer instruction for sending SOL.
   *
   * @protected
   * @param {string} to - The recipient's address.
   * @param {number | bigint} value - The amount of SOL to send (in lamports).
   * @returns {Promise<TransactionMessage>} The constructed transaction message.
   */
  async _buildNativeTransferTransactionMessage (to, value) {
    const addr = await this.getAddress()

    const paymasterPublicKey = address(this._config.paymasterAddress)
    const fromPublicKey = address(addr)
    const toPublicKey = address(to)

    // Create transfer instruction
    const transferInstruction = getTransferSolInstruction({
      source: createNoopSigner(fromPublicKey),
      destination: toPublicKey,
      amount: BigInt(value)
    })

    // Get latest blockhash
    const { blockhash: recentBlockhash } = await this._paymaster.getBlockhash()
    const latestBlockhash = {
      blockhash: blockhash(recentBlockhash),
      lastValidBlockHeight: 0n
    }

    // Build transaction message using pipe
    const transactionMessage = pipe(
      createTransactionMessage({ version: 0 }),
      (tx) => setTransactionMessageFeePayer(paymasterPublicKey, tx),
      (tx) => setTransactionMessageLifetimeUsingBlockhash(latestBlockhash, tx),
      (tx) => appendTransactionMessageInstruction(transferInstruction, tx)
    )

    return transactionMessage
  }

  /**
   * Validates the configuration to ensure all required fields are present.
   *
   * @protected
   * @param {Omit<SolanaGaslessWalletConfig, 'transferMaxFee' | 'transactionMaxFee'>} config - The configuration to validate.
   * @throws {ValueError} If the configuration is invalid or has missing required fields.
   * @returns {void}
   */
  static _validateConfig (config) {
    const { paymasterUrl, paymasterAddress, paymasterToken, paymentBufferBps } = config
    const missingFields = []

    if (!Array.isArray(paymasterUrl) && !WalletAccountReadOnlySolanaGasless._isKoraClient(paymasterUrl)) {
      const rpcUrl = typeof paymasterUrl === 'string' ? paymasterUrl : paymasterUrl?.rpcUrl
      if (!rpcUrl) {
        missingFields.push('paymasterUrl')
      }
    }

    if (!paymasterAddress) {
      missingFields.push('paymasterAddress')
    }

    if (!paymasterToken) {
      missingFields.push('paymasterToken')
    }

    if (missingFields.length > 0) {
      throw new ValueError(`Missing required paymaster token configuration fields: ${missingFields.join(', ')}.`)
    }

    if (paymentBufferBps !== undefined) {
      WalletAccountReadOnlySolanaGasless._validatePaymentBufferBps(paymentBufferBps)
    }
  }

  /**
   * Validates the `paymentBufferBps` option.
   *
   * @protected
   * @param {number | bigint} paymentBufferBps - The payment buffer (in basis points).
   * @returns {void}
   * @throws {ValueError} If the payment buffer is not an integer between 0 and 10000.
   */
  static _validatePaymentBufferBps (paymentBufferBps) {
    const isInteger = typeof paymentBufferBps === 'bigint' || Number.isInteger(paymentBufferBps)

    if (!isInteger || paymentBufferBps < 0 || paymentBufferBps > MAX_PAYMENT_BUFFER_BPS) {
      throw new ValueError(`The 'paymentBufferBps' option must be an integer between 0 and ${MAX_PAYMENT_BUFFER_BPS}.`)
    }
  }

  /**
   * Builds a transaction message for SPL token transfer.
   * Creates instructions for ATA creation (if needed) and token transfer.
   *
   * @protected
   * @param {string} token - The SPL token mint address (base58-encoded public key).
   * @param {string} recipient - The recipient's wallet address (base58-encoded public key).
   * @param {number | bigint} amount - The amount to transfer in token's base units (must be ≤ 2^64-1).
   * @returns {Promise<TransactionMessage>} The constructed transaction message.
   * @throws {ValueError} If the amount exceeds the representable range.
   * @todo Support Token-2022 (Token Extensions Program).
   * @todo Support transfer with memo for tokens that require it.
   */
  async _buildSPLTransferTransactionMessage (token, recipient, amount) {
    if (typeof amount === 'bigint' && amount > MAX_U64) {
      throw new ValueError('Amount exceeds u64 maximum value')
    }
    if (typeof amount === 'number' && amount > Number.MAX_SAFE_INTEGER) {
      throw new ValueError('Amount exceeds safe integer range')
    }

    const addr = await this.getAddress()

    const ownerPublicKey = address(addr)
    const paymasterPublicKey = address(this._config.paymasterAddress)
    const tokenMint = address(token)
    const recipientPublicKey = address(recipient)

    // Get associated token addresses
    const [fromATA, toATA] = await Promise.all([ownerPublicKey, recipientPublicKey].map(async (owner) => {
      const [ata] = await findAssociatedTokenPda({
        mint: tokenMint,
        owner,
        tokenProgram: TOKEN_PROGRAM_ADDRESS
      })
      return ata
    }))

    const instructions = []

    const recipientATAInfo = await this._rpc
      .getAccountInfo(toATA, { commitment: this._commitment, encoding: 'base64' })
      .send()

    // If recipient's ATA doesn't exist, add creation instruction (idempotent)
    if (!recipientATAInfo.value) {
      const createATAInstruction = getCreateAssociatedTokenIdempotentInstruction({
        ata: toATA,
        mint: tokenMint,
        owner: recipientPublicKey,
        payer: createNoopSigner(paymasterPublicKey)
      })
      instructions.push(createATAInstruction)
    }

    // Add transfer instruction
    const transferInstruction = getTransferInstruction({
      source: fromATA,
      mint: tokenMint,
      destination: toATA,
      authority: createNoopSigner(ownerPublicKey),
      amount: BigInt(amount)
    })

    instructions.push(transferInstruction)

    // Get latest blockhash
    const { blockhash: recentBlockhash } = await this._paymaster.getBlockhash()
    const latestBlockhash = {
      blockhash: blockhash(recentBlockhash),
      lastValidBlockHeight: 0n
    }

    // Build transaction message using pipe
    const transactionMessage = pipe(
      createTransactionMessage({ version: 0 }),
      (tx) => setTransactionMessageFeePayer(paymasterPublicKey, tx),
      (tx) => setTransactionMessageLifetimeUsingBlockhash(latestBlockhash, tx),
      (tx) => appendTransactionMessageInstructions(instructions, tx)
    )

    return transactionMessage
  }

  /**
   * Ensures the transaction has either a blockhash lifetime or a durable nonce lifetime.
   *
   * @protected
   * @param {SolanaTransaction} tx - The transaction.
   * @returns {Promise<SolanaTransaction>} The transaction with lifetime.
   */
  async _ensureLifetime (tx) {
    const solanaReadOnlyAccount = await this._getSolanaReadOnlyAccount()

    return await solanaReadOnlyAccount._ensureLifetime(tx)
  }

  /**
   * Asserts that any explicit transaction fee payer matches the paymaster address.
   *
   * @protected
   * @param {SolanaTransaction} tx - The transaction.
   * @returns {Promise<void>} Resolves when the transaction has no explicit fee payer or it matches the paymaster address.
   * @throws {ValueError} If the transaction fee payer does not match the paymaster address.
   */
  async _assertFeePayer (tx) {
    if (tx.feePayer) {
      const feePayerAddress = typeof tx.feePayer === 'string' ? tx.feePayer : tx.feePayer.address
      if (feePayerAddress !== this._config.paymasterAddress) {
        throw new ValueError(`Transaction fee payer (${feePayerAddress}) does not match paymaster address (${this._config.paymasterAddress})`)
      }
    }
  }

  /**
   * Fetch the payment info for a given transaction message. The quoted payment is padded by the
   * `paymentBufferBps` option and capped by the given max fee; the padded amount is written back
   * into the payment instruction and returned as `payment_amount`.
   *
   * @protected
   * @param {TransactionMessage} transactionMessage - The transaction message to fetch the payment info.
   * @param {SolanaGaslessWalletPaymasterConfigOverrides} [config] - If set, overrides the given configuration options.
   * @param {number | bigint} [maxFee] - The max fee the operation is checked against, which caps the padded payment. If not set, the padded payment is not capped.
   * @returns {Promise<GetPaymentInstructionResponse>} The payment info.
   * @throws {ValueError} If the `paymentBufferBps` option is not an integer between 0 and 10000.
   * @throws {ValueError} If the payment instruction is not a recognized SPL transfer to the paymaster token account.
   * @throws {ValueError} If the payment instruction does not pay from the wallet's own token account.
   */
  async _getTransactionPaymentInfo (transactionMessage, config = {}, maxFee = undefined) {
    const mergedConfig = this._mergeConfig(config)

    const { paymentBufferBps = 0 } = mergedConfig

    WalletAccountReadOnlySolanaGasless._validatePaymentBufferBps(paymentBufferBps)

    const addr = await this.getAddress()

    const draft = getBase64EncodedWireTransaction(compileTransaction(transactionMessage))

    const { payment_instruction: paymentInstruction, ...payment } = await this._paymaster.getPaymentInstruction({
      transaction: draft,
      fee_token: mergedConfig.paymasterToken.address,
      source_wallet: addr,
      token_program_id: TOKEN_PROGRAM_ADDRESS,
      signer_key: this._config.paymasterAddress
    })

    const upgradedPaymentInstruction = {
      ...paymentInstruction,
      accounts: (paymentInstruction.accounts || []).map((account) => {
        if (account.address !== addr) return account
        return { ...account, role: AccountRole.READONLY_SIGNER }
      })
    }

    const paymasterTokenAccount = await this._getPaymasterAssociatedTokenAccount(mergedConfig.paymasterToken.address)
    const quotedAmount = this._getPaymentInstructionAmount(upgradedPaymentInstruction, paymasterTokenAccount)

    // The wallet may be approved to spend from someone else's token account, so the source must be its own.
    const [walletTokenAccount] = await findAssociatedTokenPda({
      mint: address(mergedConfig.paymasterToken.address),
      owner: address(addr),
      tokenProgram: TOKEN_PROGRAM_ADDRESS
    })
    if (upgradedPaymentInstruction.accounts[0].address !== walletTokenAccount) {
      throw new ValueError("The paymaster's payment instruction does not pay from the wallet's own token account.")
    }

    const paymentAmount = this._padPaymentAmount(quotedAmount, paymentBufferBps, maxFee)

    const data = new Uint8Array(upgradedPaymentInstruction.data)
    data.set(getU64Encoder().encode(paymentAmount), PAYMENT_INSTRUCTION_AMOUNT_OFFSET)

    return {
      ...payment,
      payment_amount: Number(paymentAmount),
      payment_instruction: { ...upgradedPaymentInstruction, data }
    }
  }

  /**
   * Pads a quoted payment amount by a buffer, rounding up, and caps it by a max fee. A quote that
   * already exceeds the max fee is not capped, so the operation's max-fee check still rejects it.
   *
   * @protected
   * @param {bigint} quotedAmount - The payment amount quoted by the paymaster.
   * @param {number | bigint} paymentBufferBps - The payment buffer (in basis points).
   * @param {number | bigint} [maxFee] - The max fee that caps the padded amount. If not set, the padded amount is not capped.
   * @returns {bigint} The padded payment amount.
   */
  _padPaymentAmount (quotedAmount, paymentBufferBps, maxFee = undefined) {
    const multiplier = BPS_DENOMINATOR + BigInt(paymentBufferBps)

    const paddedAmount = (quotedAmount * multiplier + BPS_DENOMINATOR - 1n) / BPS_DENOMINATOR

    if (maxFee === undefined || quotedAmount > BigInt(maxFee)) {
      return paddedAmount
    }

    return paddedAmount < BigInt(maxFee) ? paddedAmount : BigInt(maxFee)
  }

  /**
   * Merges a caller's configuration overrides on top of the account's configuration. Keys whose
   * override value is `undefined` keep the configured value, so an option left unset in an
   * override object does not erase it.
   *
   * @protected
   * @param {SolanaGaslessWalletPaymasterConfigOverrides} config - The configuration overrides.
   * @returns {Omit<SolanaGaslessWalletConfig, 'transferMaxFee' | 'transactionMaxFee'> & SolanaGaslessWalletPaymasterConfigOverrides} The merged configuration.
   */
  _mergeConfig (config) {
    const overrides = Object.entries(config).filter(([, value]) => value !== undefined)

    return { ...this._config, ...Object.fromEntries(overrides) }
  }

  /**
   * @protected
   * @param {string} [paymasterTokenAddress] - The paymaster fee token mint.
   * @returns {Promise<string>} The paymaster's associated token account for that mint.
   */
  async _getPaymasterAssociatedTokenAccount (paymasterTokenAddress = this._config.paymasterToken.address) {
    const [paymasterTokenAccount] = await findAssociatedTokenPda({
      mint: address(paymasterTokenAddress),
      owner: address(this._config.paymasterAddress),
      tokenProgram: TOKEN_PROGRAM_ADDRESS
    })

    return paymasterTokenAccount
  }

  /**
   * @protected
   * @param {object} instruction - A candidate SPL token instruction.
   * @param {string} paymasterTokenAccount - The paymaster associated token account.
   * @returns {boolean} True if the instruction is an SPL transfer whose destination is the paymaster token account.
   */
  _isPaymentInstruction (instruction, paymasterTokenAccount) {
    const discriminator = instruction.data?.[0]
    if (instruction.programAddress !== TOKEN_PROGRAM_ADDRESS || (discriminator !== 3 && discriminator !== 12)) {
      return false
    }

    const destinationIndex = discriminator === 12 ? 2 : 1

    return instruction.accounts?.[destinationIndex]?.address === paymasterTokenAccount
  }

  /**
   * @protected
   * @param {object} paymentInstruction - The paymaster payment instruction.
   * @param {string} paymasterTokenAccount - The paymaster associated token account.
   * @returns {bigint} The transfer amount encoded in the instruction.
   * @throws {ValueError} If the instruction is not a recognized SPL transfer to the paymaster token account.
   */
  _getPaymentInstructionAmount (paymentInstruction, paymasterTokenAccount) {
    if (!this._isPaymentInstruction(paymentInstruction, paymasterTokenAccount)) {
      throw new ValueError('Invalid payment instruction from paymaster.')
    }

    return BigInt(getU64Decoder().decode(paymentInstruction.data, 1))
  }

  /** @private */
  async _getSolanaReadOnlyAccount () {
    if (!this._solanaReadOnlyAccount) {
      const addr = await this.getAddress()

      this._solanaReadOnlyAccount = new WalletAccountReadOnlySolana(addr, { ...this._config, provider: this._rpc })
    }

    return this._solanaReadOnlyAccount
  }
}
